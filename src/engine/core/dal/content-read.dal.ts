import type { D1Database } from '@cloudflare/workers-types';
import type { EntityVersion } from '../../types';
import {
    ContentEntity,
    mapContentEntityRow,
    normalizePagination,
    normalizeContentVisibility,
    buildPublicAccessSqlPredicate,
    buildPageTypeNotInSqlPredicate,
    buildRobotsIndexableSqlPredicate
} from './content-common';
import { normalizeLocaleCode, buildLocalizedRoutePath } from '../locale-utils';
import { normalizeTaxonomySlug, normalizeContentApiSortMode } from '../../../shared/content-rules';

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

    const homeLabel = normEffectiveLocale.startsWith('zh') ? '\u9996\u9875' : 'Home';
    const items: BreadcrumbItem[] = [
        {
            title: homeLabel,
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

export async function findContentEntityById(
    db: D1Database,
    id: string,
    entityType?: 'article' | 'page' | 'micro' | 'dataset' | 'redirect',
    siteId?: string
): Promise<ContentEntity | null> {
    const siteFilter = siteId ? ' AND site_id = ?' : '';
    const bindArgs = siteId ? [id, siteId] : [id];
    const tableMap = { article: 'articles', page: 'pages', redirect: 'pages', micro: 'micros', dataset: 'datasets' } as const;
    if (entityType && tableMap[entityType]) {
        const table = tableMap[entityType];
        const normType = entityType === 'redirect' ? 'page' : entityType;
        const row = await db.prepare(`SELECT *, '${normType}' as type FROM ${table} WHERE id = ?${siteFilter} LIMIT 1`).bind(...bindArgs).first<Record<string, unknown>>();
        return row ? mapContentEntityRow(row, normType) : null;
    }
    for (const [table, type] of [['articles', 'article'], ['pages', 'page'], ['micros', 'micro'], ['datasets', 'dataset']] as const) {
        const row = await db.prepare(`SELECT *, '${type}' as type FROM ${table} WHERE id = ?${siteFilter} LIMIT 1`).bind(...bindArgs).first<Record<string, unknown>>();
        if (row) return mapContentEntityRow(row, type);
    }
    return null;
}

export async function findPublishedEntityBySlug(
    db: D1Database,
    siteId: string,
    slug: string,
    locale?: string,
    includePassword: boolean | 'all' = false,
    includeDrafts = false,
    strictLocale = false,
    fallbackDefaultLocale?: string,
    excludeTemplates = true
): Promise<ContentEntity | null> {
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
        const { results } = await db.prepare(sql).bind(...bindArgs).all<Record<string, unknown>>();
        const rows = results || [];
        if (rows.length === 0) continue;
        if (normTargetLocale) {
            const exact = rows.find(r => normalizeLocaleCode(String(r.locale || '')) === normTargetLocale);
            if (exact) return mapContentEntityRow(exact, type);
            if (strictLocale) continue;
        }
        if (normFallbackDefault) {
            const defaultRow = rows.find(r => normalizeLocaleCode(String(r.locale || '')) === normFallbackDefault);
            if (defaultRow) return mapContentEntityRow(defaultRow, type);
        }
        return mapContentEntityRow(rows[0], type);
    }
    return null;
}

export async function findLatestActiveVersion(
    db: D1Database,
    entityId: string,
    siteId?: string
): Promise<EntityVersion | null> {
    if (siteId) {
        return (await db.prepare(
            `SELECT id, entity_type, entity_id, version_number, title, summary, content_raw, content_rendered, metadata_snapshot, commit_message, author_id, created_at, deleted_at
             FROM entity_versions
             WHERE entity_id = ? AND site_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset') AND deleted_at IS NULL
             ORDER BY version_number DESC LIMIT 1`
        ).bind(entityId, siteId).first<EntityVersion>()) || null;
    }
    return (await db.prepare(
        `SELECT id, entity_type, entity_id, version_number, title, summary, content_raw, content_rendered, metadata_snapshot, commit_message, author_id, created_at, deleted_at
         FROM entity_versions
         WHERE entity_id = ? AND entity_type IN ('article', 'page', 'micro', 'dataset') AND deleted_at IS NULL
         ORDER BY version_number DESC LIMIT 1`
    ).bind(entityId).first<EntityVersion>()) || null;
}

export async function queryContentEntities(
    db: D1Database,
    params: {
        siteId: string;
        id?: string;
        slug?: string;
        progress?: string;
        category?: string;
        type?: string;
        status?: string;
        locale?: string;
        tag?: string;
        page?: number | string;
        limit?: number | string;
        offset?: number | string;
        maxLimit?: number;
        excludeApiOnly?: boolean;
        excludeNoindex?: boolean;
        updatedSince?: string;
        sort?: string;
    },
    isAuthorizedUser = false
): Promise<{ items: ContentEntity[]; total: number }> {
    const { siteId, type } = params;
    // Force published/public filters for unauthenticated callers to prevent draft enumeration via ?status=draft.
    const effectiveStatus = isAuthorizedUser ? (params.status || 'published') : 'published';
    const norm = normalizePagination({ page: params.page, limit: params.limit, maxLimit: params.maxLimit });
    const safeLimit = norm.limit;
    const safeOffset = params.offset !== undefined ? Math.max(0, Number(params.offset) || 0) : norm.offset;

    const isMicro = type === 'micro';
    const isPage = type === 'page';
    const tableName = isMicro ? 'micros' : (isPage ? 'pages' : 'articles');
    const itemType = isMicro ? 'micro' : (isPage ? 'page' : 'article');
    const whereParts: string[] = ['site_id = ?', 'status = ?', 'deleted_at IS NULL'];
    const bindVals: any[] = [siteId, effectiveStatus];

    if (!isAuthorizedUser) {
        whereParts.push(buildPublicAccessSqlPredicate('', Boolean(params.excludeApiOnly)));
        whereParts.push(`(published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)`);
        bindVals.push(new Date().toISOString());
    }
    if (params.excludeNoindex) {
        whereParts.push(buildRobotsIndexableSqlPredicate(''));
    }
    if (params.id) {
        whereParts.push('id = ?');
        bindVals.push(String(params.id).trim());
    }
    if (params.slug) {
        whereParts.push('slug = ?');
        bindVals.push(String(params.slug).trim());
    }
    const progVal = params.progress;
    if (progVal && !isPage) {
        whereParts.push('progress = ?');
        bindVals.push(String(progVal).trim());
    }
    if (params.updatedSince) {
        whereParts.push(`strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) >= ?`);
        bindVals.push(params.updatedSince);
    }
    if (params.locale) {
        whereParts.push(`LOWER(REPLACE(COALESCE(locale, ''), '_', '-')) = LOWER(?)`);
        bindVals.push(normalizeLocaleCode(String(params.locale).trim()) || String(params.locale).trim());
    }
    const targetCategoryRaw = String(params.category || '').trim();
    const targetTagRaw = String(params.tag || '').trim();
    const targetCategorySlug = targetCategoryRaw ? normalizeTaxonomySlug(targetCategoryRaw) : '';
    const targetTagSlug = targetTagRaw ? normalizeTaxonomySlug(targetTagRaw) : '';
    if ((targetCategoryRaw && !targetCategorySlug) || (targetTagRaw && !targetTagSlug)) {
        return { items: [], total: 0 };
    }

    const addTokenPrefilter = (slugVal: string) => {
        if (!whereParts.includes('json_valid(metadata)')) whereParts.push('json_valid(metadata)');
        for (const tok of slugVal.split(/[-_]+/).filter(Boolean)) {
            const escapedTok = tok.replace(/[\\%_]/g, '\\$&');
            whereParts.push(`LOWER(COALESCE(metadata, '')) LIKE ? ESCAPE '\\'`);
            bindVals.push(`%${escapedTok}%`);
        }
    };
    if (targetCategorySlug) addTokenPrefilter(targetCategorySlug);
    if (targetTagSlug) addTokenPrefilter(targetTagSlug);

    const whereClause = whereParts.join(' AND ');
    const selectCols = isAuthorizedUser
        ? `t.*, '${itemType}' as type${isMicro ? '' : `, COALESCE(v.content_raw, '') as content_raw`}`
        : isMicro
            ? `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.content_raw, COALESCE(t.content_html, '') as content_html, t.progress, t.metadata, t.published_at, t.created_at, t.updated_at`
            : (isPage
                ? `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.summary, t.cover_image_url, t.metadata, t.published_at, t.created_at, t.updated_at, COALESCE(v.content_raw, '') as content_raw`
                : `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.summary, t.cover_image_url, t.progress, t.metadata, t.published_at, t.created_at, t.updated_at, COALESCE(v.content_raw, '') as content_raw`);

    const qualifiedWhere = whereClause.replace(/\b(site_id|status|visibility|deleted_at|id|slug|progress|locale|metadata|published_at|updated_at)\b/g, 't.$1');
    const joinClause = isMicro ? '' : `LEFT JOIN entity_versions v ON t.current_version_id = v.id AND v.entity_type = '${itemType}'`;

    const sortMode = normalizeContentApiSortMode(params.sort);
    const orderBySql = (() => {
        if (sortMode === 'oldest') {
            return `COALESCE(t.published_at, t.created_at) ASC, t.created_at ASC`;
        }
        if (sortMode === 'title') {
            return `t.title ASC, COALESCE(t.published_at, t.created_at) ASC, t.created_at ASC`;
        }
        if (sortMode === 'order') {
            return `CASE WHEN json_valid(t.metadata) = 1 AND json_extract(t.metadata, '$.sort_order') IS NOT NULL THEN 0 ELSE 1 END ASC, CAST(json_extract(t.metadata, '$.sort_order') AS INTEGER) ASC, COALESCE(t.published_at, t.created_at) ASC, t.created_at ASC`;
        }
        return `COALESCE(t.published_at, t.created_at) DESC, t.created_at DESC`;
    })();

    const hasTaxonomyFilter = Boolean(targetTagSlug || targetCategorySlug);
    if (hasTaxonomyFilter) {
        // Two-step taxonomy query: filter & paginate lightweight metadata rows first, then load content_raw only for the returned page.
        const lightCols = isAuthorizedUser
            ? `t.*, '${itemType}' as type`
            : isMicro
                ? `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.content_raw, COALESCE(t.content_html, '') as content_html, t.progress, t.metadata, t.published_at, t.created_at, t.updated_at`
                : (isPage
                    ? `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.summary, t.cover_image_url, t.metadata, t.current_version_id, t.published_at, t.created_at, t.updated_at`
                    : `t.id, t.site_id, t.slug, '${itemType}' as type, t.locale, t.status, t.visibility, t.title, t.summary, t.cover_image_url, t.progress, t.metadata, t.current_version_id, t.published_at, t.created_at, t.updated_at`);
        const { results } = await db.prepare(
            `SELECT ${lightCols} FROM ${tableName} t WHERE ${qualifiedWhere} ORDER BY ${orderBySql} LIMIT 2000`
        ).bind(...bindVals).all<Record<string, unknown>>();

        const matched: Array<{ mapped: ContentEntity; versionId: string | null }> = [];
        for (const r of (results || [])) {
            const versionId = typeof r.current_version_id === 'string' && r.current_version_id ? r.current_version_id : null;
            const mapped = mapContentEntityRow(r, itemType) as any;
            if (!isAuthorizedUser) {
                const normVis = normalizeContentVisibility(mapped.visibility);
                if (normVis === 'password' || normVis === 'private' || normVis === 'unlisted' || (params.excludeApiOnly && normVis === 'api_only')) {
                    continue;
                }
                delete mapped.curator_id;
                delete mapped.deleted_at;
                delete mapped.current_version_id;
            }
            const meta = (mapped.metadata && typeof mapped.metadata === 'object') ? mapped.metadata : {};
            if (targetCategorySlug) {
                const rawCat = String(meta.category || '').trim();
                const catMatch = Boolean(rawCat && (rawCat.toLowerCase() === targetCategoryRaw.toLowerCase() || normalizeTaxonomySlug(rawCat) === targetCategorySlug));
                if (!catMatch) continue;
            }
            if (targetTagSlug) {
                const rawTags = meta.tags;
                const tagList: string[] = Array.isArray(rawTags)
                    ? rawTags.map((x: any) => String(x ?? '').trim()).filter(Boolean)
                    : (typeof rawTags === 'string' ? rawTags.split(',').map((s: string) => s.trim()).filter(Boolean) : []);
                if (!tagList.some((tg) => normalizeTaxonomySlug(tg) === targetTagSlug)) continue;
            }
            matched.push({ mapped: mapped as ContentEntity, versionId });
        }
        const pagedEntries = matched.slice(safeOffset, safeOffset + safeLimit);
        if (!isMicro && pagedEntries.length > 0) {
            const verIds = Array.from(new Set(pagedEntries.map((e) => e.versionId).filter((v): v is string => Boolean(v))));
            if (verIds.length > 0) {
                const vPh = verIds.map(() => '?').join(', ');
                const { results: verRows } = await db.prepare(
                    `SELECT id, content_raw FROM entity_versions WHERE id IN (${vPh}) AND entity_type = ?`
                ).bind(...verIds, itemType).all<{ id: string; content_raw: string | null }>();
                const contentByVerId = new Map<string, string>();
                for (const vr of (verRows || [])) {
                    contentByVerId.set(vr.id, vr.content_raw || '');
                }
                for (const entry of pagedEntries) {
                    (entry.mapped as any).content_raw = entry.versionId ? (contentByVerId.get(entry.versionId) ?? '') : '';
                }
            } else {
                for (const entry of pagedEntries) {
                    (entry.mapped as any).content_raw = '';
                }
            }
        }
        return { items: pagedEntries.map((e) => e.mapped), total: matched.length };
    }

    const [countBatch, listBatch] = await db.batch([
        db.prepare(`SELECT count(*) as total FROM ${tableName} t WHERE ${qualifiedWhere}`).bind(...bindVals),
        db.prepare(`SELECT ${selectCols} FROM ${tableName} t ${joinClause} WHERE ${qualifiedWhere} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`).bind(...bindVals, safeLimit, safeOffset)
    ]);
    const countRow = (countBatch.results?.[0] as { total: number } | undefined) || null;
    const results = (listBatch.results || []) as any[];

    const items: ContentEntity[] = [];
    for (const r of (results || [])) {
        const mapped = mapContentEntityRow(r, itemType) as any;
        if (!isAuthorizedUser) {
            delete mapped.curator_id;
            delete mapped.deleted_at;
        }
        items.push(mapped as ContentEntity);
    }

    return {
        items,
        total: countRow?.total || 0
    };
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
