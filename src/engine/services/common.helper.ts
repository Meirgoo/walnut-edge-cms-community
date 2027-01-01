import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { DAL } from '../dal';
import { nanoId, normalizeEntitySlug } from '../kernel';
import type { HookContext, ArticleStatus } from '../types';
import { normalizeRoutePath } from '../core/dal/route-fallback.dal';
import {
    normalizeAliasesList,
    compileAndSaveSiteRoute,
    removeEntityFromSiteRoutes,
    buildEntitySiteRouteSyncStatementsInDb,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable
} from '../core/dal/cache-index.dal';
import {
    buildAllCatalogFeedPaths,
    markRoutesDirtyByDependency,
    markDescendantRoutesDirty,
    markTranslationGroupPeersDirty,
    invalidateSiteCache
} from '../core/dal/cache-purge.dal';
import { CORE_SYSTEM_FEED_PATHS } from '../core/dal/site-routes-fast.dal';
import {
    buildClearWikiRelationsStatement,
    findWikiTargetsBatch,
    buildInsertContentRelationStatement,
    assertTranslationGroupConstraints,
    resolveAndValidateEntityTranslationGroupInDb
} from '../core/dal/relations.dal';
import { normalizeContentVisibility, resolveNormalizedPublishState } from '../core/dal/content-common';
import { findPublishedParameterizedPages } from '../core/dal/pages-route.dal';
import { findPageForVcs, findPageLookupTargetBySlug } from '../core/dal/pages.dal';
import { assertDatasetCollectionSlugFreeForRestore } from '../core/dal/datasets.dal';
import { extractWikiSlugs } from '../render/md-core';
import { findActiveNodeIdBySlugInTable } from '../core/dal/content.dal';
import { syncCronNextWakeAt } from '../core/dal/cron-probe.dal';
import { notifyIndexNowUrls } from './indexnow.helper';
import { parseJson } from '../core/utils-core';
import { assertLocaleSupportedForSite, buildLocalizedRoutePath, formatDateTimeLocalInZone, getUserTimezone, parseDateTimeLocalInZoneToUtcIso, parseUtcDate } from '../core/i18n';
import { normalizeTaxonomySlug, isParameterizedPageSlug } from '../../shared/content-rules';
import {
    resolveActiveSiteId,
    assertAdminUser,
    assertSiteAdmin,
    requireScopedSiteAdmin,
    denyCrossSite,
    assertPresent
} from './auth-guard.helper';
import {
    type SaveEntityPayload,
    type SaveEntityResult,
    isExplicitPublishedAtNull,
    formatEntityRev,
    assertExpectedVersionMatch,
    preserveUntouchedCategoryMeta,
    extractExplicitTranslationGroupInput,
    pruneEmptyOptionalMetaFields,
    extractEntityTaxonomyTerms,
    sortJsonValue,
    normalizeMetaForDiff,
    resolveAndStripEntityCoverInput,
    isJsonSemanticallyEqual
} from './entity-utils.helper';
export {
    resolveActiveSiteId,
    assertAdminUser,
    assertSiteAdmin,
    requireScopedSiteAdmin,
    denyCrossSite,
    assertPresent,
    normalizeEntitySlug,
    type SaveEntityPayload,
    type SaveEntityResult,
    isExplicitPublishedAtNull,
    formatEntityRev,
    assertExpectedVersionMatch,
    preserveUntouchedCategoryMeta,
    extractExplicitTranslationGroupInput,
    pruneEmptyOptionalMetaFields,
    extractEntityTaxonomyTerms,
    sortJsonValue,
    normalizeMetaForDiff,
    resolveAndStripEntityCoverInput,
    isJsonSemanticallyEqual
};

export { normalizeAliasesList };

export function normalizePublishedAtInput(raw: unknown, existingVal?: string | null, timeZone = 'UTC'): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const s = String(raw).trim();
    if (!s) return undefined;
    if (existingVal) {
        if (existingVal.startsWith(s) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
            return existingVal;
        }
        if (s.length === 16 && formatDateTimeLocalInZone(existingVal, timeZone) === s) {
            return existingVal;
        }
    }
    return parseDateTimeLocalInZoneToUtcIso(s, timeZone);
}

export { resolveNormalizedPublishState };

