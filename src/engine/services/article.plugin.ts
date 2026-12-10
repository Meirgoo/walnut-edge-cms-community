import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext, ArticleMaturity, ArticleStatus } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import {
    normalizeRoutePath,
    removeEntityFromSiteRoutes,
    markTranslationGroupPeersDirty,
    rebuildSiteSitemapRoute,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    buildUpsertSiteRouteStatement,
    buildDeleteOtherSiteRoutesStatement,
    buildDeleteEntitySiteRoutesStatement,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    purgeEdgeAndZoneCache,
    buildSiteFeedAndSystemPaths,
    invalidateSiteMemoryCache,
    findNodeSiteAndSlug,
    findNodeById,
    findEntityVersionById,
    findLatestArticleVersion,
    findActiveTemplateDependents,
    findInboundRelationSourcePaths,
    isRestrictedAccess,
    normalizeContentVisibility,
    findMaxEntityVersionNumber,
    buildSoftDeleteNodeStatements,
    buildPurgeTrashedBySlugStatements,
    findArticleForVcs,
    buildUpdateArticleMetadataOnlyStatement,
    buildInsertArticleVersionStatement,
    buildUpdateArticleWithVersionStatement,
    buildInsertArticleStatement,
    invalidateQueryCache
} from '../core/dal';
import {
    requireScopedSiteAdmin,
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizeEntitySlug,
    normalizePublishedAtInput,
    resolveNormalizedPublishState,
    isExplicitPublishedAtNull,
    assertExpectedVersionMatch,
    resolveNodeLocalizedRoutePath,
    normalizeAliasesList,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    resolveAndValidateEntityTranslationGroup,
    resolveTemplateRefFromJsonContract,
    pruneEmptyOptionalMetaFields,
    denyCrossSite,
    assertPresent,
    SaveEntityPayload,
    SaveEntityResult,
    SaveNodePayload,
    SaveNodeResult
} from './common.helper';
import { parseJson } from '../core/utils';
import { registerArticleVcsAndChunkServices } from './article-vcs-chunks';
import { registerArticleBatchAndTrashServices } from './article-batch-trash';

