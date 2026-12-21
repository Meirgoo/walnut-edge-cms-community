import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { ENTITY_TABLE_CONFIGS } from './content-common';
import type { EntityVersionRow } from './versions.dal';

export type TrashCategory = 'article' | 'page' | 'micro' | 'dataset';

const CATEGORY_TABLE_MAP: Record<TrashCategory, string> = {
    article: 'articles',
    page: 'pages',
    micro: 'micros',
    dataset: 'datasets'
};

export function normalizeTrashCategory(raw?: string | boolean | null): TrashCategory {
    if (raw === true || raw === 'micro') return 'micro';
    if (raw === 'page') return 'page';
    if (raw === 'dataset') return 'dataset';
    return 'article';
}

export async function findTrashNodesAndVersions(
    db: D1Database,
    siteId: string
): Promise<Array<{
    node: { id: string; title: string; slug: string; type: string; deleted_at: string | null };
    versions: Array<{
        versionId: string;
        versionNumber: number;
        commitMessage?: string;
        contentRaw?: string;
        deletedAt?: string;
        createdAt: string;
    }>;
}>> {
    const [nodesRes, versRes] = await db.batch([
        // Subquery prevents SQLite "1st ORDER BY term does not match" on UNION ALL with qualified columns.
        db.prepare(`
            SELECT id, title, slug, type, deleted_at FROM (
                SELECT DISTINCT a.id, a.title, a.slug, 'article' as type, a.deleted_at as deleted_at FROM articles a LEFT JOIN entity_versions v ON v.entity_type = 'article' AND v.entity_id = a.id WHERE a.site_id = ? AND (a.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL)
                UNION ALL
                SELECT DISTINCT p.id, p.title, p.slug, 'page' as type, p.deleted_at as deleted_at FROM pages p LEFT JOIN entity_versions v ON v.entity_type = 'page' AND v.entity_id = p.id WHERE p.site_id = ? AND (p.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL)
                UNION ALL
                SELECT DISTINCT m.id, m.title, m.slug, 'micro' as type, m.deleted_at as deleted_at FROM micros m LEFT JOIN entity_versions v ON v.entity_type = 'micro' AND v.entity_id = m.id WHERE m.site_id = ? AND (m.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL)
                UNION ALL
                SELECT DISTINCT d.id, d.title, d.slug, 'dataset' as type, d.deleted_at as deleted_at FROM datasets d LEFT JOIN entity_versions v ON v.entity_type = 'dataset' AND v.entity_id = d.id WHERE d.site_id = ? AND (d.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL)
            )
            ORDER BY deleted_at DESC
        `).bind(siteId, siteId, siteId, siteId),
        db.prepare(`
            SELECT v.entity_id as entity_id, v.id as versionId, v.version_number as versionNumber, v.commit_message as commitMessage, v.content_raw as contentRaw, v.deleted_at as deletedAt, v.created_at as createdAt
            FROM entity_versions v
            WHERE v.site_id = ? AND v.entity_type IN ('article', 'page', 'micro', 'dataset') AND v.deleted_at IS NOT NULL
        `).bind(siteId)
    ]);

    const versMap = new Map<string, any[]>();
    for (const v of (versRes.results || []) as any[]) {
        const l = versMap.get(v.entity_id);
        if (l) l.push(v); else versMap.set(v.entity_id, [v]);
    }

    return (nodesRes.results || []).map((node: any) => ({
        node,
        versions: versMap.get(node.id) || []
    }));
}

export async function getTrashListData(
    db: D1Database,
    siteId: string
) {
    const items = await findTrashNodesAndVersions(db, siteId);
    const groups: any[] = [];
    let articleCount = 0, pageCount = 0, microCount = 0, datasetCount = 0;
    for (const { node, versions } of items) {
        if (node.deleted_at || versions?.length) {
            if (node.type === 'micro') microCount++;
            else if (node.type === 'page') pageCount++;
            else if (node.type === 'dataset') datasetCount++;
            else articleCount++;
            groups.push({
                id: node.id,
                title: node.title,
                slug: node.slug,
                type: node.type,
                isNodeDeleted: !!node.deleted_at,
                deletedAt: node.deleted_at || versions?.[0]?.deletedAt || new Date().toISOString(),
                versions: versions || []
            });
        }
    }
    return { groups, articleCount, pageCount, microCount, datasetCount };
}

