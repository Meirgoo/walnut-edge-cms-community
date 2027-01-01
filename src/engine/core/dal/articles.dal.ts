import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    ContentEntity,
    mapContentEntityRow,
    findEntityForVcs,
    findLatestEntityVersion,
    buildUpdateContentEntityStatement,
    resolveEntityTranslationGroup,
    bindInsertVersion,
    insEntity,
    buildTrashCountStatement,
    buildPurgeTrashedBySlugStatements,
    parseJson,
    normalizeContentVisibility,
    normalizePagination,
    resolveNormalizedPublishState
} from './content-common';
import {
    findMaxEntityVersionNumberByType,
    buildInsertEntityVersionStatement,
    buildAppendEntityVersionContentStatement
} from './versions.dal';
import {
    findContentEditorDependencies,
    filterArticleCapableTemplatePages,
    buildArticleEditorExistingRoutes,
    type ArticleExistingRouteSummary
} from './dashboard.dal';
import {
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    inspectSpecialRoute,
    markRoutesDirtyByDependency,
    buildEntitySiteRouteSyncStatementsInDb,
    normalizeRoutePath,
    normalizeAliasesList
} from './cache-index.dal';
import { invalidateSiteMemoryCache, findSiteById } from './sites.dal';
import { generateSecureAccessPassword } from '../utils';
import { findPublishedTheme } from './themes.dal';
import { buildRecentImagesQuery, mapRecentMediaRows, buildExistingPageRoutesSummary } from './pages.dal';
import { extractCustomTranslationGroupNames, resolveAndValidateEntityTranslationGroupInDb } from './relations.dal';
import { buildLocalizedRoutePath, normalizeLocaleCode, parseDateTimeLocalInZoneToUtcIso, isFutureUtcTimestamp } from '../i18n';
import { normalizeContentSlug, normalizeOptionalSortOrder } from '../../../shared/content-rules';

export const findArticleForVcs = (db: D1Database, articleId: string, siteId?: string) =>
    findEntityForVcs(db, 'articles', articleId, siteId);

export const findLatestArticleVersion = (db: D1Database, articleId: string) =>
    findLatestEntityVersion(db, 'article', articleId);

export const buildUpdateArticleMetadataOnlyStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'articles', params, false);

export const buildInsertArticleVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    bindInsertVersion(db, 'article', params);

export const buildUpdateArticleWithVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'articles', params, true);

export const buildInsertArticleStatement = (db: D1Database, p: any) =>
    insEntity(db, 'articles', 'locale, translation_group_id, progress, ', [p.locale, resolveEntityTranslationGroup(p), p.progress ?? 'none'], p);

