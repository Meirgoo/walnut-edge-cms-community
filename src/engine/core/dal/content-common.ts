import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { ArticleStatus, ArticleVersion } from '../../types';
import { parseUtcDate } from '../i18n';
import {
    VersionEntityType,
    findLatestEntityVersionByType,
    findMaxEntityVersionNumberByType,
    buildInsertEntityVersionStatement
} from './versions.dal';

export interface ContentEntity {
    id: string;
    site_id: string;
    slug: string;
    type: string;
    locale: string;
    status: string;
    title: string;
    summary?: string | null;
    content_raw?: string;
    metadata?: any;
    current_version_id?: string | null;
    version_number?: number;
    updated_at: string;
    created_at?: string;
    published_at?: string | null;
    deleted_at?: string | null;
    progress?: string;
    maturity?: string;
    [key: string]: any;
}

export type Node = ContentEntity;
export type NodeVersion = ArticleVersion | any;
export type GardenMaturity = 'none' | 'seedling' | 'budding' | 'evergreen';

import { parseJson } from '../utils';
export { parseJson };

export const SQL_ACTIVE = 'site_id = ? AND deleted_at IS NULL';
export const SQL_PUB_PUBLIC = "site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL";

export function buildPublicAccessSqlPredicate(alias = '', excludeApiOnly = true): string {
    const p = alias ? `${alias}.` : '';
    const visList = excludeApiOnly ? "('public')" : "('public', 'api_only')";
    return `(COALESCE(NULLIF(TRIM(${p}visibility), ''), 'public') IN ${visList})`;
}

export function buildPageTypeNotInSqlPredicate(alias = '', excludedTypes: string[] = ['template']): string {
    const p = alias ? `${alias}.` : '';
    const list = excludedTypes.map(t => `'${t.replace(/'/g, '')}'`).join(', ');
    return `(${p}metadata IS NULL OR json_valid(${p}metadata) = 0 OR COALESCE(LOWER(TRIM(json_extract(${p}metadata, '$.page_type'))), 'single') NOT IN (${list}))`;
}

export function buildRobotsIndexableSqlPredicate(alias = ''): string {
    const p = alias ? `${alias}.` : '';
    return `(${p}metadata IS NULL OR json_valid(${p}metadata) = 0 OR (LOWER(COALESCE(json_extract(${p}metadata, '$.robots'), '')) NOT LIKE '%noindex%' AND LOWER(COALESCE(json_extract(${p}metadata, '$.meta_robots'), '')) NOT LIKE '%noindex%'))`;
}

export function buildTrashCountStatement(
    db: D1Database,
    table: 'articles' | 'pages' | 'micros' | 'datasets',
    entityType: 'article' | 'page' | 'micro' | 'dataset',
    siteId: string
): D1PreparedStatement {
    return db.prepare(`
        SELECT COUNT(DISTINCT t.id) as total
        FROM ${table} t
        LEFT JOIN entity_versions v ON v.entity_type = '${entityType}' AND v.entity_id = t.id
        WHERE t.site_id = ? AND (t.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL)
    `).bind(siteId);
}

export function resolveEntityTranslationGroup(params: { translationGroupId?: string | null; metadataStr?: string }): string | null {
    if (params.translationGroupId !== undefined) {
        return params.translationGroupId ? String(params.translationGroupId).trim() : null;
    }
    const meta = parseJson<Record<string, any>>(params.metadataStr, {});
    return meta?.translation_group_id ? String(meta.translation_group_id).trim() : null;
}

export async function queryChunkedRowsByIds<T = any>(
    ids: string[],
    fetcher: (chunk: string[], placeholders: string) => Promise<T[]>,
    chunkSize = 25
): Promise<T[]> {
    const cleanIds = Array.from(new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];
    const out: T[] = [];
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
        const chunk = cleanIds.slice(i, i + chunkSize);
        const rows = await fetcher(chunk, chunk.map(() => '?').join(','));
        if (rows && rows.length > 0) out.push(...rows);
    }
    return out;
}

