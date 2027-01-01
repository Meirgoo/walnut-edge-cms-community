import type { D1Database } from '@cloudflare/workers-types';
import { normalizeRoutePath } from '../../../shared/route-path-utils';

export interface SitemapImageItem {
    loc: string;
    title?: string;
    caption?: string;
}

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

const MAX_EDGE_ORIGIN_SITES = 200;
const recentEdgeOriginsBySite = new Map<string, Set<string>>();

export function getRecordedEdgeOrigins(siteId: string): Set<string> | undefined {
    return recentEdgeOriginsBySite.get(siteId);
}

export function recordEdgeCacheOrigin(siteId: string, origin: string): boolean {
    const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
    if (!siteId || !cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) return false;
    let set = recentEdgeOriginsBySite.get(siteId);
    if (!set) {
        if (recentEdgeOriginsBySite.size >= MAX_EDGE_ORIGIN_SITES) {
            const oldestKey = recentEdgeOriginsBySite.keys().next().value;
            if (oldestKey !== undefined) recentEdgeOriginsBySite.delete(oldestKey);
        }
        set = new Set<string>();
        recentEdgeOriginsBySite.set(siteId, set);
    }
    if (set.has(cleanOrigin)) return false;
    if (set.size >= 16) {
        const firstOrigin = set.values().next().value;
        if (firstOrigin !== undefined) set.delete(firstOrigin);
    }
    set.add(cleanOrigin);
    return true;
}

export const SITE_ROUTE_SERVE_COLS =
    'id, site_id, path, entity_type, entity_id, locale, translation_group_id, title, version, rendered_html, status_code, visibility, redirect_target, is_dirty, changefreq, priority, updated_at';

export async function findSiteRouteForServe(
    db: D1Database,
    siteId: string,
    rawPath: string
): Promise<SiteRouteRow | null> {
    const normPath = rawPath === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(rawPath);
    try {
        return await db.prepare(`SELECT ${SITE_ROUTE_SERVE_COLS} FROM site_routes WHERE site_id = ? AND path = ? LIMIT 1`).bind(siteId, normPath).first<SiteRouteRow>();
    } catch {
        return null;
    }
}

export async function hasAnySiteRouteCandidate(
    db: D1Database,
    siteId: string,
    rawPaths: string[]
): Promise<boolean> {
    const unique = Array.from(new Set(rawPaths.filter(Boolean).map((p) => (p === '/sitemap.xml' ? '/sitemap.xml' : normalizeRoutePath(p)))));
    if (!siteId || unique.length === 0) return false;
    try {
        const placeholders = unique.map(() => '?').join(', ');
        const row = await db.prepare(
            `SELECT 1 AS hit FROM site_routes WHERE site_id = ? AND path IN (${placeholders}) LIMIT 1`
        ).bind(siteId, ...unique).first<{ hit: number }>();
        return Boolean(row?.hit);
    } catch {
        return false;
    }
}
