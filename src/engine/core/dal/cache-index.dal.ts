import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Site } from '../../types';
import { findSiteById, resolveSitePublicName } from './sites.dal';
import { resolveEffectiveDomain } from '../url';
import { t, buildLocalizedRoutePath, normalizeLocaleCode, getLocaleShortPrefix, resolveLocaleFromPathSegment, isFutureUtcTimestamp } from '../i18n';
import { parseJson, normalizeSitemapChangefreq, sanitizeRedirectTarget } from '../utils';
import { isReservedSystemPath, isParameterizedPageSlug, EDITABLE_ERROR_ROUTE_PATHS } from '../../../shared/content-rules';
import { isRestrictedAccess, normalizeContentVisibility, buildPageTypeNotInSqlPredicate } from './content-common';
import {
    normalizeRoutePath,
    inspectSpecialRoute,
    buildSpecialRouteCacheRequest,
    putSpecialRouteToEdgeCache,
    matchSpecialRouteFromEdgeCache,
    renderFallbackErrorHtml,
    type SpecialRouteCheckResult
} from './route-fallback.dal';
import {
    rebuildSiteSitemapRoute,
    renderRichSitemapXml,
    rebuildSiteFeedRoute,
    rebuildSiteLlmTxtRoute
} from './site-feeds.dal';
import {
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildMarkSitemapRouteDirtyStatement,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    mutateAndFlushRoutes,
    isAggregateSystemRoutePath,
    buildAllCatalogFeedPaths,
    buildSiteFeedAndSystemPaths,
    RESERVED_SYSTEM_EXACT_SET,
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded,
    purgeEdgeAndZoneCache,
    invalidateSiteCache,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    markDescendantRoutesDirty,
    markTranslationGroupPeersDirty,
    type SiteCacheInvalidationIntent
} from './cache-purge.dal';

export {
    normalizeRoutePath,
    normalizeAliasesList,
    inspectSpecialRoute,
    buildSpecialRouteCacheRequest,
    putSpecialRouteToEdgeCache,
    matchSpecialRouteFromEdgeCache,
    renderFallbackErrorHtml,
    rebuildSiteSitemapRoute,
    renderRichSitemapXml,
    rebuildSiteFeedRoute,
    rebuildSiteLlmTxtRoute,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildMarkSitemapRouteDirtyStatement,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    mutateAndFlushRoutes,
    isAggregateSystemRoutePath,
    buildAllCatalogFeedPaths,
    buildSiteFeedAndSystemPaths,
    RESERVED_SYSTEM_EXACT_SET,
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded,
    purgeEdgeAndZoneCache,
    invalidateSiteCache,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    markDescendantRoutesDirty,
    markTranslationGroupPeersDirty,
    type SiteCacheInvalidationIntent,
    type SpecialRouteCheckResult
};

function normalizeAliasesList(raw: unknown, canonicalPath?: string): string[] {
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
        if (isReservedSystemPath(norm, { includeErrorPages: true, includeRoot: true })) continue;
        if (normCanonical && norm === normCanonical) continue;
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
        }
    }
    return out;
}

export interface CacheIndexRebuildNodeRow {
    id: string;
    slug: string;
    type: string;
    locale: string;
    visibility?: string | null;
    translation_group_id?: string | null;
    title: string;
    summary?: string | null;
    cover_image_url?: string | null;
    metadata?: string | null;
    updated_at: string;
    published_at?: string | null;
}

export interface SitemapImageItem {
    loc: string;
    title?: string;
    caption?: string;
}

export interface SiteCacheEntry {
    path: string;
    version: number;
    updated_at: string;
    entity_id?: string;
    type?: string;
    title?: string;
    locale?: string;
    translations?: Array<{ locale: string; path: string }>;
    images?: SitemapImageItem[];
    changefreq?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
    priority?: number;
}

export type SiteCacheIndex = Record<string, SiteCacheEntry>;

export interface SiteRouteRow {
    id: string;
    site_id: string;
    path: string;
    entity_type: 'home' | 'article' | 'page' | 'redirect' | 'sitemap' | string;
    entity_id: string | null;
    locale: string;
    translation_group_id: string | null;
    title: string | null;
    version: number;
    rendered_html: string | null;
    status_code: number;
    visibility?: string | null;
    redirect_target: string | null;
    is_dirty: number;
    changefreq: string | null;
    priority: number | null;
    images_json: string | null;
    dependencies_json?: string | null;
    created_at: string;
    updated_at: string;
}

export interface UpsertSiteRouteInput {
    id?: string;
    siteId: string;
    path: string;
    entityType: 'home' | 'article' | 'page' | 'redirect' | 'sitemap' | string;
    entityId?: string | null;
    locale?: string;
    translationGroupId?: string | null;
    title?: string | null;
    version?: number;
    renderedHtml?: string | null;
    statusCode?: number;
    visibility?: string;
    redirectTarget?: string | null;
    isDirty?: number;
    changefreq?: string;
    priority?: number;
    images?: SitemapImageItem[];
    dependencies?: Record<string, any> | Array<any>;
}