export type ContentVisibility = 'public' | 'unlisted' | 'password' | 'private' | 'api_only';

export function normalizeContentVisibility(visibility?: unknown, accessPermission?: unknown): ContentVisibility {
    const parseToken = (raw: string): ContentVisibility | null => {
        if (raw === 'unlisted') return 'unlisted';
        if (raw === 'password' || raw === 'password_protected') return 'password';
        if (raw === 'private' || raw === 'admin_only' || raw === 'members_only') return 'private';
        if (raw === 'api_only') return 'api_only';
        if (raw === 'public') return 'public';
        return null;
    };
    const visNorm = parseToken(String(visibility || '').trim().toLowerCase());
    const permNorm = parseToken(String(accessPermission || '').trim().toLowerCase());
    if (visNorm && visNorm !== 'public') return visNorm;
    if (permNorm) return permNorm;
    return visNorm || 'public';
}

export function isRestrictedAccess(visibility?: string | null, metadata?: unknown): boolean {
    const meta = typeof metadata === 'string'
        ? parseJson<Record<string, any>>(metadata, {})
        : ((metadata && typeof metadata === 'object') ? (metadata as Record<string, any>) : {});
    return normalizeContentVisibility(visibility, meta?.access_permission) !== 'public';
}

export function mapContentEntityRow(row: any, defaultType = 'article'): ContentEntity {
    if (!row) return row;
    const rawProg = row.progress !== undefined ? row.progress : row.maturity;
    const progress = (rawProg && rawProg !== 'none') ? String(rawProg).trim() : '';
    const metadata = parseJson<Record<string, any>>(row.metadata, {});
    return {
        ...row,
        type: row.type || defaultType,
        progress,
        maturity: progress,
        folder: row.folder || metadata.folder || '',
        metadata
    };
}

export function normalizePagination(params: { page?: number | string; limit?: number | string; maxLimit?: number }): {
    page: number;
    limit: number;
    offset: number;
} {
    const page = Math.max(1, Number(params.page) || 1);
    const maxLimit = Math.max(1, Number(params.maxLimit) || 100);
    const limit = Math.max(1, Math.min(maxLimit, Number(params.limit) || 20));
    const offset = (page - 1) * limit;
    return { page, limit, offset };
}

export const toVirtualNode = (item: any, type: string, siteId: string, keyField = 'slug'): Node => {
    const rawKey = item.slug || (keyField !== 'type' ? item[keyField] : undefined) || item.key || item.id || item.type || '';
    const slug = String(rawKey || `${type}_${Math.random().toString(36).slice(2, 8)}`);
    return {
        ...item,
        id: item.id || `${type}_${slug}`,
        site_id: siteId,
        slug,
        type,
        title: item.title || item.name || slug,
        summary: item.summary || item.description || '',
        status: 'published',
        visibility: 'public',
        metadata: item.metadata || item,
        curator_id: 'system',
        created_at: '',
        updated_at: '',
        locale: 'zh-CN'
    };
};

