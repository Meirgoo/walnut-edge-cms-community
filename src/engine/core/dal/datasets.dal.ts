import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Dataset, DatasetCollection } from '../../types';
import { buildThemePriorityOrderSql } from './themes-read.dal';
import { parseJson } from '../utils';
import { buildTrashCountStatement, normalizePagination, queryChunkedRowsByIds, updStmt } from './content-common';
import { findMaxEntityVersionNumberByType, buildInsertEntityVersionStatement } from './versions.dal';
import { extractApiProtocolReferences } from '../../../shared/content-rules';
import {
    mergeSiteAndThemeSchemas,
    extractSchemaFields,
    findSchemaBySlug,
    findDatasetCollectionsBySite,
    findDatasetCollectionBySlug,
    findSchemasBySite,
    queryDatasetsJson1FromDb,
    queryDatasetsWithJson1Filter,
    type ThemeSchemaItem
} from './datasets-read.dal';

export {
    mergeSiteAndThemeSchemas,
    extractSchemaFields,
    findSchemaBySlug,
    findDatasetCollectionsBySite,
    findDatasetCollectionBySlug,
    findSchemasBySite,
    queryDatasetsJson1FromDb,
    queryDatasetsWithJson1Filter,
    type ThemeSchemaItem
};

export async function findDatasetById(
    db: D1Database,
    id: string,
    siteId?: string,
    includeTrashed = false
): Promise<Dataset | null> {
    const b: any[] = siteId ? [id, siteId] : [id];
    const trashClause = includeTrashed ? '' : ' AND deleted_at IS NULL';
    return (await db.prepare(
        `SELECT * FROM datasets WHERE id = ?${siteId ? ' AND site_id = ?' : ''}${trashClause} LIMIT 1`
    ).bind(...b).first<Dataset>()) || null;
}

export async function findLatestDatasetVersionNumber(
    db: D1Database,
    datasetId: string
): Promise<number | null> {
    const maxVer = await findMaxEntityVersionNumberByType(db, 'dataset', datasetId);
    return maxVer > 0 ? maxVer : null;
}

export async function findDatasetSlugConflict(
    db: D1Database,
    siteId: string,
    collectionId: string,
    slug: string,
    excludeId?: string
): Promise<boolean> {
    const normCol = collectionId || '';
    const sql = excludeId
        ? `SELECT id FROM datasets WHERE site_id = ? AND collection_id = ? AND slug = ? AND id != ? AND deleted_at IS NULL LIMIT 1`
        : `SELECT id FROM datasets WHERE site_id = ? AND collection_id = ? AND slug = ? AND deleted_at IS NULL LIMIT 1`;
    const row = excludeId
        ? await db.prepare(sql).bind(siteId, normCol, slug, excludeId).first<{ id: string }>()
        : await db.prepare(sql).bind(siteId, normCol, slug).first<{ id: string }>();
    return Boolean(row);
}

export function buildPurgeTrashedDatasetStatements(
    db: D1Database,
    siteId: string,
    collectionId: string,
    slug: string
): D1PreparedStatement[] {
    const normCol = collectionId || '';
    return [
        db.prepare(
            `DELETE FROM entity_versions WHERE site_id = ? AND entity_type = 'dataset' AND entity_id IN (SELECT id FROM datasets WHERE site_id = ? AND collection_id = ? AND slug = ? AND deleted_at IS NOT NULL)`
        ).bind(siteId, siteId, normCol, slug),
        db.prepare(
            `DELETE FROM datasets WHERE site_id = ? AND collection_id = ? AND slug = ? AND deleted_at IS NOT NULL`
        ).bind(siteId, normCol, slug)
    ];
}

export function buildPurgeTrashedDatasetCollectionStatement(
    db: D1Database,
    siteId: string,
    slug: string
): D1PreparedStatement {
    return db.prepare(
        `DELETE FROM dataset_collections WHERE site_id = ? AND slug = ? AND deleted_at IS NOT NULL`
    ).bind(siteId, slug);
}