// Resolve collisions using the final localized canonical path so different locales may share a slug while identical effective URLs are blocked.
export async function assertSiteRouteUnique(
    db: D1Database,
    siteId: string,
    rawPath: string,
    currentEntityId?: string | null,
    locale: string = 'zh-CN',
    siteDefaultLocale?: string,
    excludeEntityIds?: Set<string>
): Promise<string> {
    const specialCheck = inspectSpecialRoute(rawPath, null, locale);
    if (specialCheck.level === 'forbidden') {
        throw new Error(specialCheck.message || t(locale, 'common.error'));
    }

    const defaultLocale = siteDefaultLocale || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';
    const targetLocale = locale || defaultLocale;
    const localizedPath = buildLocalizedRoutePath(specialCheck.normPath, targetLocale, defaultLocale);
    const excludeId = currentEntityId || '';
    const excludedSet = new Set<string>(excludeEntityIds || []);
    if (excludeId) excludedSet.add(excludeId);

    const routeConflict = await db.prepare(`
        SELECT entity_id as id, title, entity_type as type FROM site_routes
        WHERE site_id = ? AND path = ? AND entity_id IS NOT NULL AND entity_id != ?
        LIMIT 10
    `).bind(siteId, localizedPath, excludeId).all<{ id: string; title: string; type: string }>();

    const firstConflict = (routeConflict.results || []).find(r => !excludedSet.has(r.id));
    if (firstConflict) {
        const typeLabel = firstConflict.type === 'article' ? 'article' : (firstConflict.type === 'page' ? 'page' : 'route');
        throw new Error(
            `Same-site route conflict: path [${localizedPath}] is already occupied by ${typeLabel} [${firstConflict.title || firstConflict.id}], please change Slug`
        );
    }

    const bareLocalized = localizedPath === '/' ? '' : localizedPath.slice(1);
    const lastSeg = bareLocalized.split('/').pop() || '';
    const rawBare = specialCheck.normPath === '/' ? '' : specialCheck.normPath.slice(1);
    const rawLastSeg = rawBare.split('/').pop() || '';
    const slugCandidates = Array.from(new Set([
        '/', 'index', '',
        ...(lastSeg ? [lastSeg, `/${lastSeg}`] : []),
        ...(rawLastSeg ? [rawLastSeg, `/${rawLastSeg}`] : []),
        ...(bareLocalized ? [bareLocalized, `/${bareLocalized}`] : []),
        ...(rawBare ? [rawBare, `/${rawBare}`] : [])
    ]));
    const placeholders = slugCandidates.map(() => '?').join(', ');
    const likeLast = lastSeg ? `%/${lastSeg}` : '%';

    const [artCandidates, pageCandidates] = await db.batch([
        db.prepare(`
            SELECT id, title, slug, locale FROM articles
            WHERE site_id = ? AND id != ? AND deleted_at IS NULL AND (slug IN (${placeholders}) OR slug LIKE ?)
        `).bind(siteId, excludeId, ...slugCandidates, likeLast),
        db.prepare(`
            SELECT id, title, slug, locale FROM pages
            WHERE site_id = ? AND id != ? AND deleted_at IS NULL
              AND ${buildPageTypeNotInSqlPredicate('', ['template'])}
              AND (slug IN (${placeholders}) OR slug LIKE ?)
        `).bind(siteId, excludeId, ...slugCandidates, likeLast)
    ]);

    for (const art of (artCandidates.results || []) as Array<{ id: string; title: string; slug: string; locale?: string }>) {
        if (excludedSet.has(art.id)) continue;
        const artLocalized = buildLocalizedRoutePath(normalizeRoutePath(art.slug), art.locale || defaultLocale, defaultLocale);
        if (artLocalized === localizedPath) {
            throw new Error(
                `Same-site route conflict: path [${localizedPath}] is already occupied by article [${art.title || art.id}], please change Slug`
            );
        }
    }

    const pageRows = (pageCandidates.results || []) as Array<{ id: string; title: string; slug: string; locale?: string }>;
    for (const pg of pageRows) {
        if (excludedSet.has(pg.id)) continue;
        const pageRaw = normalizeRoutePath(pg.slug);
        const pageLocalized = buildLocalizedRoutePath(pageRaw, pg.locale || defaultLocale, defaultLocale);
        if (pageLocalized === localizedPath) {
            throw new Error(
                `Same-site route conflict: path [${localizedPath}] is already occupied by page [${pg.title || pg.id}], please change Slug`
            );
        }
    }

    return localizedPath;
}

export function buildUpsertSiteRouteStatement(db: D1Database, input: UpsertSiteRouteInput): D1PreparedStatement {
    const normPath = normalizeRoutePath(input.path);
    const sanitizedSlug = normPath === '/' ? 'home' : normPath.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pathHash = normPath.length > 40
        ? `_${Array.from(normPath).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 0).toString(36)}`
        : '';
    const routeId = input.id || `sr_${input.siteId}_${sanitizedSlug.slice(0, 40)}${pathHash}`;
    const imagesJson = input.images === undefined
        ? null
        : (input.images.length > 0 ? JSON.stringify(input.images) : '[]');
    const dependenciesJson = input.dependencies ? JSON.stringify(input.dependencies) : null;

    const isSystemHiddenRoute = isAggregateSystemRoutePath(normPath)
        || input.entityType === 'sitemap'
        || input.entityType === 'error';
    const rawVisibility = input.visibility
        ? normalizeContentVisibility(input.visibility)
        : (isSystemHiddenRoute ? 'unlisted' : 'public');
    const resolvedVisibility = isSystemHiddenRoute && !input.visibility ? 'unlisted' : rawVisibility;
    const isSensitive = resolvedVisibility === 'password' || resolvedVisibility === 'private';
    const safeRenderedHtml = isSensitive ? null : (input.renderedHtml ?? null);
    const safeIsDirty = isSensitive ? 1 : (input.isDirty ?? 1);

    return db.prepare(`
        INSERT INTO site_routes (
            id, site_id, path, entity_type, entity_id, locale, translation_group_id,
            title, version, rendered_html, status_code, visibility, redirect_target, is_dirty,
            changefreq, priority, images_json, dependencies_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(site_id, path) DO UPDATE SET
            entity_type = excluded.entity_type, entity_id = excluded.entity_id, locale = excluded.locale,
            translation_group_id = excluded.translation_group_id, title = excluded.title, version = site_routes.version + 1,
            rendered_html = excluded.rendered_html, status_code = excluded.status_code, visibility = excluded.visibility,
            redirect_target = excluded.redirect_target,
            is_dirty = excluded.is_dirty, changefreq = excluded.changefreq, priority = excluded.priority,
            images_json = COALESCE(excluded.images_json, site_routes.images_json),
            dependencies_json = COALESCE(excluded.dependencies_json, site_routes.dependencies_json),
            updated_at = excluded.updated_at
    `).bind(
        routeId, input.siteId, normPath, input.entityType, input.entityId ?? null,
        input.locale || 'zh-CN', input.translationGroupId ?? null, input.title ?? null,
        input.version ?? 1, safeRenderedHtml, input.statusCode ?? 200,
        resolvedVisibility, input.redirectTarget ?? null, safeIsDirty,
        input.changefreq || (normPath === '/' ? 'daily' : 'weekly'),
        input.priority ?? (normPath === '/' ? 1.0 : input.entityType === 'article' ? 0.8 : 0.6),
        imagesJson,
        dependenciesJson, new Date().toISOString()
    );
}