export async function persistArticleWithVcs(
    ctx: HookContext<SaveEntityPayload, SaveEntityResult>
): Promise<SaveEntityResult> {
    const { dal, data, user } = ctx;
    const siteId = await requireScopedSiteAdmin(ctx, data.siteId);

    const authorId = user?.id || 'admin';
    const isEdit = !!(data.isEdit && data.id);
    const articleId = data.id || nanoId('art');
    const siteRow = await dal.findSiteById(siteId);
    const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
    const locale = assertLocaleSupportedForSite(siteRow, data.locale);
    const timeZone = String(data.timezone || '').trim() || getUserTimezone(user, siteRow);
    const nowIso = new Date().toISOString();
    const maturity: ArticleMaturity = data.maturity || 'none';
    const explicitStatus = typeof data.status === 'string' && data.status.trim() ? (data.status.trim() as ArticleStatus) : undefined;
    const visibility = normalizeContentVisibility(data.visibility, data.metadata?.access_permission);
    const summary = data.summary || '';
    const contentRaw = data.contentRaw || '';
    const commitMessage = (data.commitMessage || '').trim();
    const rawMetaObj: Record<string, any> = { ...(data.metadata || {}) };
    if ((data as any).folder !== undefined && rawMetaObj.folder === undefined) {
        rawMetaObj.folder = (data as any).folder;
    }
    if (visibility === 'password' && !String(rawMetaObj.access_password || '').trim()) {
        rawMetaObj.access_password = String(Math.floor(100000 + Math.random() * 900000));
    }
    let status: ArticleStatus = explicitStatus || 'draft';

    let title = (data.title || '').trim() || 'Untitled Article';
    const slug = normalizeEntitySlug(data.slug, 'article');
    const routePath = normalizeRoutePath(slug);

    const localizedPath = await assertSiteRouteUnique(dal.db, siteId, routePath, isEdit ? articleId : null, locale, siteDefaultLocale);
    const normalizedAliases = normalizeAliasesList(rawMetaObj.aliases, localizedPath);
    if (normalizedAliases.length > 0) {
        rawMetaObj.aliases = normalizedAliases;
        await assertAliasRoutesAvailable(dal.db, siteId, normalizedAliases, isEdit ? articleId : null);
    } else {
        delete rawMetaObj.aliases;
    }
    pruneEmptyOptionalMetaFields(rawMetaObj);
    let finalMetadataStr = JSON.stringify(rawMetaObj);

    const articleMeta = rawMetaObj;

    const buildArticleRouteStmts = (targetTgId: string | null, effectiveStatus: ArticleStatus, effectivePublishedAt?: string | null): D1PreparedStatement[] => {
        const isFutureScheduled = Boolean(effectivePublishedAt && String(effectivePublishedAt).replace(' ', 'T') > nowIso);
        const isWebRoutable = effectiveStatus === 'published' && visibility !== 'api_only' && !isFutureScheduled;
        const keepPaths = isWebRoutable ? [localizedPath, ...normalizedAliases] : [localizedPath];
        const stmts: D1PreparedStatement[] = [
            buildDeleteOtherSiteRoutesStatement(dal.db, siteId, articleId, keepPaths)
        ];
        if (isWebRoutable) {
            stmts.push(
                buildUpsertSiteRouteStatement(dal.db, {
                    siteId,
                    path: localizedPath,
                    entityType: 'article',
                    entityId: articleId,
                    locale,
                    translationGroupId: targetTgId,
                    title,
                    renderedHtml: null,
                    statusCode: 200,
                    visibility,
                    isDirty: 1,
                    changefreq: 'weekly',
                    priority: 0.8
                })
            );
            for (const aliasPath of normalizedAliases) {
                stmts.push(
                    buildUpsertSiteRouteStatement(dal.db, {
                        siteId,
                        path: aliasPath,
                        entityType: 'redirect',
                        entityId: articleId,
                        locale,
                        translationGroupId: targetTgId,
                        title,
                        renderedHtml: null,
                        statusCode: 301,
                        visibility,
                        redirectTarget: localizedPath,
                        isDirty: 0
                    })
                );
            }
        } else {
            stmts.push(
                buildDeleteEntitySiteRoutesStatement(dal.db, siteId, articleId)
            );
        }
        stmts.push(
            buildMarkHomeAndSitemapRoutesDirtyStatement(dal.db, siteId, nowIso),
            buildTouchSiteUpdatedAtStatement(dal.db, siteId, nowIso)
        );
        return stmts;
    };

    const makeResult = (
        verId: string,
        verNum: number,
        unchanged: boolean,
        isEditMode: boolean,
        extra?: {
            extraDirtyPaths?: string[];
            extraPurgePaths?: string[];
            oldTranslationGroupId?: string | null;
            translationGroupId?: string | null;
            publishedAt?: string | null;
        }
    ): SaveEntityResult => ({
        id: articleId,
        nodeId: articleId,
        versionId: verId,
        versionNumber: verNum,
        isEdit: isEditMode,
        unchanged,
        siteId,
        slug: localizedPath,
        title,
        type: 'article',
        locale,
        status,
        visibility,
        metadata: rawMetaObj,
        publishedAt: extra?.publishedAt,
        extraDirtyPaths: extra?.extraDirtyPaths,
        extraPurgePaths: extra?.extraPurgePaths,
        oldTranslationGroupId: extra?.oldTranslationGroupId ?? null,
        translationGroupId: extra?.translationGroupId ?? null
    });

    if (isEdit) {
        const existing = await findArticleForVcs(dal.db, articleId);
        if (existing && existing.site_id !== siteId) {
            denyCrossSite();
        }
        if (existing?.deleted_at) {
            throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
        }
        const latestVer = existing
            ? ((existing.current_version_id ? await findEntityVersionById(dal.db, existing.current_version_id, siteId) : null) || await findLatestArticleVersion(dal.db, articleId))
            : null;
        if (existing && !latestVer) {
            throw new Error('ENTITY_VERSION_NOT_FOUND');
        }

        if (existing && latestVer) {
            assertExpectedVersionMatch(existing, data.expectedVersionId ?? data.expected_version_id);
            const clearPub = isExplicitPublishedAtNull(data);
            const explicitPublishedAt = clearPub ? null : normalizePublishedAtInput(data.publishedAt ?? data.published_at, existing.published_at, timeZone);
            const pubState = resolveNormalizedPublishState({
                requestedStatus: explicitStatus || existing.status || 'draft',
                explicitPublishedAt,
                clearPublishedAt: clearPub,
                existingPublishedAt: existing.published_at,
                nowIso
            });
            status = pubState.status;
            const resolvedPublishedAt = pubState.publishedAt;
            const resolvedClearPub = resolvedPublishedAt === null;
            if (status === 'scheduled' && resolvedPublishedAt) {
                rawMetaObj.scheduled_at = resolvedPublishedAt;
            }
            const existingMetaStr = typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata || {});
            const existingMetaObj = parseJson<Record<string, any>>(existingMetaStr, {});
            const hasExplicitTgField = data.translationGroupId !== undefined
                || rawMetaObj.translation_group !== undefined
                || rawMetaObj.translation_group_id !== undefined;
            const rawExplicitTg = data.translationGroupId !== undefined
                ? data.translationGroupId
                : (rawMetaObj.translation_group !== undefined ? rawMetaObj.translation_group : rawMetaObj.translation_group_id);
            delete rawMetaObj.translation_group;
            delete rawMetaObj.translation_group_id;
            if (data.metadata?.folder === undefined && (data as any).folder === undefined && typeof existingMetaObj.folder === 'string' && existingMetaObj.folder.trim() && existingMetaObj.folder.trim() !== '/') {
                rawMetaObj.folder = existingMetaObj.folder.trim();
            }
            finalMetadataStr = JSON.stringify(rawMetaObj);
            const oldTgId = existing.translation_group_id || existingMetaObj.translation_group_id || null;
            const targetTgId = await resolveAndValidateEntityTranslationGroup(dal, {
                siteId,
                entityType: 'article',
                entityId: articleId,
                isEdit: true,
                rawExplicitTg,
                hasExplicitTgField,
                existingTgId: oldTgId,
                locale
            });
            const isContentUnchanged = (latestVer.content_raw || '') === contentRaw;
            const isTitleUnchanged = existing.title === title;
            const isSlugUnchanged = existing.slug === slug;
            const isLocaleUnchanged = (existing.locale || 'zh-CN') === locale;
            const isSummaryUnchanged = (existing.summary || '') === summary;
            const isMaturityUnchanged = (existing.maturity || 'none') === maturity;
            const isMetaUnchanged = existingMetaStr === finalMetadataStr;
            const isStatusUnchanged = existing.status === status;
            const isVisibilityUnchanged = (existing.visibility || 'public') === visibility;
            const isTgUnchanged = (existing.translation_group_id || null) === targetTgId;
            const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;

            if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isLocaleUnchanged && isSummaryUnchanged && isMaturityUnchanged && isMetaUnchanged && isStatusUnchanged && isVisibilityUnchanged && isTgUnchanged && isPublishedAtUnchanged) {
                return makeResult(latestVer.id, latestVer.version_number, true, true);
            }
            const slugDupPurge = (!isSlugUnchanged || !isLocaleUnchanged)
                ? buildPurgeTrashedBySlugStatements(dal.db, 'articles', 'article', siteId, slug, locale)
                : [];
            const oldAliases = normalizeAliasesList(parseJson<Record<string, any>>(existingMetaStr, {}).aliases);
            const oldLocalizedPath = buildLocalizedRoutePath(normalizeRoutePath(existing.slug), existing.locale || siteDefaultLocale, siteDefaultLocale);
            const changedAliasPaths = Array.from(new Set([...oldAliases, ...normalizedAliases]));
            const changedSelfPath = Array.from(new Set([
                ...((!isSlugUnchanged || !isLocaleUnchanged || !isStatusUnchanged || !isVisibilityUnchanged) && oldLocalizedPath !== localizedPath
                    ? [oldLocalizedPath]
                    : (status !== 'published' || visibility !== 'public' ? [oldLocalizedPath] : [])),
                ...changedAliasPaths
            ]));

            if (isContentUnchanged) {
                await dal.batch([
                    ...slugDupPurge,
                    buildUpdateArticleMetadataOnlyStatement(dal.db, {
                        title,
                        slug,
                        locale,
                        translationGroupId: targetTgId,
                        maturity,
                        status,
                        visibility,
                        summary,
                        metadataStr: finalMetadataStr,
                        publishedAt: resolvedPublishedAt,
                        clearPublishedAt: resolvedClearPub,
                        articleId,
                        siteId
                    }),
                    ...buildArticleRouteStmts(targetTgId, status, pubState.routePublishedAt)
                ]);
                invalidateSiteMemoryCache(siteId);
                if (!isTitleUnchanged || !isSlugUnchanged) {
                    await syncWikiRelationsBatch(dal, siteId, articleId, 'article', contentRaw, locale);
                }
                const inboundDirtyPaths = (!isSlugUnchanged || !isStatusUnchanged || !isVisibilityUnchanged || !isTitleUnchanged)
                    ? await findInboundRelationSourcePaths(dal.db, siteId, articleId, [existing.slug, existing.title, slug, title], siteDefaultLocale)
                    : undefined;
                return makeResult(latestVer.id, latestVer.version_number, false, true, {
                    extraDirtyPaths: inboundDirtyPaths,
                    extraPurgePaths: changedSelfPath,
                    oldTranslationGroupId: oldTgId,
                    translationGroupId: targetTgId,
                    publishedAt: resolvedPublishedAt
                });
            }

            const maxVer = await findMaxEntityVersionNumber(dal.db, 'article', articleId);
            const nextVersionNumber = Math.max(latestVer.version_number, maxVer) + 1;
            const newVersionId = nanoId('ver');

            await dal.batch([
                ...slugDupPurge,
                buildInsertArticleVersionStatement(dal.db, {
                    id: newVersionId,
                    siteId,
                    articleId,
                    versionNumber: nextVersionNumber,
                    title,
                    summary,
                    contentRaw,
                    metadataSnapshot: finalMetadataStr,
                    commitMessage: commitMessage || `Version v${nextVersionNumber}`,
                    authorId,
                    createdAt: nowIso
                }),
                buildUpdateArticleWithVersionStatement(dal.db, {
                    title,
                    slug,
                    locale,
                    translationGroupId: targetTgId,
                    maturity,
                    status,
                    visibility,
                    summary,
                    metadataStr: finalMetadataStr,
                    publishedAt: resolvedPublishedAt,
                    clearPublishedAt: resolvedClearPub,
                    versionId: newVersionId,
                    articleId,
                    siteId
                }),
                ...buildArticleRouteStmts(targetTgId, status, pubState.routePublishedAt)
            ]);
            invalidateSiteMemoryCache(siteId);

            await syncWikiRelationsBatch(dal, siteId, articleId, 'article', contentRaw, locale);
            const inboundDirtyPaths = (!isSlugUnchanged || !isStatusUnchanged || !isVisibilityUnchanged || !isTitleUnchanged)
                ? await findInboundRelationSourcePaths(dal.db, siteId, articleId, [existing.slug, existing.title, slug, title], siteDefaultLocale)
                : undefined;

            return makeResult(newVersionId, nextVersionNumber, false, true, {
                extraDirtyPaths: inboundDirtyPaths,
                extraPurgePaths: changedSelfPath,
                oldTranslationGroupId: oldTgId,
                translationGroupId: targetTgId,
                publishedAt: resolvedPublishedAt
            });
        }
    }

    const newVersionId = nanoId('ver');
    const clearPubNew = isExplicitPublishedAtNull(data);
    const explicitPublishedAt = clearPubNew ? null : normalizePublishedAtInput(data.publishedAt ?? data.published_at, undefined, timeZone);
    const pubStateNew = resolveNormalizedPublishState({
        requestedStatus: explicitStatus || 'draft',
        explicitPublishedAt,
        clearPublishedAt: clearPubNew,
        existingPublishedAt: null,
        nowIso
    });
    status = pubStateNew.status;
    const publishedAt = pubStateNew.publishedAt;
    if (status === 'scheduled' && publishedAt) {
        rawMetaObj.scheduled_at = publishedAt;
    }
    const hasExplicitTgField = data.translationGroupId !== undefined
        || rawMetaObj.translation_group !== undefined
        || rawMetaObj.translation_group_id !== undefined;
    const rawExplicitTg = data.translationGroupId !== undefined
        ? data.translationGroupId
        : (rawMetaObj.translation_group !== undefined ? rawMetaObj.translation_group : rawMetaObj.translation_group_id);
    delete rawMetaObj.translation_group;
    delete rawMetaObj.translation_group_id;
    finalMetadataStr = JSON.stringify(rawMetaObj);
    const initialTgId = await resolveAndValidateEntityTranslationGroup(dal, {
        siteId,
        entityType: 'article',
        entityId: null,
        isEdit: false,
        rawExplicitTg,
        hasExplicitTgField,
        locale
    });

    await dal.batch([
        ...buildPurgeTrashedBySlugStatements(dal.db, 'articles', 'article', siteId, slug, locale),
        buildInsertArticleStatement(dal.db, {
            id: articleId,
            siteId,
            slug,
            locale,
            translationGroupId: initialTgId,
            maturity,
            status,
            visibility,
            title,
            summary,
            metadataStr: finalMetadataStr,
            currentVersionId: newVersionId,
            curatorId: authorId,
            publishedAt,
            createdAt: nowIso,
            updatedAt: nowIso
        }),
        buildInsertArticleVersionStatement(dal.db, {
            id: newVersionId,
            siteId,
            articleId,
            versionNumber: 1,
            title,
            summary,
            contentRaw,
            metadataSnapshot: finalMetadataStr,
            commitMessage: commitMessage || 'Initial release',
            authorId,
            createdAt: nowIso
        }),
        ...buildArticleRouteStmts(initialTgId, status, pubStateNew.routePublishedAt)
    ]);
    invalidateSiteMemoryCache(siteId);

    await syncWikiRelationsBatch(dal, siteId, articleId, 'article', contentRaw, locale);
    const inboundDirtyPaths = await findInboundRelationSourcePaths(dal.db, siteId, articleId, [slug, title], siteDefaultLocale);

    return makeResult(newVersionId, 1, false, false, {
        extraDirtyPaths: inboundDirtyPaths,
        translationGroupId: initialTgId,
        publishedAt
    });
}