export const getLatestDatasetVersionNumber = findLatestDatasetVersionNumber;

export async function findDatasetsBySite(
    db: D1Database,
    siteId: string
): Promise<Dataset[]> {
    const { results } = await db.prepare(`
        SELECT * FROM datasets 
        WHERE site_id = ? AND deleted_at IS NULL
        ORDER BY sort_order DESC, updated_at DESC, created_at DESC
    `).bind(siteId).all<Dataset>();
    return results || [];
}

export async function findDatasetCollectionById(
    db: D1Database,
    id: string,
    siteId?: string
): Promise<DatasetCollection | null> {
    const b: any[] = siteId ? [id, siteId] : [id];
    return (await db.prepare(
        `SELECT * FROM dataset_collections WHERE id = ?${siteId ? ' AND site_id = ?' : ''} AND deleted_at IS NULL LIMIT 1`
    ).bind(...b).first<DatasetCollection>()) || null;
}

export async function assertDatasetCollectionSlugFreeForRestore(
    db: D1Database,
    siteId: string,
    datasetId: string
): Promise<void> {
    const col = await db.prepare(`
        SELECT dc.id, dc.slug, dc.deleted_at
        FROM datasets d
        JOIN dataset_collections dc ON dc.id = d.collection_id AND dc.site_id = d.site_id
        WHERE d.id = ? AND d.site_id = ?
        LIMIT 1
    `).bind(datasetId, siteId).first<{ id: string; slug: string; deleted_at?: string | null }>();
    if (!col?.deleted_at) return;
    const conflict = await findDatasetCollectionBySlug(db, siteId, col.slug);
    if (conflict && conflict.id !== col.id) {
        throw new Error(`SLUG_CONFLICT: Cannot restore dataset collection because an active collection already uses slug [${col.slug}]`);
    }
}

export async function findDatasetsByCollectionId(
    db: D1Database,
    siteId: string,
    collectionId: string
): Promise<Dataset[]> {
    const { results } = await db.prepare(`
        SELECT * FROM datasets
        WHERE site_id = ? AND collection_id = ? AND deleted_at IS NULL
        ORDER BY sort_order DESC, updated_at DESC, created_at DESC
    `).bind(siteId, collectionId).all<Dataset>();
    return results || [];
}

export async function findDatasetsByCollectionIds(
    db: D1Database,
    siteId: string,
    collectionIds: string[]
): Promise<Dataset[]> {
    return await queryChunkedRowsByIds<Dataset>(collectionIds, async (chunk, placeholders) => {
        const { results } = await db.prepare(`
            SELECT * FROM datasets
            WHERE site_id = ? AND collection_id IN (${placeholders}) AND deleted_at IS NULL
            ORDER BY sort_order DESC, updated_at DESC, created_at DESC
        `).bind(siteId, ...chunk).all<Dataset>();
        return results || [];
    });
}

export async function findDatasetCollectionsByIdsForExport(
    db: D1Database,
    ids: string[],
    siteId: string
): Promise<DatasetCollection[]> {
    return await queryChunkedRowsByIds<DatasetCollection>(ids, async (chunk, placeholders) => {
        const { results } = await db.prepare(
            `SELECT * FROM dataset_collections WHERE id IN (${placeholders}) AND site_id = ? AND deleted_at IS NULL`
        ).bind(...chunk, siteId).all<DatasetCollection>();
        return results || [];
    });
}

