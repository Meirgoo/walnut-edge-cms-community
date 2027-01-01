import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    normalizeContentVisibility,
    normalizeRoutePath,
    EDITABLE_ERROR_ROUTE_PATHS,
    RESERVED_SYSTEM_EXACT_PATHS
} from '../../../shared/route-path-utils';
import { getCachedQueryResult, setCachedQueryResult } from './runtime-cache.dal';
import {
    SITE_ROUTE_SERVE_COLS,
    getRecordedEdgeOrigins,
    recordEdgeCacheOrigin,
    findSiteRouteForServe,
    type SitemapImageItem,
    type SiteRouteRow
} from './site-routes-read.dal';

export {
    SITE_ROUTE_SERVE_COLS,
    getRecordedEdgeOrigins,
    recordEdgeCacheOrigin,
    findSiteRouteForServe,
    type SitemapImageItem,
    type SiteRouteRow
};

export const CORE_SYSTEM_FEED_PATHS: readonly string[] = ['/', '/sitemap.xml', '/search-index.json', '/feed.xml', '/feed.json', '/rss.xml', '/llm.txt', '/llms.txt'];
export const CORE_AGGREGATE_PATHS: readonly string[] = CORE_SYSTEM_FEED_PATHS.slice(1);
export const CORE_SYSTEM_SPECIAL_PATHS: readonly string[] = [...Array.from(EDITABLE_ERROR_ROUTE_PATHS), '/robots.txt', '/_unlock'];
export const RESERVED_SYSTEM_EXACT_SET = new Set<string>(['/', ...Array.from(EDITABLE_ERROR_ROUTE_PATHS), ...Array.from(RESERVED_SYSTEM_EXACT_PATHS)]);

export function isAggregateSystemRoutePath(routePath: string): boolean {
    const norm = normalizeRoutePath(routePath);
    if (CORE_AGGREGATE_PATHS.includes(norm) || norm === '/robots.txt') {
        return true;
    }
    return /^\/[a-zA-Z0-9_-]+\/(?:feed\.xml|feed\.json|rss\.xml)$/.test(norm);
}

export async function persistEdgeOriginIfNeeded(db: D1Database, siteId: string, origin: string): Promise<void> {
    const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
    if (!db || !siteId || !cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) return;
    const metaKey = `edge_origins:${siteId}`;
    const row = await db.prepare(`SELECT value FROM system_meta WHERE key = ? LIMIT 1`).bind(metaKey).first<{ value?: string | null }>().catch(() => null);
    let list: string[] = [];
    if (row?.value) {
        try {
            const parsed = JSON.parse(row.value);
            if (Array.isArray(parsed)) list = parsed.filter((x) => typeof x === 'string');
        } catch {}
    }
    if (list.includes(cleanOrigin)) return;
    const next = [...list, cleanOrigin].slice(-6);
    await db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(metaKey, JSON.stringify(next)).run();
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

export function buildDeleteSiteRouteByPathStatement(
    db: D1Database,
    siteId: string,
    path: string
): D1PreparedStatement {
    return db.prepare(`DELETE FROM site_routes WHERE site_id = ? AND path = ?`).bind(siteId, path);
}

export function buildUpsertSiteRouteStatement(db: D1Database, input: UpsertSiteRouteInput): D1PreparedStatement {
    const normPath = normalizeRoutePath(input.path);
    const sanitizedSlug = normPath === '/' ? 'home' : normPath.replace(/[^a-zA-Z0-9_-]/g, '_');
    // Always append a deterministic hash so short CJK or punctuation-only slugs never collide on primary key id.
    const pathHash = `_${Array.from(normPath).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 0).toString(36)}`;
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
            rendered_html = CASE WHEN excluded.is_dirty = 0 AND excluded.rendered_html IS NULL THEN site_routes.rendered_html ELSE excluded.rendered_html END,
            status_code = excluded.status_code, visibility = excluded.visibility,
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
                `SELECT ${SITE_ROUTE_SERVE_COLS} FROM site_routes WHERE site_id = ? AND path IN (${ph})`
            ).bind(siteId, ...slice).all<SiteRouteRow>();
            if (results?.length) out.push(...results);
        }
        return out;
    } catch {
        return out;
    }
}

export async function getSiteRouteCompileStats(
    db: D1Database,
    siteId: string
): Promise<{ total: number; dirty: number }> {
    try {
        const row = await db.prepare(
            `SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN is_dirty = 1 THEN 1 ELSE 0 END), 0) as dirty
             FROM site_routes WHERE site_id = ? AND entity_type != 'fallback'`
        ).bind(siteId).first<{ total: number; dirty: number | null }>();
        return {
            total: Number(row?.total || 0),
            dirty: Number(row?.dirty || 0)
        };
    } catch {
        return { total: 0, dirty: 0 };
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
        isTranslationFallback?: boolean;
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

    if (rr.isTranslationFallback) {
        if (isSpecialRoute || targetStatusCode !== 200 || !rr.entityId) {
            return { action: 'skip', statement: null, targetStatusCode, isSpecial404, isSpecial500, isSpecial503 };
        }
        // Persist untranslated locale fallbacks under entity_type='fallback' so every POP serves D1 snapshots without polluting sitemaps or canonical counts.
        const fallbackStmt = buildUpsertSiteRouteStatement(db, {
            id: existing?.id,
            siteId: input.siteId,
            path: normPath,
            entityType: 'fallback',
            entityId: rr.entityId,
            locale: input.fallbackLocale,
            translationGroupId: rr.translationGroupId || null,
            title: rr.title || existing?.title || input.siteName,
            renderedHtml: rr.html,
            statusCode: 200,
            visibility: 'unlisted',
            redirectTarget: null,
            isDirty: 0,
            changefreq: 'weekly',
            priority: 0.2,
            dependencies: Array.isArray(rr.dependencies) ? rr.dependencies : []
        });
        return { action: 'upsert', statement: fallbackStmt, targetStatusCode, isSpecial404, isSpecial500, isSpecial503 };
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

export async function findPublishedParameterizedPageSlugsCached(
    db: D1Database,
    siteId: string
): Promise<string[]> {
    if (!siteId) return [];
    const cacheKey = `routes:${siteId}:param_slugs`;
    const cached = getCachedQueryResult<string[]>(cacheKey);
    if (cached !== null) return cached;
    const nowIso = new Date().toISOString();
    const { results } = await db.prepare(`
        SELECT p.slug
        FROM pages p
        WHERE p.site_id = ?
          AND p.slug LIKE '%:%'
          AND p.deleted_at IS NULL
          AND p.status = 'published'
          AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?)
          AND (p.metadata IS NULL OR json_valid(p.metadata) = 0 OR COALESCE(LOWER(TRIM(json_extract(p.metadata, '$.page_type'))), 'single') NOT IN ('template', 'redirect'))
        ORDER BY p.updated_at DESC
        LIMIT 100
    `).bind(siteId, nowIso).all<{ slug: string }>();
    const slugs = (results || []).map((r) => String(r.slug || '').trim()).filter(Boolean);
    setCachedQueryResult(cacheKey, slugs, 30);
    return slugs;
}