// Single db.batch() avoids sequential D1 round-trips.
export async function findArticlesListBundle(
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
): Promise<{
    articles: Array<ContentEntity & { translation_group_name?: string | null }>;
    trashCount: number;
    totalCount: number;
    totalRows: number;
    sites: any[];
    templatePages: Array<{ id: string; title: string; slug: string; locale?: string; status?: string }>;
    mdComponents: string[];
    mdComponentsMap?: Record<string, string>;
    themeLocales?: Record<string, any>;
    siteTaxonomy: { categories: string[]; tags: string[] };
    recentMedia: Array<{ url: string; filename: string; alt: string }>;
    existingRoutes: Array<{ slug: string; path: string; title: string; locale: string; type?: string; translation_group?: string }>;
}> {
    const usePagination = Boolean(pagination && (pagination.page !== undefined || pagination.limit !== undefined));
    const norm = usePagination ? normalizePagination({ page: pagination?.page, limit: pagination?.limit, maxLimit: 200 }) : null;
    const articlesStmt = norm
        ? db.prepare(`
            SELECT a.*, 'article' as type
            FROM articles a
            WHERE a.site_id = ? AND a.deleted_at IS NULL
              AND COALESCE(NULLIF(TRIM(a.translation_group_id), ''), a.id) IN (
                  SELECT COALESCE(NULLIF(TRIM(translation_group_id), ''), id) as grp_key
                  FROM articles
                  WHERE site_id = ? AND deleted_at IS NULL
                  GROUP BY grp_key
                  ORDER BY MAX(updated_at) DESC
                  LIMIT ? OFFSET ?
              )
            ORDER BY a.updated_at DESC
        `).bind(siteId, siteId, norm.limit, norm.offset)
        : db.prepare(`
            SELECT a.*, 'article' as type
            FROM articles a
            WHERE a.site_id = ? AND a.deleted_at IS NULL
            ORDER BY a.updated_at DESC
        `).bind(siteId);

    const batchQueries: D1PreparedStatement[] = [
        articlesStmt,
        buildTrashCountStatement(db, 'articles', 'article', siteId),
        db.prepare(`SELECT * FROM sites WHERE status = 'active' ORDER BY created_at ASC`),
        db.prepare(`
            SELECT p.id, p.slug, p.title, p.locale, p.translation_group_id, p.status, p.visibility, p.metadata, pv.content_raw
            FROM pages p
            LEFT JOIN entity_versions pv ON p.current_version_id = pv.id AND pv.entity_type = 'page'
            WHERE p.site_id = ? AND p.deleted_at IS NULL
            ORDER BY p.title ASC
        `).bind(siteId),
        buildRecentImagesQuery(db, siteId)
    ];
    if (norm) {
        batchQueries.push(
            db.prepare(`
                SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(translation_group_id), ''), id)) as total_groups,
                       COUNT(*) as total_rows
                FROM articles
                WHERE site_id = ? AND deleted_at IS NULL
            `).bind(siteId),
            db.prepare(`
                SELECT slug, title, locale, translation_group_id, metadata
                FROM articles
                WHERE site_id = ? AND deleted_at IS NULL AND status = 'published' AND (visibility = 'public' OR visibility IS NULL)
                ORDER BY updated_at DESC
                LIMIT 60
            `).bind(siteId)
        );
    }

    const [theme, batchRes] = await Promise.all([
        findPublishedTheme(db, siteId),
        db.batch(batchQueries)
    ]);
    const artRes = batchRes[0];
    const trashRes = batchRes[1];
    const sitesRes = batchRes[2];
    const pagesRes = batchRes[3];
    const mediaRes = batchRes[4];
    const countRow = norm ? (batchRes[5]?.results?.[0] as { total_groups?: number; total_rows?: number } | undefined) : undefined;
    const routeArtRows = norm ? (batchRes[6]?.results || []) as any[] : null;
    const sites = sitesRes.results || [];
    const activeSite = sites.find((s: any) => s.id === siteId) as any;
    const defaultLocale = activeSite?.default_locale || 'zh-CN';
    const customGroupNames = extractCustomTranslationGroupNames(activeSite?.settings, 'article');
    const articles = (artRes.results || []).map((r: any) => mapContentEntityRow(r, 'article')) as Array<ContentEntity & { translation_group_name?: string | null }>;
    const groupNameMap = new Map<string, string>(Object.entries(customGroupNames));
    const tagSet = new Set<string>();
    const catSet = new Set<string>();
    for (const a of articles) {
        const gid = a.translation_group_id;
        if (gid && !customGroupNames[gid] && (!groupNameMap.has(gid) || a.locale === defaultLocale)) {
            groupNameMap.set(gid, a.title || gid);
        }
        const meta = (a.metadata && typeof a.metadata === 'object') ? a.metadata : {};
        if (typeof meta.category === 'string' && meta.category.trim() && catSet.size < 30) catSet.add(meta.category.trim());
        const tagsList = Array.isArray(meta.tags) ? meta.tags : (typeof meta.tags === 'string' ? meta.tags.split(',') : []);
        for (const tVal of tagsList) {
            if (tagSet.size >= 30) break;
            const cleanTag = String(tVal || '').trim();
            if (cleanTag) tagSet.add(cleanTag);
        }
    }
    for (const a of articles) {
        const gid = a.translation_group_id;
        if (gid) a.translation_group_name = groupNameMap.get(gid) || gid;
    }
    const themeMeta = parseJson<Record<string, any>>(theme?.metadata, {});
    const rawPages = (pagesRes?.results || []) as any[];
    const templatePages = filterArticleCapableTemplatePages(themeMeta, rawPages).map(({ id, title, slug, locale, status }) => ({
        id,
        title,
        slug,
        locale,
        status
    }));
    const mdComponentsMap = (themeMeta.md_components && typeof themeMeta.md_components === 'object') ? themeMeta.md_components : {};
    const mdComponents = Object.keys(mdComponentsMap);
    const themeLocales = (themeMeta.locales && typeof themeMeta.locales === 'object' && !Array.isArray(themeMeta.locales)) ? themeMeta.locales : undefined;
    const recentMedia = mapRecentMediaRows(mediaRes?.results || []);
    const articleRouteSource = routeArtRows
        ? routeArtRows.map((a: any) => ({ ...a, visibility: a.visibility || 'public', status: a.status || 'published' }))
        : articles;
    const existingRoutes = buildArticleEditorExistingRoutes(articleRouteSource, rawPages, defaultLocale);
    const trashCount = Number((trashRes.results?.[0] as any)?.total || 0);
    const fallbackGroupCount = new Set(articles.map(a => String(a.translation_group_id || a.id))).size;
    return {
        articles,
        trashCount,
        totalCount: countRow ? Number(countRow.total_groups || 0) : fallbackGroupCount,
        totalRows: countRow ? Number(countRow.total_rows || 0) : articles.length,
        sites,
        templatePages,
        mdComponents,
        mdComponentsMap,
        themeLocales,
        siteTaxonomy: {
            categories: Array.from(catSet),
            tags: Array.from(tagSet)
        },
        recentMedia,
        existingRoutes
    };
}