export async function findSiteRouteCandidatesByPaths(
    db: D1Database,
    siteId: string,
    rawPaths: string[]
): Promise<SiteRouteRow[]> {
    const cleanPaths = Array.from(new Set(
        rawPaths
            .map(p => (p === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(p)))
            .filter(Boolean)
    ));
    if (cleanPaths.length === 0) return [];
    const out: SiteRouteRow[] = [];
    try {
        for (let i = 0; i < cleanPaths.length; i += 80) {
            const slice = cleanPaths.slice(i, i + 80);
            const ph = slice.map(() => '?').join(', ');
            const { results } = await db.prepare(
                `SELECT * FROM site_routes WHERE site_id = ? AND path IN (${ph})`
            ).bind(siteId, ...slice).all<SiteRouteRow>();
            if (results?.length) out.push(...results);
        }
        return out;
    } catch {
        return out;
    }
}

export async function findSiteRouteByPath(
    db: D1Database,
    siteId: string,
    rawPath: string
): Promise<SiteRouteRow | null> {
    const normPath = rawPath === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(rawPath);
    try {
        return await db.prepare(`SELECT * FROM site_routes WHERE site_id = ? AND path = ? LIMIT 1`).bind(siteId, normPath).first<SiteRouteRow>();
    } catch {
        return null;
    }
}

export async function findSiteRoutePathsBySite(
    db: D1Database,
    siteId: string
): Promise<string[]> {
    try {
        const { results } = await db.prepare(`SELECT path FROM site_routes WHERE site_id = ?`).bind(siteId).all<{ path: string }>();
        return (results || []).map(r => r.path).filter(Boolean);
    } catch {
        return [];
    }
}

export async function getSiteRouteCompileStats(
    db: D1Database,
    siteId: string
): Promise<{ total: number; dirty: number }> {
    try {
        const row = await db.prepare(
            `SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN is_dirty = 1 THEN 1 ELSE 0 END), 0) as dirty
             FROM site_routes WHERE site_id = ?`
        ).bind(siteId).first<{ total: number; dirty: number | null }>();
        return {
            total: Number(row?.total || 0),
            dirty: Number(row?.dirty || 0)
        };
    } catch {
        return { total: 0, dirty: 0 };
    }
}

export async function removeEntityFromSiteRoutes(
    db: D1Database,
    siteId: string,
    entityId: string
): Promise<void> {
    await mutateAndFlushRoutes(db, siteId, [buildDeleteEntitySiteRoutesStatement(db, siteId, entityId)], true);
}

export interface EntitySiteRouteSyncParams {
    siteId: string;
    entityId: string;
    entityType: string;
    localizedPath: string;
    barePath?: string;
    locale: string;
    translationGroupId?: string | null;
    title?: string;
    visibility?: string | null;
    status?: string | null;
    publishedAt?: string | null;
    meta?: Record<string, any>;
    normalizedAliases?: string[];
    purgeOtherRoutes?: boolean;
    changefreq?: string;
    priority?: number;
    dirtyMode?: 'none' | 'sitemap' | 'home_sitemap' | 'template';
    touchSiteUpdatedAt?: boolean;
    nowIso?: string;
}

