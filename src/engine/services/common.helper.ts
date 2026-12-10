import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { DAL } from '../dal';
import { nanoId } from '../kernel';
import type { HookContext, ArticleMaturity, ArticleStatus, AuthenticatedUser } from '../types';
import {
    normalizeRoutePath,
    compileAndSaveSiteRoute,
    rebuildSiteSitemapRoute,
    buildAllCatalogFeedPaths,
    buildSiteFeedAndSystemPaths,
    CORE_SYSTEM_FEED_PATHS,
    RESERVED_SYSTEM_EXACT_SET,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    markDescendantRoutesDirty,
    markTranslationGroupPeersDirty,
    removeEntityFromSiteRoutes,
    purgeEdgeAndZoneCache,
    buildClearWikiRelationsStatement,
    findWikiTargetsBatch,
    buildInsertContentRelationStatement,
    buildUpsertSiteRouteStatement,
    buildDeleteEntitySiteRoutesStatement,
    buildDeleteOtherSiteRoutesStatement,
    findSiteMemberRole,
    invalidateSiteMemoryCache,
    isRestrictedAccess,
    normalizeContentVisibility,
    resolveMasterSiteId,
    normalizeTranslationGroupKey,
    assertTranslationGroupConstraints,
    shouldDetachIntoFreshTranslationGroup,
    findPageForVcs,
    findPageLookupTargetBySlug,
    findActiveNodeIdBySlugInTable,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable
} from '../core/dal';
import { parseJson, isSiteAdminUser } from '../core/utils';
import { resolveNormalizedPublishState } from '../core/dal';
import { buildLocalizedRoutePath, formatDateTimeLocalInZone, getUserTimezone, parseDateTimeLocalInZoneToUtcIso } from '../core/i18n';
import { normalizeContentSlug, type SlugEntityKind } from '../../shared/content-rules';
import { extractWikiSlugs } from '../render/md-core';
import { processThemeMarkdownComponents } from '../render/markdown-parser';
import { findPublishedTheme, resolveWikiLinkTargetsMap } from '../core/dal';

export interface SaveEntityPayload {
    id?: string;
    siteId?: string;
    slug?: string;
    type?: string;
    locale?: string;
    parentId?: string | null;
    translationGroupId?: string | null;
    maturity?: ArticleMaturity;
    progress?: string;
    visibility?: string;
    status?: ArticleStatus;
    title?: string;
    summary?: string;
    contentRaw?: string;
    publishedAt?: string | null;
    published_at?: string | null;
    timezone?: string;
    expectedVersionId?: string | null;
    expected_version_id?: string | null;
    metadata?: Record<string, any>;
    commitMessage?: string;
    isEdit?: boolean;
}

export function isExplicitPublishedAtNull(data: any): boolean {
    return data?.publishedAt === null || data?.published_at === null;
}

export function assertExpectedVersionMatch(existing: { current_version_id?: string | null } | null | undefined, expectedVersionId?: unknown): void {
    const exp = typeof expectedVersionId === 'string' ? expectedVersionId.trim() : '';
    if (exp && existing?.current_version_id && existing.current_version_id !== exp) {
        throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
    }
}

const ALIAS_FORBIDDEN_PREFIXES = new Set([
    'admin', 'api', 'shared', 'assets', 'content', 'theme', 'commercial', 'cdn-cgi', '.well-known'
]);

export function normalizePublishedAtInput(raw: unknown, existingVal?: string | null, timeZone = '+08:00'): string | undefined {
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

export function normalizeAliasesList(raw: unknown, canonicalPath?: string): string[] {
    const rawItems: string[] = Array.isArray(raw)
        ? raw.map(v => String(v ?? ''))
        : (typeof raw === 'string' ? raw.split(/[\r\n,]+/) : []);
    const normCanonical = canonicalPath ? normalizeRoutePath(canonicalPath) : '';
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of rawItems) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const norm = normalizeRoutePath(trimmed);
        const firstSeg = norm.slice(1).split('/')[0]?.toLowerCase() || '';
        if (RESERVED_SYSTEM_EXACT_SET.has(norm.toLowerCase()) || ALIAS_FORBIDDEN_PREFIXES.has(firstSeg)) continue;
        if (normCanonical && norm === normCanonical) continue;
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
        }
    }
    return out;
}

export type SaveNodePayload = SaveEntityPayload;

export interface SaveEntityResult {
    id: string;
    nodeId: string;
    versionId: string;
    versionNumber: number;
    isEdit: boolean;
    unchanged: boolean;
    siteId: string;
    slug: string;
    title: string;
    type: string;
    locale: string;
    status: ArticleStatus;
    extraDirtyPaths?: string[];
    extraPurgePaths?: string[];
    oldTranslationGroupId?: string | null;
    translationGroupId?: string | null;
    isTemplate?: boolean;
    publishedAt?: string | null;
    visibility?: string;
    metadata?: Record<string, any>;
}