export function resolveEntityPersistPublishState(params: {
    data: any;
    explicitStatus?: ArticleStatus;
    existingStatus?: string | null;
    existingPublishedAt?: string | null;
    timeZone: string;
    nowIso: string;
    metaObj: Record<string, any>;
}) {
    const clearPub = isExplicitPublishedAtNull(params.data);
    const explicitPublishedAt = clearPub
        ? null
        : normalizePublishedAtInput(
            params.data?.publishedAt ?? params.data?.published_at,
            params.existingPublishedAt ?? undefined,
            params.timeZone
        );
    const pubState = resolveNormalizedPublishState({
        requestedStatus: params.explicitStatus || params.existingStatus || 'draft',
        explicitPublishedAt,
        clearPublishedAt: clearPub,
        existingPublishedAt: params.existingPublishedAt ?? null,
        nowIso: params.nowIso
    });
    delete params.metaObj.scheduled_at;
    return {
        ...pubState,
        clearPublishedAt: pubState.publishedAt === null
    };
}

export function parseJsonContractEnvelope(params: {
    rawPayload: unknown;
    grantedDomains?: string[] | Record<string, boolean>;
    thirdDomainKey: 'content' | 'blocks';
    siteRow: any;
    fallbackTitle: string;
    slugPrefix: string;
}) {
    const rawG = params.grantedDomains;
    let grants: { meta: boolean; seo: boolean; content: boolean; blocks: boolean };
    if (!rawG) {
        grants = { meta: true, seo: true, content: true, blocks: true };
    } else if (Array.isArray(rawG)) {
        const set = new Set(rawG.map(v => String(v || '').trim().toLowerCase()));
        grants = { meta: set.has('meta'), seo: set.has('seo'), content: set.has('content'), blocks: set.has('blocks') };
    } else {
        grants = { meta: Boolean(rawG.meta), seo: Boolean(rawG.seo), content: Boolean((rawG as any).content), blocks: Boolean((rawG as any).blocks) };
    }

    const raw = (params.rawPayload && typeof params.rawPayload === 'object' && !Array.isArray(params.rawPayload)) ? (params.rawPayload as Record<string, any>) : {};
    const rawMeta = (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) ? (raw.meta as Record<string, any>) : {};
    const rawSeo = (raw.seo && typeof raw.seo === 'object' && !Array.isArray(raw.seo)) ? (raw.seo as Record<string, any>) : {};
    const rawLegacyMeta = (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)) ? (raw.metadata as Record<string, any>) : {};

    const title = grants.meta ? (String(rawMeta.title ?? raw.title ?? '').trim() || params.fallbackTitle) : params.fallbackTitle;
    const rawSlug = grants.meta ? String(rawMeta.slug ?? raw.slug ?? '').trim() : '';
    const slug = rawSlug || (`${params.slugPrefix}-` + Date.now().toString(36));
    const rawInputLocale = grants.meta ? String(rawMeta.locale ?? raw.locale ?? '').trim() : '';
    const locale = assertLocaleSupportedForSite(params.siteRow, rawInputLocale);
    const category = grants.meta ? String(rawMeta.category ?? rawLegacyMeta.category ?? raw.category ?? '').trim() : '';

    let resolvedTranslationGroup = '';
    if (grants.meta) {
        const rawTgRef = rawMeta.translation_group ?? rawMeta.translation_group_id ?? raw.translation_group ?? raw.translation_group_id ?? rawLegacyMeta.translation_group ?? rawLegacyMeta.translation_group_id;
        if (rawTgRef !== undefined && String(rawTgRef).trim() !== '') {
            resolvedTranslationGroup = String(rawTgRef).trim();
        }
    }

    return {
        grants,
        thirdDomainGranted: grants[params.thirdDomainKey],
        raw,
        rawMeta,
        rawSeo,
        rawLegacyMeta,
        title,
        slug,
        locale,
        category,
        resolvedTranslationGroup,
        summary: grants.seo ? String(rawSeo.description ?? rawSeo.summary ?? raw.summary ?? rawLegacyMeta.seo_description ?? '').trim() : '',
        seoTitle: grants.seo ? String(rawSeo.title ?? rawSeo.seo_title ?? rawLegacyMeta.seo_title ?? '').trim() : '',
        canonicalUrl: grants.seo ? String(rawSeo.canonical_url ?? rawSeo.canonical ?? rawLegacyMeta.canonical_url ?? '').trim() : '',
        ogImage: grants.seo ? String(rawSeo.og_image ?? rawSeo.ogImage ?? rawLegacyMeta.og_image ?? '').trim() : '',
        aliases: grants.seo ? (Array.isArray(rawSeo.aliases) ? rawSeo.aliases : (Array.isArray(rawLegacyMeta.aliases) ? rawLegacyMeta.aliases : undefined)) : undefined
    };
}