/** Single-source entity save/restore sync pipeline for `site_routes`, 301 aliases, and dirty markers. */
export function buildEntitySiteRouteSyncStatementsInDb(
    db: D1Database,
    params: EntitySiteRouteSyncParams
): { statements: D1PreparedStatement[]; aliasPaths: string[]; isLive: boolean; isRedirect: boolean } {
    const metaObj = params.meta || {};
    const nowIso = params.nowIso || new Date().toISOString();
    const normBare = params.barePath ? normalizeRoutePath(params.barePath) : normalizeRoutePath(params.localizedPath);
    const vis = normalizeContentVisibility(params.visibility);
    const isTemplate = params.entityType === 'page' && metaObj.page_type === 'template';
    const isParamPage = params.entityType === 'page' && isParameterizedPageSlug(params.localizedPath);
    const isRedirect = params.entityType === 'page' && metaObj.page_type === 'redirect';
    const isSpecialStatusPage = params.entityType === 'page' && EDITABLE_ERROR_ROUTE_PATHS.has(normBare.toLowerCase());
    const effectiveVis = isSpecialStatusPage ? 'unlisted' : vis;
    const isFuture = isFutureUtcTimestamp(params.publishedAt, nowIso);
    const isLive = params.status === 'published' && !isTemplate && !isParamPage && vis !== 'api_only' && !isFuture;

    const aliasPaths = (isLive && !isRedirect && !isSpecialStatusPage)
        ? (params.normalizedAliases !== undefined ? params.normalizedAliases : normalizeAliasesList(metaObj.aliases, params.localizedPath))
        : [];
    const keepPaths = (isLive && !isRedirect) ? [params.localizedPath, ...aliasPaths] : [params.localizedPath];
    const statements: D1PreparedStatement[] = [];
    if (params.purgeOtherRoutes) {
        statements.push(buildDeleteOtherSiteRoutesStatement(db, params.siteId, params.entityId, keepPaths));
    }

    if (!isLive) {
        statements.push(buildDeleteEntitySiteRoutesStatement(db, params.siteId, params.entityId));
    } else {
        const tgId = params.translationGroupId || null;
        const resolvedStatusCode = isRedirect
            ? (String(metaObj.redirect_code) === '301' ? 301 : 302)
            : (normBare === '/404' ? 404 : (normBare === '/500' ? 500 : ((normBare === '/503' || normBare === '/maintenance') ? 503 : 200)));

        statements.push(buildUpsertSiteRouteStatement(db, {
            siteId: params.siteId,
            path: params.localizedPath,
            entityType: isRedirect ? 'redirect' : params.entityType,
            entityId: params.entityId,
            locale: params.locale,
            translationGroupId: tgId,
            title: params.title || 'Untitled',
            renderedHtml: null,
            statusCode: resolvedStatusCode,
            visibility: effectiveVis,
            redirectTarget: isRedirect ? sanitizeRedirectTarget(metaObj.redirect_url) : null,
            isDirty: isRedirect ? 0 : 1,
            changefreq: params.changefreq || (normBare === '/' ? 'daily' : 'weekly'),
            priority: params.priority ?? (normBare === '/' ? 1.0 : (params.entityType === 'article' ? 0.8 : 0.6))
        }));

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
                visibility: effectiveVis,
                redirectTarget: params.localizedPath,
                isDirty: 0
            }));
        }
    }

    const dirtyMode = params.dirtyMode || 'none';
    if (dirtyMode === 'template') {
        statements.push(buildMarkAllNonRedirectSiteRoutesDirtyStatement(db, params.siteId, nowIso));
    } else if (dirtyMode === 'home_sitemap') {
        statements.push(buildMarkHomeAndSitemapRoutesDirtyStatement(db, params.siteId, nowIso));
    } else if (dirtyMode === 'sitemap') {
        statements.push(buildMarkSitemapRouteDirtyStatement(db, params.siteId, nowIso));
    }
    if (params.touchSiteUpdatedAt) {
        statements.push(buildTouchSiteUpdatedAtStatement(db, params.siteId, nowIso));
    }

    return { statements, aliasPaths, isLive, isRedirect };
}

export interface CompiledRoutePersistInput {
    siteId: string;
    siteName: string;
    path: string;
    existingRoute?: SiteRouteRow | null;
    fallbackLocale: string;
    allowPersist?: boolean;
    forceDelete404?: boolean;
    preserveExistingMeta?: boolean;
    renderResult: {
        html?: string | null;
        status: number;
        redirectUrl?: string | null;
        entityId?: string | null;
        entityType?: string | null;
        visibility?: string | null;
        title?: string | null;
        locale?: string | null;
        translationGroupId?: string | null;
        dependencies?: string[];
        skipSiteRoutesPersist?: boolean;
    };
}

/** Single-source compiled-route persistence decision shared by precompiler and visitor SWR/MISS writers. */
export function buildCompiledSiteRoutePersistStatement(
    db: D1Database,
    input: CompiledRoutePersistInput
): {
    action: 'delete' | 'upsert' | 'skip';
    statement: D1PreparedStatement | null;
    targetStatusCode: number;
    isSpecial404: boolean;
    isSpecial500: boolean;
    isSpecial503: boolean;
} {
    const normPath = normalizeRoutePath(input.path);
    const isSpecial404 = normPath === '/404';
    const isSpecial500 = normPath === '/500';
    const isSpecial503 = normPath === '/503' || normPath === '/maintenance';
    const isSpecialRoute = isSpecial404 || isSpecial500 || isSpecial503;
    const rr = input.renderResult;
    const existing = input.existingRoute;
    const targetStatusCode = isSpecial404 ? 404 : (isSpecial500 ? 500 : (isSpecial503 ? 503 : rr.status));

    if (rr.status === 404 && !isSpecialRoute) {
        const shouldDel = Boolean(existing || input.forceDelete404);
        return {
            action: 'delete',
            statement: shouldDel ? buildDeleteSiteRouteByPathStatement(db, input.siteId, normPath) : null,
            targetStatusCode,
            isSpecial404,
            isSpecial500,
            isSpecial503
        };
    }

    if (input.allowPersist === false || rr.skipSiteRoutesPersist || rr.entityType === 'micro') {
        return { action: 'skip', statement: null, targetStatusCode, isSpecial404, isSpecial500, isSpecial503 };
    }

    const rawVis = input.preserveExistingMeta
        ? (rr.visibility || existing?.visibility || (isSpecialRoute ? 'unlisted' : 'public'))
        : (rr.visibility || existing?.visibility || (isSpecialRoute ? 'unlisted' : 'public'));
    const resolvedVis = normalizeContentVisibility(rawVis);
    const isSensitive = resolvedVis === 'password' || resolvedVis === 'private' || resolvedVis === 'api_only';
    if (!rr.html || isSensitive || (targetStatusCode !== 200 && targetStatusCode !== 301 && targetStatusCode !== 302 && !isSpecialRoute)) {
        return { action: 'skip', statement: null, targetStatusCode, isSpecial404, isSpecial500, isSpecial503 };
    }

    const stmt = buildUpsertSiteRouteStatement(db, {
        id: existing?.id,
        siteId: input.siteId,
        path: normPath,
        entityType: rr.redirectUrl ? 'redirect' : (rr.entityType || (existing?.entity_type && existing.entity_type !== 'home' ? existing.entity_type : 'page')),
        entityId: rr.entityId || (existing?.entity_id && existing.entity_id !== 'home' ? existing.entity_id : null),
        locale: (input.preserveExistingMeta ? (existing?.locale || rr.locale) : (rr.locale || existing?.locale)) || input.fallbackLocale,
        translationGroupId: (input.preserveExistingMeta ? existing?.translation_group_id : (rr.translationGroupId || existing?.translation_group_id)) || null,
        title: rr.title || existing?.title || input.siteName,
        renderedHtml: rr.html,
        statusCode: targetStatusCode,
        visibility: isSpecialRoute ? 'unlisted' : resolvedVis,
        redirectTarget: rr.redirectUrl || null,
        isDirty: 0,
        changefreq: existing?.changefreq || (normPath === '/' ? 'daily' : 'weekly'),
        priority: existing?.priority ?? (normPath === '/' ? 1.0 : (isSpecialRoute ? 0.2 : 0.8)),
        dependencies: Array.isArray(rr.dependencies) ? rr.dependencies : []
    });

    return { action: 'upsert', statement: stmt, targetStatusCode, isSpecial404, isSpecial500, isSpecial503 };
}

