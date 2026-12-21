import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    ContentEntity,
    mapContentEntityRow,
    findEntityForVcs,
    findLatestEntityVersion,
    buildUpdateContentEntityStatement,
    buildTrashCountStatement,
    normalizePagination,
    bindInsertVersion,
    insStmt
} from './content-common';

export const findMicroForVcs = (db: D1Database, microId: string, siteId?: string) =>
    findEntityForVcs(db, 'micros', microId, siteId);

export const findLatestMicroVersion = (db: D1Database, microId: string) =>
    findLatestEntityVersion(db, 'micro', microId);

export const buildUpdateMicroMetadataOnlyStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'micros', params, false);

export const buildInsertMicroVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    bindInsertVersion(db, 'micro', params);

export const buildUpdateMicroWithVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'micros', params, true);

export function buildInsertMicroStatement(db: D1Database, params: any): D1PreparedStatement {
    return insStmt(
        db,
        'micros',
        'id, site_id, slug, locale, progress, status, visibility, title, content_raw, content_html, metadata, current_version_id, curator_id, published_at, created_at, updated_at',
        [params.id, params.siteId, params.slug, params.locale, params.progress, params.status, params.visibility || 'public', params.title, params.contentRaw, params.contentHtml || '', params.metadataStr, params.currentVersionId, params.curatorId, params.publishedAt, params.createdAt, params.updatedAt]
    );
}

export async function findMicrosAndTrashCount(
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
): Promise<{ items: ContentEntity[]; trashCount: number; totalCount: number }> {
    const usePagination = Boolean(pagination && (pagination.page !== undefined || pagination.limit !== undefined));
    const norm = usePagination ? normalizePagination({ page: pagination?.page, limit: pagination?.limit, maxLimit: 200 }) : null;
    const nodesStmt = norm
        ? db.prepare(`
            SELECT m.id, m.slug, 'micro' as type, m.title, m.locale, m.progress, m.status, m.metadata, m.updated_at, COALESCE(mv.content_raw, m.content_raw) as content_raw
            FROM micros m
            LEFT JOIN entity_versions mv ON mv.id = m.current_version_id AND mv.entity_type = 'micro' AND mv.deleted_at IS NULL
            WHERE m.site_id = ? AND m.deleted_at IS NULL
            ORDER BY m.updated_at DESC
            LIMIT ? OFFSET ?
        `).bind(siteId, norm.limit, norm.offset)
        : db.prepare(`
            SELECT m.id, m.slug, 'micro' as type, m.title, m.locale, m.progress, m.status, m.metadata, m.updated_at, COALESCE(mv.content_raw, m.content_raw) as content_raw
            FROM micros m
            LEFT JOIN entity_versions mv ON mv.id = m.current_version_id AND mv.entity_type = 'micro' AND mv.deleted_at IS NULL
            WHERE m.site_id = ? AND m.deleted_at IS NULL
            ORDER BY m.updated_at DESC
        `).bind(siteId);
    const batchStmts: D1PreparedStatement[] = [
        nodesStmt,
        buildTrashCountStatement(db, 'micros', 'micro', siteId)
    ];
    if (norm) {
        batchStmts.push(
            db.prepare(`SELECT COUNT(*) as total FROM micros WHERE site_id = ? AND deleted_at IS NULL`).bind(siteId)
        );
    }
    const batchRes = await db.batch(batchStmts);
    const nodesRes = batchRes[0];
    const trashRes = batchRes[1];
    const totalRes = norm ? batchRes[2] : undefined;
    const items = (nodesRes.results || []).map(r => mapContentEntityRow(r, 'micro'));

    return {
        items,
        trashCount: Number((trashRes.results?.[0] as any)?.total || 0),
        totalCount: totalRes ? Number((totalRes.results?.[0] as any)?.total || 0) : items.length
    };
}

export const getMicrosListData = (
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
) => findMicrosAndTrashCount(db, siteId, pagination);