export async function findDeletedItemIdsForEmptyTrash(
    db: D1Database,
    siteId: string,
    category: TrashCategory
): Promise<{ fullyDeletedIds: string[]; softDeletedVersionOnlyIds: string[] }> {
    const table = CATEGORY_TABLE_MAP[category];
    const [nodesRes, verOnlyRes] = await db.batch([
        db.prepare(`SELECT id FROM ${table} WHERE site_id = ? AND deleted_at IS NOT NULL`).bind(siteId),
        db.prepare(`SELECT DISTINCT t.id FROM ${table} t INNER JOIN entity_versions v ON v.entity_type = ? AND v.entity_id = t.id WHERE t.site_id = ? AND t.deleted_at IS NULL AND v.deleted_at IS NOT NULL`).bind(category, siteId)
    ]);
    return {
        fullyDeletedIds: ((nodesRes.results || []) as Array<{ id: string }>).map(r => r.id),
        softDeletedVersionOnlyIds: ((verOnlyRes.results || []) as Array<{ id: string }>).map(r => r.id)
    };
}

export function buildSoftDeleteNodeStatements(
    db: D1Database,
    entityId: string,
    entityType?: TrashCategory,
    siteId?: string
): D1PreparedStatement[] {
    const configs = entityType
        ? ENTITY_TABLE_CONFIGS.filter(c => c.type === entityType)
        : ENTITY_TABLE_CONFIGS;
    const s = siteId ? ' AND site_id = ?' : '';
    const b1: any[] = siteId ? [entityId, siteId] : [entityId];
    return configs.flatMap(c => [
        db.prepare(`UPDATE ${c.table} SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?${s} AND deleted_at IS NULL`).bind(...b1),
        db.prepare(`UPDATE entity_versions SET deleted_at = CURRENT_TIMESTAMP WHERE entity_type = ? AND entity_id = ?${s} AND deleted_at IS NULL`).bind(c.type, ...b1)
    ]);
}

function buildEntityChunkStatements(
    ids: string[],
    entityType: TrashCategory,
    buildForChunk: (table: string, chunk: string[], placeholders: string) => D1PreparedStatement[]
): D1PreparedStatement[] {
    if (!ids.length) return [];
    const cfg = ENTITY_TABLE_CONFIGS.find(c => c.type === entityType);
    if (!cfg) return [];
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < ids.length; i += 40) {
        const chunk = ids.slice(i, i + 40);
        const ph = chunk.map(() => '?').join(', ');
        stmts.push(...buildForChunk(cfg.table, chunk, ph));
    }
    return stmts;
}

export function buildBatchSoftDeleteNodesByTypeStatements(
    db: D1Database,
    ids: string[],
    entityType: TrashCategory,
    siteId: string
): D1PreparedStatement[] {
    return buildEntityChunkStatements(ids, entityType, (table, chunk, ph) => [
        db.prepare(`UPDATE ${table} SET deleted_at = CURRENT_TIMESTAMP WHERE site_id = ? AND id IN (${ph}) AND deleted_at IS NULL`).bind(siteId, ...chunk),
        db.prepare(`UPDATE entity_versions SET deleted_at = CURRENT_TIMESTAMP WHERE site_id = ? AND entity_type = ? AND entity_id IN (${ph}) AND deleted_at IS NULL`).bind(siteId, entityType, ...chunk)
    ]);
}

export function buildRestoreNodeStatements(
    db: D1Database,
    entityId: string,
    activeVersions: { artVerId?: string | null; pageVerId?: string | null; microVerId?: string | null; datasetVerId?: string | null },
    entityType?: TrashCategory,
    siteId?: string,
    nodeDeletedAt?: string | null
): D1PreparedStatement[] {
    const configs = entityType
        ? ENTITY_TABLE_CONFIGS.filter(c => c.type === entityType)
        : ENTITY_TABLE_CONFIGS;
    return configs.flatMap((c) => {
        const vId = c.type === 'article'
            ? activeVersions.artVerId
            : (c.type === 'page' ? activeVersions.pageVerId : (c.type === 'micro' ? activeVersions.microVerId : activeVersions.datasetVerId));

        // Only restore the active version or versions trashed together with the node, keeping older deleted versions trashed.
        const verCond = vId && nodeDeletedAt
            ? ` AND (id = ? OR (deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') >= REPLACE(datetime(?, '-2 seconds'), ' ', 'T')))`
            : (vId ? ` AND id = ?` : (nodeDeletedAt ? ` AND (deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') >= REPLACE(datetime(?, '-2 seconds'), ' ', 'T'))` : ''));
        const verBinds: any[] = [c.type, entityId];
        if (siteId) verBinds.push(siteId);
        if (vId) verBinds.push(vId);
        if (nodeDeletedAt) verBinds.push(nodeDeletedAt);

        const s = siteId ? ' AND site_id = ?' : '';
        const nodeBinds: any[] = siteId ? [vId || null, entityId, siteId] : [vId || null, entityId];
        const stmts: D1PreparedStatement[] = [
            db.prepare(`UPDATE ${c.table} SET deleted_at = NULL, current_version_id = COALESCE(?, current_version_id), updated_at = CURRENT_TIMESTAMP WHERE id = ?${s}`).bind(...nodeBinds),
            db.prepare(`UPDATE entity_versions SET deleted_at = NULL WHERE entity_type = ? AND entity_id = ?${s}${verCond}`).bind(...verBinds)
        ];
        if (c.type === 'dataset') {
            const dsBinds: any[] = siteId ? [siteId, entityId, siteId] : [entityId];
            stmts.push(
                db.prepare(`
                    UPDATE dataset_collections SET deleted_at = NULL
                    WHERE ${siteId ? 'site_id = ? AND ' : ''}id = (SELECT collection_id FROM datasets WHERE id = ?${s})
                      AND NOT EXISTS (
                          SELECT 1 FROM dataset_collections dc2
                          WHERE dc2.site_id = dataset_collections.site_id
                            AND dc2.slug = dataset_collections.slug
                            AND dc2.deleted_at IS NULL
                            AND dc2.id != dataset_collections.id
                      )
                `).bind(...dsBinds)
            );
        }
        return stmts;
    });
}

