import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext, MicroProgress, ArticleStatus } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone, isFutureUtcTimestamp } from '../core/i18n';
import { normalizeRoutePath } from '../../shared/route-path-utils';
import { inspectSpecialRoute } from '../core/dal/special-route-check';
import {
    removeEntityFromSiteRoutes,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    buildEntitySiteRouteSyncStatementsInDb,
    buildDeleteEntitySiteRoutesStatement
} from '../core/dal/cache-index.dal';
import {
    markTranslationGroupPeersDirty,
    markDescendantRoutesDirty,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    purgeEdgeAndZoneCache,
    buildSiteFeedAndSystemPaths,
    invalidateSiteCache
} from '../core/dal/cache-purge.dal';
import { rebuildSiteSitemapRoute } from '../core/dal/sitemap.dal';
import { notifyIndexNowUrls } from './indexnow.helper';
import { invalidateSiteMemoryCache } from '../core/dal/sites.dal';
import { findNodeSiteAndSlug, findContentEntityById } from '../core/dal/content.dal';
import { findEntityVersionById, buildUpdateEntityVersionSnapshotStatement } from '../core/dal/versions.dal';
import {
    findLatestArticleVersion,
    findArticleForVcs,
    buildUpdateArticleMetadataOnlyStatement,
    buildInsertArticleVersionStatement,
    buildUpdateArticleWithVersionStatement,
    buildInsertArticleStatement
} from '../core/dal/articles.dal';
import { findActiveTemplateDependents } from '../core/dal/pages.dal';
import { findInboundRelationSourcePaths, backfillBrokenWikiRelationTargets } from '../core/dal/relations.dal';
import { normalizeContentVisibility, findMaxEntityVersionNumber, buildPurgeTrashedBySlugStatements } from '../core/dal/content-common';
import { buildSoftDeleteNodeStatements } from '../core/dal/trash.dal';
import { invalidateQueryCache } from '../core/dal/runtime-cache.dal';
import {
    requireScopedSiteAdmin,
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizeEntitySlug,
    resolveEntityPersistPublishState,
    preserveUntouchedCategoryMeta,
    extractEntityTaxonomyTerms,
    collectTaxonomyParamPurgePaths,
    extractExplicitTranslationGroupInput,
    parseJsonContractEnvelope,
    assertExpectedVersionMatch,
    resolveNodeLocalizedRoutePath,
    normalizeAliasesList,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    resolveAndValidateEntityTranslationGroup,
    resolveTemplateRefFromJsonContract,
    pruneEmptyOptionalMetaFields,
    resolveAndStripEntityCoverInput,
    normalizeMetaForDiff,
    denyCrossSite,
    assertPresent,
    SaveEntityPayload,
    SaveEntityResult
} from './common.helper';
import { parseJson, generateSecureAccessPassword } from '../core/utils';
import { normalizeOptionalSortOrder } from '../../shared/content-rules';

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
    const progress: MicroProgress = data.progress || 'none';
    const explicitStatus = typeof data.status === 'string' && data.status.trim() ? (data.status.trim() as ArticleStatus) : undefined;
    const visibility = normalizeContentVisibility(data.visibility);
    const summary = data.summary || '';
    const contentRaw = data.contentRaw || '';
    const commitMessage = (data.commitMessage || '').trim();
    const rawMetaObj: Record<string, any> = { ...(data.metadata || {}) };
    const { hasExplicitCoverInput, explicitCoverImageUrl } = resolveAndStripEntityCoverInput(data, rawMetaObj);
    if ((data as any).category !== undefined && rawMetaObj.category === undefined) {
        rawMetaObj.category = (data as any).category;
    }
    const notices: string[] = [];
    let status: ArticleStatus = explicitStatus || 'draft';

    const title = (data.title || '').trim();
    if (!title) {
        throw new Error('TITLE_REQUIRED');
    }
    if (typeof data.slug === 'string' && data.slug.trim()) {
        const rawRouteCheck = inspectSpecialRoute(data.slug, null, locale);
        if (rawRouteCheck.level === 'forbidden') {
            throw new Error(rawRouteCheck.message || 'Reserved system path');
        }
    }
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

    const buildArticleRouteStmts = (
        targetTgId: string | null,
        effectiveStatus: ArticleStatus,
        effectivePublishedAt?: string | null,
        isNewEntity = false
    ): D1PreparedStatement[] =>
        buildEntitySiteRouteSyncStatementsInDb(dal.db, {
            siteId,
            entityId: articleId,
            entityType: 'article',
            localizedPath,
            barePath: routePath,
            locale,
            translationGroupId: targetTgId,
            title,
            visibility,
            status: effectiveStatus,
            publishedAt: effectivePublishedAt,
            meta: articleMeta,
            normalizedAliases,
            purgeOtherRoutes: true,
            changefreq: 'weekly',
            priority: 0.8,
            dirtyMode: 'home_sitemap',
            touchSiteUpdatedAt: true,
            isNewEntity,
            nowIso
        }).statements;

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
        translationGroupId: extra?.translationGroupId ?? null,
        ...(notices.length > 0 ? { notices } : {})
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
            assertExpectedVersionMatch(
                existing,
                data.expectedVersionId ?? data.expected_version_id,
                data.expectedUpdatedAt ?? data.expected_updated_at ?? data._rev
            );
            const pubState = resolveEntityPersistPublishState({
                data,
                explicitStatus,
                existingStatus: existing.status,
                existingPublishedAt: existing.published_at,
                timeZone,
                nowIso,
                metaObj: rawMetaObj
            });
            status = pubState.status;
            if (explicitStatus === 'scheduled' && status === 'published') notices.push('status_to_published');
            else if (explicitStatus === 'published' && status === 'scheduled') notices.push('status_to_scheduled');
            const resolvedPublishedAt = pubState.publishedAt;
            const resolvedClearPub = pubState.clearPublishedAt;
            const existingMetaStr = typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata || {});
            const existingMetaObj = parseJson<Record<string, any>>(existingMetaStr, {});
            const { hasExplicitTgField, rawExplicitTg } = extractExplicitTranslationGroupInput(data, rawMetaObj);
            preserveUntouchedCategoryMeta(data, existingMetaObj, rawMetaObj);
            if (visibility === 'password' && !String(rawMetaObj.access_password || '').trim()) {
                rawMetaObj.access_password = String(existingMetaObj.access_password || '').trim() || generateSecureAccessPassword();
            }
            finalMetadataStr = JSON.stringify(rawMetaObj);
            const oldTgId = existing.translation_group_id || null;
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
            const resolvedCoverImageUrl = hasExplicitCoverInput ? explicitCoverImageUrl : (existing.cover_image_url || null);
            const isContentUnchanged = (latestVer.content_raw || '') === contentRaw;
            const isTitleUnchanged = existing.title === title;
            const isSlugUnchanged = existing.slug === slug;
            const isLocaleUnchanged = (existing.locale || 'zh-CN') === locale;
            const isSummaryUnchanged = (existing.summary || '') === summary;
            const isCoverUnchanged = (existing.cover_image_url || null) === resolvedCoverImageUrl;
            const isProgressUnchanged = (existing.progress || 'none') === progress;
            const isMetaUnchanged = normalizeMetaForDiff(existingMetaObj) === normalizeMetaForDiff(rawMetaObj);
            const isStatusUnchanged = existing.status === status;
            const isVisibilityUnchanged = (existing.visibility || 'public') === visibility;
            const isTgUnchanged = (existing.translation_group_id || null) === targetTgId;
            const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;

            if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isLocaleUnchanged && isSummaryUnchanged && isCoverUnchanged && isProgressUnchanged && isMetaUnchanged && isStatusUnchanged && isVisibilityUnchanged && isTgUnchanged && isPublishedAtUnchanged) {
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
            const oldTerms = extractEntityTaxonomyTerms(existingMetaObj);
            const newTerms = extractEntityTaxonomyTerms(rawMetaObj);
            const paramPurgePaths = await collectTaxonomyParamPurgePaths(
                dal.db,
                siteId,
                [...oldTerms.tags, ...newTerms.tags],
                [oldTerms.category, newTerms.category]
            );
            const mergedPurgePaths = Array.from(new Set([...changedSelfPath, ...paramPurgePaths]));

            if (isContentUnchanged) {
                await dal.batch([
                    ...slugDupPurge,
                    buildUpdateArticleMetadataOnlyStatement(dal.db, {
                        title,
                        slug,
                        locale,
                        translationGroupId: targetTgId,
                        progress,
                        status,
                        visibility,
                        summary,
                        coverImageUrl: resolvedCoverImageUrl,
                        metadataStr: finalMetadataStr,
                        publishedAt: resolvedPublishedAt,
                        clearPublishedAt: resolvedClearPub,
                        articleId,
                        siteId
                    }),
                    buildUpdateEntityVersionSnapshotStatement(dal.db, {
                        versionId: latestVer.id,
                        title,
                        summary,
                        metadataSnapshot: finalMetadataStr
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
                if (status === 'published' && visibility === 'public') {
                    await backfillBrokenWikiRelationTargets(dal.db, siteId, articleId, 'article', [slug, title]).catch(() => {});
                }
                return makeResult(latestVer.id, latestVer.version_number, false, true, {
                    extraDirtyPaths: inboundDirtyPaths,
                    extraPurgePaths: Array.from(new Set([...mergedPurgePaths, ...(inboundDirtyPaths || [])])),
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
                    progress,
                    status,
                    visibility,
                    summary,
                    coverImageUrl: resolvedCoverImageUrl,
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
            if (status === 'published' && visibility === 'public') {
                await backfillBrokenWikiRelationTargets(dal.db, siteId, articleId, 'article', [slug, title]).catch(() => {});
            }

            return makeResult(newVersionId, nextVersionNumber, false, true, {
                extraDirtyPaths: inboundDirtyPaths,
                extraPurgePaths: Array.from(new Set([...mergedPurgePaths, ...(inboundDirtyPaths || [])])),
                oldTranslationGroupId: oldTgId,
                translationGroupId: targetTgId,
                publishedAt: resolvedPublishedAt
            });
        }
    }

    const newVersionId = nanoId('ver');
    const pubStateNew = resolveEntityPersistPublishState({
        data,
        explicitStatus,
        timeZone,
        nowIso,
        metaObj: rawMetaObj
    });
    status = pubStateNew.status;
    if (explicitStatus === 'scheduled' && status === 'published') notices.push('status_to_published');
    else if (explicitStatus === 'published' && status === 'scheduled') notices.push('status_to_scheduled');
    const publishedAt = pubStateNew.publishedAt;
    if (visibility === 'password' && !String(rawMetaObj.access_password || '').trim()) {
        rawMetaObj.access_password = generateSecureAccessPassword();
    }
    const { hasExplicitTgField, rawExplicitTg } = extractExplicitTranslationGroupInput(data, rawMetaObj);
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
            progress,
            status,
            visibility,
            title,
            summary,
            coverImageUrl: explicitCoverImageUrl,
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
        ...buildArticleRouteStmts(initialTgId, status, pubStateNew.routePublishedAt, true)
    ]);
    invalidateSiteMemoryCache(siteId);

    await syncWikiRelationsBatch(dal, siteId, articleId, 'article', contentRaw, locale);
    const inboundDirtyPaths = await findInboundRelationSourcePaths(dal.db, siteId, articleId, [slug, title], siteDefaultLocale);
    if (status === 'published' && visibility === 'public') {
        await backfillBrokenWikiRelationTargets(dal.db, siteId, articleId, 'article', [slug, title]).catch(() => {});
    }

    return makeResult(newVersionId, 1, false, false, {
        extraDirtyPaths: inboundDirtyPaths,
        extraPurgePaths: inboundDirtyPaths,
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

export const articlePlugin: WalnutPlugin = {
    name: 'article',
    setup(engine) {
        engine.registerService<SaveEntityPayload, SaveEntityResult>('ARTICLE_SAVE', async (ctx) => {
            return await persistArticleWithVcs(ctx);
        });

        engine.tapAfter<SaveEntityPayload, SaveEntityResult>('ARTICLE_SAVE', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx);
        });

        engine.registerService<CreateArticleFromJsonPayload, CreateArticleFromJsonResult>(
            'ARTICLE_CREATE_FROM_JSON',
            async (ctx) => {
                const { dal, data, user } = ctx;
                const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
                await assertSiteAdmin(dal, siteId, user);

                const siteRow = await dal.findSiteById(siteId);
                const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
                const env = parseJsonContractEnvelope({
                    rawPayload: data.payload,
                    grantedDomains: data.grantedDomains,
                    thirdDomainKey: 'content',
                    siteRow,
                    fallbackTitle: 'Untitled Article',
                    slugPrefix: 'article'
                });
                const { grants, raw, rawMeta, rawSeo, rawLegacyMeta, title, slug, locale, category, summary, seoTitle, ogImage, canonicalUrl, aliases } = env;
                let resolvedTranslationGroup = env.resolvedTranslationGroup;
                const authorName = grants.meta
                    ? String(rawMeta.author ?? rawLegacyMeta.author ?? '').trim()
                    : '';
                const progress = grants.meta
                    ? String(rawMeta.progress ?? raw.progress ?? '').trim()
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

                if (grants.meta) {
                    const tplRef = await resolveTemplateRefFromJsonContract(dal.db, siteId, locale, rawMeta, raw, rawLegacyMeta);
                    resolvedTemplatePageId = tplRef.id;
                }

                const rawKwSource = grants.seo
                    ? (rawSeo.keywords ?? rawSeo.meta_keywords ?? rawLegacyMeta.keywords)
                    : undefined;
                const seoKeywords = Array.isArray(rawKwSource)
                    ? Array.from(new Set(rawKwSource.map(v => String(v || '').trim()).filter(Boolean)))
                    : (typeof rawKwSource === 'string'
                        ? Array.from(new Set(rawKwSource.split(/[,，]+/).map(v => v.trim()).filter(Boolean)))
                        : []);
                const coverImageUrl = grants.meta
                    ? String(raw.cover_image_url ?? raw.coverImageUrl ?? rawMeta.cover_image_url ?? rawLegacyMeta.cover_image_url ?? '').trim()
                    : '';
                const sortOrder = grants.meta
                    ? normalizeOptionalSortOrder(rawMeta.sort_order ?? raw.sort_order ?? rawLegacyMeta.sort_order)
                    : undefined;

                const contentRaw = grants.content
                    ? String(raw.content_markdown ?? raw.content_raw ?? raw.content ?? raw.markdown ?? '')
                    : '';

                // Keep content taxonomy tags and SEO keywords completely independent when persisting metadata.
                const metadata: Record<string, any> = {
                    ...(category ? { category } : {}),
                    ...(authorName ? { author: authorName } : {}),
                    ...(sortOrder !== undefined ? { sort_order: sortOrder } : {}),
                    ...(tags.length > 0 ? { tags } : {}),
                    ...(seoKeywords.length > 0 ? { keywords: seoKeywords } : {}),
                    ...(resolvedTemplatePageId ? { template_page_id: resolvedTemplatePageId } : {}),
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
                        ...(coverImageUrl ? { coverImageUrl } : {}),
                        locale,
                        progress: (progress || 'none') as MicroProgress,
                        status: 'draft',
                        visibility: 'public',
                        publishedAt: publishedAtRaw,
                        ...(resolvedTranslationGroup ? { translationGroupId: resolvedTranslationGroup } : {}),
                        contentRaw,
                        metadata,
                        commitMessage: 'Created article from AI JSON contract'
                    }
                };

                const res = await ctx.engine.runPipeline(saveCtx);
                return {
                    ...res,
                    success: true,
                    articleId: res.id,
                    editUrl: `/admin/articles/edit/${res.id}`
                };
            }
        );

        engine.registerService<
            { id: string; siteId?: string; expectedType?: 'article' | 'page' | 'micro' },
            {
                success: boolean;
                siteId?: string;
                slug?: string;
                type?: string;
                localizedPath?: string;
                translationGroupId?: string | null;
                isTemplate?: boolean;
                deletedTags?: string[];
                deletedCategory?: string;
                purgePaths?: string[];
                siteOverride?: any;
            }
        >(
            'CONTENT_DELETE',
            async (ctx) => {
                const nodeId = ctx.data.id;
                const scopeSiteId = await requireScopedSiteAdmin(ctx);
                const isSuper = ctx.user?.global_role === 'superadmin';
                const node = assertPresent(await findNodeSiteAndSlug(ctx.dal.db, nodeId, isSuper ? undefined : scopeSiteId));
                const entityType = node.type || 'article';
                if (ctx.data.expectedType && entityType !== ctx.data.expectedType) {
                    denyCrossSite();
                }
                const existingNode = await findContentEntityById(ctx.dal.db, nodeId, entityType, node.site_id);
                const nodeMeta = parseJson<Record<string, any>>(existingNode?.metadata, {});
                const isTemplate = entityType === 'page' && nodeMeta.page_type === 'template';
                if (isTemplate) {
                    const deps = await findActiveTemplateDependents(ctx.dal.db, node.site_id, nodeId, node.slug);
                    if (deps.isDefaultTemplate || deps.referencingPageCount > 0) {
                        throw new Error('TEMPLATE_IN_USE_CANNOT_DELETE');
                    }
                }
                const localizedPath = await resolveNodeLocalizedRoutePath(ctx.dal, node.site_id, entityType, node.slug, existingNode?.locale);
                const translationGroupId = existingNode?.translation_group_id || null;
                const delTerms = extractEntityTaxonomyTerms(nodeMeta);
                await ctx.dal.batch([
                    ...buildSoftDeleteNodeStatements(ctx.dal.db, nodeId, entityType, node.site_id),
                    ...(entityType === 'article' || entityType === 'page'
                        ? [buildDeleteEntitySiteRoutesStatement(ctx.dal.db, node.site_id, nodeId)]
                        : [])
                ]);

                const sId = node.site_id;
                const site = await ctx.dal.findSiteById(sId);
                const peerType = entityType === 'page' ? 'page' : (entityType === 'article' ? 'article' : undefined);
                const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, nodeId, translationGroupId, peerType, { skipPurge: true });
                const descendantPaths = (entityType === 'page' && !isTemplate && localizedPath)
                    ? await markDescendantRoutesDirty(ctx.dal.db, sId, localizedPath, { skipPurge: true })
                    : [];
                const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, sId, nodeId, node.slug ? [node.slug] : [], site?.default_locale || 'zh-CN');
                await removeEntityFromSiteRoutes(ctx.dal.db, sId, nodeId);
                const depKey = entityType === 'micro' ? 'micro:*' : (entityType === 'page' ? 'page:*' : 'article:*');
                const sysPaths = buildSiteFeedAndSystemPaths(site);
                const normSlugPath = localizedPath || (node.slug !== undefined ? normalizeRoutePath(node.slug) : '/');
                const paramPurge = (entityType === 'article' || entityType === 'micro')
                    ? await collectTaxonomyParamPurgePaths(ctx.dal.db, sId, delTerms.tags || [], delTerms.category ? [delTerms.category] : [])
                    : [];
                const purgePaths = await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateSiteMemory: entityType === 'page',
                    invalidateQuery: true,
                    dependencies: [depKey],
                    dirtyPaths: Array.from(new Set([...sysPaths, ...inboundPaths])),
                    purgePaths: Array.from(new Set([normSlugPath, ...peerPaths, ...descendantPaths, ...inboundPaths, ...sysPaths, ...paramPurge])),
                    markAllNonRedirectDirty: isTemplate,
                    purgeEverything: isTemplate,
                    siteOverride: site,
                    host: ctx.host,
                    env: ctx.env,
                    skipPurge: true
                });

                return {
                    success: true,
                    siteId: sId,
                    slug: node.slug,
                    type: entityType,
                    localizedPath,
                    translationGroupId,
                    isTemplate,
                    deletedTags: delTerms.tags,
                    deletedCategory: delTerms.category,
                    purgePaths,
                    siteOverride: site
                };
            }
        );

        engine.tapAfter<
            { id: string },
            { success: boolean; siteId?: string; slug?: string; type?: string; isTemplate?: boolean; purgePaths?: string[]; siteOverride?: any }
        >(
            'CONTENT_DELETE',
            async (ctx) => {
                if (ctx.result?.siteId) {
                    const sId = ctx.result.siteId;
                    const site = ctx.result.siteOverride || await ctx.dal.findSiteById(sId);
                    await purgeEdgeAndZoneCache(ctx.dal.db, sId, ctx.result.purgePaths || ['/'], {
                        purgeEverything: Boolean(ctx.result.isTemplate),
                        siteOverride: site,
                        env: ctx.env
                    });
                    if (site && ctx.result.type !== 'micro') {
                        await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                        if (!ctx.result.isTemplate && Array.isArray(ctx.result.purgePaths) && ctx.result.purgePaths.length > 0) {
                            await notifyIndexNowUrls(site, ctx.result.purgePaths, { host: ctx.host, isRemoval: true });
                        }
                    }
                }
            }
        );
    }
};