export async function compileAndSaveSiteRoute(
    db: D1Database,
    site: Site,
    rawPath: string,
    host?: string,
    env?: any
): Promise<{ html: string; status: number; redirectUrl?: string }> {
    const normPath = normalizeRoutePath(rawPath);
    const targetHost = resolveEffectiveDomain(site.primary_domain, host);
    const defaultLocale = site.default_locale || 'zh-CN';
    const existing = await findSiteRouteByPath(db, site.id, normPath);

    const firstSeg = (normPath.slice(1).split('/')[0] || '').toLowerCase();
    const prefixLocale = resolveLocaleFromPathSegment(firstSeg);
    const locale = (normPath === '/' && !prefixLocale)
        ? defaultLocale
        : (existing?.locale || prefixLocale || defaultLocale);
    const expectedPrefix = normalizeLocaleCode(locale) !== normalizeLocaleCode(defaultLocale)
        ? getLocaleShortPrefix(locale)
        : '';
    const hasExpectedPrefix = Boolean(expectedPrefix && (normPath === `/${expectedPrefix}` || normPath.startsWith(`/${expectedPrefix}/`)));
    const renderPath = hasExpectedPrefix ? (normPath.slice(expectedPrefix.length + 1) || '/') : normPath;

    const { renderDynamicVisitorPage } = await import('../../render');
    const renderResult = await renderDynamicVisitorPage(db, site, renderPath, targetHost, locale, undefined, false, undefined, {
        requestPath: normPath,
        hasExplicitLocalePrefix: hasExpectedPrefix,
        env
    });

    const persisted = buildCompiledSiteRoutePersistStatement(db, {
        siteId: site.id,
        siteName: resolveSitePublicName(site),
        path: normPath,
        existingRoute: existing,
        fallbackLocale: locale,
        allowPersist: true,
        forceDelete404: true,
        preserveExistingMeta: true,
        renderResult
    });

    if (persisted.action === 'delete' && persisted.statement) {
        await mutateAndFlushRoutes(db, site.id, [persisted.statement], false);
        return renderResult;
    }

    if (persisted.action === 'upsert' && persisted.statement) {
        try {
            await mutateAndFlushRoutes(db, site.id, [persisted.statement], false);
            if (persisted.isSpecial404 && renderResult.html) {
                await putSpecialRouteToEdgeCache(site.id, '404', renderResult.html, 404, undefined, env);
            } else if (persisted.isSpecial500 && renderResult.html) {
                await putSpecialRouteToEdgeCache(site.id, '500', renderResult.html, 500, undefined, env);
            } else if (persisted.isSpecial503 && renderResult.html) {
                await putSpecialRouteToEdgeCache(site.id, '503', renderResult.html, 503, undefined, env);
            }
        } catch (e) {
            console.warn(`[SiteRoutes] Failed to persist compiled HTML for ${normPath}:`, e);
        }
    }

    return { ...renderResult, status: persisted.targetStatusCode };
}

export async function fetchNodesForCacheIndexRebuild(
    db: D1Database,
    siteId: string
): Promise<CacheIndexRebuildNodeRow[]> {
    const nowIso = new Date().toISOString();
    const { results } = await db.prepare(`
        SELECT id, slug, 'article' as type, locale, visibility, translation_group_id, title, summary, cover_image_url, metadata, updated_at, published_at
        FROM articles
        WHERE site_id = ? AND status = 'published' AND (visibility IS NULL OR visibility != 'api_only') AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
        UNION ALL
        SELECT id, slug, 'page' as type, locale, visibility, translation_group_id, title, summary, cover_image_url, metadata, updated_at, published_at
        FROM pages
        WHERE site_id = ? AND status = 'published' AND (visibility IS NULL OR visibility != 'api_only') AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
        ORDER BY updated_at DESC
    `).bind(siteId, nowIso, siteId, nowIso).all<CacheIndexRebuildNodeRow>();
    return results || [];
}

