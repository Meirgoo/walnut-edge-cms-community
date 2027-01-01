import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    ContentEntity,
    mapContentEntityRow,
    queryChunkedRowsByIds
} from './content-common';

export * from './content-common';
export * from './content-read.dal';
export * from './articles.dal';
export * from './pages.dal';
export * from './micro-contents.dal';
export * from './relations.dal';
export * from './trash.dal';
export * from './dashboard.dal';

export async function findContentEntitiesByIdsForExport(
    db: D1Database,
    ids: string[],
    siteId?: string
): Promise<Array<ContentEntity & { content_raw?: string }>> {
    const rows = await queryChunkedRowsByIds<any>(ids, async (chunk, ph) => {
        const q = (t: string, type: string) => {
            const sql = `SELECT x.*, '${type}' as type, v.content_raw FROM ${t} x LEFT JOIN entity_versions v ON v.id = x.current_version_id AND v.entity_type = '${type}' WHERE x.id IN (${ph}) AND x.deleted_at IS NULL${siteId ? ' AND x.site_id = ?' : ''}`;
            return db.prepare(sql).bind(...(siteId ? [...chunk, siteId] : chunk)).all<Record<string, unknown> & { type: string }>();
        };
        const [a, p, m] = await Promise.all([
            q('articles', 'article'),
            q('pages', 'page'),
            q('micros', 'micro')
        ]);
        return [...(a.results || []), ...(p.results || []), ...(m.results || [])];
    });
    return rows.map(r => mapContentEntityRow(r, r.type));
}

export async function findActiveNodeIdBySlugInTable(
    db: D1Database,
    table: 'articles' | 'pages' | 'micros',
    siteId: string,
    slug: string,
    locale?: string
): Promise<{ id: string } | null> {
    if (locale) {
        return await db.prepare(
            `SELECT id FROM ${table} WHERE site_id = ? AND slug = ? AND locale = ? AND deleted_at IS NULL LIMIT 1`
        ).bind(siteId, slug, locale).first<{ id: string }>();
    }
    return await db.prepare(
        `SELECT id FROM ${table} WHERE site_id = ? AND slug = ? AND deleted_at IS NULL LIMIT 1`
    ).bind(siteId, slug).first<{ id: string }>();
}

export async function findNodeSiteAndSlug(
    db: D1Database,
    nodeId: string,
    siteId?: string
): Promise<{ site_id: string; slug: string; type: 'article' | 'page' | 'micro' | 'dataset'; deleted_at?: string | null } | null> {
    const s = siteId ? ' AND site_id = ?' : '';
    const u = siteId ? [nodeId, siteId] : [nodeId];
    return await db.prepare(
        (['articles', 'article', 'pages', 'page', 'micros', 'micro', 'datasets', 'dataset'] as const)
            .reduce<string[]>((acc, _, i, arr) => i % 2 === 0 ? [...acc, `SELECT site_id, slug, '${arr[i + 1]}' as type, deleted_at FROM ${arr[i]} WHERE id = ?${s}`] : acc, [])
            .join(' UNION ALL ') + ' LIMIT 1'
    ).bind(...u, ...u, ...u, ...u).first<{ site_id: string; slug: string; type: 'article' | 'page' | 'micro' | 'dataset'; deleted_at?: string | null }>();
}

export interface ContentMetadataRow {
    id: string;
    site_id: string;
    slug: string;
    locale: string;
    status: string;
    visibility: string | null;
    type: 'article' | 'page' | 'micro';
    metadata?: string;
}

export async function findNodeMetadataById(
    db: D1Database,
    nodeId: string,
    siteId?: string
): Promise<ContentMetadataRow | null> {
    const s = siteId ? ' AND site_id = ?' : '';
    const u = siteId ? [nodeId, siteId] : [nodeId];
    return await db.prepare(`
        SELECT id, site_id, slug, locale, status, visibility, 'article' as type, metadata FROM articles WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, locale, status, visibility, 'page' as type, metadata FROM pages WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, locale, status, visibility, 'micro' as type, metadata FROM micros WHERE id = ?${s} LIMIT 1
    `).bind(...u, ...u, ...u).first<ContentMetadataRow>();
}

export async function findLatestVersionIdsForNode(
    db: D1Database,
    nodeId: string,
    siteId?: string,
    opts?: { nodeDeletedAt?: string | null; activeOnly?: boolean }
): Promise<{ artVerId?: string | null; pageVerId?: string | null; microVerId?: string | null; datasetVerId?: string | null }> {
    const binds: any[] = [nodeId];
    let sql = `SELECT entity_type, id FROM entity_versions WHERE entity_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset')`;
    if (siteId) {
        sql += ` AND site_id = ?`;
        binds.push(siteId);
    }
    if (opts?.activeOnly) {
        sql += ` AND deleted_at IS NULL`;
    } else if (opts?.nodeDeletedAt) {
        // Match active or co-trashed versions while skipping versions individually trashed earlier.
        sql += ` AND (deleted_at IS NULL OR REPLACE(deleted_at, ' ', 'T') >= REPLACE(datetime(?, '-2 seconds'), ' ', 'T'))`;
        binds.push(opts.nodeDeletedAt);
    }
    sql += ` ORDER BY version_number DESC`;
    const { results } = await db.prepare(sql).bind(...binds).all<{ entity_type: string; id: string }>();
    const map = new Map<string, string>();
    for (const r of results || []) {
        if (!map.has(r.entity_type)) map.set(r.entity_type, r.id);
    }
    return {
        artVerId: map.get('article') || null,
        pageVerId: map.get('page') || null,
        microVerId: map.get('micro') || null,
        datasetVerId: map.get('dataset') || null
    };
}