export async function syncWikiRelationsBatch(
    dal: DAL,
    siteId: string,
    sourceId: string,
    sourceType: 'article' | 'micro' | 'page',
    content: string,
    preferredLocale?: string
): Promise<void> {
    await dal.batch([
        buildClearWikiRelationsStatement(dal.db, sourceId)
    ]);

    if (!content || !content.includes('[[')) return;

    const targetSlugs = extractWikiSlugs(content);
    if (targetSlugs.length === 0) return;

    const nowIso = new Date().toISOString();
    const resolvedTargets = await findWikiTargetsBatch(dal.db, siteId, targetSlugs, preferredLocale);
    const batchStatements: D1PreparedStatement[] = targetSlugs.map((targetSlug) => {
        const hit = resolvedTargets.get(targetSlug);
        return buildInsertContentRelationStatement(dal.db, {
            id: nanoId('rel'),
            siteId,
            sourceId,
            sourceType,
            targetId: hit ? hit.id : null,
            targetType: hit ? hit.type : 'unknown',
            targetSlug,
            relationType: 'wiki_link',
            createdAt: nowIso
        });
    });

    for (let i = 0; i < batchStatements.length; i += 45) {
        await dal.batch(batchStatements.slice(i, i + 45));
    }
}

export async function resolveAndValidateEntityTranslationGroup(
    dal: DAL,
    params: {
        siteId: string;
        entityType: 'page' | 'article';
        entityId?: string | null;
        isEdit: boolean;
        rawExplicitTg?: unknown;
        hasExplicitTgField: boolean;
        existingTgId?: string | null;
        locale: string;
        pageType?: string;
    }
): Promise<string> {
    return resolveAndValidateEntityTranslationGroupInDb(dal.db, params);
}

export async function collectTaxonomyParamPurgePaths(
    db: D1Database,
    siteId: string,
    tags: string[],
    categories: string[]
): Promise<string[]> {
    const normTags = Array.from(new Set(tags.map((t) => normalizeTaxonomySlug(t)).filter(Boolean)));
    const normCats = Array.from(new Set(categories.map((c) => normalizeTaxonomySlug(c)).filter(Boolean)));
    if (normTags.length === 0 && normCats.length === 0) return [];
    const paramPages = await findPublishedParameterizedPages(db, siteId, false).catch(() => []);
    if (!paramPages.length) return [];
    const out = new Set<string>();
    for (const p of paramPages) {
        const slugPattern = String(p.slug || '').trim().replace(/^\/+|\/+$/g, '');
        if (!slugPattern) continue;
        const terms = slugPattern.includes(':tag')
            ? normTags
            : (slugPattern.includes(':category') ? normCats : []);
        const paramToken = slugPattern.includes(':tag') ? ':tag' : ':category';
        for (const term of terms) {
            const barePath = normalizeRoutePath(slugPattern.replace(paramToken, term));
            out.add(barePath);
            out.add(`${barePath}/page/2`);
        }
    }
    return Array.from(out);
}