export async function findDatasetsListBundle(
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
): Promise<{
    collections: DatasetCollection[];
    allCollections: Array<{ id: string; slug: string; name: string; schema_key: string }>;
    totalCount: number;
    datasets: Dataset[];
    schemas: ThemeSchemaItem[];
    trashCount: number;
    sites: any[];
    refPagesByKey: Record<string, number>;
}> {
    const usePagination = Boolean(pagination && (pagination.page !== undefined || pagination.limit !== undefined));
    const norm = usePagination ? normalizePagination({ page: pagination?.page, limit: pagination?.limit, maxLimit: 200 }) : null;
    const colsStmt = norm
        ? db.prepare(`
            SELECT dc.*,
                   COUNT(d.id) as item_count,
                   COALESCE(MAX(d.updated_at), dc.updated_at) as latest_updated_at
            FROM dataset_collections dc
            LEFT JOIN datasets d ON d.collection_id = dc.id AND d.site_id = dc.site_id AND d.deleted_at IS NULL
            WHERE dc.site_id = ? AND dc.deleted_at IS NULL
            GROUP BY dc.id
            ORDER BY latest_updated_at DESC, dc.created_at DESC
            LIMIT ? OFFSET ?
        `).bind(siteId, norm.limit, norm.offset)
        : db.prepare(`
            SELECT dc.*,
                   COUNT(d.id) as item_count,
                   COALESCE(MAX(d.updated_at), dc.updated_at) as latest_updated_at
            FROM dataset_collections dc
            LEFT JOIN datasets d ON d.collection_id = dc.id AND d.site_id = dc.site_id AND d.deleted_at IS NULL
            WHERE dc.site_id = ? AND dc.deleted_at IS NULL
            GROUP BY dc.id
            ORDER BY latest_updated_at DESC, dc.created_at DESC
        `).bind(siteId);
    const batchQueries: D1PreparedStatement[] = [
        colsStmt,
        db.prepare(`SELECT * FROM datasets WHERE site_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, updated_at DESC`).bind(siteId),
        buildTrashCountStatement(db, 'datasets', 'dataset', siteId),
        db.prepare(`
            SELECT t.metadata FROM themes t
            LEFT JOIN sites s ON s.id = ?
            WHERE t.deleted_at IS NULL
            ORDER BY ${buildThemePriorityOrderSql('s.id')}
            LIMIT 1
        `).bind(siteId),
        db.prepare(`SELECT * FROM sites WHERE status = 'active' ORDER BY created_at ASC`),
        db.prepare(`
            SELECT p.id, p.metadata, pv.content_raw
            FROM pages p
            LEFT JOIN entity_versions pv ON p.current_version_id = pv.id AND pv.entity_type = 'page'
            WHERE p.site_id = ? AND p.deleted_at IS NULL
        `).bind(siteId)
    ];
    if (norm) {
        batchQueries.push(
            db.prepare(`SELECT id, slug, name, schema_key FROM dataset_collections WHERE site_id = ? AND deleted_at IS NULL ORDER BY created_at DESC`).bind(siteId)
        );
    }
    const batchRes = await db.batch(batchQueries);
    const colRes = batchRes[0];
    const dsRes = batchRes[1];
    const trashRes = batchRes[2];
    const themeRes = batchRes[3];
    const sitesRes = batchRes[4];
    const pagesRefRes = batchRes[5];
    const allColsRes = norm ? batchRes[6] : undefined;
    const collections = (colRes.results || []) as DatasetCollection[];
    const allCollections = allColsRes
        ? (allColsRes.results || []) as Array<{ id: string; slug: string; name: string; schema_key: string }>
        : collections.map(c => ({ id: c.id, slug: c.slug, name: c.name, schema_key: c.schema_key }));
    const datasets = (dsRes.results || []) as Dataset[];
    const trashCount = Number((trashRes.results?.[0] as { total?: number } | undefined)?.total || 0);
    const themeRow = (themeRes.results?.[0] as any) || null;
    const currentSiteRow = (sitesRes.results || []).find((s: any) => s.id === siteId) as any;
    const siteSettings = parseJson<Record<string, any>>(currentSiteRow?.settings, {});
    const refPagesByKey: Record<string, number> = {};
    for (const p of (pagesRefRes.results || []) as Array<{ id: string; metadata?: string; content_raw?: string }>) {
        const hay = `${p.content_raw || ''}\n${p.metadata || ''}`;
        if (!hay.includes('@api:') && !hay.includes('dataset')) continue;
        const matchedKeys = new Set<string>();
        for (const ref of extractApiProtocolReferences(hay)) {
            for (const target of ref.datasetTargets) {
                matchedKeys.add(target);
            }
        }
        for (const m of hay.matchAll(/["'](?:datasetSchemaSlug|dataset_schema_slug|collection_slug|collection|schema_slug)["']\s*:\s*["']([a-zA-Z0-9_-]+)["']/gi)) {
            if (m[1]) matchedKeys.add(m[1]);
        }
        for (const key of matchedKeys) {
            refPagesByKey[key] = (refPagesByKey[key] || 0) + 1;
        }
    }
    let themeSchemas: any[] = [];
    if (themeRow?.metadata) {
        try {
            const meta = typeof themeRow.metadata === 'string' ? JSON.parse(themeRow.metadata) : themeRow.metadata;
            themeSchemas = Array.isArray(meta?.schemas) ? meta.schemas : [];
        } catch {}
    }
    const schemas: ThemeSchemaItem[] = mergeSiteAndThemeSchemas(themeSchemas, siteSettings).map((s: any) => ({
        id: s.id || `schema_${s.slug || s.type}`,
        site_id: siteId,
        slug: s.slug || s.type,
        title: s.name || s.title || s.slug,
        summary: s.description || s.summary || '',
        metadata: s,
        fields: extractSchemaFields(s)
    }));
    return {
        collections,
        allCollections,
        totalCount: allCollections.length,
        datasets,
        schemas,
        trashCount,
        sites: sitesRes.results || [],
        refPagesByKey
    };
}

export async function findDatasetsByIdsForExport(
    db: D1Database,
    ids: string[],
    siteId?: string
): Promise<Dataset[]> {
    return await queryChunkedRowsByIds<Dataset>(ids, async (chunk, placeholders) => {
        const { results } = siteId
            ? await db.prepare(`SELECT * FROM datasets WHERE id IN (${placeholders}) AND site_id = ? AND deleted_at IS NULL`).bind(...chunk, siteId).all<Dataset>()
            : await db.prepare(`SELECT * FROM datasets WHERE id IN (${placeholders}) AND deleted_at IS NULL`).bind(...chunk).all<Dataset>();
        return results || [];
    });
}

export function buildUpdateDatasetStatement(
    db: D1Database,
    params: {
        id: string;
        siteId?: string;
        slug?: string;
        title: string;
        summary?: string;
        metadataStr: string;
        currentVersionId: string;
        status?: string;
        sortOrder?: number;
    }
): D1PreparedStatement {
    const sortVal = params.sortOrder !== undefined && Number.isFinite(params.sortOrder)
        ? Math.trunc(params.sortOrder)
        : null;
    const cleanSlug = params.slug ? String(params.slug).trim() : null;
    return updStmt(
        db,
        'datasets',
        `slug = COALESCE(?, slug), title = ?, summary = ?, metadata = ?, current_version_id = ?, status = COALESCE(?, status), sort_order = COALESCE(?, sort_order)`,
        [cleanSlug, params.title, params.summary || '', params.metadataStr, params.currentVersionId, params.status ?? null, sortVal],
        params.id,
        params.siteId
    );
}

export function buildInsertDatasetCollectionStatement(
    db: D1Database,
    params: {
        id: string;
        siteId: string;
        slug: string;
        name: string;
        schemaKey: string;
        description?: string;
    }
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO dataset_collections (id, site_id, slug, name, schema_key, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).bind(params.id, params.siteId, params.slug, params.name, params.schemaKey, params.description || '');
}

export function buildUpdateDatasetCollectionStatement(
    db: D1Database,
    params: {
        id: string;
        siteId: string;
        name: string;
        slug?: string;
        description?: string;
    }
): D1PreparedStatement {
    return db.prepare(`
        UPDATE dataset_collections
        SET name = ?, slug = COALESCE(?, slug), description = COALESCE(?, description), updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND site_id = ? AND deleted_at IS NULL
    `).bind(params.name, params.slug ?? null, params.description ?? null, params.id, params.siteId);
}

export function buildSoftDeleteDatasetCollectionStatement(
    db: D1Database,
    siteId: string,
    collectionId: string
): D1PreparedStatement {
    return db.prepare(`UPDATE dataset_collections SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(collectionId, siteId);
}

export function buildSoftDeleteDatasetsByCollectionStatement(
    db: D1Database,
    siteId: string,
    collectionId: string
): D1PreparedStatement {
    return db.prepare(`UPDATE datasets SET deleted_at = CURRENT_TIMESTAMP WHERE collection_id = ? AND site_id = ? AND deleted_at IS NULL`).bind(collectionId, siteId);
}

export function buildSoftDeleteDatasetVersionsByCollectionStatement(
    db: D1Database,
    siteId: string,
    collectionId: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE entity_versions
        SET deleted_at = CURRENT_TIMESTAMP
        WHERE site_id = ? AND entity_type = 'dataset' AND deleted_at IS NULL
          AND entity_id IN (SELECT id FROM datasets WHERE collection_id = ? AND site_id = ?)
    `).bind(siteId, collectionId, siteId);
}

export function buildInsertDatasetStatement(
    db: D1Database,
    params: {
        id: string;
        siteId: string;
        collectionId?: string | null;
        schemaSlug: string;
        schemaId?: string;
        slug: string;
        title: string;
        summary?: string;
        metadataStr: string;
        currentVersionId: string;
        status: string;
        sortOrder?: number;
        curatorId?: string | null;
    }
): D1PreparedStatement {
    const sortVal = params.sortOrder !== undefined && Number.isFinite(params.sortOrder)
        ? Math.trunc(params.sortOrder)
        : 0;
    return db.prepare(`
        INSERT INTO datasets (id, site_id, collection_id, schema_slug, slug, title, summary, metadata, status, sort_order, curator_id, current_version_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).bind(
        params.id,
        params.siteId,
        params.collectionId || '',
        params.schemaSlug,
        params.slug,
        params.title,
        params.summary || '',
        params.metadataStr,
        params.status,
        sortVal,
        params.curatorId || null,
        params.currentVersionId
    );
}

export function buildInsertDatasetVersionStatement(
    db: D1Database,
    params: {
        id: string;
        siteId?: string;
        datasetId: string;
        versionNumber: number;
        title?: string;
        summary?: string;
        contentRaw?: string;
        metadataStr: string;
        commitMessage?: string;
        authorId?: string | null;
    }
): D1PreparedStatement {
    return buildInsertEntityVersionStatement(db, {
        id: params.id,
        siteId: params.siteId || 'site_default',
        entityType: 'dataset',
        entityId: params.datasetId,
        versionNumber: params.versionNumber,
        title: params.title || 'Dataset Item',
        summary: params.summary || '',
        contentRaw: params.contentRaw || '',
        metadataSnapshot: params.metadataStr,
        commitMessage: params.commitMessage || 'Update dataset version',
        authorId: params.authorId || null
    });
}

export function buildSoftDeleteDatasetStatement(
    db: D1Database,
    datasetId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`UPDATE datasets SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(datasetId, siteId)
        : db.prepare(`UPDATE datasets SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(datasetId);
}

export async function countActiveSchemaDependents(
    db: D1Database,
    siteId: string,
    schemaSlug: string
): Promise<number> {
    if (!schemaSlug) return 0;
    const [colRes, itemRes] = await db.batch([
        db.prepare(`SELECT COUNT(*) as total FROM dataset_collections WHERE site_id = ? AND schema_key = ? AND deleted_at IS NULL`).bind(siteId, schemaSlug),
        db.prepare(`SELECT COUNT(*) as total FROM datasets WHERE site_id = ? AND schema_slug = ? AND deleted_at IS NULL`).bind(siteId, schemaSlug)
    ]);
    const cols = Number((colRes?.results?.[0] as { total?: number } | undefined)?.total || 0);
    const items = Number((itemRes?.results?.[0] as { total?: number } | undefined)?.total || 0);
    return cols + items;
}