export async function findRestoredNodeById(
    db: D1Database,
    nodeId: string,
    siteId?: string
): Promise<any | null> {
    const s = siteId ? ' AND site_id = ?' : '';
    const u = siteId ? [nodeId, siteId] : [nodeId];
    return await db.prepare(`
        SELECT id, site_id, slug, status, visibility, translation_group_id, published_at, title, locale, metadata, current_version_id, deleted_at, 'article' as type FROM articles WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, visibility, translation_group_id, published_at, title, locale, metadata, current_version_id, deleted_at, 'page' as type FROM pages WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, visibility, NULL as translation_group_id, published_at, title, locale, metadata, current_version_id, deleted_at, 'micro' as type FROM micros WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, 'public' as visibility, NULL as translation_group_id, NULL as published_at, title, NULL as locale, metadata, current_version_id, deleted_at, 'dataset' as type FROM datasets WHERE id = ?${s}
        LIMIT 1
    `).bind(...u, ...u, ...u, ...u).first<Record<string, any>>();
}

export interface NodePrefixReplaceRow extends ContentMetadataRow {
    title: string;
    translation_group_id?: string | null;
    published_at?: string | null;
}

export async function findNodesForPrefixReplace(
    db: D1Database,
    nodeIds: string[],
    siteId?: string
): Promise<NodePrefixReplaceRow[]> {
    const cleanIds = Array.from(new Set((Array.isArray(nodeIds) ? nodeIds : []).map(id => String(id || '').trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];
    const CHUNK_SIZE = 25;
    const out: NodePrefixReplaceRow[] = [];
    const siteFilter = siteId ? ' AND site_id = ?' : '';
    for (let i = 0; i < cleanIds.length; i += CHUNK_SIZE) {
        const chunk = cleanIds.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(',');
        const artBinds = siteId ? [...chunk, siteId] : chunk;
        const pageBinds = siteId ? [...chunk, siteId] : chunk;
        const microBinds = siteId ? [...chunk, siteId] : chunk;
        const { results } = await db.prepare(`
            SELECT id, site_id, slug, locale, status, visibility, 'article' as type, metadata, title, translation_group_id, published_at
            FROM articles WHERE id IN (${ph}) AND deleted_at IS NULL${siteFilter}
            UNION ALL
            SELECT id, site_id, slug, locale, status, visibility, 'page' as type, metadata, title, translation_group_id, published_at
            FROM pages WHERE id IN (${ph}) AND deleted_at IS NULL${siteFilter}
            UNION ALL
            SELECT id, site_id, slug, locale, status, visibility, 'micro' as type, metadata, title, NULL as translation_group_id, published_at
            FROM micros WHERE id IN (${ph}) AND deleted_at IS NULL${siteFilter}
        `).bind(...artBinds, ...pageBinds, ...microBinds).all<NodePrefixReplaceRow>();
        if (results && results.length > 0) {
            out.push(...results);
        }
    }
    return out;
}

export function buildUpdateNodeSlugAndMetaStatement(
    db: D1Database,
    type: 'article' | 'page' | 'micro',
    nodeId: string,
    newSlug: string,
    metadataJson: string,
    siteId: string
): D1PreparedStatement {
    const table = type === 'page' ? 'pages' : (type === 'micro' ? 'micros' : 'articles');
    return db.prepare(
        `UPDATE ${table} SET slug = ?, metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`
    ).bind(newSlug, metadataJson, nodeId, siteId);
}

export function buildUpdateNodeMetadataStatements(
    db: D1Database,
    nodeId: string,
    metadataJson: string,
    siteId?: string,
    entityType?: string
): D1PreparedStatement[] {
    const s = siteId ? ' AND site_id = ?' : '';
    const b: any[] = siteId ? [metadataJson, nodeId, siteId] : [metadataJson, nodeId];
    const targetTable = entityType === 'article'
        ? 'articles'
        : (entityType === 'page' ? 'pages' : (entityType === 'micro' ? 'micros' : null));
    const tables = targetTable ? ([targetTable] as const) : (['articles', 'pages', 'micros'] as const);
    return tables.map((tbl) =>
        db.prepare(`UPDATE ${tbl} SET metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?${s}`).bind(...b)
    );
}