export async function getOrBuildSiteCacheIndex(
    db: D1Database,
    _kv?: unknown,
    siteId: string = 'site_default'
): Promise<SiteCacheIndex> {
    try {
        const nowIso = new Date().toISOString();
        const [{ results }, countRow] = await Promise.all([
            db.prepare(`
                SELECT id, site_id, path, entity_type, entity_id, locale, translation_group_id, title, version, status_code, visibility, redirect_target, is_dirty, changefreq, priority, images_json, created_at, updated_at
                FROM site_routes
                WHERE site_id = ? AND entity_type IN ('article', 'page')
                  AND (visibility = 'public' OR visibility IS NULL)
                  AND status_code = 200
                ORDER BY priority DESC, updated_at DESC
            `).bind(siteId).all<SiteRouteRow>(),
            db.prepare(`
                SELECT (
                    (SELECT COUNT(*) FROM articles WHERE site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL) +
                    (SELECT COUNT(*) FROM pages WHERE site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND ${buildPageTypeNotInSqlPredicate('', ['template', 'redirect'])} AND LOWER(TRIM(slug, '/')) NOT IN ('404', '500', '503', 'maintenance') AND deleted_at IS NULL)
                ) as published_total
            `).bind(siteId, nowIso, siteId, nowIso).first<{ published_total: number }>()
        ]);

        const expectedPublished = Number(countRow?.published_total || 0);
        if (results && results.length >= expectedPublished && (results.length > 0 || expectedPublished === 0)) {
            return buildCacheIndexFromRouteRows(results);
        }
    } catch (e) {
        console.warn('[SiteRoutes] Reading site_routes failed, rebuilding:', e);
    }
    return await rebuildFullSiteCacheIndex(db, undefined, siteId);
}

function linkPeerTranslations(indexTable: SiteCacheIndex, tgMap: Map<string, Array<{ locale: string; path: string }>>, tgIdLookup: (p: string) => string | undefined) {
    for (const [p, item] of Object.entries(indexTable)) {
        const tgid = tgIdLookup(p);
        if (tgid) {
            const siblings = (tgMap.get(tgid) || []).filter(s => s.path !== p);
            if (siblings.length) item.translations = siblings;
        }
    }
}

function buildCacheIndexFromRouteRows(rows: SiteRouteRow[]): SiteCacheIndex {
    const indexTable: SiteCacheIndex = {};
    const tgMap = new Map<string, Array<{ locale: string; path: string }>>();
    const rowTgMap = new Map<string, string>();

    for (const row of rows) {
        if (
            isAggregateSystemRoutePath(row.path) ||
            (row.entity_type !== 'article' && row.entity_type !== 'page') ||
            (row.visibility && row.visibility !== 'public') ||
            row.status_code !== 200
        ) continue;

        indexTable[row.path] = {
            path: row.path,
            version: row.version || 1,
            updated_at: row.updated_at || new Date().toISOString(),
            entity_id: row.entity_id || undefined,
            type: row.entity_type,
            title: row.title || 'Untitled',
            locale: row.locale || 'zh-CN',
            images: parseJson<SitemapImageItem[] | undefined>(row.images_json, undefined),
            changefreq: (row.changefreq as SiteCacheEntry['changefreq']) || (row.path === '/' ? 'daily' : 'weekly'),
            priority: row.priority ?? (row.path === '/' ? 1.0 : 0.8)
        };

        if (row.translation_group_id) {
            const tgKey = `${row.entity_type}:${row.translation_group_id}`;
            rowTgMap.set(row.path, tgKey);
            const list = tgMap.get(tgKey) || [];
            list.push({ locale: row.locale || 'zh-CN', path: row.path });
            tgMap.set(tgKey, list);
        }
    }

    linkPeerTranslations(indexTable, tgMap, p => rowTgMap.get(p));
    return indexTable;
}