export async function syncSavedEntityCacheAfterHook(
    ctx: HookContext<SaveEntityPayload, SaveEntityResult>
): Promise<void> {
    const res = ctx.result;
    if (!res || res.unchanged) return;

    const db = ctx.dal.db;
    const rawUnpublishAt = String(res.metadata?.unpublish_at || ctx.data?.metadata?.unpublish_at || '').trim();
    const rawScheduledPub = res.status === 'scheduled'
        ? String(res.publishedAt ?? ctx.data?.publishedAt ?? ctx.data?.published_at ?? '').trim()
        : '';
    const wakeCandidates: string[] = [];
    for (const candidate of [rawScheduledPub, rawUnpublishAt]) {
        if (!candidate) continue;
        const parsed = parseUtcDate(candidate);
        if (parsed) wakeCandidates.push(parsed.toISOString());
    }
    if (wakeCandidates.length > 0) {
        wakeCandidates.sort();
        await syncCronNextWakeAt(db, { minCandidateIso: wakeCandidates[0] });
    }
    const isMicro = res.type === 'micro';
    const explicitTgId = ctx.data?.translationGroupId ?? null;
    const tgUnion = Array.from(new Set([
        explicitTgId,
        res.translationGroupId,
        res.oldTranslationGroupId
    ].map(v => String(v || '').trim()).filter(Boolean)));
    const extraDirty = Array.isArray(res.extraDirtyPaths) ? res.extraDirtyPaths : [];
    const extraPurge = Array.isArray(res.extraPurgePaths) ? res.extraPurgePaths : [];
    const pageType = ctx.data?.metadata?.page_type ?? res.metadata?.page_type;
    const isTemplate = Boolean(res.isTemplate || pageType === 'template');
    const normPath = normalizeRoutePath(res.slug);

    const scopedEntityType: 'article' | 'page' | undefined = res.type === 'page' ? 'page' : (res.type === 'article' ? 'article' : undefined);
    const isParamPage = res.type === 'page' && isParameterizedPageSlug(res.slug);
    const normalizedVis = normalizeContentVisibility(ctx.data?.visibility ?? res.visibility);
    const isRestricted = normalizedVis !== 'public';
    const isSensitive = normalizedVis === 'password' || normalizedVis === 'private' || normalizedVis === 'api_only';
    // A newly created non-public/private entity has no prior live footprint, so it must not dirty public routes or feeds.
    if (!res.isEdit && !isTemplate && !isParamPage && extraDirty.length === 0 && extraPurge.length === 0 && (res.status !== 'published' || normalizedVis === 'private')) {
        return;
    }

    if (ctx.meta?.skipSyncCompile) {
        if (isMicro) {
            await invalidateSiteCache(db, {
                siteId: res.siteId,
                invalidateSiteMemory: false,
                dependencies: ['micro:*'],
                dirtyPaths: ['/'],
                includeSystemFeeds: false,
                env: ctx.env,
                host: ctx.host
            });
            return;
        }
        const peerPaths = await markTranslationGroupPeersDirty(db, res.siteId, res.id, tgUnion, scopedEntityType);
        await invalidateSiteCache(db, {
            siteId: res.siteId,
            dependencies: res.type === 'article' ? ['article:*'] : undefined,
            dirtyPaths: [normPath, ...peerPaths, ...extraDirty, ...CORE_SYSTEM_FEED_PATHS, ...buildAllCatalogFeedPaths()],
            purgePaths: extraPurge,
            purgeEverything: isTemplate || isParamPage,
            env: ctx.env,
            host: ctx.host
        });
        return;
    }

    const site = await ctx.dal.findSiteById(res.siteId);
    if (!site) return;

    site.settings = parseJson<Record<string, any>>(site.settings, {});

    if (isMicro) {
        const microDepPaths = await markRoutesDirtyByDependency(db, res.siteId, ['micro:*'], ['/'], { skipPurge: true });
        await compileAndSaveSiteRoute(db, site, '/', ctx.host, ctx.env);
        const microTerms = extractEntityTaxonomyTerms(res.metadata);
        const microParamPurge = await collectTaxonomyParamPurgePaths(db, res.siteId, microTerms.tags, microTerms.category ? [microTerms.category] : []);
        await invalidateSiteCache(db, {
            siteId: res.siteId,
            invalidateSiteMemory: false,
            invalidateQuery: true,
            purgePaths: [...microDepPaths, ...extraPurge, ...microParamPurge],
            includeSystemFeeds: true,
            siteOverride: site,
            env: ctx.env,
            host: ctx.host
        });
        return;
    }

    const peerPaths = tgUnion.length > 0
        ? await markTranslationGroupPeersDirty(db, res.siteId, res.id, tgUnion, scopedEntityType)
        : ((!isTemplate && !isRestricted) ? await markTranslationGroupPeersDirty(db, res.siteId, res.id, undefined, scopedEntityType) : []);

    const artDepPaths = res.type === 'article'
        // Mark other article:* dependents dirty before recompiling self and home so fresh self-routes with @api:backlinks stay clean (is_dirty = 0).
        ? await markRoutesDirtyByDependency(db, res.siteId, ['article:*'], [], { skipPurge: true })
        : [];

    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const localizedSelfPath = buildLocalizedRoutePath(normPath, res.locale || siteDefaultLocale, siteDefaultLocale);
    const timeZone = String(ctx.data?.timezone || '').trim() || getUserTimezone(ctx.user, site);

    const clearPub = isExplicitPublishedAtNull(ctx.data);
    const effectivePubAtRaw = res.publishedAt !== undefined
        ? (res.publishedAt || '')
        : (clearPub ? '' : String(ctx.data?.publishedAt ?? ctx.data?.published_at ?? '').trim());
    const normPubIso = effectivePubAtRaw ? normalizePublishedAtInput(effectivePubAtRaw, undefined, timeZone) : undefined;
    const isFutureScheduled = Boolean(normPubIso && Date.parse(normPubIso) > Date.now());

    if (res.status === 'published' && !isTemplate && !isParamPage && normalizedVis !== 'api_only' && !isFutureScheduled) {
        if (!isSensitive) {
            await compileAndSaveSiteRoute(db, site, localizedSelfPath, ctx.host, ctx.env);
        }
    } else if (res.status !== 'published' || normalizedVis === 'api_only' || isTemplate || isParamPage || isFutureScheduled) {
        await removeEntityFromSiteRoutes(db, res.siteId, res.id);
    }

    if (normPath !== '/' && !isParamPage) {
        await compileAndSaveSiteRoute(db, site, '/', ctx.host, ctx.env);
    }
    const { rebuildSiteSitemapRoute } = await import('../core/dal/sitemap.dal');
    await rebuildSiteSitemapRoute(db, site, ctx.host);
    const descendantPaths = (!isTemplate && !isParamPage && normPath !== '/')
        ? await markDescendantRoutesDirty(db, res.siteId, localizedSelfPath)
        : [];
    const localizedFeedPaths = res.locale
        ? [
            buildLocalizedRoutePath('/feed.xml', res.locale, siteDefaultLocale),
            buildLocalizedRoutePath('/feed.json', res.locale, siteDefaultLocale),
            buildLocalizedRoutePath('/rss.xml', res.locale, siteDefaultLocale)
        ]
        : [];
    const artTerms = res.type === 'article' ? extractEntityTaxonomyTerms(res.metadata) : { tags: [], category: '' };
    const artParamPurge = res.type === 'article'
        ? await collectTaxonomyParamPurgePaths(db, res.siteId, artTerms.tags, artTerms.category ? [artTerms.category] : [])
        : [];
    await invalidateSiteCache(db, {
        siteId: res.siteId,
        dirtyPaths: extraDirty,
        purgePaths: [normPath, localizedSelfPath, ...artDepPaths, ...descendantPaths, ...peerPaths, ...extraPurge, ...artParamPurge, ...localizedFeedPaths],
        includeSystemFeeds: true,
        purgeEverything: isTemplate || isParamPage,
        siteOverride: site,
        host: ctx.host,
        env: ctx.env
    });

    if (!isTemplate && !isParamPage) {
        const isLivePublic = res.status === 'published' && normalizedVis === 'public' && !isFutureScheduled;
        if (isLivePublic) {
            await notifyIndexNowUrls(site, [localizedSelfPath, ...extraPurge], {
                host: ctx.host,
                entityRobots: res.metadata?.robots || res.metadata?.meta_robots
            });
        } else if (res.isEdit) {
            await notifyIndexNowUrls(site, [localizedSelfPath, ...extraPurge], {
                host: ctx.host,
                isRemoval: true
            });
        }
    }
}

