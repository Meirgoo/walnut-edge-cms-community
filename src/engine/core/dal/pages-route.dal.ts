import type { D1Database } from '@cloudflare/workers-types';
import { buildPageTypeNotInSqlPredicate, mapContentEntityRow, type ContentEntity } from './content-common';

export async function findPublishedParameterizedPages(
    db: D1Database,
    siteId: string,
    includeDrafts = false
): Promise<Array<ContentEntity & { content_raw?: string }>> {
    if (!siteId) return [];
    const nowIso = new Date().toISOString();
    const statusClause = includeDrafts
        ? `p.status IN ('published', 'draft', 'scheduled')`
        : `p.status = 'published' AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?)`;
    const binds = includeDrafts ? [siteId] : [siteId, nowIso];
    const { results } = await db.prepare(`
        SELECT p.*, 'page' as type, COALESCE(v.content_raw, '') as content_raw
        FROM pages p
        LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
        WHERE p.site_id = ?
          AND p.slug LIKE '%:%'
          AND p.deleted_at IS NULL
          AND ${statusClause}
          AND ${buildPageTypeNotInSqlPredicate('p', ['template', 'redirect'])}
        ORDER BY p.updated_at DESC
        LIMIT 100
    `).bind(...binds).all<any>();
    return (results || []).map((r: any) => mapContentEntityRow(r, 'page'));
}