export async function rebuildFullSiteCacheIndex(
    db: D1Database,
    _kv?: unknown,
    siteId: string = 'site_default'
): Promise<SiteCacheIndex> {
    const site = await findSiteById(db, siteId).catch(() => null);
    const siteDefaultLocale = site?.default_locale || 'zh-CN';
    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});
    const siteDeclaredChangefreq = siteSettings?.seo?.changefreq
        ? normalizeSitemapChangefreq(siteSettings.seo.changefreq)
        : undefined;
    const results = await fetchNodesForCacheIndexRebuild(db, siteId);
    const existingRowsRes = await db.prepare(`SELECT * FROM site_routes WHERE site_id = ?`).bind(siteId).all<SiteRouteRow>();
    const existingByPath = new Map<string, SiteRouteRow>();
    for (const r of existingRowsRes.results || []) {
        existingByPath.set(r.path, r);
    }

    const validPaths = new Set<string>(['/sitemap.xml']);
    const batchStmts: D1PreparedStatement[] = [];
    const indexTable: SiteCacheIndex = {};
    const tgMap = new Map<string, Array<{ locale: string; path: string }>>();
    const nodeTgMap = new Map<string, string>();

    for (const row of results) {
        const meta = parseJson<Record<string, any>>(row.metadata, {});
        if (row.type === 'page' && (meta.page_type === 'template' || String(row.slug || '').includes(':'))) continue;
        const nodeVis = normalizeContentVisibility(row.visibility);
        if (nodeVis === 'api_only') continue;

        const bareNormPath = normalizeRoutePath(row.slug);
        const nodeLocale = row.locale || siteDefaultLocale;
        const normPath = buildLocalizedRoutePath(bareNormPath, nodeLocale, siteDefaultLocale);
        validPaths.add(normPath);

        const isRedirect = row.type === 'page' && meta.page_type === 'redirect';
        let statusCode = 200;
        if (isRedirect) {
            statusCode = parseInt(meta.redirect_code) || 302;
        } else if (bareNormPath === '/404') {
            statusCode = 404;
        } else if (bareNormPath === '/500') {
            statusCode = 500;
        } else if (bareNormPath === '/503' || bareNormPath === '/maintenance') {
            statusCode = 503;
        }

        const isSpecialStatusPath = bareNormPath === '/404' || bareNormPath === '/500' || bareNormPath === '/503' || bareNormPath === '/maintenance';
        const effectiveRouteVis = isSpecialStatusPath ? 'unlisted' : nodeVis;
        const isSensitive = effectiveRouteVis === 'password' || effectiveRouteVis === 'private';

        const images: SitemapImageItem[] = [];
        if (effectiveRouteVis === 'public') {
            if (meta.og_image) images.push({ loc: meta.og_image, title: row.title });
            if (row.cover_image_url) images.push({ loc: row.cover_image_url, title: row.title });
        }

        const existing = existingByPath.get(normPath);
        const tgId = row.translation_group_id || null;
        const keepCompiled = !isSensitive
            && existing
            && existing.is_dirty === 0
            && existing.rendered_html
            && existing.entity_id === row.id
            && (existing.visibility || 'public') === effectiveRouteVis
            && (existing.status_code || 200) === statusCode
            && (existing.locale || siteDefaultLocale) === nodeLocale
            && (existing.translation_group_id || null) === (tgId || null)
            && existing.entity_type === (isRedirect ? 'redirect' : row.type);

        batchStmts.push(
            buildUpsertSiteRouteStatement(db, {
                id: existing?.id,
                siteId,
                path: normPath,
                entityType: isRedirect ? 'redirect' : row.type,
                entityId: row.id,
                locale: nodeLocale,
                translationGroupId: tgId,
                title: row.title || 'Untitled',
                renderedHtml: keepCompiled ? existing.rendered_html : null,
                statusCode,
                visibility: effectiveRouteVis,
                redirectTarget: isRedirect ? (meta.redirect_url || '/') : null,
                isDirty: (keepCompiled || isRedirect) ? 0 : 1,
                changefreq: siteDeclaredChangefreq || (bareNormPath === '/' ? 'daily' : 'weekly'),
                priority: bareNormPath === '/' ? 1.0 : (row.type === 'article' ? 0.8 : 0.6),
                images
            })
        );

        if (
            statusCode === 200 &&
            !isRedirect &&
            !isSpecialStatusPath &&
            Array.isArray(meta.aliases)
        ) {
            for (const rawAlias of meta.aliases) {
                const aliasPath = normalizeRoutePath(String(rawAlias || ''));
                if (
                    !aliasPath ||
                    aliasPath === '/' ||
                    aliasPath === normPath ||
                    validPaths.has(aliasPath) ||
                    inspectSpecialRoute(aliasPath).level === 'forbidden'
                ) continue;
                validPaths.add(aliasPath);
                const existingAlias = existingByPath.get(aliasPath);
                batchStmts.push(
                    buildUpsertSiteRouteStatement(db, {
                        id: existingAlias?.id,
                        siteId,
                        path: aliasPath,
                        entityType: 'redirect',
                        entityId: row.id,
                        locale: nodeLocale,
                        translationGroupId: tgId,
                        title: row.title || 'Untitled',
                        renderedHtml: null,
                        statusCode: 301,
                        visibility: effectiveRouteVis,
                        redirectTarget: normPath,
                        isDirty: 0
                    })
                );
            }
        }

        // Only public, indexable 200 routes enter SiteCacheIndex (used to build /sitemap.xml).
        if (
            (row.type === 'article' || row.type === 'page') &&
            effectiveRouteVis === 'public' &&
            statusCode === 200 &&
            !isRedirect &&
            !isSpecialStatusPath
        ) {
            indexTable[normPath] = {
                path: normPath,
                version: (existing?.version || 0) + (keepCompiled ? 0 : 1),
                updated_at: row.updated_at || new Date().toISOString(),
                entity_id: row.id,
                type: row.type,
                title: row.title || 'Untitled',
                locale: nodeLocale,
                images: images.length > 0 ? images : undefined,
                changefreq: siteDeclaredChangefreq || (bareNormPath === '/' ? 'daily' : 'weekly'),
                priority: bareNormPath === '/' ? 1.0 : (row.type === 'article' ? 0.8 : 0.6)
            };

            if (tgId) {
                const tgKey = `${row.type}:${tgId}`;
                nodeTgMap.set(normPath, tgKey);
                const list = tgMap.get(tgKey) || [];
                list.push({ locale: nodeLocale, path: normPath });
                tgMap.set(tgKey, list);
            }
        }
    }

    for (const [pathKey, row] of existingByPath.entries()) {
        const isFallbackErrorRoute = row.entity_type === 'error' && ['/404', '/500', '/503', '/maintenance'].includes(pathKey);
        if (row.entity_type === 'archive') {
            batchStmts.push(db.prepare(`DELETE FROM site_routes WHERE id = ?`).bind(row.id));
        } else if (!validPaths.has(pathKey) && row.entity_type !== 'sitemap' && !isAggregateSystemRoutePath(pathKey) && !isFallbackErrorRoute) {
            batchStmts.push(db.prepare(`DELETE FROM site_routes WHERE id = ?`).bind(row.id));
        }
    }

    for (let i = 0; i < batchStmts.length; i += 45) {
        await db.batch(batchStmts.slice(i, i + 45));
    }

    linkPeerTranslations(indexTable, tgMap, p => nodeTgMap.get(p));

    return indexTable;
}