export function buildHardDeleteNodeStatements(
    db: D1Database,
    entityId: string,
    entityType?: TrashCategory,
    siteId?: string
): D1PreparedStatement[] {
    const configs = entityType
        ? ENTITY_TABLE_CONFIGS.filter(c => c.type === entityType)
        : ENTITY_TABLE_CONFIGS;
    const s = siteId ? ' AND site_id = ?' : '';
    const b1: any[] = siteId ? [entityId, siteId] : [entityId];
    return [
        ...configs.flatMap(c => [
            db.prepare(`DELETE FROM entity_versions WHERE entity_type = ? AND entity_id = ?${s}`).bind(c.type, ...b1),
            db.prepare(`DELETE FROM ${c.table} WHERE id = ?${s}`).bind(...b1)
        ]),
        db.prepare(`DELETE FROM content_relations WHERE ${siteId ? 'site_id = ? AND ' : ''}(source_id = ? OR target_id = ?)`).bind(...(siteId ? [siteId, entityId, entityId] : [entityId, entityId]))
    ];
}

export function buildBatchHardDeleteNodesByTypeStatements(
    db: D1Database,
    ids: string[],
    entityType: TrashCategory,
    siteId: string
): D1PreparedStatement[] {
    return buildEntityChunkStatements(ids, entityType, (table, chunk, ph) => [
        db.prepare(`DELETE FROM entity_versions WHERE site_id = ? AND entity_type = ? AND entity_id IN (${ph})`).bind(siteId, entityType, ...chunk),
        db.prepare(`DELETE FROM ${table} WHERE site_id = ? AND id IN (${ph})`).bind(siteId, ...chunk),
        db.prepare(`DELETE FROM content_relations WHERE site_id = ? AND (source_id IN (${ph}) OR target_id IN (${ph}))`).bind(siteId, ...chunk, ...chunk)
    ]);
}

export function buildCleanupOrphanedDeletedDatasetCollectionsStatement(db: D1Database, siteId: string): D1PreparedStatement {
    return db.prepare(`
        DELETE FROM dataset_collections
        WHERE site_id = ? AND deleted_at IS NOT NULL
          AND id NOT IN (SELECT collection_id FROM datasets WHERE site_id = ? AND collection_id IS NOT NULL AND collection_id != '')
    `).bind(siteId, siteId);
}

export function buildHardDeleteDeletedVersionsForEntityStatements(
    db: D1Database,
    entityType: TrashCategory,
    entityId: string,
    siteId: string
): D1PreparedStatement[] {
    return [
        db.prepare(`DELETE FROM entity_versions WHERE entity_type = ? AND entity_id = ? AND site_id = ? AND deleted_at IS NOT NULL`).bind(entityType, entityId, siteId)
    ];
}

export function buildSoftDeleteVersionStatements(db: D1Database, versionId: string, siteId?: string): D1PreparedStatement[] {
    const b: any[] = siteId ? [versionId, siteId] : [versionId];
    return [db.prepare(`UPDATE entity_versions SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?${siteId ? ' AND site_id = ?' : ''}`).bind(...b)];
}