export const findEntityForVcs = (db: D1Database, table: string, id: string, siteId?: string) =>
    siteId
        ? db.prepare(`SELECT * FROM ${table} WHERE id = ? AND site_id = ? LIMIT 1`).bind(id, siteId).first<any>()
        : db.prepare(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`).bind(id).first<any>();

export const findLatestEntityVersion = (db: D1Database, entityType: VersionEntityType, id: string) =>
    findLatestEntityVersionByType(db, entityType, id);

export const findMaxEntityVersionNumber = (db: D1Database, entityType: VersionEntityType, id: string): Promise<number> =>
    findMaxEntityVersionNumberByType(db, entityType, id);

export const insStmt = (db: D1Database, table: string, cols: string, vals: any[]) =>
    db.prepare(`INSERT INTO ${table} (${cols}) VALUES (${vals.map(() => '?').join(', ')})`).bind(...vals);

export const updStmt = (db: D1Database, table: string, setClause: string, vals: any[], id: string, siteId?: string) =>
    siteId
        ? db.prepare(`UPDATE ${table} SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(...vals, id, siteId)
        : db.prepare(`UPDATE ${table} SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(...vals, id);

export function bindInsertVersion(db: D1Database, entityType: VersionEntityType, params: any): D1PreparedStatement {
    const entityId = params.entityId
        || (entityType === 'micro' ? (params.microId || params.microContentId) : (params.articleId || params.pageId || params.datasetId || params.themeId));
    return buildInsertEntityVersionStatement(db, {
        id: params.id,
        siteId: params.siteId,
        entityType,
        entityId,
        versionNumber: params.versionNumber,
        versionTag: params.versionTag,
        title: params.title || '',
        summary: entityType === 'micro' ? '' : (params.summary || ''),
        contentRaw: params.contentRaw || '',
        contentRendered: params.contentRendered || '',
        metadataSnapshot: params.metadataSnapshot || '{}',
        commitMessage: params.commitMessage || null,
        authorId: params.authorId || null,
        createdAt: params.createdAt
    });
}

export const insEntity = (db: D1Database, tbl: string, midCols: string, midVals: any[], p: any) =>
    insStmt(db, tbl, `id, site_id, slug, ${midCols}status, visibility, title, summary, metadata, current_version_id, curator_id, published_at, created_at, updated_at`,
        [p.id, p.siteId, p.slug, ...midVals, p.status, p.visibility || 'public', p.title, p.summary, p.metadataStr, p.currentVersionId, p.curatorId, p.publishedAt, p.createdAt, p.updatedAt]);

// Purge soft-deleted entities (and their versions) occupying a UNIQUE(site_id, slug, locale) tuple before reuse.
export function buildPurgeTrashedBySlugStatements(
    db: D1Database,
    table: 'articles' | 'pages' | 'micros',
    entityType: 'article' | 'page' | 'micro',
    siteId: string,
    slug: string,
    locale: string
): D1PreparedStatement[] {
    return [
        db.prepare(
            `DELETE FROM entity_versions WHERE site_id = ? AND entity_type = ? AND entity_id IN (SELECT id FROM ${table} WHERE site_id = ? AND slug = ? AND locale = ? AND deleted_at IS NOT NULL)`
        ).bind(siteId, entityType, siteId, slug, locale),
        db.prepare(
            `DELETE FROM ${table} WHERE site_id = ? AND slug = ? AND locale = ? AND deleted_at IS NOT NULL`
        ).bind(siteId, slug, locale)
    ];
}

export function buildPublishedAtUpdatePart(params: { clearPublishedAt?: boolean; publishedAt?: string | null; status: string }): { sql: string; binds: any[] } {
    if (params.clearPublishedAt || params.publishedAt === null) {
        return { sql: 'published_at = NULL', binds: [] };
    }
    if (params.publishedAt !== undefined) {
        return { sql: 'published_at = ?', binds: [params.publishedAt] };
    }
    return {
        sql: 'published_at = published_at',
        binds: []
    };
}

/**
 * Enforce consistent publish status & timestamp across all content entities:
 * - draft stays draft with timestamp preserved/cleared as requested.
 * - non-draft fills missing publishedAt with JS nowIso, and coerces future timestamps -> scheduled, now/past -> published.
 */
export function resolveNormalizedPublishState(params: {
    requestedStatus?: string;
    explicitPublishedAt?: string | null;
    clearPublishedAt?: boolean;
    existingPublishedAt?: string | null;
    nowIso?: string;
}): {
    status: ArticleStatus;
    publishedAt: string | null;
    routePublishedAt: string | null;
} {
    const reqStatus = (params.requestedStatus || 'draft') as ArticleStatus;
    const nowIso = params.nowIso || new Date().toISOString();
    if (reqStatus === 'draft' || reqStatus === 'archived') {
        const preservedPub = params.clearPublishedAt
            ? null
            : (params.explicitPublishedAt !== undefined ? params.explicitPublishedAt : (params.existingPublishedAt ?? null));
        return {
            status: reqStatus,
            publishedAt: preservedPub,
            routePublishedAt: null
        };
    }

    const candidate = (params.clearPublishedAt || params.explicitPublishedAt === null)
        ? nowIso
        : (params.explicitPublishedAt !== undefined
            ? params.explicitPublishedAt
            : (params.existingPublishedAt || nowIso));
    const candMs = parseUtcDate(candidate)?.getTime() ?? Date.parse(candidate);
    const nowMs = parseUtcDate(nowIso)?.getTime() ?? Date.parse(nowIso);
    const isFuture = !Number.isNaN(candMs) && !Number.isNaN(nowMs)
        ? candMs > nowMs
        : String(candidate).replace(' ', 'T') > nowIso;

    return {
        status: isFuture ? 'scheduled' : 'published',
        publishedAt: candidate,
        routePublishedAt: candidate
    };
}

export function buildUpdateContentEntityStatement(
    db: D1Database,
    table: 'articles' | 'pages' | 'micros',
    params: any,
    includeVersionId: boolean
): D1PreparedStatement {
    const pub = buildPublishedAtUpdatePart({
        ...params,
        status: table === 'micros' ? (params.status || 'draft') : params.status
    });
    if (table === 'micros') {
        const setFields = includeVersionId
            ? `title = ?, slug = ?, locale = ?, progress = ?, status = ?, visibility = ?, content_raw = ?, content_html = ?, metadata = ?, current_version_id = ?, ${pub.sql}`
            : `title = ?, slug = ?, locale = ?, progress = ?, status = ?, visibility = ?, metadata = ?, ${pub.sql}`;
        const vals = includeVersionId
            ? [params.title, params.slug, params.locale || 'zh-CN', params.progress || '', params.status || 'draft', params.visibility || 'public', params.contentRaw, params.contentHtml || '', params.metadataStr, params.versionId, ...pub.binds]
            : [params.title, params.slug, params.locale || 'zh-CN', params.progress || '', params.status || 'draft', params.visibility || 'public', params.metadataStr, ...pub.binds];
        return updStmt(db, 'micros', setFields, vals, params.microId, params.siteId);
    }
    const isArt = table === 'articles';
    const baseCols = isArt
        ? `title = ?, slug = ?, locale = ?, translation_group_id = ?, maturity = ?, status = ?, visibility = ?, summary = ?, metadata = ?`
        : `title = ?, slug = ?, locale = ?, translation_group_id = ?, status = ?, visibility = ?, summary = ?, metadata = ?`;
    const baseVals = isArt
        ? [params.title, params.slug, params.locale, resolveEntityTranslationGroup(params), params.maturity, params.status, params.visibility || 'public', params.summary, params.metadataStr]
        : [params.title, params.slug, params.locale, resolveEntityTranslationGroup(params), params.status, params.visibility || 'public', params.summary, params.metadataStr];
    const setClause = includeVersionId
        ? `${baseCols}, current_version_id = ?, ${pub.sql}`
        : `${baseCols}, ${pub.sql}`;
    const finalVals = includeVersionId
        ? [...baseVals, params.versionId, ...pub.binds]
        : [...baseVals, ...pub.binds];
    const targetId = isArt ? params.articleId : params.pageId;
    return updStmt(db, table, setClause, finalVals, targetId, params.siteId);
}

export const ENTITY_TABLE_CONFIGS = [
    { type: 'article', table: 'articles' },
    { type: 'page', table: 'pages' },
    { type: 'micro', table: 'micros' },
    { type: 'dataset', table: 'datasets' }
] as const;