export type SaveNodeResult = SaveEntityResult;

export async function resolveActiveSiteId(dal: DAL, candidateSiteId?: string): Promise<string> {
    if (candidateSiteId && candidateSiteId.trim()) {
        return candidateSiteId.trim();
    }
    const masterId = await resolveMasterSiteId(dal.db);
    if (masterId) return masterId;
    const defaultSite = await dal.findFirstActiveSite();
    return defaultSite?.id || 'site_default';
}

export function assertAdminUser(ctx: HookContext<any>): void {
    if (!isSiteAdminUser(ctx.user)) {
        throw new Error('UNAUTHORIZED_ACCESS_REQUIRED');
    }
}

export async function assertSiteAdmin(dal: DAL, siteId: string, user?: AuthenticatedUser | null): Promise<void> {
    if (!user) {
        throw new Error('SECURITY_UNAUTHORIZED: Authentication required.');
    }
    if (user.auth_provider === 'api_token') {
        if (user.token_site_id !== siteId) {
            throw new Error(`SECURITY_UNAUTHORIZED: API token is not scoped to site "${siteId}".`);
        }
        return;
    }
    if (user.global_role !== 'superadmin') {
        const memberRole = await findSiteMemberRole(dal.db, siteId, user.id);
        if (memberRole !== 'admin') {
            throw new Error(`SECURITY_UNAUTHORIZED: User "${user.id}" is not an authorized administrator of site "${siteId}".`);
        }
    }
}

export async function requireScopedSiteAdmin(ctx: HookContext<any>, explicitSiteId?: string): Promise<string> {
    const siteId = await resolveActiveSiteId(ctx.dal, explicitSiteId ?? ctx.data?.siteId ?? ctx.siteId);
    await assertSiteAdmin(ctx.dal, siteId, ctx.user);
    return siteId;
}

const OPTIONAL_EMPTY_META_KEYS = [
    'source_url', 'og_image', 'cover_image', 'cover_image_url', 'canonical_url',
    'robots', 'template_id', 'template_slug', 'template_page_id',
    'seo_title', 'seo_description', 'redirect_url', 'access_permission', 'tags', 'keywords'
] as const;

export function pruneEmptyOptionalMetaFields(meta: Record<string, any>): void {
    if (!meta || typeof meta !== 'object') return;
    if (meta.folder !== undefined) {
        const cleanFolder = String(meta.folder || '').trim();
        if (!cleanFolder || cleanFolder === '/') delete meta.folder;
        else meta.folder = cleanFolder;
    }
    for (const optKey of OPTIONAL_EMPTY_META_KEYS) {
        const val = meta[optKey];
        if ((typeof val === 'string' && !val.trim()) || (Array.isArray(val) && val.length === 0)) {
            delete meta[optKey];
        }
    }
}

export function normalizeEntitySlug(rawSlugInput: string | undefined, defaultPrefix: string): string {
    const kind: SlugEntityKind = defaultPrefix === 'page'
        ? 'page'
        : (defaultPrefix === 'micro' ? 'micro' : (defaultPrefix === 'dataset' ? 'dataset' : (defaultPrefix === 'theme' ? 'theme' : 'article')));
    const clean = normalizeContentSlug(rawSlugInput, kind);
    return clean || nanoId(defaultPrefix, 8);
}

/** Compile micro markdown consistently with active theme components and resolved wiki targets. */
export async function compileMicroMarkdownHtml(
    dal: DAL,
    siteId: string,
    contentRaw: string,
    locale?: string | null,
    defaultLocale?: string | null,
    themeMetadata?: any
): Promise<string> {
    const resolvedThemeMeta = themeMetadata !== undefined
        ? themeMetadata
        : (await findPublishedTheme(dal.db, siteId).catch(() => null))?.metadata;
    const wikiSlugs = extractWikiSlugs(contentRaw);
    const targetPathMap = wikiSlugs.length > 0
        ? await resolveWikiLinkTargetsMap(dal.db, siteId, wikiSlugs, locale || defaultLocale || 'zh-CN', defaultLocale || 'zh-CN')
        : undefined;
    return processThemeMarkdownComponents(contentRaw, resolvedThemeMeta, {
        currentLocale: locale || defaultLocale || 'zh-CN',
        defaultLocale: defaultLocale || 'zh-CN',
        targetPathMap
    });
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

    if (!content) return;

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
    const normTg = normalizeTranslationGroupKey(params.rawExplicitTg);
    let finalTgId: string;
    if (normTg) {
        finalTgId = normTg;
    } else if (!params.isEdit) {
        finalTgId = nanoId('tg', 8).toLowerCase();
    } else {
        const prevTg = String(params.existingTgId || '').trim();
        if (!params.hasExplicitTgField) {
            finalTgId = prevTg || nanoId('tg', 8).toLowerCase();
        } else if (prevTg && await shouldDetachIntoFreshTranslationGroup(dal.db, params.siteId, prevTg, params.entityId)) {
            finalTgId = nanoId('tg', 8).toLowerCase();
        } else {
            finalTgId = prevTg || nanoId('tg', 8).toLowerCase();
        }
    }

    await assertTranslationGroupConstraints(dal.db, {
        siteId: params.siteId,
        entityType: params.entityType,
        entityId: params.isEdit ? params.entityId : null,
        translationGroupId: finalTgId,
        locale: params.locale,
        pageType: params.pageType
    });

    return finalTgId;
}

