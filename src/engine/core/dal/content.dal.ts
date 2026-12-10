import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
    Node,
    NodeVersion,
    parseJson,
    mapContentEntityRow,
    normalizePagination,
    normalizeContentVisibility,
    buildPublicAccessSqlPredicate,
    buildPageTypeNotInSqlPredicate,
    queryChunkedRowsByIds
} from './content-common';
import { normalizeLocaleCode, buildLocalizedRoutePath, t } from '../i18n';
import { normalizeTaxonomySlug } from '../../../shared/content-rules';

export * from './content-common';
export * from './articles.dal';
export * from './pages.dal';
export * from './micro-contents.dal';
export * from './relations.dal';
export * from './trash.dal';
export * from './dashboard.dal';

export interface BreadcrumbItem {
    title: string;
    slug: string;
    url: string;
    exists: boolean;
    isCurrent: boolean;
    isHome?: boolean;
}

function formatVirtualSegmentTitle(segment: string): string {
    const clean = String(segment || '').trim().replace(/[-_]+/g, ' ');
    if (!clean) return '';
    return clean.replace(/\b[a-z]/g, ch => ch.toUpperCase());
}

/**
 * Probe ancestor prefix slugs in a single D1 IN query so existing entities get clickable links
 * while missing intermediate directory segments remain linkless plain text (zero 404 breadcrumb links).
 */