export interface CreateArticleFromJsonPayload {
    siteId?: string;
    payload: Record<string, any>;
    grantedDomains?: string[] | Record<string, boolean>;
}

export interface CreateArticleFromJsonResult extends SaveEntityResult {
    success: boolean;
    articleId: string;
    editUrl: string;
}

function normalizeArticleGrantDomains(raw?: string[] | Record<string, boolean>): { meta: boolean; seo: boolean; content: boolean } {
    if (!raw) return { meta: true, seo: true, content: true };
    if (Array.isArray(raw)) {
        const set = new Set(raw.map(v => String(v || '').trim().toLowerCase()));
        return {
            meta: set.has('meta'),
            seo: set.has('seo'),
            content: set.has('content')
        };
    }
    return {
        meta: Boolean(raw.meta),
        seo: Boolean(raw.seo),
        content: Boolean(raw.content)
    };
}

export const articlePlugin: WalnutPlugin = {
    name: 'article',
    setup(engine) {
        for (const action of ['ARTICLE_SAVE', 'NODE_SAVE'] as const) {
            engine.registerService<SaveNodePayload, SaveNodeResult>(action, async (ctx) => {
                return await persistArticleWithVcs(ctx);
            });

            engine.tapAfter<SaveNodePayload, SaveNodeResult>(action, async (ctx) => {
                await syncSavedEntityCacheAfterHook(ctx);
            });
        }

        engine.registerService<CreateArticleFromJsonPayload, CreateArticleFromJsonResult>(
            'ARTICLE_CREATE_FROM_JSON',
            async (ctx) => {
                const { dal, data, user } = ctx;
                const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
                await assertSiteAdmin(dal, siteId, user);

                const siteRow = await dal.findSiteById(siteId);
                const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
                const grants = normalizeArticleGrantDomains(data.grantedDomains);
                const raw = (data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)) ? data.payload : {};
                const rawMeta = (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) ? raw.meta : {};
                const rawSeo = (raw.seo && typeof raw.seo === 'object' && !Array.isArray(raw.seo)) ? raw.seo : {};
                const rawLegacyMeta = (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)) ? raw.metadata : {};

                const title = grants.meta
                    ? (String(rawMeta.title ?? raw.title ?? '').trim() || 'Untitled Article')
                    : 'Untitled Article';
                const rawSlug = grants.meta
                    ? String(rawMeta.slug ?? raw.slug ?? '').trim()
                    : '';
                const slug = rawSlug || ('article-' + Date.now().toString(36));
                const rawInputLocale = grants.meta
                    ? String(rawMeta.locale ?? raw.locale ?? '').trim()
                    : '';
                const locale = assertLocaleSupportedForSite(siteRow, rawInputLocale);
                const folder = grants.meta
                    ? String(rawMeta.folder ?? rawLegacyMeta.folder ?? '').trim()
                    : '';
                const category = grants.meta
                    ? String(rawMeta.category ?? rawLegacyMeta.category ?? '').trim()
                    : '';
                const authorName = grants.meta
                    ? String(rawMeta.author ?? rawLegacyMeta.author ?? '').trim()
                    : '';
                const progress = grants.meta
                    ? String(rawMeta.progress ?? rawMeta.maturity ?? raw.progress ?? raw.maturity ?? '').trim()
                    : '';
                const publishedAtRaw = grants.meta
                    ? (rawMeta.published_at ?? raw.published_at ?? rawLegacyMeta.published_at)
                    : undefined;

                const rawTagSource = grants.meta
                    ? (rawMeta.tags ?? raw.tags ?? rawLegacyMeta.tags)
                    : undefined;
                const tags = Array.isArray(rawTagSource)
                    ? Array.from(new Set(rawTagSource.map(v => String(v || '').trim()).filter(Boolean)))
                    : (typeof rawTagSource === 'string'
                        ? Array.from(new Set(rawTagSource.split(',').map(v => v.trim()).filter(Boolean)))
                        : []);

                let resolvedTemplatePageId = '';
                let resolvedTemplateSlug = '';
                let resolvedTranslationGroup = '';

                if (grants.meta) {
                    const rawTgRef = rawMeta.translation_group ?? rawMeta.translationGroup ?? rawMeta.translation_group_id ?? raw.translation_group ?? rawLegacyMeta.translation_group ?? rawLegacyMeta.translation_group_id;
                    if (rawTgRef !== undefined && String(rawTgRef).trim() !== '') {
                        resolvedTranslationGroup = String(rawTgRef).trim();
                    }
                    const tplRef = await resolveTemplateRefFromJsonContract(dal.db, siteId, locale, rawMeta, raw, rawLegacyMeta);
                    resolvedTemplatePageId = tplRef.id;
                    resolvedTemplateSlug = tplRef.slug;
                }

                const summary = grants.seo
                    ? String(rawSeo.description ?? rawSeo.summary ?? raw.summary ?? rawLegacyMeta.seo_description ?? '').trim()
                    : '';
                const seoTitle = grants.seo
                    ? String(rawSeo.title ?? rawSeo.seo_title ?? rawLegacyMeta.seo_title ?? '').trim()
                    : '';
                const rawKwSource = grants.seo
                    ? (rawSeo.keywords ?? rawLegacyMeta.keywords)
                    : undefined;
                const seoKeywords = Array.isArray(rawKwSource)
                    ? Array.from(new Set(rawKwSource.map(v => String(v || '').trim()).filter(Boolean)))
                    : (typeof rawKwSource === 'string'
                        ? Array.from(new Set(rawKwSource.split(',').map(v => v.trim()).filter(Boolean)))
                        : []);
                const ogImage = grants.seo
                    ? String(rawSeo.og_image ?? rawSeo.ogImage ?? rawLegacyMeta.og_image ?? '').trim()
                    : '';
                const coverImageUrl = grants.meta
                    ? String(rawMeta.cover_image_url ?? raw.cover_image_url ?? rawLegacyMeta.cover_image_url ?? '').trim()
                    : '';
                const canonicalUrl = grants.seo
                    ? String(rawSeo.canonical_url ?? rawSeo.canonical ?? rawLegacyMeta.canonical_url ?? '').trim()
                    : '';
                const aliases = grants.seo
                    ? (Array.isArray(rawSeo.aliases) ? rawSeo.aliases : (Array.isArray(rawLegacyMeta.aliases) ? rawLegacyMeta.aliases : undefined))
                    : undefined;

                const contentRaw = grants.content
                    ? String(raw.content_markdown ?? raw.content_raw ?? raw.content ?? raw.markdown ?? '')
                    : '';

                const mergedKeywords = Array.from(new Set([...tags, ...seoKeywords]));

                // Hard-lock security-sensitive fields so AI JSON payloads cannot publish or bypass site/visibility/robots guardrails.
                const metadata: Record<string, any> = {
                    ...(folder ? { folder } : {}),
                    ...(category ? { category } : {}),
                    ...(authorName ? { author: authorName } : {}),
                    ...(tags.length > 0 ? { tags } : {}),
                    ...(mergedKeywords.length > 0 ? { keywords: mergedKeywords } : {}),
                    ...(coverImageUrl ? { cover_image_url: coverImageUrl } : {}),
                    ...(resolvedTemplatePageId ? { template_page_id: resolvedTemplatePageId, template_id: resolvedTemplatePageId } : {}),
                    ...(resolvedTemplateSlug ? { template_slug: resolvedTemplateSlug } : {}),
                    ...(seoTitle ? { seo_title: seoTitle } : {}),
                    ...(summary ? { seo_description: summary } : {}),
                    ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
                    ...(ogImage ? { og_image: ogImage } : {}),
                    ...(aliases ? { aliases } : {})
                };

                const saveCtx: HookContext<SaveEntityPayload, SaveEntityResult> = {
                    ...ctx,
                    action: 'ARTICLE_SAVE',
                    siteId,
                    data: {
                        type: 'article',
                        siteId,
                        isEdit: false,
                        title,
                        slug,
                        summary,
                        locale,
                        maturity: (progress || 'none') as ArticleMaturity,
                        status: 'draft',
                        visibility: 'public',
                        publishedAt: publishedAtRaw,
                        ...(resolvedTranslationGroup ? { translationGroupId: resolvedTranslationGroup } : {}),
                        contentRaw,
                        metadata,
                        commitMessage: 'Created article from AI JSON contract'
                    }
                };

                const res = await persistArticleWithVcs(saveCtx);
                return {
                    ...res,
                    success: true,
                    articleId: res.id,
                    editUrl: `/admin/articles/edit/${res.id}`
                };
            }
        );

        engine.tapAfter<CreateArticleFromJsonPayload, CreateArticleFromJsonResult>('ARTICLE_CREATE_FROM_JSON', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx as any);
        });

        for (const action of ['CONTENT_DELETE', 'NODE_DELETE'] as const) {
            engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; slug?: string; type?: string; localizedPath?: string; translationGroupId?: string | null; isTemplate?: boolean }>(
                action,
                async (ctx) => {
                    const nodeId = ctx.data.id;
                    const scopeSiteId = await requireScopedSiteAdmin(ctx);
                    const isSuper = ctx.user?.global_role === 'superadmin';
                    const node = assertPresent(await findNodeSiteAndSlug(ctx.dal.db, nodeId, isSuper ? undefined : scopeSiteId));
                    const entityType = node.type || 'article';
                    const existingNode = await findNodeById(ctx.dal.db, nodeId, entityType, node.site_id);
                    const nodeMeta = parseJson<Record<string, any>>(existingNode?.metadata, {});
                    const isTemplate = entityType === 'page' && nodeMeta.page_type === 'template';
                    if (isTemplate) {
                        const deps = await findActiveTemplateDependents(ctx.dal.db, node.site_id, nodeId, node.slug);
                        if (deps.isDefaultTemplate || deps.referencingPageCount > 0) {
                            throw new Error('TEMPLATE_IN_USE_CANNOT_DELETE');
                        }
                    }
                    const localizedPath = await resolveNodeLocalizedRoutePath(ctx.dal, node.site_id, entityType, node.slug, existingNode?.locale);
                    const translationGroupId = existingNode?.translation_group_id || nodeMeta.translation_group_id || null;
                    await ctx.dal.batch([
                        ...buildSoftDeleteNodeStatements(ctx.dal.db, nodeId, entityType, node.site_id),
                        ...(entityType === 'article' || entityType === 'page'
                            ? [buildDeleteEntitySiteRoutesStatement(ctx.dal.db, node.site_id, nodeId)]
                            : [])
                    ]);

                    return {
                        success: true,
                        siteId: node.site_id,
                        slug: node.slug,
                        type: entityType,
                        localizedPath,
                        translationGroupId,
                        isTemplate
                    };
                }
            );

            engine.tapAfter<{ id: string }, { success: boolean; siteId?: string; slug?: string; type?: string; localizedPath?: string; translationGroupId?: string | null; isTemplate?: boolean }>(
                action,
                async (ctx) => {
                    if (ctx.result?.siteId) {
                        const sId = ctx.result.siteId;
                        const site = await ctx.dal.findSiteById(sId);
                        const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, ctx.data.id, ctx.result.translationGroupId);
                        const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, sId, ctx.data.id, ctx.result.slug ? [ctx.result.slug] : [], site?.default_locale || 'zh-CN');
                        await removeEntityFromSiteRoutes(ctx.dal.db, sId, ctx.data.id);
                        const depKey = ctx.result.type === 'micro' ? 'micro:*' : 'article:*';
                        const sysPaths = buildSiteFeedAndSystemPaths(site);
                        await markRoutesDirtyByDependency(ctx.dal.db, sId, [depKey], sysPaths);
                        if (inboundPaths.length > 0) {
                            await markSiteRoutesDirty(ctx.dal.db, sId, inboundPaths);
                        }
                        if (ctx.result.isTemplate) {
                            await buildMarkAllNonRedirectSiteRoutesDirtyStatement(ctx.dal.db, sId).run();
                        }
                        const normSlugPath = ctx.result.localizedPath || (ctx.result.slug !== undefined ? normalizeRoutePath(ctx.result.slug) : '/');
                        await purgeEdgeAndZoneCache(ctx.dal.db, sId, [normSlugPath, ...peerPaths, ...inboundPaths, ...sysPaths], { purgeEverything: Boolean(ctx.result.isTemplate) });
                        if (site) {
                            await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                        }
                    }
                }
            );
        }

        registerArticleBatchAndTrashServices(engine);
        registerArticleVcsAndChunkServices(engine);
    }
};