export function buildEntitySiteRouteSyncStatements(
    db: any,
    params: {
        siteId: string;
        entityId: string;
        entityType: string;
        localizedPath: string;
        locale: string;
        translationGroupId?: string | null;
        title?: string;
        visibility?: string | null;
        status?: string | null;
        publishedAt?: string | null;
        meta?: Record<string, any>;
        purgeOtherRoutes?: boolean;
    }
): { statements: D1PreparedStatement[]; aliasPaths: string[]; isLive: boolean; isRedirect: boolean } {
    return buildEntitySiteRouteSyncStatementsInDb(db, {
        siteId: params.siteId,
        entityId: params.entityId,
        entityType: params.entityType,
        localizedPath: params.localizedPath,
        locale: params.locale,
        translationGroupId: params.translationGroupId,
        title: params.title,
        visibility: params.visibility,
        status: params.status,
        publishedAt: params.publishedAt,
        meta: params.meta,
        purgeOtherRoutes: params.purgeOtherRoutes
    });
}

export async function resolveNodeLocalizedRoutePath(
    dal: DAL,
    siteId: string,
    _entityType: string,
    slug: string,
    locale?: string | null
): Promise<string> {
    const site = await dal.findSiteById(siteId);
    const siteDefaultLocale = site?.default_locale || 'zh-CN';
    return buildLocalizedRoutePath(normalizeRoutePath(slug), locale || siteDefaultLocale, siteDefaultLocale);
}