export function buildRestoreVersionStatements(
    db: D1Database,
    versionId: string,
    entityId?: string,
    siteId?: string,
    snapshot?: EntityVersionRow | null,
    microRenderedHtml?: string,
    resolvedTranslationGroupId?: string | null
): D1PreparedStatement[] {
    const s = siteId ? ' AND site_id = ?' : '';
    const b1: any[] = siteId ? [versionId, siteId] : [versionId];
    const stmts: D1PreparedStatement[] = [
        db.prepare(`UPDATE entity_versions SET deleted_at = NULL WHERE id = ?${s}`).bind(...b1)
    ];
    const targetNodeId = entityId || snapshot?.entity_id;
    const targetType = snapshot?.entity_type;
    if (targetNodeId) {
        const configs = targetType && targetType !== 'theme'
            ? ENTITY_TABLE_CONFIGS.filter(c => c.type === targetType)
            : ENTITY_TABLE_CONFIGS;
        for (const c of configs) {
            const hasTgCol = c.type === 'article' || c.type === 'page';
            const clearTg = hasTgCol && resolvedTranslationGroupId === null;
            let restoredTgId = resolvedTranslationGroupId ? String(resolvedTranslationGroupId).trim() : '';
            if (!restoredTgId && resolvedTranslationGroupId === undefined && hasTgCol && snapshot?.metadata_snapshot) {
                try {
                    const parsedSnapMeta = JSON.parse(snapshot.metadata_snapshot);
                    if (typeof parsedSnapMeta?.translation_group_id === 'string') {
                        restoredTgId = parsedSnapMeta.translation_group_id.trim();
                    }
                } catch {}
            }
            const tgSql = clearTg
                ? `, translation_group_id = NULL`
                : `, translation_group_id = COALESCE(NULLIF(?, ''), translation_group_id)`;
            const extraCols = c.type === 'micro'
                ? `, title = COALESCE(NULLIF(?, ''), title), content_raw = COALESCE(?, content_raw), content_html = COALESCE(?, content_html), metadata = COALESCE(?, metadata)`
                : hasTgCol
                    ? `, title = COALESCE(NULLIF(?, ''), title), summary = COALESCE(?, summary), metadata = COALESCE(?, metadata)${tgSql}`
                    : `, title = COALESCE(NULLIF(?, ''), title), summary = COALESCE(?, summary), metadata = COALESCE(?, metadata)`;
            const extraBinds = snapshot
                ? (c.type === 'micro'
                    ? [snapshot.title || '', snapshot.content_raw ?? null, microRenderedHtml ?? snapshot.content_rendered ?? null, snapshot.metadata_snapshot ?? null]
                    : hasTgCol
                        ? (clearTg
                            ? [snapshot.title || '', snapshot.summary ?? null, snapshot.metadata_snapshot ?? null]
                            : [snapshot.title || '', snapshot.summary ?? null, snapshot.metadata_snapshot ?? null, restoredTgId])
                        : [snapshot.title || '', snapshot.summary ?? null, snapshot.metadata_snapshot ?? null])
                : null;
            const nodeBinds: any[] = extraBinds
                ? [versionId, ...extraBinds, targetNodeId, ...(siteId ? [siteId] : [])]
                : [versionId, targetNodeId, ...(siteId ? [siteId] : [])];
            stmts.unshift(
                db.prepare(`UPDATE ${c.table} SET deleted_at = NULL, current_version_id = ?${extraBinds ? extraCols : ''}, updated_at = CURRENT_TIMESTAMP WHERE id = ?${s}`).bind(...nodeBinds)
            );
            if (c.type === 'dataset') {
                stmts.push(
                    db.prepare(`
                        UPDATE dataset_collections SET deleted_at = NULL
                        WHERE ${siteId ? 'site_id = ? AND ' : ''}id = (SELECT collection_id FROM datasets WHERE id = ?${s})
                          AND NOT EXISTS (
                              SELECT 1 FROM dataset_collections dc2
                              WHERE dc2.site_id = dataset_collections.site_id
                                AND dc2.slug = dataset_collections.slug
                                AND dc2.deleted_at IS NULL
                                AND dc2.id != dataset_collections.id
                          )
                    `).bind(...(siteId ? [siteId, targetNodeId, siteId] : [targetNodeId]))
                );
            }
        }
    }
    return stmts;
}

export function buildHardDeleteVersionStatements(db: D1Database, versionId: string, siteId?: string): D1PreparedStatement[] {
    const b: any[] = siteId ? [versionId, siteId] : [versionId];
    return [db.prepare(`DELETE FROM entity_versions WHERE id = ?${siteId ? ' AND site_id = ?' : ''}`).bind(...b)];
}