export async function recompileDirtySiteRoutes(
    db: D1Database,
    siteId: string,
    limit = 25,
    env?: any
): Promise<{ compiledCount: number; syncedCount: number; sitemapUpdated: boolean }> {
    let site: Site | null = null;
    try {
        site = await db.prepare(`SELECT * FROM sites WHERE id = ? LIMIT 1`).bind(siteId).first<Site>();
    } catch {
        return { compiledCount: 0, syncedCount: 0, sitemapUpdated: false };
    }
    if (!site) return { compiledCount: 0, syncedCount: 0, sitemapUpdated: false };

    site.settings = parseJson(site.settings, {});

    const index = await rebuildFullSiteCacheIndex(db, undefined, siteId);
    const syncedCount = Object.keys(index).length;

    const dirtyRoutesRes = await db.prepare(`
        SELECT * FROM site_routes
        WHERE site_id = ? AND (is_dirty = 1 OR rendered_html IS NULL)
          AND entity_type NOT IN ('redirect', 'sitemap', 'error')
          AND (visibility IS NULL OR visibility IN ('public', 'unlisted'))
        ORDER BY priority DESC, updated_at DESC
        LIMIT ?
    `).bind(siteId, limit).all<SiteRouteRow>();

    let compiledCount = 0;
    for (const route of dirtyRoutesRes.results || []) {
        try {
            const res = await compileAndSaveSiteRoute(db, site, route.path, site.primary_domain, env);
            if (res.status === 200) compiledCount++;
        } catch (e) {
            console.warn(`[SiteRoutes] Failed to recompile dirty route ${route.path}:`, e);
        }
    }

    await rebuildSiteSitemapRoute(db, site, site.primary_domain, index);

    if (compiledCount > 0) {
        await mutateAndFlushRoutes(db, siteId, [], false);
    }

    return { compiledCount, syncedCount, sitemapUpdated: true };
}

export async function assertAliasRoutesAvailable(
    db: D1Database,
    siteId: string,
    aliases: string[],
    currentEntityId?: string | null
): Promise<void> {
    if (!aliases || aliases.length === 0) return;
    const excludeId = currentEntityId || '';
    for (let i = 0; i < aliases.length; i += 80) {
        const slice = aliases.slice(i, i + 80);
        const placeholders = slice.map(() => '?').join(', ');
        const conflict = await db.prepare(`
            SELECT path, entity_id, title, entity_type FROM site_routes
            WHERE site_id = ? AND path IN (${placeholders}) AND entity_id IS NOT NULL AND entity_id != ?
            LIMIT 1
        `).bind(siteId, ...slice, excludeId).first<{ path: string; entity_id: string; title?: string; entity_type?: string }>();
        if (conflict) {
            throw new Error(`Same-site route conflict: alias [${conflict.path}] is already occupied by [${conflict.title || conflict.entity_id}]`);
        }
    }
}

export function buildDeleteOtherSiteRoutesStatement(
    db: D1Database,
    siteId: string,
    entityId: string,
    keepPaths: string | string[]
): D1PreparedStatement {
    // Cap keepPaths to <= 80 so total bound params never exceed D1's hard 100-parameter limit.
    const list = (Array.isArray(keepPaths) ? Array.from(new Set(keepPaths.filter(Boolean))) : [keepPaths]).slice(0, 80);
    if (list.length === 0) {
        return buildDeleteEntitySiteRoutesStatement(db, siteId, entityId);
    }
    if (list.length === 1) {
        return db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND entity_id = ? AND path != ?`).bind(siteId, entityId, list[0]);
    }
    const ph = list.map(() => '?').join(', ');
    return db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND entity_id = ? AND path NOT IN (${ph})`).bind(siteId, entityId, ...list);
}

export function buildDeleteEntitySiteRoutesStatement(
    db: D1Database,
    siteId: string,
    entityId: string
): D1PreparedStatement {
    return db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND entity_id = ?`).bind(siteId, entityId);
}

export function buildBatchDeleteEntitySiteRoutesStatement(
    db: D1Database,
    siteId: string,
    entityIds: string[]
): D1PreparedStatement[] {
    if (!entityIds.length) return [];
    const out: D1PreparedStatement[] = [];
    for (let i = 0; i < entityIds.length; i += 40) {
        const chunk = entityIds.slice(i, i + 40);
        const ph = chunk.map(() => '?').join(', ');
        out.push(db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND entity_id IN (${ph})`).bind(siteId, ...chunk));
    }
    return out;
}

export function buildDeleteSiteRouteByPathStatement(
    db: D1Database,
    siteId: string,
    path: string
): D1PreparedStatement {
    return db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND path = ?`).bind(siteId, path);
}

/**
 * Walk site_routes redirect hops to reject self-loops and multi-hop redirect cycles
 * (`/a -> /b -> /a`) before saving redirect pages or path aliases.
 */
export async function detectRedirectCycleForSite(
    db: D1Database,
    siteId: string,
    sourcePaths: string[],
    rawTargetUrl: string,
    excludeEntityId?: string | null
): Promise<boolean> {
    const cleanTarget = String(rawTargetUrl || '').trim();
    if (!cleanTarget || /^https?:\/\//i.test(cleanTarget)) {
        return false;
    }
    const normalizeLocalRedirectPath = (val: string): string => {
        const pathOnly = val.split(/[?#]/)[0] || '/';
        return normalizeRoutePath(pathOnly);
    };
    const sources = new Set(sourcePaths.map((p) => normalizeRoutePath(p)));
    let cursor = normalizeLocalRedirectPath(cleanTarget);
    if (sources.has(cursor)) {
        return true;
    }

    const visited = new Set<string>(sources);
    const MAX_REDIRECT_HOPS = 10;
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
        if (visited.has(cursor)) {
            return true;
        }
        visited.add(cursor);
        const nextRow = await db.prepare(`
            SELECT entity_id, redirect_target, status_code FROM site_routes
            WHERE site_id = ? AND path = ? AND status_code IN (301, 302) AND redirect_target IS NOT NULL
            LIMIT 1
        `).bind(siteId, cursor).first<{ entity_id?: string | null; redirect_target?: string | null; status_code?: number }>();
        if (!nextRow || !nextRow.redirect_target) {
            return false;
        }
        if (excludeEntityId && nextRow.entity_id === excludeEntityId) {
            return false;
        }
        const nextTarget = String(nextRow.redirect_target).trim();
        if (!nextTarget || /^https?:\/\//i.test(nextTarget)) {
            return false;
        }
        cursor = normalizeLocalRedirectPath(nextTarget);
        if (sources.has(cursor)) {
            return true;
        }
    }
    return false;
}