export async function runBatchedStatements(
    dal: DAL,
    statements: D1PreparedStatement[],
    chunkSize = 50
): Promise<void> {
    for (let i = 0; i < statements.length; i += chunkSize) {
        await dal.batch(statements.slice(i, i + chunkSize));
    }
}

export async function resolveTemplateRefFromJsonContract(
    db: any,
    siteId: string,
    locale: string,
    rawMeta: Record<string, any>,
    raw: Record<string, any>,
    rawLegacyMeta: Record<string, any>
): Promise<{ id: string; slug: string }> {
    const tplIdRef = String(rawMeta.template_page_id ?? raw.template_page_id ?? rawLegacyMeta.template_page_id ?? '').trim();
    if (tplIdRef) {
        const existingTpl = await findPageForVcs(db, tplIdRef, siteId);
        const existingTplMeta = parseJson<Record<string, any>>(existingTpl?.metadata, {});
        if (existingTpl && existingTplMeta.page_type === 'template') {
            return { id: existingTpl.id, slug: existingTpl.slug };
        }
        const slugMatch = await findPageLookupTargetBySlug(db, siteId, tplIdRef, 'template', locale);
        if (slugMatch) return { id: slugMatch.id, slug: slugMatch.slug };
    }
    return { id: '', slug: '' };
}

export async function assertActiveSlugFreeForRestore(
    db: any,
    dal: DAL,
    node: { id: string; site_id: string; type: string; slug: string; locale?: string | null; status?: string | null; visibility?: string | null; metadata?: any },
    siteLocaleCache?: Map<string, string>
): Promise<void> {
    if (!node) return;
    if (node.type === 'dataset') {
        await assertDatasetCollectionSlugFreeForRestore(db, node.site_id, node.id);
        return;
    }
    if (!node.slug) return;
    if (node.type !== 'article' && node.type !== 'page' && node.type !== 'micro') return;
    const existingMeta = parseJson<Record<string, any>>(node.metadata, {});
    const table = node.type === 'page' ? 'pages' : (node.type === 'micro' ? 'micros' : 'articles');
    let defaultLoc = siteLocaleCache?.get(node.site_id);
    if (!defaultLoc) {
        const s = await dal.findSiteById(node.site_id);
        defaultLoc = s?.default_locale || 'zh-CN';
        siteLocaleCache?.set(node.site_id, defaultLoc);
    }
    const nodeLoc = node.locale || defaultLoc;
    const conflict = await findActiveNodeIdBySlugInTable(db, table, node.site_id, node.slug, node.type === 'micro' ? undefined : nodeLoc);
    if (conflict && conflict.id !== node.id) {
        throw new Error(`SLUG_CONFLICT: An active ${node.type} already uses slug [${node.slug}]`);
    }
    if (node.type === 'article' || node.type === 'page') {
        const tgId = String((node as any).translation_group_id || '').trim();
        if (tgId) {
            await assertTranslationGroupConstraints(db, {
                siteId: node.site_id,
                entityType: node.type,
                entityId: node.id,
                translationGroupId: tgId,
                locale: nodeLoc,
                pageType: node.type === 'page' ? String(existingMeta.page_type || 'single').trim() || 'single' : undefined
            });
        }
    }
    const existingVis = normalizeContentVisibility(node.visibility);
    if (
        node.status === 'published'
        && (node.type === 'article' || node.type === 'page')
        && existingMeta.page_type !== 'template'
        && existingVis !== 'api_only'
    ) {
        const locPath = await assertSiteRouteUnique(db, node.site_id, normalizeRoutePath(node.slug), node.id, nodeLoc, defaultLoc);
        const aliases = normalizeAliasesList(existingMeta.aliases, locPath);
        if (aliases.length > 0) {
            await assertAliasRoutesAvailable(db, node.site_id, aliases, node.id);
        }
    }
}
