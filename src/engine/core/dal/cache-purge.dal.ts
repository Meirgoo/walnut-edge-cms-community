import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { invalidateSiteMemoryCache, findSiteById } from './sites.dal';
import { invalidateQueryCache } from './runtime-cache.dal';
import { isLocalHost } from '../url';
import { getSiteSupportedLocales, getLocaleShortPrefix, normalizeLocaleCode } from '../locale-utils';
import { parseJson } from '../utils-core';
import { getEdgeCache } from '../platform';
import { clearAssetCache } from '../assets';
import {
    normalizeRoutePath,
    buildSpecialRouteCacheRequest
} from './route-fallback.dal';
import { SITE_LOCALE_RULES, RESERVED_SYSTEM_EXACT_PATHS, EDITABLE_ERROR_ROUTE_PATHS } from '../../../shared/route-path-utils';
import {
    CORE_SYSTEM_FEED_PATHS,
    CORE_AGGREGATE_PATHS,
    CORE_SYSTEM_SPECIAL_PATHS,
    RESERVED_SYSTEM_EXACT_SET,
    isAggregateSystemRoutePath,
    getRecordedEdgeOrigins,
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded
} from './site-routes-fast.dal';

export {
    CORE_SYSTEM_FEED_PATHS,
    CORE_AGGREGATE_PATHS,
    CORE_SYSTEM_SPECIAL_PATHS,
    RESERVED_SYSTEM_EXACT_SET,
    isAggregateSystemRoutePath,
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded
};

const markRoutesDirty = (db: D1Database, siteId: string, whereClause: string, nowIso = new Date().toISOString()) =>
    db.prepare(`UPDATE site_routes SET is_dirty = 1, rendered_html = NULL, version = version + 1, updated_at = ? WHERE site_id = ? AND ${whereClause}`).bind(nowIso, siteId);

const FEED_WILDCARD_OR_SQL = "path LIKE '/%/feed.xml' OR path LIKE '/%/feed.json' OR path LIKE '/%/rss.xml'";
const AGGREGATE_IN_SQL = CORE_AGGREGATE_PATHS.map(p => `'${p}'`).join(', ');

export const buildMarkHomeAndSitemapRoutesDirtyStatement = (db: D1Database, siteId: string, nowIso?: string) =>
    markRoutesDirty(db, siteId, `(path IN ('/', ${AGGREGATE_IN_SQL}) OR ${FEED_WILDCARD_OR_SQL})`, nowIso);

export const buildMarkSitemapRouteDirtyStatement = (db: D1Database, siteId: string, nowIso?: string) =>
    markRoutesDirty(db, siteId, `(path IN (${AGGREGATE_IN_SQL}) OR ${FEED_WILDCARD_OR_SQL})`, nowIso);

export const buildMarkAllNonRedirectSiteRoutesDirtyStatement = (db: D1Database, siteId: string, nowIso?: string) =>
    markRoutesDirty(db, siteId, "entity_type NOT IN ('redirect')", nowIso);

export function buildTouchSiteUpdatedAtStatement(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    return db.prepare(`UPDATE sites SET updated_at = ? WHERE id = ?`).bind(nowIso, siteId);
}

const FALLBACK_SPECIAL_LOCALES = Array.from(new Set(['default', ...SITE_LOCALE_RULES.map(c => c.code)]));

function deleteSpecialRouteCaches(
    edgeCache: Cache | null | undefined,
    siteId: string,
    routeKeys: ReadonlyArray<'404' | '500' | '503'>,
    extraLocales: ReadonlyArray<string> = [],
    collector?: Promise<any>[]
): void {
    if (!edgeCache || !siteId) return;
    const locales = extraLocales.length > 0
        ? Array.from(new Set([...FALLBACK_SPECIAL_LOCALES, ...extraLocales]))
        : FALLBACK_SPECIAL_LOCALES;
    for (const rk of routeKeys) {
        for (const loc of locales) {
            const p = edgeCache.delete(buildSpecialRouteCacheRequest(siteId, rk, loc)).catch(() => false);
            if (collector) collector.push(p);
        }
    }
}