export async function findPublishedBreadcrumbAncestors(
    db: D1Database,
    siteId: string,
    rawBarePath: string,
    locale: string,
    siteDefaultLocale: string,
    currentTitle?: string,
    currentUrl?: string
): Promise<BreadcrumbItem[]> {
    const cleanBare = (rawBarePath || '').trim().replace(/^\/+|\/+$/g, '');
    if (!cleanBare || cleanBare === 'index') return [];

    const parts = cleanBare.split('/').filter(Boolean);
    const effectiveLocale = locale || siteDefaultLocale || 'zh-CN';
    const normEffectiveLocale = normalizeLocaleCode(effectiveLocale).toLowerCase();
    const prefixSlugs = parts.length > 1
        ? parts.slice(0, -1).map((_, idx) => parts.slice(0, idx + 1).join('/'))
        : [];

    const matchedBySlug = new Map<string, { title: string; slug: string }>();
    if (prefixSlugs.length > 0) {
        // Bound segment probes to <= 45 to stay safely below D1's 100-parameter cap across both UNION branches.
        const lowerSlugs = prefixSlugs.slice(0, 45).map(s => s.toLowerCase());
        const ph = lowerSlugs.map(() => '?').join(', ');
        const nowIso = new Date().toISOString();
        const { results } = await db.prepare(`
            SELECT slug, title, locale FROM pages
            WHERE site_id = ? AND LOWER(TRIM(slug, '/')) IN (${ph})
              AND status = 'published' AND (visibility = 'public' OR visibility IS NULL)
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)
              AND ${buildPageTypeNotInSqlPredicate('', ['template', 'redirect'])}
              AND deleted_at IS NULL
            UNION ALL
            SELECT slug, title, locale FROM articles
            WHERE site_id = ? AND LOWER(TRIM(slug, '/')) IN (${ph})
              AND status = 'published' AND (visibility = 'public' OR visibility IS NULL)
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)
              AND deleted_at IS NULL
        `).bind(
            siteId, ...lowerSlugs, nowIso,
            siteId, ...lowerSlugs, nowIso
        ).all<{ slug: string; title: string; locale?: string | null }>();

        for (const row of results || []) {
            const rowLocaleNorm = normalizeLocaleCode(row.locale || siteDefaultLocale).toLowerCase();
            if (rowLocaleNorm !== normEffectiveLocale) continue;
            const key = String(row.slug || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
            if (key && !matchedBySlug.has(key)) {
                matchedBySlug.set(key, { title: String(row.title || key), slug: key });
            }
        }
    }

    const items: BreadcrumbItem[] = [
        {
            title: t(effectiveLocale, 'common.home') || 'Home',
            slug: '/',
            url: buildLocalizedRoutePath('/', effectiveLocale, siteDefaultLocale),
            exists: true,
            isCurrent: false,
            isHome: true
        }
    ];

    for (let i = 0; i < prefixSlugs.length; i++) {
        const prefixSlug = prefixSlugs[i];
        const hit = matchedBySlug.get(prefixSlug.toLowerCase());
        if (hit) {
            items.push({
                title: hit.title,
                slug: prefixSlug,
                url: buildLocalizedRoutePath(`/${prefixSlug}`, effectiveLocale, siteDefaultLocale),
                exists: true,
                isCurrent: false
            });
        } else {
            items.push({
                title: formatVirtualSegmentTitle(parts[i]),
                slug: prefixSlug,
                url: '',
                exists: false,
                isCurrent: false
            });
        }
    }

    items.push({
        title: String(currentTitle || formatVirtualSegmentTitle(parts[parts.length - 1])),
        slug: cleanBare,
        url: currentUrl || buildLocalizedRoutePath(`/${cleanBare}`, effectiveLocale, siteDefaultLocale),
        exists: true,
        isCurrent: true
    });

    return items;
}

export async function findNodeById(
    db: D1Database,
    id: string,
    entityType?: 'article' | 'page' | 'micro' | 'dataset' | 'redirect',
    siteId?: string
): Promise<Node | null> {
    const siteFilter = siteId ? ' AND site_id = ?' : '';
    const bindArgs = siteId ? [id, siteId] : [id];
    const tableMap = { article: 'articles', page: 'pages', redirect: 'pages', micro: 'micros', dataset: 'datasets' } as const;
    if (entityType && tableMap[entityType]) {
        const table = tableMap[entityType];
        const normType = entityType === 'redirect' ? 'page' : entityType;
        const row = await db.prepare(`SELECT *, '${normType}' as type FROM ${table} WHERE id = ?${siteFilter} LIMIT 1`).bind(...bindArgs).first<any>();
        return row ? mapContentEntityRow(row, normType) : null;
    }
    for (const [table, type] of [['articles', 'article'], ['pages', 'page'], ['micros', 'micro'], ['datasets', 'dataset']] as const) {
        const row = await db.prepare(`SELECT *, '${type}' as type FROM ${table} WHERE id = ?${siteFilter} LIMIT 1`).bind(...bindArgs).first<any>();
        if (row) return mapContentEntityRow(row, type);
    }
    return null;
}

export async function findPublishedNodeBySlug(
    db: D1Database,
    siteId: string,
    slug: string,
    locale?: string,
    includePassword: boolean | 'all' = false,
    includeDrafts = false,
    strictLocale = false,
    fallbackDefaultLocale?: string,
    excludeTemplates = true
): Promise<Node | null> {
    const bareSlug = (slug || '').trim().replace(/^\/+|\/+$/g, '');
    const slashSlug = bareSlug ? `/${bareSlug}` : '/';
    const candidates = bareSlug === '' ? ['/', 'index', ''] : [bareSlug, slashSlug];
    const placeholders = candidates.map(() => '?').join(', ');
    const targets = [['pages', 'page'], ['articles', 'article']] as const;
    const statusClause = includeDrafts
        ? `(status IN ('published', 'draft', 'scheduled') OR status IS NULL)`
        : `status = 'published'`;
    const visClause = includePassword === 'all'
        ? `1=1`
        : (includePassword
            ? `(visibility = 'public' OR visibility IS NULL OR visibility = 'password' OR visibility = 'unlisted')`
            : `(visibility = 'public' OR visibility IS NULL)`);
    const nowIso = new Date().toISOString();
    const pubGateClause = includeDrafts ? '' : ` AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)`;
    const normTargetLocale = locale ? normalizeLocaleCode(locale) : '';
    const normFallbackDefault = fallbackDefaultLocale ? normalizeLocaleCode(fallbackDefaultLocale) : '';

    for (const [table, type] of targets) {
        const tplExcludeClause = (table === 'pages' && excludeTemplates)
            ? ` AND COALESCE(json_extract(metadata, '$.page_type'), '') != 'template'`
            : '';
        const sql = `SELECT *, '${type}' as type FROM ${table} WHERE site_id = ? AND slug IN (${placeholders}) AND ${statusClause} AND ${visClause}${pubGateClause}${tplExcludeClause} AND deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC LIMIT 20`;
        const bindArgs = includeDrafts
            ? [siteId, ...candidates]
            : [siteId, ...candidates, nowIso];
        const { results } = await db.prepare(sql).bind(...bindArgs).all<any>();
        const rows = results || [];
        if (rows.length === 0) continue;
        if (normTargetLocale) {
            const exact = rows.find(r => normalizeLocaleCode(r.locale || '') === normTargetLocale);
            if (exact) return mapContentEntityRow(exact, type);
            if (strictLocale) continue;
        }
        if (normFallbackDefault) {
            const defaultRow = rows.find(r => normalizeLocaleCode(r.locale || '') === normFallbackDefault);
            if (defaultRow) return mapContentEntityRow(defaultRow, type);
        }
        return mapContentEntityRow(rows[0], type);
    }
    return null;
}

export async function findLatestActiveVersion(
    db: D1Database,
    nodeId: string,
    siteId?: string
): Promise<NodeVersion | null> {
    if (siteId) {
        return (await db.prepare(
            `SELECT id, entity_id as node_id, version_number, title, summary, content_raw, content_rendered, metadata_snapshot, commit_message, author_id, created_at, deleted_at
             FROM entity_versions
             WHERE entity_id = ? AND site_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset') AND deleted_at IS NULL
             ORDER BY version_number DESC LIMIT 1`
        ).bind(nodeId, siteId).first<any>()) || null;
    }
    return (await db.prepare(
        `SELECT id, entity_id as node_id, version_number, title, summary, content_raw, content_rendered, metadata_snapshot, commit_message, author_id, created_at, deleted_at
         FROM entity_versions
         WHERE entity_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset') AND deleted_at IS NULL
         ORDER BY version_number DESC LIMIT 1`
    ).bind(nodeId).first<any>()) || null;
}

export async function queryNodesWithFiltersFromDb(
    db: D1Database,
    params: {
        siteId: string;
        id?: string;
        slug?: string;
        maturity?: string;
        type?: string;
        status?: string;
        locale?: string;
        tag?: string;
        fields?: string[] | string;
        page?: number | string;
        limit?: number | string;
        offset?: number | string;
        maxLimit?: number;
        excludeApiOnly?: boolean;
    },
    isAuthorizedUser = false
): Promise<{ nodes: Node[]; items: Node[]; total: number }> {
    const { siteId, type } = params;
    // Force published/public filters for unauthenticated callers to prevent draft enumeration via ?status=draft.
    const effectiveStatus = isAuthorizedUser ? (params.status || 'published') : 'published';
    const norm = normalizePagination({ page: params.page, limit: params.limit, maxLimit: params.maxLimit });
    const safeLimit = norm.limit;
    const safeOffset = params.offset !== undefined ? Math.max(0, Number(params.offset) || 0) : norm.offset;

    const isMicro = type === 'micro';
    const tableName = isMicro ? 'micros' : 'articles';
    const itemType = isMicro ? 'micro' : 'article';
    const whereParts: string[] = ['site_id = ?', 'status = ?', 'deleted_at IS NULL'];
    const bindVals: any[] = [siteId, effectiveStatus];

    if (!isAuthorizedUser) {
        whereParts.push(buildPublicAccessSqlPredicate('', Boolean(params.excludeApiOnly)));
        whereParts.push(`(published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)`);
        bindVals.push(new Date().toISOString());
    }
    if (params.id) {
        whereParts.push('id = ?');
        bindVals.push(String(params.id).trim());
    }
    if (params.slug) {
        whereParts.push('slug = ?');
        bindVals.push(String(params.slug).trim());
    }
    const progVal = (params as any).progress || params.maturity;
    if (progVal) {
        whereParts.push(isMicro ? 'progress = ?' : 'maturity = ?');
        bindVals.push(String(progVal).trim());
    }
    if (params.locale) {
        whereParts.push(`LOWER(REPLACE(COALESCE(locale, ''), '_', '-')) = LOWER(?)`);
        bindVals.push(normalizeLocaleCode(String(params.locale).trim()) || String(params.locale).trim());
    }
    const targetFolderRaw = String((params as any).folder || '').trim();
    const targetTagRaw = String(params.tag || '').trim();
    const targetFolderSlug = targetFolderRaw ? normalizeTaxonomySlug(targetFolderRaw) : '';
    const targetTagSlug = targetTagRaw ? normalizeTaxonomySlug(targetTagRaw) : '';
    if ((targetFolderRaw && !targetFolderSlug) || (targetTagRaw && !targetTagSlug)) {
        return { nodes: [], items: [], total: 0 };
    }

    const addTokenPrefilter = (slugVal: string) => {
        if (!whereParts.includes('json_valid(metadata)')) whereParts.push('json_valid(metadata)');
        for (const tok of slugVal.split(/[-_]+/).filter(Boolean)) {
            const escapedTok = tok.replace(/[\\%_]/g, '\\$&');
            whereParts.push(`LOWER(COALESCE(metadata, '')) LIKE ? ESCAPE '\\'`);
            bindVals.push(`%${escapedTok}%`);
        }
    };
    if (targetFolderSlug) addTokenPrefilter(targetFolderSlug);
    if (targetTagSlug) addTokenPrefilter(targetTagSlug);

    const whereClause = whereParts.join(' AND ');
    const selectCols = isAuthorizedUser
        ? `t.*, '${itemType}' as type${isMicro ? '' : `, COALESCE(v.content_raw, '') as content_raw`}`
        : isMicro
            ? `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.content_raw, COALESCE(t.content_html, '') as content_html, t.progress, t.metadata, t.published_at, t.created_at, t.updated_at`
            : `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.summary, t.cover_image_url, t.maturity, t.metadata, t.published_at, t.created_at, t.updated_at, COALESCE(v.content_raw, '') as content_raw`;

    const qualifiedWhere = whereClause.replace(/\b(site_id|status|visibility|deleted_at|id|slug|progress|maturity|locale|metadata|published_at)\b/g, 't.$1');
    const joinClause = isMicro ? '' : `LEFT JOIN entity_versions v ON t.current_version_id = v.id AND v.entity_type = 'article'`;

    const hasTaxonomyFilter = Boolean(targetTagSlug || targetFolderSlug);
    if (hasTaxonomyFilter) {
        // Prefilter token candidates in SQL, then match normalized taxonomy slugs in JS for exact totals & pagination across spacing/case variants.
        const { results } = await db.prepare(
            `SELECT ${selectCols} FROM ${tableName} t ${joinClause} WHERE ${qualifiedWhere} ORDER BY COALESCE(t.published_at, t.created_at) DESC, t.created_at DESC LIMIT 2000`
        ).bind(...bindVals).all<any>();

        const matched: Node[] = [];
        for (const r of (results || [])) {
            const mapped = mapContentEntityRow(r, itemType) as any;
            if (!isAuthorizedUser) {
                const normVis = normalizeContentVisibility(mapped.visibility, mapped.metadata?.access_permission);
                if (normVis === 'password' || normVis === 'private' || normVis === 'unlisted' || (params.excludeApiOnly && normVis === 'api_only')) {
                    continue;
                }
                delete mapped.curator_id;
                delete mapped.deleted_at;
            }
            const meta = (mapped.metadata && typeof mapped.metadata === 'object') ? mapped.metadata : {};
            if (targetFolderSlug) {
                const rawFolder = String(meta.folder || '').trim();
                const rawCat = String(meta.category || '').trim();
                const folderMatch = (
                    (rawFolder && (rawFolder.toLowerCase() === targetFolderRaw.toLowerCase() || normalizeTaxonomySlug(rawFolder) === targetFolderSlug)) ||
                    (rawCat && (rawCat.toLowerCase() === targetFolderRaw.toLowerCase() || normalizeTaxonomySlug(rawCat) === targetFolderSlug))
                );
                if (!folderMatch) continue;
            }
            if (targetTagSlug) {
                const rawTags = meta.tags;
                const tagList: string[] = Array.isArray(rawTags)
                    ? rawTags.map((x: any) => String(x ?? '').trim()).filter(Boolean)
                    : (typeof rawTags === 'string' ? rawTags.split(',').map((s: string) => s.trim()).filter(Boolean) : []);
                if (!tagList.some((tg) => normalizeTaxonomySlug(tg) === targetTagSlug)) continue;
            }
            matched.push(mapped as Node);
        }
        const paged = matched.slice(safeOffset, safeOffset + safeLimit);
        return { nodes: paged, items: paged, total: matched.length };
    }

    const [countBatch, listBatch] = await db.batch([
        db.prepare(`SELECT count(*) as total FROM ${tableName} t WHERE ${qualifiedWhere}`).bind(...bindVals),
        db.prepare(`SELECT ${selectCols} FROM ${tableName} t ${joinClause} WHERE ${qualifiedWhere} ORDER BY COALESCE(t.published_at, t.created_at) DESC, t.created_at DESC LIMIT ? OFFSET ?`).bind(...bindVals, safeLimit, safeOffset)
    ]);
    const countRow = (countBatch.results?.[0] as { total: number } | undefined) || null;
    const results = (listBatch.results || []) as any[];

    const nodes: Node[] = [];
    let droppedHidden = 0;
    for (const r of (results || [])) {
        const mapped = mapContentEntityRow(r, itemType) as any;
        if (!isAuthorizedUser) {
            const normVis = normalizeContentVisibility(mapped.visibility, mapped.metadata?.access_permission);
            if (normVis === 'password' || normVis === 'private' || normVis === 'unlisted' || (params.excludeApiOnly && normVis === 'api_only')) {
                droppedHidden++;
                continue;
            }
            delete mapped.curator_id;
            delete mapped.deleted_at;
        }
        nodes.push(mapped as Node);
    }

    return {
        nodes,
        items: nodes,
        total: Math.max(0, (countRow?.total || 0) - droppedHidden)
    };
}

export async function queryNodesWithFilters(
    db: D1Database,
    params: any,
    isAuthorizedUser?: boolean
) {
    return await queryNodesWithFiltersFromDb(db, params, !!isAuthorizedUser);
}

export async function findNodesByIdsForExport(
    db: D1Database,
    ids: string[],
    siteId?: string
): Promise<Array<Node & { content_raw?: string }>> {
    const rows = await queryChunkedRowsByIds<any>(ids, async (chunk, ph) => {
        const q = (t: string, type: string) => {
            const sql = `SELECT x.*, '${type}' as type, v.content_raw FROM ${t} x LEFT JOIN entity_versions v ON v.id = x.current_version_id AND v.entity_type = '${type}' WHERE x.id IN (${ph}) AND x.deleted_at IS NULL${siteId ? ' AND x.site_id = ?' : ''}`;
            return db.prepare(sql).bind(...(siteId ? [...chunk, siteId] : chunk)).all<any>();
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

export interface QuickActionSearchItem {
    id: string;
    title: string;
    slug: string;
    type: 'article' | 'page' | 'dataset';
    editUrl: string;
}

export async function searchQuickActionNodes(
    db: D1Database,
    siteId: string,
    query: string,
    limit = 12
): Promise<QuickActionSearchItem[]> {
    const escapedQuery = String(query || '').replace(/[\\%_]/g, '\\$&');
    const pattern = `%${escapedQuery}%`;
    const perGroupLimit = Math.max(3, Math.ceil(limit / 3));
    const [artRes, pageRes, dsRes] = await db.batch([
        db.prepare(
            `SELECT id, title, slug FROM articles WHERE site_id = ? AND deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT ?`
        ).bind(siteId, pattern, pattern, perGroupLimit),
        db.prepare(
            `SELECT id, title, slug FROM pages WHERE site_id = ? AND deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT ?`
        ).bind(siteId, pattern, pattern, perGroupLimit),
        db.prepare(
            `SELECT id, title, slug, schema_slug FROM datasets WHERE site_id = ? AND deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\' OR schema_slug LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT ?`
        ).bind(siteId, pattern, pattern, pattern, perGroupLimit)
    ]);

    const items: QuickActionSearchItem[] = [];
    for (const a of (artRes.results || []) as Array<{ id: string; title: string; slug: string }>) {
        items.push({ id: a.id, title: a.title, slug: `/${a.slug}`, type: 'article', editUrl: `/admin/articles/edit/${encodeURIComponent(a.id)}` });
    }
    for (const p of (pageRes.results || []) as Array<{ id: string; title: string; slug: string }>) {
        items.push({ id: p.id, title: p.title, slug: p.slug.startsWith('/') ? p.slug : `/${p.slug}`, type: 'page', editUrl: `/admin/pages/edit/${encodeURIComponent(p.id)}` });
    }
    for (const d of (dsRes.results || []) as Array<{ id: string; title: string; slug: string; schema_slug: string }>) {
        const sch = d.schema_slug || 'default';
        items.push({ id: d.id, title: d.title, slug: `${sch}/${d.slug}`, type: 'dataset', editUrl: `/admin/datasets/collection/${encodeURIComponent(sch)}` });
    }
    return items.slice(0, limit);
}

export async function findNodeSiteAndSlug(
    db: D1Database,
    nodeId: string,
    siteId?: string
): Promise<{ site_id: string; slug: string; type: 'article' | 'page' | 'micro' | 'dataset' } | null> {
    const s = siteId ? ' AND site_id = ?' : '';
    const u = siteId ? [nodeId, siteId] : [nodeId];
    return await db.prepare(
        (['articles', 'article', 'pages', 'page', 'micros', 'micro', 'datasets', 'dataset'] as const)
            .reduce<string[]>((acc, _, i, arr) => i % 2 === 0 ? [...acc, `SELECT site_id, slug, '${arr[i + 1]}' as type FROM ${arr[i]} WHERE id = ?${s}`] : acc, [])
            .join(' UNION ALL ') + ' LIMIT 1'
    ).bind(...u, ...u, ...u, ...u).first<{ site_id: string; slug: string; type: 'article' | 'page' | 'micro' | 'dataset' }>();
}

export interface NodeFolderMoveRow {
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
): Promise<NodeFolderMoveRow | null> {
    const s = siteId ? ' AND site_id = ?' : '';
    const u = siteId ? [nodeId, siteId] : [nodeId];
    return await db.prepare(`
        SELECT id, site_id, slug, locale, status, visibility, 'article' as type, metadata FROM articles WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, locale, status, visibility, 'page' as type, metadata FROM pages WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, locale, status, visibility, 'micro' as type, metadata FROM micros WHERE id = ?${s} LIMIT 1
    `).bind(...u, ...u, ...u).first<NodeFolderMoveRow>();
}

export async function findLatestVersionIdsForNode(
    db: D1Database,
    nodeId: string
): Promise<{ artVerId?: string | null; pageVerId?: string | null; microVerId?: string | null; datasetVerId?: string | null }> {
    const { results } = await db.prepare(
        `SELECT entity_type, id FROM entity_versions WHERE entity_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset') ORDER BY version_number DESC`
    ).bind(nodeId).all<{ entity_type: string; id: string }>();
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
        SELECT id, site_id, slug, status, visibility, translation_group_id, published_at, title, locale, metadata, deleted_at, 'article' as type FROM articles WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, visibility, translation_group_id, published_at, title, locale, metadata, deleted_at, 'page' as type FROM pages WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, visibility, NULL as translation_group_id, published_at, title, locale, metadata, deleted_at, 'micro' as type FROM micros WHERE id = ?${s}
        UNION ALL SELECT id, site_id, slug, status, 'public' as visibility, NULL as translation_group_id, NULL as published_at, title, NULL as locale, metadata, deleted_at, 'dataset' as type FROM datasets WHERE id = ?${s}
        LIMIT 1
    `).bind(...u, ...u, ...u, ...u).first<any>();
}

export interface NodePrefixReplaceRow extends NodeFolderMoveRow {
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

export function buildMoveNodeFolderStatements(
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