// Append chunks directly in D1 to avoid buffering large bodies in Worker memory; dirty routes only on commit.
export async function saveArticleChunkInPlace(
    db: D1Database,
    params: {
        siteId: string;
        articleId: string;
        versionId: string;
        chunkMode: 'init' | 'append' | 'commit';
        chunkText: string;
        title?: string;
        slug?: string;
        summary?: string;
        locale?: string;
        status?: string;
        visibility?: string;
        publishedAt?: string;
        timezone?: string;
        authorId?: string;
        coverImageUrl?: string | null;
        metadata?: Record<string, any>;
        progress?: string;
        translationGroupId?: string | null;
        expectedVersionId?: string | null;
    }
): Promise<{
    id: string;
    versionId: string;
    chunkMode: string;
    siteId?: string;
    slug?: string;
    locale?: string;
    status?: string;
    visibility?: string;
    publishedAt?: string | null;
    metadata?: Record<string, any>;
    versionNumber?: number;
    localizedPath?: string;
    oldLocalizedPath?: string | null;
    translationGroupId?: string | null;
    oldTranslationGroupId?: string | null;
}> {
    const nowIso = new Date().toISOString();
    const { siteId, articleId, versionId, chunkMode, chunkText } = params;
    const cleanSlug = (s?: string) => normalizeContentSlug(String(s || ''), 'article');
    const sanitizedMetadata = params.metadata ? { ...params.metadata } : undefined;
    const hasExplicitCoverInput = params.coverImageUrl !== undefined
        || (params as any).cover_image_url !== undefined
        || Boolean(sanitizedMetadata && sanitizedMetadata.cover_image_url !== undefined);
    const rawMetaCover = sanitizedMetadata?.cover_image_url;
    const explicitCoverValue = String(params.coverImageUrl ?? (params as any).cover_image_url ?? rawMetaCover ?? '').trim() || null;
    const hasExplicitTgInMeta = Boolean(
        sanitizedMetadata && (sanitizedMetadata.translation_group_id !== undefined || sanitizedMetadata.translation_group !== undefined)
    );
    const rawExplicitTgFromMeta = sanitizedMetadata
        ? (sanitizedMetadata.translation_group_id !== undefined ? sanitizedMetadata.translation_group_id : sanitizedMetadata.translation_group)
        : undefined;
    if (sanitizedMetadata) {
        delete sanitizedMetadata.translation_group_id;
        delete sanitizedMetadata.translation_group;
        delete sanitizedMetadata.folder;
        delete sanitizedMetadata.access_permission;
        delete sanitizedMetadata.scheduled_at;
        delete sanitizedMetadata.template_id;
        delete sanitizedMetadata.template_slug;
        delete sanitizedMetadata.cover_image_url;
        if (sanitizedMetadata.category !== undefined) {
            const cleanCat = String(sanitizedMetadata.category || '').trim();
            if (!cleanCat || cleanCat === '/') delete sanitizedMetadata.category;
            else sanitizedMetadata.category = cleanCat;
        }
        if (sanitizedMetadata.sort_order !== undefined) {
            const cleanSortOrder = normalizeOptionalSortOrder(sanitizedMetadata.sort_order);
            if (cleanSortOrder === undefined) delete sanitizedMetadata.sort_order;
            else sanitizedMetadata.sort_order = cleanSortOrder;
        }
        for (const optKey of ['source_url', 'og_image', 'canonical_url', 'robots', 'template_page_id', 'seo_title', 'seo_description', 'redirect_url', 'tags', 'keywords'] as const) {
            const val = sanitizedMetadata[optKey];
            if ((typeof val === 'string' && !val.trim()) || (Array.isArray(val) && val.length === 0)) {
                delete sanitizedMetadata[optKey];
            }
        }
    }

    if (chunkMode === 'init') {
        const [existingArt, maxVer] = await Promise.all([
            db.prepare(`SELECT id, title, slug, locale, translation_group_id, current_version_id, deleted_at FROM articles WHERE id = ? AND site_id = ? LIMIT 1`)
                .bind(articleId, siteId)
                .first<{ id: string; title?: string | null; slug: string; locale?: string | null; translation_group_id?: string | null; current_version_id?: string | null; deleted_at?: string | null }>(),
            findMaxEntityVersionNumberByType(db, 'article', articleId)
        ]);
        if (existingArt?.deleted_at) {
            throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
        }
        const initTitleInput = params.title !== undefined ? String(params.title || '').trim() : undefined;
        if (initTitleInput !== undefined && !initTitleInput) {
            throw new Error('TITLE_REQUIRED');
        }
        const resolvedInitTitle = initTitleInput || String(existingArt?.title || '').trim();
        if (!resolvedInitTitle) {
            throw new Error('TITLE_REQUIRED');
        }
        const expVer = typeof params.expectedVersionId === 'string' ? params.expectedVersionId.trim() : '';
        if (expVer && existingArt?.current_version_id && existingArt.current_version_id !== expVer) {
            throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
        }
        const nextVerNum = maxVer + 1;
        const site = await findSiteById(db, siteId).catch(() => null);
        const siteDefaultLocale = site?.default_locale || 'zh-CN';
        const initLocale = params.locale || existingArt?.locale || siteDefaultLocale;
        if (typeof params.slug === 'string' && params.slug.trim()) {
            const rawRouteCheck = inspectSpecialRoute(params.slug, null, initLocale);
            if (rawRouteCheck.level === 'forbidden') {
                throw new Error(rawRouteCheck.message);
            }
        }
        const targetSlug = cleanSlug(params.slug) || existingArt?.slug || articleId;

        const initTgId = await resolveAndValidateEntityTranslationGroupInDb(db, {
            siteId,
            entityType: 'article',
            entityId: existingArt ? articleId : null,
            isEdit: Boolean(existingArt),
            rawExplicitTg: params.translationGroupId !== undefined ? params.translationGroupId : rawExplicitTgFromMeta,
            hasExplicitTgField: params.translationGroupId !== undefined || hasExplicitTgInMeta,
            existingTgId: existingArt?.translation_group_id ?? null,
            locale: initLocale
        });

        if (!existingArt) {
            const routeCheck = inspectSpecialRoute(targetSlug, null, initLocale);
            if (routeCheck.level === 'forbidden') {
                throw new Error(routeCheck.message);
            }
            await assertSiteRouteUnique(db, siteId, normalizeRoutePath(targetSlug), null, initLocale, siteDefaultLocale);
        }

        const initVisibility = normalizeContentVisibility(params.visibility);
        if (initVisibility === 'password' && sanitizedMetadata && !String(sanitizedMetadata.access_password || '').trim()) {
            sanitizedMetadata.access_password = generateSecureAccessPassword();
        }
        const metaStr = sanitizedMetadata ? JSON.stringify(sanitizedMetadata) : '{}';
        const stmts: D1PreparedStatement[] = [];
        if (!existingArt) {
            stmts.push(...buildPurgeTrashedBySlugStatements(db, 'articles', 'article', siteId, targetSlug, initLocale));
            stmts.push(
                db.prepare(`
                    INSERT INTO articles (id, site_id, slug, locale, translation_group_id, progress, visibility, title, summary, cover_image_url, metadata, status, published_at, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
                `).bind(
                    articleId,
                    siteId,
                    targetSlug,
                    initLocale,
                    initTgId,
                    params.progress ?? 'none',
                    initVisibility,
                    resolvedInitTitle,
                    params.summary || '',
                    explicitCoverValue,
                    metaStr,
                    params.publishedAt || null,
                    nowIso,
                    nowIso
                )
            );
        }
        stmts.push(
            buildInsertEntityVersionStatement(db, {
                id: versionId,
                siteId,
                entityType: 'article',
                entityId: articleId,
                versionNumber: nextVerNum,
                title: resolvedInitTitle,
                summary: params.summary || '',
                contentRaw: chunkText,
                metadataSnapshot: metaStr,
                commitMessage: 'Chunked save init',
                authorId: params.authorId || 'admin',
                createdAt: nowIso,
                upsertContentOnConflict: true
            })
        );
        await db.batch(stmts);
        return { id: articleId, versionId, chunkMode };
    }

    if (chunkMode === 'append') {
        const [activeCheck, versionCheck] = await Promise.all([
            db.prepare(`SELECT deleted_at, current_version_id FROM articles WHERE id = ? AND site_id = ? LIMIT 1`)
                .bind(articleId, siteId)
                .first<{ deleted_at?: string | null; current_version_id?: string | null }>(),
            db.prepare(`SELECT id, commit_message FROM entity_versions WHERE id = ? AND entity_id = ? AND site_id = ? AND entity_type = 'article' LIMIT 1`)
                .bind(versionId, articleId, siteId)
                .first<{ id: string; commit_message?: string | null }>()
        ]);
        if (activeCheck?.deleted_at) {
            throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
        }
        // Only allow appending into an uncommitted staging version created by chunk init, never historical snapshots.
        if (!versionCheck || versionCheck.commit_message !== 'Chunked save init' || activeCheck?.current_version_id === versionId) {
            throw new Error('INVALID_CHUNK_STAGING_VERSION');
        }
        await buildAppendEntityVersionContentStatement(db, {
            siteId,
            versionId,
            entityType: 'article',
            entityId: articleId,
            chunkText
        }).run();
        return { id: articleId, versionId, chunkMode };
    }

    const existingRow = await db.prepare(
        `SELECT slug, status, locale, title, translation_group_id, visibility, cover_image_url, metadata, published_at, current_version_id, deleted_at FROM articles WHERE id = ? AND site_id = ? LIMIT 1`
    ).bind(articleId, siteId).first<{ slug: string; status: string; locale: string; title: string; translation_group_id: string | null; visibility: string | null; cover_image_url?: string | null; metadata: string | null; published_at: string | null; current_version_id?: string | null; deleted_at?: string | null }>();
    if (existingRow?.deleted_at) {
        throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
    }
    const expVer = typeof params.expectedVersionId === 'string' ? params.expectedVersionId.trim() : '';
    if (expVer && existingRow?.current_version_id && existingRow.current_version_id !== expVer) {
        throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
    }

    const site = await findSiteById(db, siteId).catch(() => null);
    const siteDefaultLocale = site?.default_locale || 'zh-CN';
    const finalLocale = params.locale || existingRow?.locale || siteDefaultLocale;
    if (typeof params.slug === 'string' && params.slug.trim()) {
        const rawRouteCheck = inspectSpecialRoute(params.slug, null, finalLocale);
        if (rawRouteCheck.level === 'forbidden') {
            throw new Error(rawRouteCheck.message);
        }
    }
    const normSlug = cleanSlug(params.slug) || existingRow?.slug || articleId;
    const normPath = normalizeRoutePath(normSlug);
    const requestedStatus = params.status || existingRow?.status || 'draft';
    const localizedPath = buildLocalizedRoutePath(normPath, finalLocale, siteDefaultLocale);
    const incomingTitle = params.title !== undefined ? String(params.title || '').trim() : undefined;
    if (incomingTitle !== undefined && !incomingTitle) {
        throw new Error('TITLE_REQUIRED');
    }
    const finalTitle = incomingTitle || String(existingRow?.title || '').trim();
    if (!finalTitle) {
        throw new Error('TITLE_REQUIRED');
    }
    const existingMeta = parseJson<Record<string, any>>(existingRow?.metadata, {});
    const oldTranslationGroupId = existingRow?.translation_group_id || null;
    const finalTransGroup = await resolveAndValidateEntityTranslationGroupInDb(db, {
        siteId,
        entityType: 'article',
        entityId: existingRow ? articleId : null,
        isEdit: Boolean(existingRow),
        rawExplicitTg: params.translationGroupId !== undefined ? params.translationGroupId : rawExplicitTgFromMeta,
        hasExplicitTgField: params.translationGroupId !== undefined || hasExplicitTgInMeta,
        existingTgId: oldTranslationGroupId,
        locale: finalLocale
    });
    const finalVisibility = normalizeContentVisibility(params.visibility ?? existingRow?.visibility);
    if (finalVisibility === 'password' && sanitizedMetadata && !String(sanitizedMetadata.access_password || '').trim()) {
        if (String(existingMeta.access_password || '').trim()) {
            sanitizedMetadata.access_password = String(existingMeta.access_password).trim();
        } else {
            sanitizedMetadata.access_password = generateSecureAccessPassword();
        }
    }
    const resolvedCoverImageUrl = hasExplicitCoverInput ? explicitCoverValue : (existingRow?.cover_image_url ?? null);
    const clearPub = params.publishedAt === null || params.publishedAt === '';
    const explicitPublishedAt = params.publishedAt && String(params.publishedAt).trim()
        ? (parseDateTimeLocalInZoneToUtcIso(params.publishedAt, params.timezone || 'UTC') || null)
        : (clearPub ? null : undefined);
    const pubState = resolveNormalizedPublishState({
        requestedStatus,
        explicitPublishedAt,
        clearPublishedAt: clearPub,
        existingPublishedAt: existingRow?.published_at ?? null,
        nowIso
    });
    const finalStatus = pubState.status;
    const finalPublishedAt = pubState.publishedAt;
    const isFutureScheduled = isFutureUtcTimestamp(finalPublishedAt, nowIso);
    const isLiveRoute = finalStatus === 'published' && finalVisibility !== 'api_only' && !isFutureScheduled;
    const oldNormPath = existingRow?.slug ? normalizeRoutePath(existingRow.slug) : null;
    const oldLocalizedPath = oldNormPath
        ? buildLocalizedRoutePath(oldNormPath, existingRow?.locale || siteDefaultLocale, siteDefaultLocale)
        : null;

    const rawAliasesSource = sanitizedMetadata?.aliases !== undefined ? sanitizedMetadata.aliases : existingMeta?.aliases;
    const aliasPaths = normalizeAliasesList(rawAliasesSource, localizedPath);
    if (sanitizedMetadata) {
        if (aliasPaths.length > 0) sanitizedMetadata.aliases = aliasPaths;
        else delete sanitizedMetadata.aliases;
    }
    const routeCheck = inspectSpecialRoute(normSlug, null, finalLocale);
    if (routeCheck.level === 'forbidden') {
        throw new Error(routeCheck.message);
    }
    await assertSiteRouteUnique(db, siteId, normPath, articleId, finalLocale, siteDefaultLocale);
    if (aliasPaths.length > 0) {
        await assertAliasRoutesAvailable(db, siteId, aliasPaths, articleId);
    }

    const metaStr = sanitizedMetadata ? JSON.stringify(sanitizedMetadata) : null;
    const { statements: routeSyncStmts } = buildEntitySiteRouteSyncStatementsInDb(db, {
        siteId,
        entityId: articleId,
        entityType: 'article',
        localizedPath,
        barePath: normPath,
        locale: finalLocale,
        translationGroupId: finalTransGroup,
        title: finalTitle,
        visibility: finalVisibility,
        status: finalStatus,
        publishedAt: finalPublishedAt,
        meta: sanitizedMetadata || {},
        normalizedAliases: aliasPaths,
        purgeOtherRoutes: true,
        changefreq: 'weekly',
        priority: 0.8,
        dirtyMode: 'home_sitemap',
        touchSiteUpdatedAt: false,
        nowIso
    });
    const commitStmts: D1PreparedStatement[] = [
        ...buildPurgeTrashedBySlugStatements(db, 'articles', 'article', siteId, normSlug, finalLocale),
        buildAppendEntityVersionContentStatement(db, {
            siteId,
            versionId,
            entityType: 'article',
            entityId: articleId,
            chunkText,
            title: params.title ?? null,
            summary: params.summary ?? null,
            metadataSnapshot: metaStr
        }),
        db.prepare(
            `UPDATE articles SET title = ?, slug = ?, summary = COALESCE(?, summary), cover_image_url = ?, status = ?, visibility = ?, locale = ?, translation_group_id = ?, progress = COALESCE(?, progress), metadata = COALESCE(?, metadata), current_version_id = ?, published_at = ?, updated_at = ? WHERE id = ? AND site_id = ?`
        ).bind(
            finalTitle,
            normSlug,
            params.summary ?? null,
            resolvedCoverImageUrl,
            finalStatus,
            finalVisibility,
            finalLocale,
            finalTransGroup,
            params.progress ?? null,
            metaStr,
            versionId,
            finalPublishedAt,
            nowIso,
            articleId,
            siteId
        ),
        ...routeSyncStmts
    ];
    await db.batch(commitStmts);
    invalidateSiteMemoryCache(siteId);
    await markRoutesDirtyByDependency(db, siteId, ['article:*'], []);

    return {
        id: articleId,
        versionId,
        chunkMode,
        siteId,
        slug: normSlug,
        locale: finalLocale,
        status: finalStatus,
        visibility: finalVisibility,
        publishedAt: finalPublishedAt,
        metadata: sanitizedMetadata || existingMeta,
        localizedPath,
        oldLocalizedPath,
        translationGroupId: finalTransGroup,
        oldTranslationGroupId
    };
}

export async function findNewArticleEditorDependencies(
    db: D1Database,
    siteId: string
): Promise<{
    siteNodes: Array<{ id: string; title: string; slug: string; locale?: string; translation_group_id?: string | null; status?: string; visibility?: string; type: string }>;
    existingRoutes: ArticleExistingRouteSummary[];
    templatePages: Array<{ id: string; title: string; slug: string; metadata?: any }>;
    schemas: Array<{ id: string; title: string; slug: string; summary?: string; metadata?: any }>;
    translationGroups: Array<{ id: string; name: string }>;
    existingCategories: string[];
    existingProgress: string[];
    themeMeta: Record<string, any>;
}> {
    const deps = await findContentEditorDependencies(db, siteId, '', '', '');
    return {
        siteNodes: deps.siteNodes,
        existingRoutes: deps.existingRoutes,
        templatePages: deps.templatePages,
        schemas: deps.schemas,
        translationGroups: deps.translationGroups,
        existingCategories: deps.existingCategories,
        existingProgress: deps.existingProgress,
        themeMeta: deps.themeMeta
    };
}