export async function mutateAndFlushRoutes(
    db: D1Database,
    siteId: string,
    customStatements: D1PreparedStatement[] = [],
    flushHomeAndSitemap = true,
    env?: Record<string, any>,
    skipCachePurge = false
): Promise<void> {
    try {
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [...customStatements];
        if (flushHomeAndSitemap) {
            stmts.push(buildMarkHomeAndSitemapRoutesDirtyStatement(db, siteId, nowIso));
        }
        stmts.push(buildTouchSiteUpdatedAtStatement(db, siteId, nowIso));
        await db.batch(stmts);
    } catch (e) {
        console.warn(`[SiteRoutes] Batch flush warning for site ${siteId}:`, e);
    }

    invalidateSiteMemoryCache(siteId);
    if (!skipCachePurge) {
        deleteSpecialRouteCaches(getEdgeCache(env), siteId, ['404', '500', '503']);
    }
}

export function buildAllCatalogFeedPaths(): string[] {
    const paths = new Set<string>(['/feed.xml', '/feed.json', '/rss.xml']);
    for (const meta of SITE_LOCALE_RULES) {
        for (const ext of ['feed.xml', 'feed.json', 'rss.xml']) {
            paths.add(`/${meta.prefix}/${ext}`);
            paths.add(`/${meta.code}/${ext}`);
        }
    }
    return Array.from(paths);
}

export function buildSiteFeedAndSystemPaths(site?: { default_locale?: string | null; settings?: any } | null): string[] {
    const paths = new Set<string>(CORE_SYSTEM_FEED_PATHS);
    const defaultLoc = normalizeLocaleCode(site?.default_locale || 'zh-CN');
    const codes = site ? getSiteSupportedLocales(site) : ['zh-CN', 'en-US'];
    for (const rawCode of codes) {
        const normCode = normalizeLocaleCode(rawCode);
        if (!normCode || normCode === defaultLoc) continue;
        const shortPref = getLocaleShortPrefix(normCode);
        const prefixes = shortPref ? [`/${shortPref}`, `/${normCode}`] : [`/${normCode}`];
        for (const pref of prefixes) {
            for (const ext of ['feed.xml', 'feed.json', 'rss.xml']) {
                paths.add(`${pref}/${ext}`);
            }
        }
    }
    return Array.from(paths);
}