export async function syncSavedEntityCacheAfterHook(
    ctx: HookContext<SaveEntityPayload, SaveEntityResult>
): Promise<void> {
    const res = ctx.result;
    if (!res || res.unchanged) return;

    const db = ctx.dal.db;
    const isMicro = res.type === 'micro';
    const explicitTgId = ctx.data?.translationGroupId ?? ctx.data?.metadata?.translation_group_id ?? res.metadata?.translation_group_id ?? null;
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

    if (ctx.meta?.skipSyncCompile) {
        if (isMicro) {
            await markRoutesDirtyByDependency(db, res.siteId, ['micro:*'], ['/']);
            return;
        }
        const peerPaths = await markTranslationGroupPeersDirty(db, res.siteId, res.nodeId, tgUnion);
        await markSiteRoutesDirty(
            db,
            res.siteId,
            [normPath, ...peerPaths, ...extraDirty, ...CORE_SYSTEM_FEED_PATHS, ...buildAllCatalogFeedPaths()],
            { purgeEverything: isTemplate }
        );
        if (extraPurge.length > 0) {
            await purgeEdgeAndZoneCache(db, res.siteId, extraPurge);
        }
        if (res.type === 'article') {
            await markRoutesDirtyByDependency(db, res.siteId, ['article:*'], []);
        }
        return;
    }

    const site = await ctx.dal.findSiteById(res.siteId);
    if (!site) return;

    site.settings = parseJson<Record<string, any>>(site.settings, {});

    if (isMicro) {
        await markRoutesDirtyByDependency(db, res.siteId, ['micro:*'], ['/']);
        await compileAndSaveSiteRoute(db, site, '/', ctx.host);
        await purgeEdgeAndZoneCache(db, res.siteId, buildSiteFeedAndSystemPaths(site));
        return;
    }

    const normalizedVis = normalizeContentVisibility(
        ctx.data?.visibility ?? res.visibility,
        ctx.data?.metadata?.access_permission ?? res.metadata?.access_permission
    );
    const isRestricted = normalizedVis !== 'public';
    const isSensitive = normalizedVis === 'password' || normalizedVis === 'private' || normalizedVis === 'api_only';
    const peerPaths = tgUnion.length > 0
        ? await markTranslationGroupPeersDirty(db, res.siteId, res.nodeId, tgUnion)
        : ((!isTemplate && !isRestricted) ? await markTranslationGroupPeersDirty(db, res.siteId, res.nodeId) : []);

    if (res.type === 'article') {
        // Mark other article:* dependents dirty before recompiling self and home so fresh self-routes with @api:backlinks stay clean (is_dirty = 0).
        await markRoutesDirtyByDependency(db, res.siteId, ['article:*'], []);
    }

    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const localizedSelfPath = buildLocalizedRoutePath(normPath, res.locale || siteDefaultLocale, siteDefaultLocale);
    const timeZone = String(ctx.data?.timezone || '').trim() || getUserTimezone(ctx.user, site);

    const clearPub = isExplicitPublishedAtNull(ctx.data);
    const effectivePubAtRaw = res.publishedAt !== undefined
        ? (res.publishedAt || '')
        : (clearPub ? '' : String(ctx.data?.publishedAt ?? ctx.data?.published_at ?? ctx.data?.metadata?.scheduled_at ?? res.metadata?.scheduled_at ?? '').trim());
    const normPubIso = effectivePubAtRaw ? normalizePublishedAtInput(effectivePubAtRaw, undefined, timeZone) : undefined;
    const isFutureScheduled = Boolean(normPubIso && Date.parse(normPubIso) > Date.now());

    if (res.status === 'published' && !isTemplate && normalizedVis !== 'api_only' && !isFutureScheduled) {
        if (!isSensitive) {
            await compileAndSaveSiteRoute(db, site, localizedSelfPath, ctx.host);
        }
    } else if (res.status !== 'published' || normalizedVis === 'api_only' || isTemplate || isFutureScheduled) {
        await removeEntityFromSiteRoutes(db, res.siteId, res.nodeId);
    }

    if (normPath !== '/') {
        await compileAndSaveSiteRoute(db, site, '/', ctx.host);
    }
    if (extraDirty.length > 0) {
        await markSiteRoutesDirty(db, res.siteId, extraDirty);
    }
    await rebuildSiteSitemapRoute(db, site, ctx.host);
    invalidateSiteMemoryCache(res.siteId);
    const descendantPaths = (!isTemplate && normPath !== '/')
        ? await markDescendantRoutesDirty(db, res.siteId, localizedSelfPath)
        : [];
    const localizedFeedPaths = res.locale
        ? [
            buildLocalizedRoutePath('/feed.xml', res.locale, siteDefaultLocale),
            buildLocalizedRoutePath('/feed.json', res.locale, siteDefaultLocale),
            buildLocalizedRoutePath('/rss.xml', res.locale, siteDefaultLocale)
        ]
        : [];
    await purgeEdgeAndZoneCache(
        db,
        res.siteId,
        Array.from(new Set([normPath, localizedSelfPath, ...descendantPaths, ...peerPaths, ...extraDirty, ...extraPurge, ...localizedFeedPaths, ...buildSiteFeedAndSystemPaths(site)])),
        { purgeEverything: isTemplate, requestHost: ctx.host }
    );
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
    const metaObj = params.meta || {};
    const vis = normalizeContentVisibility(params.visibility, metaObj.access_permission);
    const isTemplate = params.entityType === 'page' && metaObj.page_type === 'template';
    const isRedirect = params.entityType === 'page' && metaObj.page_type === 'redirect';
    const nowIso = new Date().toISOString();
    const pubIso = params.publishedAt ? String(params.publishedAt).replace(' ', 'T') : '';
    const isFuture = Boolean(pubIso && pubIso > nowIso);
    const isLive = params.status === 'published' && !isTemplate && vis !== 'api_only' && !isFuture;

    if (!isLive) {
        return {
            statements: [buildDeleteEntitySiteRoutesStatement(db, params.siteId, params.entityId)],
            aliasPaths: [],
            isLive: false,
            isRedirect
        };
    }

    const tgId = params.translationGroupId || metaObj.translation_group_id || null;
    const statements: D1PreparedStatement[] = [];
    if (params.purgeOtherRoutes) {
        statements.push(buildDeleteOtherSiteRoutesStatement(db, params.siteId, params.entityId, params.localizedPath));
    }
    statements.push(buildUpsertSiteRouteStatement(db, {
        siteId: params.siteId,
        path: params.localizedPath,
        entityType: isRedirect ? 'redirect' : params.entityType,
        entityId: params.entityId,
        locale: params.locale,
        translationGroupId: tgId,
        title: params.title || 'Untitled',
        renderedHtml: null,
        statusCode: isRedirect ? (parseInt(metaObj.redirect_code) || 302) : 200,
        visibility: vis,
        redirectTarget: isRedirect ? (metaObj.redirect_url || '/') : null,
        isDirty: isRedirect ? 0 : 1
    }));

    const aliasPaths = !isRedirect ? normalizeAliasesList(metaObj.aliases, params.localizedPath) : [];
    for (const aliasPath of aliasPaths) {
        statements.push(buildUpsertSiteRouteStatement(db, {
            siteId: params.siteId,
            path: aliasPath,
            entityType: 'redirect',
            entityId: params.entityId,
            locale: params.locale,
            translationGroupId: tgId,
            title: params.title || 'Untitled',
            renderedHtml: null,
            statusCode: 301,
            visibility: vis,
            redirectTarget: params.localizedPath,
            isDirty: 0
        }));
    }

    return { statements, aliasPaths, isLive: true, isRedirect };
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
    const tplSlugRef = String(rawMeta.template_slug ?? rawMeta.templateSlug ?? raw.template_slug ?? rawLegacyMeta.template_slug ?? '').trim();
    const tplIdRef = String(rawMeta.template_id ?? rawMeta.template_page_id ?? raw.template_id ?? rawLegacyMeta.template_id ?? rawLegacyMeta.template_page_id ?? '').trim();
    if (tplSlugRef) {
        const tplMatch = await findPageLookupTargetBySlug(db, siteId, tplSlugRef, 'template', locale);
        if (tplMatch) return { id: tplMatch.id, slug: tplMatch.slug };
    } else if (tplIdRef) {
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
    if (!node || !node.slug) return;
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
    const existingVis = normalizeContentVisibility(node.visibility, existingMeta.access_permission);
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

export function denyCrossSite(): never {
    throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
}

export function assertPresent<T>(val: T | null | undefined): T {
    if (!val) denyCrossSite();
    return val;
}
