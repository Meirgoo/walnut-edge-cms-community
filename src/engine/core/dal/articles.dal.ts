import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    Node,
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
import { findContentEditorDependencies, filterArticleCapableTemplatePages } from './dashboard.dal';
import {
    buildUpsertSiteRouteStatement,
    buildDeleteEntitySiteRoutesStatement,
    buildDeleteOtherSiteRoutesStatement,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    inspectSpecialRoute,
    markRoutesDirtyByDependency,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    normalizeRoutePath
} from './cache-index.dal';
import { invalidateSiteMemoryCache, findSiteById } from './sites.dal';
import { findPublishedTheme } from './themes.dal';
import { buildRecentImagesQuery, mapRecentMediaRows, buildExistingPageRoutesSummary } from './pages.dal';
import { extractCustomTranslationGroupNames } from './relations.dal';
import { buildLocalizedRoutePath, normalizeLocaleCode, parseDateTimeLocalInZoneToUtcIso } from '../i18n';
import { normalizeContentSlug } from '../../../shared/content-rules';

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
    insEntity(db, 'articles', 'locale, translation_group_id, maturity, ', [p.locale, resolveEntityTranslationGroup(p), p.maturity], p);

// Single db.batch() avoids sequential D1 round-trips.
export async function findArticlesListBundle(
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
): Promise<{
    articles: Array<Node & { translation_group_name?: string | null }>;
    trashCount: number;
    totalCount: number;
    totalRows: number;
    sites: any[];
    templatePages: Array<{ id: string; title: string; slug: string; locale?: string; status?: string }>;
    mdComponents: string[];
    siteTaxonomy: { folders: string[]; tags: string[]; categories: string[] };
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
            SELECT p.id, p.slug, p.title, p.locale, p.status, p.metadata, pv.content_raw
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
                WHERE site_id = ? AND deleted_at IS NULL AND status = 'published' AND visibility = 'public'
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
    const customGroupNames = extractCustomTranslationGroupNames(activeSite?.settings);
    const articles = (artRes.results || []).map((r: any) => mapContentEntityRow(r, 'article')) as Array<Node & { translation_group_name?: string | null }>;
    const groupNameMap = new Map<string, string>(Object.entries(customGroupNames));
    const folderSet = new Set<string>();
    const tagSet = new Set<string>();
    const catSet = new Set<string>();
    for (const a of articles) {
        const gid = a.translation_group_id || a.metadata?.translation_group_id;
        if (gid && !customGroupNames[gid] && (!groupNameMap.has(gid) || a.locale === defaultLocale)) {
            groupNameMap.set(gid, a.title || gid);
        }
        const meta = (a.metadata && typeof a.metadata === 'object') ? a.metadata : {};
        if (typeof meta.folder === 'string' && meta.folder.trim() && folderSet.size < 30) folderSet.add(meta.folder.trim());
        if (typeof meta.category === 'string' && meta.category.trim() && catSet.size < 30) catSet.add(meta.category.trim());
        const tagsList = Array.isArray(meta.tags) ? meta.tags : (typeof meta.tags === 'string' ? meta.tags.split(',') : []);
        for (const tVal of tagsList) {
            if (tagSet.size >= 30) break;
            const cleanTag = String(tVal || '').trim();
            if (cleanTag) tagSet.add(cleanTag);
        }
    }
    for (const a of articles) {
        const gid = a.translation_group_id || a.metadata?.translation_group_id;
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
    const mdComponents = Object.keys(themeMeta.md_components && typeof themeMeta.md_components === 'object' ? themeMeta.md_components : {});
    const recentMedia = mapRecentMediaRows(mediaRes?.results || []);
    const articleRouteSource = routeArtRows
        ? routeArtRows.map((a: any) => ({ ...a, metadata: parseJson<Record<string, any>>(a.metadata, {}) }))
        : articles.filter(a => a.status === 'published' && a.visibility === 'public').slice(0, 60);
    const articleRoutes = articleRouteSource
        .slice(0, 60)
        .map(a => {
            const tg = String(a.translation_group_id || a.metadata?.translation_group_id || '').trim();
            return {
                slug: a.slug,
                path: buildLocalizedRoutePath(normalizeRoutePath(a.slug), a.locale || defaultLocale, defaultLocale),
                title: a.title || a.slug,
                locale: a.locale || defaultLocale,
                type: 'article',
                ...(tg ? { translation_group: tg } : {})
            };
        });
    const pageRoutes = buildExistingPageRoutesSummary(rawPages, defaultLocale).slice(0, 40).map(r => ({ ...r, type: 'page' }));
    const existingRoutes = [...articleRoutes, ...pageRoutes];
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
        siteTaxonomy: {
            folders: Array.from(folderSet),
            tags: Array.from(tagSet),
            categories: Array.from(catSet)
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
        metadata?: Record<string, any>;
        maturity?: string;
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

    if (chunkMode === 'init') {
        const [existingArt, maxVer] = await Promise.all([
            db.prepare(`SELECT id, slug, current_version_id FROM articles WHERE id = ? AND site_id = ? LIMIT 1`).bind(articleId, siteId).first<{ id: string; slug: string; current_version_id?: string | null }>(),
            findMaxEntityVersionNumberByType(db, 'article', articleId)
        ]);
        const expVer = typeof params.expectedVersionId === 'string' ? params.expectedVersionId.trim() : '';
        if (expVer && existingArt?.current_version_id && existingArt.current_version_id !== expVer) {
            throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
        }
        const nextVerNum = maxVer + 1;
        const targetSlug = cleanSlug(params.slug) || existingArt?.slug || articleId;

        const site = await findSiteById(db, siteId).catch(() => null);
        const siteDefaultLocale = site?.default_locale || 'zh-CN';
        const initLocale = params.locale || siteDefaultLocale;

        if (!existingArt) {
            const routeCheck = inspectSpecialRoute(targetSlug, null, initLocale);
            if (routeCheck.level === 'forbidden') {
                throw new Error(routeCheck.message);
            }
            await assertSiteRouteUnique(db, siteId, `/${targetSlug}`, null, initLocale, siteDefaultLocale);
        }

        const metaStr = params.metadata ? JSON.stringify(params.metadata) : '{}';
        const initVisibility = normalizeContentVisibility(params.visibility, params.metadata?.access_permission);
        const stmts: D1PreparedStatement[] = [];
        if (!existingArt) {
            stmts.push(...buildPurgeTrashedBySlugStatements(db, 'articles', 'article', siteId, targetSlug, initLocale));
            stmts.push(
                db.prepare(`
                    INSERT INTO articles (id, site_id, slug, locale, translation_group_id, maturity, visibility, title, summary, metadata, status, published_at, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
                `).bind(
                    articleId,
                    siteId,
                    targetSlug,
                    initLocale,
                    params.translationGroupId ?? null,
                    params.maturity || 'none',
                    initVisibility,
                    params.title || 'Untitled Article',
                    params.summary || '',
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
                title: params.title || 'Untitled Article',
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
        `SELECT slug, status, locale, title, translation_group_id, visibility, metadata, published_at, current_version_id FROM articles WHERE id = ? AND site_id = ? LIMIT 1`
    ).bind(articleId, siteId).first<{ slug: string; status: string; locale: string; title: string; translation_group_id: string | null; visibility: string | null; metadata: string | null; published_at: string | null; current_version_id?: string | null }>();
    const expVer = typeof params.expectedVersionId === 'string' ? params.expectedVersionId.trim() : '';
    if (expVer && existingRow?.current_version_id && existingRow.current_version_id !== expVer) {
        throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
    }

    const site = await findSiteById(db, siteId).catch(() => null);
    const siteDefaultLocale = site?.default_locale || 'zh-CN';
    const normSlug = cleanSlug(params.slug) || existingRow?.slug || articleId;
    const normPath = normSlug === '' || normSlug === 'index' ? '/' : `/${normSlug}`;
    const requestedStatus = params.status || existingRow?.status || 'draft';
    const finalLocale = params.locale || existingRow?.locale || siteDefaultLocale;
    const localizedPath = buildLocalizedRoutePath(normPath, finalLocale, siteDefaultLocale);
    const finalTitle = params.title || existingRow?.title || 'Untitled Article';
    const oldTranslationGroupId = existingRow?.translation_group_id ?? null;
    const finalTransGroup = params.translationGroupId !== undefined ? params.translationGroupId : oldTranslationGroupId;
    const existingMeta = parseJson<Record<string, any>>(existingRow?.metadata, {});
    const finalVisibility = normalizeContentVisibility(
        params.visibility ?? existingRow?.visibility,
        params.metadata?.access_permission ?? existingMeta.access_permission
    );
    const clearPub = params.publishedAt === null || params.publishedAt === '';
    const explicitPublishedAt = params.publishedAt && String(params.publishedAt).trim()
        ? (parseDateTimeLocalInZoneToUtcIso(params.publishedAt, params.timezone || '+08:00') || null)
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
    const isFutureScheduled = Boolean(finalPublishedAt && finalPublishedAt.replace(' ', 'T') > nowIso);
    const isLiveRoute = finalStatus === 'published' && finalVisibility !== 'api_only' && !isFutureScheduled;
    const oldNormPath = existingRow?.slug
        ? (existingRow.slug === '' || existingRow.slug === 'index' ? '/' : `/${existingRow.slug}`)
        : null;
    const oldLocalizedPath = oldNormPath
        ? buildLocalizedRoutePath(oldNormPath, existingRow?.locale || siteDefaultLocale, siteDefaultLocale)
        : null;

    const rawAliases = Array.isArray(params.metadata?.aliases)
        ? params.metadata.aliases
        : (Array.isArray(existingMeta?.aliases) ? existingMeta.aliases : []);
    const aliasPaths = Array.from(new Set(
        rawAliases
            .map((a: unknown) => typeof a === 'string' ? normalizeRoutePath(a.trim()) : '')
            .filter((p: string) => Boolean(p && p !== '/' && p !== localizedPath && !inspectSpecialRoute(p).level.includes('forbidden')))
    ));
    if (finalStatus === 'published' && finalVisibility !== 'api_only') {
        const routeCheck = inspectSpecialRoute(normSlug, null, finalLocale);
        if (routeCheck.level === 'forbidden') {
            throw new Error(routeCheck.message);
        }
        await assertSiteRouteUnique(db, siteId, normPath, articleId, finalLocale, siteDefaultLocale);
        if (aliasPaths.length > 0) {
            await assertAliasRoutesAvailable(db, siteId, aliasPaths, articleId);
        }
    }

    const metaStr = params.metadata ? JSON.stringify(params.metadata) : null;
    const keepPaths = isLiveRoute ? [localizedPath, ...aliasPaths] : [localizedPath];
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
            `UPDATE articles SET title = ?, slug = ?, summary = COALESCE(?, summary), status = ?, visibility = ?, locale = ?, translation_group_id = ?, maturity = COALESCE(?, maturity), metadata = COALESCE(?, metadata), current_version_id = ?, published_at = ?, updated_at = ? WHERE id = ? AND site_id = ?`
        ).bind(
            finalTitle,
            normSlug,
            params.summary ?? null,
            finalStatus,
            finalVisibility,
            finalLocale,
            finalTransGroup,
            params.maturity ?? null,
            metaStr,
            versionId,
            finalPublishedAt,
            nowIso,
            articleId,
            siteId
        ),
        buildDeleteOtherSiteRoutesStatement(db, siteId, articleId, keepPaths),
        ...(isLiveRoute
            ? [
                buildUpsertSiteRouteStatement(db, {
                    siteId,
                    path: localizedPath,
                    entityType: 'article',
                    entityId: articleId,
                    locale: finalLocale,
                    translationGroupId: finalTransGroup,
                    title: finalTitle,
                    renderedHtml: null,
                    statusCode: 200,
                    visibility: finalVisibility,
                    isDirty: 1
                }),
                ...aliasPaths.map((aliasPath: string) =>
                    buildUpsertSiteRouteStatement(db, {
                        siteId,
                        path: aliasPath,
                        entityType: 'redirect',
                        entityId: articleId,
                        locale: finalLocale,
                        translationGroupId: finalTransGroup,
                        title: finalTitle,
                        renderedHtml: null,
                        statusCode: 301,
                        visibility: finalVisibility,
                        redirectTarget: localizedPath,
                        isDirty: 0
                    })
                )
            ]
            : [buildDeleteEntitySiteRoutesStatement(db, siteId, articleId)]),
        buildMarkHomeAndSitemapRoutesDirtyStatement(db, siteId, nowIso)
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
        metadata: params.metadata || existingMeta,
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
    siteNodes: Array<{ id: string; title: string; slug: string; type: string }>;
    templatePages: Array<{ id: string; title: string; slug: string; metadata?: any }>;
    schemaNodes: Array<{ id: string; title: string; slug: string; summary?: string; metadata?: any }>;
    translationGroups: Array<{ id: string; name: string }>;
    existingFolders: string[];
}> {
    const deps = await findContentEditorDependencies(db, siteId, '', '', '');
    return {
        siteNodes: deps.siteNodes,
        templatePages: deps.templatePages,
        schemaNodes: deps.schemaNodes,
        translationGroups: deps.translationGroups,
        existingFolders: deps.existingFolders
    };
}