export async function purgeEdgeAndZoneCache(
    db: D1Database,
    siteId: string,
    paths?: string[],
    opts: { purgeEverything?: boolean; skipRouteScan?: boolean; requestOrigin?: string; requestHost?: string; siteOverride?: any; env?: Record<string, any> } = {}
): Promise<void> {
    const edgeCache = getEdgeCache(opts.env);
    const site = opts.siteOverride !== undefined ? opts.siteOverride : await findSiteById(db, siteId).catch(() => null);
    const activeLocalePrefixes = new Set<string>();
    const activeCodes = site ? getSiteSupportedLocales(site) : ['zh-CN', 'en-US'];
    for (const rawCode of activeCodes) {
        const normCode = normalizeLocaleCode(rawCode);
        if (!normCode) continue;
        activeLocalePrefixes.add(`/${normCode}`);
        const shortPref = getLocaleShortPrefix(normCode);
        if (shortPref) activeLocalePrefixes.add(`/${shortPref}`);
    }
    const basePaths = (paths && paths.length > 0 ? paths : ['/']).map(p => (p === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(p)));
    const expandedPaths = new Set<string>(basePaths);
    const lowerLocalePrefixes = new Set(Array.from(activeLocalePrefixes).map((p) => p.toLowerCase()));
    for (const p of basePaths) {
        if (
            p.startsWith('/theme/') ||
            p.startsWith('/content/') ||
            (RESERVED_SYSTEM_EXACT_SET.has(p) && p !== '/' && !['/feed.xml', '/feed.json', '/rss.xml'].includes(p)) ||
            (isAggregateSystemRoutePath(p) && !['/feed.xml', '/feed.json', '/rss.xml'].includes(p))
        ) continue;
        // Expand locale-prefixed paths back to bare + peer locale variants so editing a non-default article also purges its fallback POP cache.
        const firstSeg = p === '/' ? '' : `/${p.slice(1).split('/')[0].toLowerCase()}`;
        const barePath = (firstSeg && lowerLocalePrefixes.has(firstSeg))
            ? (p.slice(firstSeg.length) || '/')
            : p;
        if (barePath !== p) {
            expandedPaths.add(barePath);
        }
        for (const pref of activeLocalePrefixes) {
            expandedPaths.add(barePath === '/' ? pref : `${pref}${barePath}`);
        }
    }
    const targetPaths = Array.from(expandedPaths);
    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});
    const rawDomain = (site?.primary_domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const hasDedicatedDomain = Boolean(rawDomain && rawDomain !== '*' && !isLocalHost(rawDomain));
    const zoneOrigins: string[] = [];
    if (!hasDedicatedDomain) {
        zoneOrigins.push('http://localhost:8787', 'http://127.0.0.1:8787');
    }
    for (const cand of [rawDomain, siteSettings.seo?.sitemap_domain]) {
        const cleanDom = String(cand || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        if (cleanDom && cleanDom !== '*') {
            const proto = isLocalHost(cleanDom) ? 'http' : 'https';
            zoneOrigins.push(`${proto}://${cleanDom}`);
        }
    }
    const edgeOrigins = [...zoneOrigins];
    const seenOrigins = getRecordedEdgeOrigins(siteId);
    if (seenOrigins) {
        for (const origin of seenOrigins) edgeOrigins.push(origin);
    }
    try {
        const persistedRow = await db.prepare(`SELECT value FROM system_meta WHERE key = ? LIMIT 1`)
            .bind(`edge_origins:${siteId}`).first<{ value?: string | null }>();
        if (persistedRow?.value) {
            const parsed = JSON.parse(persistedRow.value);
            if (Array.isArray(parsed)) {
                for (const orig of parsed) {
                    if (typeof orig === 'string' && /^https?:\/\//i.test(orig)) edgeOrigins.push(orig);
                }
            }
        }
    } catch {}
    if (opts.requestOrigin) {
        edgeOrigins.push(opts.requestOrigin.replace(/\/+$/, ''));
    }
    const cleanReqHost = String(opts.requestHost || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (cleanReqHost && cleanReqHost !== '*') {
        edgeOrigins.push(`${isLocalHost(cleanReqHost) ? 'http' : 'https'}://${cleanReqHost}`);
    }
    if (hasDedicatedDomain && rawDomain && !isLocalHost(rawDomain)) {
        edgeOrigins.push(`http://${rawDomain}`);
    }
    const cfAssetsDomain = String((opts.env || (globalThis as any).__CF_ENV__)?.PUBLIC_ASSETS_DOMAIN || '').trim().replace(/\/+$/, '');
    const touchesStaticR2 = opts.purgeEverything || targetPaths.some(p => p.startsWith('/content/') || p.startsWith('/theme/'));
    if (cfAssetsDomain && touchesStaticR2) {
        const assetOrigin = /^https?:\/\//i.test(cfAssetsDomain)
            ? cfAssetsDomain
            : `${isLocalHost(cfAssetsDomain) ? 'http' : 'https'}://${cfAssetsDomain}`;
        edgeOrigins.push(assetOrigin);
    }

    const cfEnv = opts.env || (globalThis as any).__CF_ENV__;
    // Prefer per-site Zone credentials so multi-Zone tenants can override Worker-level defaults while same-Zone subdomains inherit them.
    const zoneId = String(siteSettings.cf_zone_id || cfEnv?.CF_ZONE_ID || '').trim();
    const rawApiToken = String(siteSettings.cf_api_token || cfEnv?.CF_API_TOKEN || '').trim();
    const apiToken = rawApiToken.startsWith('enc:v1:')
        ? await import('../crypto/vault').then(m => m.vaultDecrypt(rawApiToken, siteId, 'cf_api_token', cfEnv, db)).catch(() => '')
        : rawApiToken;
    const hasActiveZonePurge = Boolean(zoneId && apiToken && rawDomain && rawDomain !== '*' && !isLocalHost(rawDomain));

    const purgeUrls: string[] = [];
    for (const origin of Array.from(new Set(zoneOrigins))) {
        for (const p of targetPaths) {
            purgeUrls.push(`${origin}${p}`);
        }
    }

    // Dispatch Cloudflare Zone Purge first so large local POP cache fanout can never exhaust the 50-subrequest budget before global purge runs.
    if (hasActiveZonePurge) {
        const purgeEndpoint = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`;
        const reqHeaders = {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
        };
        if (opts.purgeEverything) {
            await fetch(purgeEndpoint, {
                method: 'POST',
                headers: reqHeaders,
                body: JSON.stringify({ purge_everything: true })
            }).catch(() => {});
        } else {
            const zoneFiles = Array.from(new Set(purgeUrls.filter(u => !u.startsWith('http://localhost'))));
            // Cloudflare purge_cache rejects payloads exceeding 30 URLs per request.
            for (let i = 0; i < zoneFiles.length; i += 30) {
                const chunk = zoneFiles.slice(i, i + 30);
                await fetch(purgeEndpoint, {
                    method: 'POST',
                    headers: reqHeaders,
                    body: JSON.stringify({ files: chunk })
                }).catch(() => {});
            }
        }
    }

    const deletePromises: Promise<boolean>[] = [];
    if (edgeCache) {
        let edgePaths = opts.purgeEverything ? Array.from(new Set([...targetPaths, '/robots.txt'])) : targetPaths;
        if (opts.purgeEverything && !opts.skipRouteScan) {
            try {
                const allSet = new Set<string>(edgePaths);
                const pageSize = 200;
                for (let offset = 0; offset < 20000; offset += pageSize) {
                    const { results } = await db.prepare(
                        `SELECT path FROM site_routes WHERE site_id = ? ORDER BY path ASC LIMIT ? OFFSET ?`
                    ).bind(siteId, pageSize, offset).all<{ path: string }>();
                    const batch = results || [];
                    for (const row of batch) {
                        if (row.path) allSet.add(row.path);
                    }
                    if (batch.length < pageSize) break;
                }
                edgePaths = Array.from(allSet);
            } catch {}
        }
        for (const origin of Array.from(new Set(edgeOrigins))) {
            for (const p of edgePaths) {
                deletePromises.push(edgeCache.delete(new Request(`${origin}${p}`, { method: 'GET' })).catch(() => false));
            }
        }
    }
    const specialLocales = [
        ...(site?.default_locale ? [site.default_locale] : []),
        ...(Array.isArray(siteSettings?.languages) ? siteSettings.languages.map((l: unknown) => String(l || '').trim()).filter(Boolean) : [])
    ];
    const specialKeysToDelete: Array<'404' | '500' | '503'> = [];
    if (opts.purgeEverything || targetPaths.includes('/404')) specialKeysToDelete.push('404');
    if (opts.purgeEverything || targetPaths.includes('/500')) specialKeysToDelete.push('500');
    if (opts.purgeEverything || targetPaths.includes('/503') || targetPaths.includes('/maintenance')) specialKeysToDelete.push('503');
    if (edgeCache && specialKeysToDelete.length > 0) {
        deleteSpecialRouteCaches(edgeCache, siteId, specialKeysToDelete, specialLocales, deletePromises);
    }
    if (deletePromises.length > 0) {
        await Promise.allSettled(deletePromises);
    }
}

export async function markSiteRoutesDirty(
    db: D1Database,
    siteId: string,
    paths?: string[],
    opts: { purgeEverything?: boolean; requestOrigin?: string; skipPurge?: boolean } = {}
): Promise<void> {
    const nowIso = new Date().toISOString();
    let purgePaths = paths;
    let purgeEverything = Boolean(opts.purgeEverything);
    const stmts: D1PreparedStatement[] = [];
    if (paths && paths.length > 0) {
        const normPaths = Array.from(new Set(paths.map(p => (p === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(p)))));
        const CHUNK_SIZE = 45;
        for (let i = 0; i < normPaths.length; i += CHUNK_SIZE) {
            const slice = normPaths.slice(i, i + CHUNK_SIZE);
            const placeholders = slice.map(() => '?').join(', ');
            stmts.push(
                db.prepare(`
                    UPDATE site_routes
                    SET is_dirty = 1, rendered_html = NULL, version = version + 1, updated_at = ?
                    WHERE site_id = ? AND path IN (${placeholders})
                `).bind(nowIso, siteId, ...slice)
            );
        }
    } else {
        purgeEverything = true;
        const collected: string[] = [];
        const pageSize = 200;
        let offset = 0;
        try {
            while (true) {
                const pageRows = await db.prepare(
                    `SELECT path FROM site_routes WHERE site_id = ? ORDER BY path ASC LIMIT ? OFFSET ?`
                ).bind(siteId, pageSize, offset).all<{ path: string }>();
                const list = pageRows.results || [];
                for (const r of list) {
                    if (r.path) collected.push(r.path);
                }
                if (list.length < pageSize) break;
                offset += pageSize;
            }
        } catch {}
        if (collected.length > 0) {
            purgePaths = collected;
        }
        stmts.push(
            db.prepare(`
                UPDATE site_routes
                SET is_dirty = 1, rendered_html = NULL, version = version + 1, updated_at = ?
                WHERE site_id = ?
            `).bind(nowIso, siteId)
        );
    }
    await mutateAndFlushRoutes(db, siteId, stmts, false, undefined, Boolean(opts.skipPurge));
    invalidateQueryCache(siteId);
    if (!opts.skipPurge) {
        await purgeEdgeAndZoneCache(db, siteId, purgePaths, {
            purgeEverything,
            skipRouteScan: purgeEverything && Boolean(purgePaths && purgePaths.length > 1),
            requestOrigin: opts.requestOrigin
        });
    }
}

export async function markRoutesDirtyByDependency(
    db: D1Database,
    siteId: string,
    depKeys: string[],
    fallbackPaths: string[] = ['/'],
    opts?: { skipPurge?: boolean }
): Promise<string[]> {
    const targetPaths = new Set<string>(
        fallbackPaths.map(p => (p === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(p)))
    );
    const keySet = new Set(depKeys.filter(Boolean));
    const hasDatasetDep = Array.from(keySet).some(k => k.startsWith('dataset:'));

    try {
        const rows = await db.prepare(
            `SELECT path, dependencies_json FROM site_routes WHERE site_id = ? AND is_dirty = 0 AND dependencies_json IS NOT NULL`
        ).bind(siteId).all<{ path: string; dependencies_json: string | null }>();

        for (const row of rows.results || []) {
            if (!row.dependencies_json) continue;
            try {
                const deps = JSON.parse(row.dependencies_json);
                if (!Array.isArray(deps)) continue;
                const matched = deps.some((d: string) =>
                    keySet.has(d) ||
                    (hasDatasetDep && d === 'dataset:*') ||
                    (keySet.has('dataset:*') && d.startsWith('dataset:'))
                );
                if (matched) targetPaths.add(row.path);
            } catch {}
        }
    } catch {}

    const pathsList = Array.from(targetPaths);
    if (pathsList.length > 0) {
        await markSiteRoutesDirty(db, siteId, pathsList, { skipPurge: opts?.skipPurge });
    }
    return pathsList;
}

export interface SiteCacheInvalidationIntent {
    siteId: string;
    siteOverride?: any;
    env?: Record<string, any>;
    host?: string;
    requestOrigin?: string;
    invalidateSiteMemory?: boolean;
    invalidateQuery?: boolean;
    invalidateAssetCache?: boolean;
    dependencies?: string[];
    dirtyPaths?: string[];
    purgePaths?: string[];
    includeSystemFeeds?: boolean;
    markAllNonRedirectDirty?: boolean;
    purgeEverything?: boolean;
    skipPurge?: boolean;
}

/**
 * Single intent-driven cache invalidation entrypoint coordinating Isolate memory,
 * D1 site_routes dependency dirtying, multi-locale feeds, POP caches.default, and Zone Purge.
 */
export async function resetIdlePollingTaskBackoff(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString()
): Promise<boolean> {
    try {
        const res = await db.prepare(`
            UPDATE scheduled_tasks
            SET next_run_at = CASE WHEN next_run_at IS NULL OR REPLACE(next_run_at, ' ', 'T') > ? THEN ? ELSE next_run_at END,
                payload = CASE WHEN payload IS NOT NULL AND json_valid(payload) THEN json_remove(payload, '$._backoff') ELSE payload END
            WHERE site_id = ?
              AND task_type IN ('recompile_dirty_routes', 'cache_warmup', 'update_sitemap')
              AND status IN ('pending', 'active', 'scheduled')
              AND payload LIKE '%"_backoff"%'
        `).bind(nowIso, nowIso, siteId).run();
        if (Number(res?.meta?.changes || 0) > 0) {
            await db.prepare(
                `INSERT INTO system_runtime (key, value, updated_at) VALUES ('cron_next_wake_at', ?, ?)
                 ON CONFLICT(key) DO UPDATE SET
                     value = CASE
                         WHEN system_runtime.value IS NULL OR system_runtime.value = '' OR excluded.value < system_runtime.value
                         THEN excluded.value
                         ELSE system_runtime.value
                     END,
                     updated_at = excluded.updated_at`
            ).bind(nowIso, nowIso).run().catch(() => {});
            return true;
        }
        return false;
    } catch {
        return false;
    }
}

export async function invalidateSiteCache(
    db: D1Database,
    intent: SiteCacheInvalidationIntent
): Promise<string[]> {
    const { siteId } = intent;
    if (intent.invalidateSiteMemory !== false) invalidateSiteMemoryCache(siteId);
    if (intent.invalidateQuery) invalidateQueryCache(siteId);
    if (intent.invalidateAssetCache) {
        clearAssetCache();
    }

    const site = intent.siteOverride !== undefined
        ? intent.siteOverride
        : (intent.includeSystemFeeds ? await findSiteById(db, siteId).catch(() => null) : undefined);
    const sysPaths = intent.includeSystemFeeds ? buildSiteFeedAndSystemPaths(site) : [];

    let depDirtyPaths: string[] = [];
    if (intent.markAllNonRedirectDirty) {
        await buildMarkAllNonRedirectSiteRoutesDirtyStatement(db, siteId).run().catch(() => {});
    }
    if (intent.dependencies && intent.dependencies.length > 0) {
        depDirtyPaths = await markRoutesDirtyByDependency(
            db,
            siteId,
            intent.dependencies,
            [...(intent.dirtyPaths || []), ...sysPaths],
            { skipPurge: true }
        );
    } else if (!intent.markAllNonRedirectDirty && ((intent.dirtyPaths && intent.dirtyPaths.length > 0) || sysPaths.length > 0)) {
        const toDirty = Array.from(new Set([...(intent.dirtyPaths || []), ...sysPaths]));
        await markSiteRoutesDirty(db, siteId, toDirty, { skipPurge: true });
    }

    const purgeSet = new Set<string>([
        ...(intent.dirtyPaths || []),
        ...(intent.purgePaths || []),
        ...depDirtyPaths,
        ...sysPaths
    ]);
    const finalPurgePaths = purgeSet.size > 0 ? Array.from(purgeSet) : ['/'];
    const didMarkRoutesDirty = Boolean(
        intent.markAllNonRedirectDirty
        || depDirtyPaths.length > 0
        || (intent.dirtyPaths && intent.dirtyPaths.length > 0)
        || sysPaths.length > 0
    );
    if (!intent.skipPurge) {
        if (didMarkRoutesDirty) {
            await resetIdlePollingTaskBackoff(db, siteId);
        }
        await purgeEdgeAndZoneCache(db, siteId, finalPurgePaths, {
            purgeEverything: Boolean(intent.purgeEverything),
            skipRouteScan: Boolean(intent.purgeEverything && !intent.markAllNonRedirectDirty && finalPurgePaths.length > 1),
            requestOrigin: intent.requestOrigin,
            requestHost: intent.host,
            siteOverride: site,
            env: intent.env
        });
    }
    return finalPurgePaths;
}

export async function markDescendantRoutesDirty(
    db: D1Database,
    siteId: string,
    localizedParentPath: string,
    opts?: { skipPurge?: boolean }
): Promise<string[]> {
    const clean = normalizeRoutePath(localizedParentPath);
    if (!clean || clean === '/') return [];
    const escapedPrefix = clean.replace(/[\\%_]/g, '\\$&');
    const likePattern = `${escapedPrefix}/%`;
    const { results } = await db.prepare(
        `SELECT path FROM site_routes WHERE site_id = ? AND path LIKE ? ESCAPE '\\'`
    ).bind(siteId, likePattern).all<{ path: string }>();
    const paths = (results || []).map(r => r.path).filter(Boolean);
    if (paths.length > 0) {
        await db.prepare(
            `UPDATE site_routes SET is_dirty = 1, rendered_html = NULL, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE site_id = ? AND path LIKE ? ESCAPE '\\'`
        ).bind(siteId, likePattern).run();
        invalidateQueryCache(siteId);
        if (!opts?.skipPurge) {
            await purgeEdgeAndZoneCache(db, siteId, paths);
        }
    }
    return paths;
}

// Sibling translation pages/articles render bidirectional hreflang and switcher links,
// so adding, updating, unpublishing, or deleting one locale must dirty its siblings' cached HTML.
export async function markTranslationGroupPeersDirty(
    db: D1Database,
    siteId: string,
    entityId: string,
    explicitTgId?: string | string[] | null,
    entityType?: 'article' | 'page',
    opts?: { skipPurge?: boolean }
): Promise<string[]> {
    const tgIds = new Set<string>();
    if (Array.isArray(explicitTgId)) {
        explicitTgId.map(v => String(v || '').trim()).filter(Boolean).forEach(v => tgIds.add(v));
    } else if (explicitTgId) {
        tgIds.add(String(explicitTgId).trim());
    }
    if (tgIds.size === 0) {
        const queries: D1PreparedStatement[] = [
            db.prepare(`SELECT translation_group_id FROM site_routes WHERE site_id = ? AND entity_id = ? AND translation_group_id IS NOT NULL LIMIT 1`).bind(siteId, entityId)
        ];
        if (!entityType || entityType === 'article') {
            queries.push(db.prepare(`SELECT translation_group_id FROM articles WHERE id = ? AND site_id = ? LIMIT 1`).bind(entityId, siteId));
        }
        if (!entityType || entityType === 'page') {
            queries.push(db.prepare(`SELECT translation_group_id FROM pages WHERE id = ? AND site_id = ? LIMIT 1`).bind(entityId, siteId));
        }
        const results = await db.batch(queries);
        for (const res of results) {
            const val = String((res?.results?.[0] as any)?.translation_group_id || '').trim();
            if (val) tgIds.add(val);
        }
    }
    const tgList = Array.from(tgIds);
    if (tgList.length === 0) return [];

    const typeFilter = entityType ? ` AND entity_type = '${entityType}'` : '';
    const peerPathsSet = new Set<string>();
    for (let i = 0; i < tgList.length; i += 80) {
        const slice = tgList.slice(i, i + 80);
        const ph = slice.map(() => '?').join(', ');
        const { results } = await db.prepare(
            `SELECT path FROM site_routes WHERE site_id = ? AND translation_group_id IN (${ph})${typeFilter} AND (entity_id IS NULL OR entity_id != ?)`
        ).bind(siteId, ...slice, entityId).all<{ path: string }>();
        for (const r of results || []) {
            if (r.path) peerPathsSet.add(r.path);
        }
    }

    const peerPaths = Array.from(peerPathsSet);
    if (peerPaths.length > 0) {
        await markSiteRoutesDirty(db, siteId, peerPaths, { skipPurge: opts?.skipPurge });
    }
    return peerPaths;
}
