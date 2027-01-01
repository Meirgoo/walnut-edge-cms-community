import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { MediaAsset } from '../../types';
import { applyPublicAssetDomain, buildContentVariantUrl } from '../url';

const MAX_MEDIA_FOLDER_DEPTH = 10;

export function normalizeMediaFolderPath(raw?: string | null): string {
    const cleaned = String(raw || '')
        .replace(/\\/g, '/')
        .replace(/[\x00-\x1f<>"]/g, '')
        .trim();
    if (!cleaned || cleaned === '/') return '';
    const segments = cleaned
        .split('/')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== '.' && s !== '..');
    return segments.slice(0, MAX_MEDIA_FOLDER_DEPTH).join('/');
}

export function getParentMediaFolderPath(folderPath: string): string {
    const norm = normalizeMediaFolderPath(folderPath);
    if (!norm) return '';
    const idx = norm.lastIndexOf('/');
    return idx === -1 ? '' : norm.slice(0, idx);
}

export function getMediaFolderBasename(folderPath: string): string {
    const norm = normalizeMediaFolderPath(folderPath);
    if (!norm) return '';
    const idx = norm.lastIndexOf('/');
    return idx === -1 ? norm : norm.slice(idx + 1);
}

export function expandMediaFolderAncestors(paths: Iterable<string>): string[] {
    const set = new Set<string>();
    for (const raw of paths) {
        const norm = normalizeMediaFolderPath(raw);
        if (!norm) continue;
        const segs = norm.split('/');
        let acc = '';
        for (const seg of segs) {
            acc = acc ? `${acc}/${seg}` : seg;
            set.add(acc);
        }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function extractMediaAssetFolder(asset: { metadata?: unknown }): string {
    if (!asset || !asset.metadata) return '';
    let meta: Record<string, any> = {};
    if (typeof asset.metadata === 'string') {
        try { meta = JSON.parse(asset.metadata) || {}; } catch { meta = {}; }
    } else if (typeof asset.metadata === 'object') {
        meta = asset.metadata as Record<string, any>;
    }
    return normalizeMediaFolderPath(meta?.folder);
}

export function collectSiteMediaFolders(
    assets: Array<{ metadata?: unknown }>,
    explicitFolders?: unknown
): string[] {
    const seeds: string[] = [];
    if (Array.isArray(explicitFolders)) {
        for (const f of explicitFolders) {
            const norm = normalizeMediaFolderPath(String(f || ''));
            if (norm) seeds.push(norm);
        }
    }
    for (const asset of assets) {
        const folder = extractMediaAssetFolder(asset);
        if (folder) seeds.push(folder);
    }
    return expandMediaFolderAncestors(seeds);
}

export function buildInsertMediaAssetStatement(
    db: D1Database,
    asset: {
        id: string;
        siteId: string;
        uploaderId?: string | null;
        fileName: string;
        fileSize: number;
        mimeType: string;
        r2Key: string;
        publicUrl: string;
        metadataStr?: string | null;
        createdAt?: string;
    }
): D1PreparedStatement {
    const nowIso = asset.createdAt || new Date().toISOString();
    return db.prepare(`
        INSERT INTO media_assets (
            id, site_id, file_name, file_size, mime_type, r2_key, public_url, metadata, uploader_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
        asset.id,
        asset.siteId,
        asset.fileName,
        asset.fileSize,
        asset.mimeType,
        asset.r2Key,
        asset.publicUrl,
        asset.metadataStr || null,
        asset.uploaderId || null,
        nowIso
    );
}

export function buildSoftDeleteMediaAssetStatement(
    db: D1Database,
    mediaId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`UPDATE media_assets SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(mediaId, siteId)
        : db.prepare(`UPDATE media_assets SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(mediaId);
}

export function buildRestoreMediaAssetStatement(
    db: D1Database,
    mediaId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`UPDATE media_assets SET deleted_at = NULL WHERE id = ? AND site_id = ?`).bind(mediaId, siteId)
        : db.prepare(`UPDATE media_assets SET deleted_at = NULL WHERE id = ?`).bind(mediaId);
}

export function buildHardDeleteMediaAssetStatement(
    db: D1Database,
    mediaId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`DELETE FROM media_assets WHERE id = ? AND site_id = ?`).bind(mediaId, siteId)
        : db.prepare(`DELETE FROM media_assets WHERE id = ?`).bind(mediaId);
}

export function buildRenameMediaAssetStatement(
    db: D1Database,
    mediaId: string,
    newName: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`UPDATE media_assets SET file_name = ? WHERE id = ? AND site_id = ?`).bind(newName, mediaId, siteId)
        : db.prepare(`UPDATE media_assets SET file_name = ? WHERE id = ?`).bind(newName, mediaId);
}

export function buildUpdateMediaAssetMetadataStatement(
    db: D1Database,
    params: {
        id: string;
        siteId?: string;
        fileName: string;
        metadataStr: string;
        isPublic: number;
    }
): D1PreparedStatement {
    const s = params.siteId ? ' AND site_id = ?' : '';
    const b: any[] = [params.fileName, params.metadataStr, params.isPublic, params.id];
    if (params.siteId) b.push(params.siteId);
    return db.prepare(`UPDATE media_assets SET file_name = ?, metadata = ?, is_public = ? WHERE id = ?${s} AND deleted_at IS NULL`).bind(...b);
}

export async function findMediaAssetById(
    db: D1Database,
    mediaId: string,
    siteId?: string
): Promise<MediaAsset | null> {
    const b: any[] = siteId ? [mediaId, siteId] : [mediaId];
    return (await db.prepare(
        `SELECT * FROM media_assets WHERE id = ?${siteId ? ' AND site_id = ?' : ''} AND deleted_at IS NULL LIMIT 1`
    ).bind(...b).first<MediaAsset>()) || null;
}

export async function findMediaAssetByIdAnyState(
    db: D1Database,
    mediaId: string,
    siteId?: string
): Promise<MediaAsset | null> {
    const b: any[] = siteId ? [mediaId, siteId] : [mediaId];
    return (await db.prepare(
        `SELECT * FROM media_assets WHERE id = ?${siteId ? ' AND site_id = ?' : ''} LIMIT 1`
    ).bind(...b).first<MediaAsset>()) || null;
}

export async function findMediaAssetsBySite(
    db: D1Database,
    siteId: string
): Promise<MediaAsset[]> {
    const { results } = await db.prepare(`
        SELECT * FROM media_assets WHERE site_id = ? AND deleted_at IS NULL ORDER BY created_at DESC
    `).bind(siteId).all<MediaAsset>();
    return results || [];
}

export async function findMediaAssetsForPicker(
    db: D1Database,
    siteId: string,
    limit = 500
): Promise<Array<{ id: string; file_name: string; file_size: number; public_url: string; mime_type: string; r2_key: string; is_public: number; metadata?: string; created_at: string }>> {
    const { results } = await db.prepare(`
        SELECT id, file_name, file_size, public_url, mime_type, r2_key, is_public, metadata, created_at 
        FROM media_assets 
        WHERE site_id = ? AND deleted_at IS NULL 
        ORDER BY created_at DESC 
        LIMIT ?
    `).bind(siteId, limit).all<{ id: string; file_name: string; file_size: number; public_url: string; mime_type: string; r2_key: string; is_public: number; metadata?: string; created_at: string }>();
    return results || [];
}

export async function getMediaR2Key(db: D1Database, mediaId: string): Promise<string | null> {
    const asset = await db.prepare(
        `SELECT r2_key FROM media_assets WHERE id = ? LIMIT 1`
    ).bind(mediaId).first<{ r2_key: string }>();
    return asset?.r2_key || null;
}

function buildPublicMediaWhereClause(
    siteId: string,
    params: { id?: string; mime?: string; folder?: string }
): { whereSql: string; bindVals: any[] } {
    const whereParts = ['site_id = ?', 'is_public = 1', 'deleted_at IS NULL'];
    const bindVals: any[] = [siteId];

    if (params.id) {
        whereParts.push('id = ?');
        bindVals.push(String(params.id).trim());
    }
    if (params.mime) {
        const escapedMime = String(params.mime).trim().replace(/[\\%_]/g, '\\$&');
        whereParts.push(`mime_type LIKE ? ESCAPE '\\'`);
        bindVals.push(`${escapedMime}%`);
    }
    if (params.folder) {
        const cleanFolder = normalizeMediaFolderPath(params.folder);
        if (cleanFolder) {
            whereParts.push(`json_extract(metadata, '$.folder') = ?`);
            bindVals.push(cleanFolder);
        }
    }
    return { whereSql: whereParts.join(' AND '), bindVals };
}

export async function countPublicMediaAssets(
    db: D1Database,
    siteId: string,
    params: { id?: string; mime?: string; folder?: string } = {}
): Promise<number> {
    const { whereSql, bindVals } = buildPublicMediaWhereClause(siteId, params);
    const row = await db.prepare(
        `SELECT COUNT(*) as total FROM media_assets WHERE ${whereSql}`
    ).bind(...bindVals).first<{ total?: number }>();
    return Number(row?.total || 0);
}

export async function queryPublicMediaAssets(
    db: D1Database,
    siteId: string,
    params: {
        id?: string;
        mime?: string;
        folder?: string;
        limit?: number;
        offset?: number;
        publicAssetsDomain?: string;
    } = {}
): Promise<Array<Record<string, any>>> {
    const { whereSql, bindVals } = buildPublicMediaWhereClause(siteId, params);

    const limit = Math.max(1, Math.min(100, Number(params.limit) || 20));
    const offset = Math.max(0, Number(params.offset) || 0);

    const { results } = await db.prepare(`
        SELECT id, file_name, file_size, mime_type, public_url, metadata, created_at
        FROM media_assets
        WHERE ${whereSql}
        ORDER BY created_at DESC
        LIMIT ? OFFSET ?
    `).bind(...bindVals, limit, offset).all<{
        id: string;
        file_name: string;
        file_size: number;
        mime_type: string;
        public_url: string;
        metadata: string | null;
        created_at: string;
    }>();

    return (results || []).map((r) => {
        let metaObj: Record<string, any> = {};
        if (typeof r.metadata === 'string') {
            try { metaObj = JSON.parse(r.metadata) || {}; } catch {}
        } else if (r.metadata && typeof r.metadata === 'object') {
            metaObj = r.metadata;
        }
        const assetUrl = applyPublicAssetDomain(r.public_url, params.publicAssetsDomain);
        const isImg = String(r.mime_type || '').startsWith('image/');
        const rawSm = typeof metaObj.variants?.sm === 'string' ? applyPublicAssetDomain(metaObj.variants.sm, params.publicAssetsDomain) : '';
        const rawMd = typeof metaObj.variants?.md === 'string' ? applyPublicAssetDomain(metaObj.variants.md, params.publicAssetsDomain) : '';
        const thumbUrl = isImg ? (rawSm || buildContentVariantUrl(assetUrl, 'sm')) : assetUrl;
        const cardUrl = isImg ? (rawMd || buildContentVariantUrl(assetUrl, 'md')) : assetUrl;
        return {
            ...metaObj,
            id: r.id,
            file_name: r.file_name,
            title: metaObj.title || r.file_name,
            summary: metaObj.summary || metaObj.alt || r.file_name,
            file_size: r.file_size,
            mime_type: r.mime_type,
            public_url: assetUrl,
            url: assetUrl,
            image_url: assetUrl,
            thumbnail_url: thumbUrl,
            variants: isImg ? { sm: thumbUrl, md: cardUrl } : undefined,
            folder: normalizeMediaFolderPath(metaObj.folder),
            metadata: metaObj,
            created_at: r.created_at
        };
    });
}
