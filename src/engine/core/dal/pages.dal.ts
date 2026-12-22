import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { normalizeLocaleCode, buildLocalizedRoutePath } from '../i18n';
import { normalizeRoutePath } from './route-fallback.dal';
import { findPublishedTheme, extractThemeTemplatesFromTheme, extractThemeComponentsFromTheme } from './themes.dal';
import { findSiteById } from './sites.dal';
import { mergeSiteAndThemeSchemas, extractSchemaFields } from './datasets.dal';
import {
    ContentEntity,
    mapContentEntityRow,
    parseJson,
    toThemeResourceEntity,
    findEntityForVcs,
    findLatestEntityVersion,
    isRestrictedAccess,
    normalizePagination,
    buildUpdateContentEntityStatement,
    buildPageTypeNotInSqlPredicate,
    resolveEntityTranslationGroup,
    buildTrashCountStatement,
    bindInsertVersion,
    insEntity
} from './content-common';
import { buildUpdateEntityVersionSnapshotStatement } from './versions.dal';

export async function findPageSlugById(db: D1Database, pageId: string, siteId?: string): Promise<string | null> {
    if (!pageId) return null;
    const sql = siteId
        ? `SELECT slug FROM pages WHERE id = ? AND site_id = ? AND deleted_at IS NULL AND status = 'published' LIMIT 1`
        : `SELECT slug FROM pages WHERE id = ? AND deleted_at IS NULL AND status = 'published' LIMIT 1`;
    const row = await (siteId ? db.prepare(sql).bind(pageId, siteId) : db.prepare(sql).bind(pageId)).first<{ slug: string }>();
    const cleanSlug = String(row?.slug || '').replace(/^\/+|\/+$/g, '');
    return cleanSlug && cleanSlug !== 'index' ? cleanSlug : null;
}

export interface PageHierarchyRow {
    id: string;
    slug: string;
    locale: string;
    translation_group_id?: string | null;
    status: string;
    visibility?: string | null;
    title: string;
    metadata?: string | null;
}

export async function findActivePagesHierarchyBySite(db: D1Database, siteId: string): Promise<PageHierarchyRow[]> {
    const { results } = await db.prepare(
        `SELECT id, slug, locale, translation_group_id, status, visibility, title, metadata FROM pages WHERE site_id = ? AND deleted_at IS NULL`
    ).bind(siteId).all<PageHierarchyRow>();
    return results || [];
}

export const findPageForVcs = (db: D1Database, pageId: string, siteId?: string) =>
    findEntityForVcs(db, 'pages', pageId, siteId);

export const findLatestPageVersion = (db: D1Database, pageId: string) =>
    findLatestEntityVersion(db, 'page', pageId);

export const buildUpdatePageMetadataOnlyStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'pages', params, false);

export const buildUpdatePageVersionSnapshotStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateEntityVersionSnapshotStatement(db, params);

export const buildInsertPageVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    bindInsertVersion(db, 'page', params);

export const buildUpdatePageWithVersionStatement = (db: D1Database, params: any): D1PreparedStatement =>
    buildUpdateContentEntityStatement(db, 'pages', params, true);

export async function findActiveTemplateDependents(
    db: D1Database,
    siteId: string,
    templateId: string,
    templateSlug?: string
): Promise<{ isDefaultTemplate: boolean; referencingPageCount: number }> {
    const site = await db.prepare(`SELECT settings FROM sites WHERE id = ? LIMIT 1`).bind(siteId).first<{ settings: string }>();
    const settings = parseJson<Record<string, any>>(site?.settings, {});
    const defaultTpl = String(settings.default_template_page_id || '');
    const isDefaultTemplate = Boolean(defaultTpl && (defaultTpl === templateId || (templateSlug && defaultTpl === templateSlug)));

    const { results } = await db.prepare(
        `SELECT id, metadata FROM pages WHERE site_id = ? AND id != ? AND deleted_at IS NULL`
    ).bind(siteId, templateId).all<{ id: string; metadata: string }>();
    let referencingPageCount = 0;
    for (const row of results || []) {
        const m = parseJson<Record<string, any>>(row.metadata, {});
        const refIds = [m.template_page_id].filter(Boolean).map(String);
        if (refIds.includes(templateId) || (templateSlug && refIds.includes(templateSlug))) {
            referencingPageCount++;
        }
    }
    return { isDefaultTemplate, referencingPageCount };
}

export const buildInsertPageStatement = (db: D1Database, p: any) =>
    insEntity(db, 'pages', 'locale, translation_group_id, ', [p.locale, resolveEntityTranslationGroup(p)], p);

export interface PageAiSiteTaxonomy {
    articles: { total: number; categories: string[]; tags: string[] };
    micros: { total: number; categories: string[]; tags: string[]; progress: string[] };
}

const AI_SAMPLE_SYSTEM_KEYS = new Set([
    'id', 'site_id', 'collection_id', 'schema_slug', 'schema_id',
    'created_at', 'updated_at', 'deleted_at', 'current_version_id', 'curator_id', 'status'
]);

function truncateSampleValue(val: unknown): unknown {
    if (typeof val === 'string') {
        return val.length > 100 ? val.slice(0, 100) + '...' : val;
    }
    if (Array.isArray(val)) return val.slice(0, 2);
    return val;
}

function buildFlatSampleItem(row: any): Record<string, any> | null {
    if (!row) return null;
    const meta = parseJson<Record<string, any>>(row.metadata, {});
    const rawFields = (meta.fields && typeof meta.fields === 'object')
        ? meta.fields
        : ((meta.data && typeof meta.data === 'object') ? meta.data : meta);
    const flat: Record<string, any> = { title: String(row.title || '') };
    if (row.slug) flat.slug = String(row.slug);
    if (row.summary) flat.summary = truncateSampleValue(String(row.summary));
    if (rawFields && typeof rawFields === 'object') {
        for (const [k, v] of Object.entries(rawFields)) {
            if (!k || AI_SAMPLE_SYSTEM_KEYS.has(k) || k === 'title' || k === 'slug' || k === 'summary') continue;
            if (v !== undefined && v !== null) flat[k] = truncateSampleValue(v);
        }
    }
    return flat;
}

function buildTaxonomyAndDatasetStats(
    articleRows: any[],
    microRows: any[],
    colCountRows: any[],
    colSampleRows: any[]
): {
    siteTaxonomy: PageAiSiteTaxonomy;
    colItemCountMap: Map<string, number>;
    colSampleMap: Map<string, Record<string, any>>;
} {
    const pushUnique = (set: Set<string>, val: unknown, max = 30) => {
        if (set.size >= max || val === undefined || val === null) return;
        const s = String(val).trim();
        if (s) set.add(s);
    };
    const collectTags = (set: Set<string>, rawTags: unknown, max = 30) => {
        if (set.size >= max || !rawTags) return;
        const list = Array.isArray(rawTags)
            ? rawTags
            : (typeof rawTags === 'string' ? rawTags.split(',') : []);
        for (const t of list) {
            if (set.size >= max) break;
            pushUnique(set, t, max);
        }
    };

    const artCategories = new Set<string>();
    const artTags = new Set<string>();
    for (const r of articleRows || []) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        pushUnique(artCategories, meta.category);
        collectTags(artTags, meta.tags);
    }

    const microCategories = new Set<string>();
    const microTags = new Set<string>();
    const microProgress = new Set<string>();
    for (const r of microRows || []) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        pushUnique(microCategories, meta.category);
        collectTags(microTags, meta.tags);
        if (r.progress && r.progress !== 'none') pushUnique(microProgress, r.progress);
    }

    const colItemCountMap = new Map<string, number>();
    for (const r of colCountRows || []) {
        if (r?.collection_id) colItemCountMap.set(String(r.collection_id), Number(r.item_count || 0));
    }
    const colSampleMap = new Map<string, Record<string, any>>();
    for (const r of colSampleRows || []) {
        const cid = r?.collection_id ? String(r.collection_id) : '';
        if (!cid || colSampleMap.has(cid)) continue;
        const sample = buildFlatSampleItem(r);
        if (sample) colSampleMap.set(cid, sample);
    }

    return {
        siteTaxonomy: {
            articles: { total: (articleRows || []).length, categories: Array.from(artCategories), tags: Array.from(artTags) },
            micros: { total: (microRows || []).length, categories: Array.from(microCategories), tags: Array.from(microTags), progress: Array.from(microProgress) }
        },
        colItemCountMap,
        colSampleMap
    };
}

function extractPageContractResources(
    theme: any,
    siteRow: any,
    rawCollections: Array<{ id: string; slug: string; name: string; schema_key?: string }>,
    siteId: string,
    stats?: { colItemCountMap: Map<string, number>; colSampleMap: Map<string, Record<string, any>> }
) {
    const themeMeta = theme?.metadata || {};
    const templates = extractThemeTemplatesFromTheme(theme, siteId).map(t => toThemeResourceEntity(t, 'template', siteId));
    const components = extractThemeComponentsFromTheme(theme, siteId).map(c => toThemeResourceEntity(c, 'component', siteId));

    const rawThemeSchemas = Array.isArray(themeMeta.schemas) ? themeMeta.schemas : [];
    const siteSettings = parseJson<Record<string, any>>(siteRow?.settings, {});
    const mergedSchemas = mergeSiteAndThemeSchemas(rawThemeSchemas, siteSettings);
    const schemaMap = new Map(mergedSchemas.map((s) => [s.slug, s]));
    const rawSchemaFieldMap = new Map(mergedSchemas.map((s) => [s.slug, extractSchemaFields(s)]));

    const schemaCountMap = new Map<string, number>();
    const schemaSampleMap = new Map<string, Record<string, any>>();
    const datasetCollections = rawCollections.map((col) => {
        const schemaKey = col.schema_key || '';
        const itemCount = stats?.colItemCountMap.get(col.id) || 0;
        const sampleItem = itemCount > 0 ? stats?.colSampleMap.get(col.id) : undefined;
        const schemaObj = schemaKey ? schemaMap.get(schemaKey) : undefined;
        const isApiOnly = Boolean(schemaObj?.api_only || schemaObj?.metadata?.api_only);
        if (schemaKey) {
            schemaCountMap.set(schemaKey, (schemaCountMap.get(schemaKey) || 0) + itemCount);
            if (sampleItem && !schemaSampleMap.has(schemaKey)) {
                schemaSampleMap.set(schemaKey, sampleItem);
            }
        }
        return {
            id: col.id,
            slug: col.slug,
            name: col.name,
            schema_key: schemaKey,
            ...(isApiOnly ? { api_only: true } : {}),
            fields: schemaKey ? (rawSchemaFieldMap.get(schemaKey) || []) : [],
            item_count: itemCount
        };
    });

    const datasetSchemas = mergedSchemas.map((s) => {
        const count = schemaCountMap.get(s.slug) || 0;
        const isApiOnly = Boolean(s.api_only || s.metadata?.api_only);
        const sample = count > 0 && !isApiOnly ? schemaSampleMap.get(s.slug) : undefined;
        return {
            slug: s.slug,
            title: s.title || s.name || s.slug,
            is_custom: Boolean(s.is_custom),
            ...(isApiOnly ? { api_only: true } : {}),
            fields: extractSchemaFields(s),
            item_count: count,
            ...(sample ? { sample_item: sample } : {})
        };
    });

    const externalExtensions = (typeof __BUILD_EDITION__ === 'undefined' || __BUILD_EDITION__ !== 'community') && Array.isArray(siteSettings.external_workers)
        ? siteSettings.external_workers
            .filter((w: any) => w && w.is_active === true && w.allow_public_proxy === true && typeof w.slug === 'string' && w.slug.trim())
            .map((w: any) => ({
                slug: String(w.slug).trim().toLowerCase(),
                name: String(w.name || w.slug).trim(),
                ...(Array.isArray(w.islands) && w.islands.length > 0
                    ? {
                        islands: w.islands.map((isl: any) => ({
                            path: String(isl?.path || '').trim(),
                            mode: isl?.mode === 'mount' ? 'mount' : 'html',
                            ...(isl?.label ? { label: String(isl.label).trim() } : {}),
                            ...(isl?.params_hint && typeof isl.params_hint === 'object' ? { params_hint: isl.params_hint } : {})
                        })).filter((isl: any) => isl.path)
                    }
                    : {})
            }))
        : [];
    const slotQuotas: Record<string, number | null> = {};
    const rawLayout = String(themeMeta.layout_html || themeMeta.layoutHtml || '');
    const slotMatchRe = /\{\{slot:([a-zA-Z0-9_-]+)(?::(\d+))?\}\}/g;
    let slotM: RegExpExecArray | null;
    while ((slotM = slotMatchRe.exec(rawLayout)) !== null) {
        slotQuotas[slotM[1]] = slotM[2] ? Number(slotM[2]) : null;
    }

    const mdComponents = (themeMeta.md_components && typeof themeMeta.md_components === 'object')
        ? Object.keys(themeMeta.md_components).filter(Boolean)
        : [];

    return {
        themeMeta,
        themeLocales: (themeMeta.locales && typeof themeMeta.locales === 'object') ? themeMeta.locales : {},
        mdComponents,
        templates,
        components,
        datasetCollections,
        datasetSchemas,
        externalExtensions,
        slotQuotas
    };
}

export function buildRecentImagesQuery(db: D1Database, siteId: string) {
    return db.prepare(`
        SELECT file_name, public_url, metadata
        FROM media_assets
        WHERE site_id = ? AND is_public = 1 AND deleted_at IS NULL AND mime_type LIKE 'image/%'
        ORDER BY created_at DESC
        LIMIT 8
    `).bind(siteId);
}

const queryActiveCollections = (db: D1Database, siteId: string) =>
    db.prepare(`SELECT id, slug, name, schema_key FROM dataset_collections WHERE site_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`).bind(siteId);

function buildAiTaxonomyQueries(db: D1Database, siteId: string) {
    return [
        db.prepare(`SELECT metadata FROM articles WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200`).bind(siteId),
        db.prepare(`SELECT progress, metadata FROM micros WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200`).bind(siteId),
        db.prepare(`SELECT collection_id, COUNT(*) as item_count FROM datasets WHERE site_id = ? AND deleted_at IS NULL AND collection_id != '' GROUP BY collection_id`).bind(siteId),
        db.prepare(`
            SELECT collection_id, slug, title, summary, metadata
            FROM (
                SELECT collection_id, slug, title, summary, metadata,
                       ROW_NUMBER() OVER (PARTITION BY collection_id ORDER BY sort_order DESC, updated_at DESC, created_at DESC) as rn
                FROM datasets
                WHERE site_id = ? AND deleted_at IS NULL AND collection_id != ''
            )
            WHERE rn = 1
        `).bind(siteId),
        buildRecentImagesQuery(db, siteId)
    ];
}

export function mapRecentMediaRows(rows: any[]): Array<{ url: string; filename: string; alt: string }> {
    return (rows || []).filter(r => r && r.public_url).slice(0, 8).map((r: any) => {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        const filename = String(r.file_name || '');
        const alt = String(meta.alt || meta.summary || meta.title || filename).trim();
        return {
            url: String(r.public_url),
            filename,
            alt
        };
    });
}

export interface PageContractDatasetCollection {
    id: string;
    slug: string;
    name: string;
    schema_key: string;
    item_count?: number;
    sample_item?: Record<string, any>;
    fields: Array<{ key: string; label: string; type?: string }>;
}

export interface PageContractDatasetSchema {
    slug: string;
    title: string;
    is_custom: boolean;
    item_count?: number;
    sample_item?: Record<string, any>;
    fields: Array<{ key: string; label: string; type?: string }>;
}

export interface PageContractMediaSummary {
    url: string;
    filename: string;
    alt: string;
}

export interface PageContractBundleShared {
    datasetCollections: PageContractDatasetCollection[];
    datasetSchemas: PageContractDatasetSchema[];
    siteTaxonomy: PageAiSiteTaxonomy;
    recentMedia: PageContractMediaSummary[];
    externalExtensions: Array<{ slug: string; name: string }>;
    slotQuotas: Record<string, number | null>;
    mdComponents?: string[];
}

function buildPageContractResourcesFromBatchResults(
    theme: any,
    siteRow: any,
    siteId: string,
    collectionsRows: any[],
    taxonomyBatches: any[][]
) {
    const rawCollections = (collectionsRows || []) as Array<{ id: string; slug: string; name: string; schema_key?: string }>;
    const stats = buildTaxonomyAndDatasetStats(
        taxonomyBatches[0] || [],
        taxonomyBatches[1] || [],
        taxonomyBatches[2] || [],
        taxonomyBatches[3] || []
    );
    const recentMedia = mapRecentMediaRows(taxonomyBatches[4] || []);
    const resources = extractPageContractResources(theme, siteRow, rawCollections, siteId, stats);
    return { stats, recentMedia, resources };
}

export async function findPagesDataForEditor(
    db: D1Database,
    siteId: string,
    excludePageId?: string
): Promise<PageContractBundleShared & {
    templates: ContentEntity[];
    existingPages: ContentEntity[];
    activeThemeId?: string;
    activeThemeSlug?: string;
    activeThemeMeta?: string;
    themeLocales?: Record<string, any>;
    components: ContentEntity[];
}> {
    const pageSql = `SELECT p.*, 'page' as type, v.content_raw FROM pages p LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page' WHERE p.site_id = ? ${excludePageId ? 'AND p.id != ?' : ''} AND p.deleted_at IS NULL ORDER BY p.updated_at DESC`;
    const pageBind = excludePageId ? [siteId, excludePageId] : [siteId];

    const [theme, siteRow, batchRes] = await Promise.all([
        findPublishedTheme(db, siteId),
        findSiteById(db, siteId),
        db.batch([
            db.prepare(pageSql).bind(...pageBind),
            queryActiveCollections(db, siteId),
            ...buildAiTaxonomyQueries(db, siteId)
        ])
    ]);

    const existingPages = (batchRes[0]?.results || []) as any[];
    const { stats, recentMedia, resources } = buildPageContractResourcesFromBatchResults(
        theme,
        siteRow,
        siteId,
        batchRes[1]?.results || [],
        [batchRes[2]?.results || [], batchRes[3]?.results || [], batchRes[4]?.results || [], batchRes[5]?.results || [], batchRes[6]?.results || []]
    );

    return {
        templates: resources.templates,
        existingPages: existingPages.map(p => mapContentEntityRow(p, 'page')),
        activeThemeId: theme?.id,
        activeThemeSlug: theme?.slug,
        activeThemeMeta: theme ? JSON.stringify(resources.themeMeta) : undefined,
        themeLocales: resources.themeLocales,
        components: resources.components,
        datasetCollections: resources.datasetCollections,
        datasetSchemas: resources.datasetSchemas,
        siteTaxonomy: stats.siteTaxonomy,
        recentMedia,
        externalExtensions: resources.externalExtensions,
        slotQuotas: resources.slotQuotas,
        mdComponents: resources.mdComponents
    };
}

export async function getPageEditorInitData(
    db: D1Database,
    siteId: string,
    excludePageId?: string
): Promise<PageContractBundleShared & {
    templates: ContentEntity[];
    existingPages: ContentEntity[];
    templatePages: ContentEntity[];
    activeThemeId?: string;
    activeThemeSlug?: string;
    themeLocales?: Record<string, any>;
    themeComponents: any[];
}> {
    const {
        templates,
        existingPages,
        activeThemeId,
        activeThemeSlug,
        themeLocales,
        components,
        datasetCollections,
        datasetSchemas,
        siteTaxonomy,
        recentMedia,
        externalExtensions,
        slotQuotas,
        mdComponents
    } = await findPagesDataForEditor(db, siteId, excludePageId);

    const templatePages = existingPages.filter((p) => {
        const meta = parseJson<Record<string, any>>(p.metadata, {});
        return meta.page_type === 'template' && (!excludePageId || p.id !== excludePageId);
    });

    return {
        templates,
        existingPages,
        templatePages,
        activeThemeId,
        activeThemeSlug,
        themeLocales,
        themeComponents: components,
        datasetCollections,
        datasetSchemas,
        siteTaxonomy,
        recentMedia,
        externalExtensions,
        slotQuotas,
        mdComponents
    };
}

export async function getPagesListData(
    db: D1Database,
    siteId: string
): Promise<{ pages: Array<ContentEntity & { templateTitle?: string }>; templates: ContentEntity[] }> {
    const { results } = await db.prepare(`
        SELECT p.*, 'page' as type, v.content_raw
        FROM pages p
        LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
        WHERE p.site_id = ? AND p.deleted_at IS NULL
        ORDER BY p.updated_at DESC
    `).bind(siteId).all<any>();
    const pages = (results || []).map((p: any) => mapContentEntityRow(p, 'page')) as Array<ContentEntity & { templateTitle?: string }>;
    const templates = pages.filter((p: any) => p.metadata?.page_type === 'template');
    return { pages, templates };
}

export async function findPagesListBundle(
    db: D1Database,
    siteId: string,
    pagination?: { page?: number | string; limit?: number | string }
): Promise<PageContractBundleShared & {
    pages: Array<ContentEntity & { templateTitle?: string }>;
    templates: ContentEntity[];
    publishedRoutePages: ContentEntity[];
    trashCount: number;
    totalCount: number;
    totalRows: number;
    sites: any[];
    themeComponents: any[];
}> {
    const usePagination = Boolean(pagination && (pagination.page !== undefined || pagination.limit !== undefined));
    const norm = usePagination ? normalizePagination({ page: pagination?.page, limit: pagination?.limit, maxLimit: 200 }) : null;
    const pagesStmt = norm
        ? db.prepare(`
            SELECT p.id, p.site_id, p.slug, p.locale, p.translation_group_id, p.status, p.visibility, p.title, p.summary, p.cover_image_url, p.metadata, p.current_version_id, p.curator_id, p.published_at, p.created_at, p.updated_at, p.deleted_at, 'page' as type,
                   CASE WHEN json_extract(p.metadata, '$.page_type') = 'template' THEN v.content_raw ELSE NULL END as content_raw
            FROM pages p
            LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
            WHERE p.site_id = ? AND p.deleted_at IS NULL
              AND COALESCE(NULLIF(TRIM(p.translation_group_id), ''), p.id) IN (
                  SELECT COALESCE(NULLIF(TRIM(translation_group_id), ''), id) as grp_key
                  FROM pages
                  WHERE site_id = ? AND deleted_at IS NULL
                  GROUP BY grp_key
                  ORDER BY MAX(updated_at) DESC
                  LIMIT ? OFFSET ?
              )
            ORDER BY p.updated_at DESC
        `).bind(siteId, siteId, norm.limit, norm.offset)
        : db.prepare(`
            SELECT p.id, p.site_id, p.slug, p.locale, p.translation_group_id, p.status, p.visibility, p.title, p.summary, p.cover_image_url, p.metadata, p.current_version_id, p.curator_id, p.published_at, p.created_at, p.updated_at, p.deleted_at, 'page' as type,
                   CASE WHEN json_extract(p.metadata, '$.page_type') = 'template' THEN v.content_raw ELSE NULL END as content_raw
            FROM pages p
            LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
            WHERE p.site_id = ? AND p.deleted_at IS NULL
            ORDER BY p.updated_at DESC
        `).bind(siteId);

    const batchQueries: D1PreparedStatement[] = [
        pagesStmt,
        buildTrashCountStatement(db, 'pages', 'page', siteId),
        db.prepare(`SELECT * FROM sites WHERE status = 'active' ORDER BY created_at ASC`),
        queryActiveCollections(db, siteId),
        ...buildAiTaxonomyQueries(db, siteId)
    ];
    if (norm) {
        batchQueries.push(
            db.prepare(`
                SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(translation_group_id), ''), id)) as total_groups,
                       COUNT(*) as total_rows
                FROM pages
                WHERE site_id = ? AND deleted_at IS NULL
            `).bind(siteId),
            db.prepare(`
                SELECT p.id, p.site_id, p.slug, p.locale, p.translation_group_id, p.status, p.title, p.metadata, p.updated_at, 'page' as type,
                       CASE WHEN json_extract(p.metadata, '$.page_type') = 'template' THEN v.content_raw ELSE NULL END as content_raw
                FROM pages p
                LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
                WHERE p.site_id = ? AND p.deleted_at IS NULL
                  AND (json_extract(p.metadata, '$.page_type') = 'template' OR p.status = 'published')
                ORDER BY p.updated_at DESC
                LIMIT 200
            `).bind(siteId)
        );
    }

    const [theme, batchRes] = await Promise.all([
        findPublishedTheme(db, siteId),
        db.batch(batchQueries)
    ]);
    const pagesRes = batchRes[0];
    const trashRes = batchRes[1];
    const sitesRes = batchRes[2];
    const collectionsRes = batchRes[3];

    const allPages = (pagesRes.results || []).map((r: any) => mapContentEntityRow(r, 'page')) as Array<ContentEntity & { templateTitle?: string }>;
    const countRow = norm ? (batchRes[9]?.results?.[0] as { total_groups?: number; total_rows?: number } | undefined) : undefined;
    const auxPages = norm ? (batchRes[10]?.results || []).map((r: any) => mapContentEntityRow(r, 'page')) : allPages;
    const templates = auxPages.filter((p: any) => {
        const meta = parseJson<Record<string, any>>(p.metadata, {});
        return meta?.page_type === 'template';
    });
    const tplTitleMap = new Map(templates.map(t => [t.id, t.title]));
    for (const p of allPages as any[]) {
        const meta = parseJson<Record<string, any>>(p.metadata, {});
        const tplId = meta?.template_page_id;
        if (tplId && tplTitleMap.has(tplId)) {
            p.templateTitle = tplTitleMap.get(tplId);
        }
    }
    const sites = sitesRes.results || [];
    const activeSite = sites.find((s: any) => s.id === siteId) || sites[0];
    const { stats, recentMedia, resources } = buildPageContractResourcesFromBatchResults(
        theme,
        activeSite,
        siteId,
        collectionsRes?.results || [],
        [batchRes[4]?.results || [], batchRes[5]?.results || [], batchRes[6]?.results || [], batchRes[7]?.results || [], batchRes[8]?.results || []]
    );
    const trashCount = Number((trashRes.results?.[0] as { total?: number } | undefined)?.total || 0);
    const fallbackGroupCount = new Set(allPages.map(p => String(p.translation_group_id || p.id))).size;
    return {
        pages: allPages,
        templates,
        publishedRoutePages: auxPages,
        trashCount,
        totalCount: countRow ? Number(countRow.total_groups || 0) : fallbackGroupCount,
        totalRows: countRow ? Number(countRow.total_rows || 0) : allPages.length,
        sites,
        themeComponents: resources.components,
        datasetCollections: resources.datasetCollections,
        datasetSchemas: resources.datasetSchemas,
        siteTaxonomy: stats.siteTaxonomy,
        recentMedia,
        externalExtensions: resources.externalExtensions,
        slotQuotas: resources.slotQuotas,
        mdComponents: resources.mdComponents
    };
}

export async function findTranslatedTemplatePage(
    db: D1Database,
    siteId: string,
    translationGroupId: string,
    targetLocale: string,
    includeDrafts = false
): Promise<ContentEntity | null> {
    if (!translationGroupId || !targetLocale) return null;
    const statusFilter = includeDrafts ? `status IN ('published', 'draft', 'scheduled')` : `status = 'published'`;
    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND json_valid(metadata) = 1
           AND translation_group_id = ?
           AND json_extract(metadata, '$.page_type') = 'template'
           AND ${statusFilter}
           AND deleted_at IS NULL`
    ).bind(siteId, translationGroupId).all<any>();
    const targetNorm = normalizeLocaleCode(targetLocale).toLowerCase();
    const match = (rows.results || []).find((r: any) =>
        normalizeLocaleCode(r.locale || '').toLowerCase() === targetNorm
    );
    return match ? mapContentEntityRow(match, 'page') : null;
}

export async function findPageLookupTargetBySlug(
    db: D1Database,
    siteId: string,
    slug: string,
    mode: 'template' | 'parent',
    locale?: string
): Promise<ContentEntity | null> {
    const raw = String(slug || '').trim();
    if (!raw || !siteId) return null;
    const clean = raw.replace(/^\/+|\/+$/g, '');
    const candidateList = [raw, clean, clean ? `/${clean}` : '/'];
    if (!clean || raw === '/') candidateList.push('index');
    if (clean === 'index') candidateList.push('/');
    const candidates = Array.from(new Set(candidateList.filter(Boolean)));
    const placeholders = candidates.map(() => '?').join(', ');
    const typeClause = mode === 'template'
        ? `json_valid(metadata) = 1 AND json_extract(metadata, '$.page_type') = 'template'`
        : `(json_valid(metadata) = 0 OR COALESCE(json_extract(metadata, '$.page_type'), 'single') != 'template')`;

    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND deleted_at IS NULL
           AND ${typeClause}
           AND slug IN (${placeholders})
         ORDER BY CASE WHEN status = 'published' THEN 0 ELSE 1 END, updated_at DESC`
    ).bind(siteId, ...candidates).all<any>();

    const list = rows.results || [];
    if (!list.length) return null;
    if (locale) {
        const targetNorm = normalizeLocaleCode(locale).toLowerCase();
        const localeMatch = list.find((r: any) => normalizeLocaleCode(r.locale || '').toLowerCase() === targetNorm);
        if (localeMatch) return mapContentEntityRow(localeMatch, 'page');
    }
    return mapContentEntityRow(list[0], 'page');
}

export async function findPreferredArticleTemplatePage(
    db: D1Database,
    siteId: string,
    requestLocale?: string,
    siteDefaultLocale?: string,
    includeDrafts = false
): Promise<ContentEntity | null> {
    if (!siteId) return null;
    const statusFilter = includeDrafts ? `status IN ('published', 'draft', 'scheduled')` : `status = 'published'`;
    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND ${statusFilter}
           AND deleted_at IS NULL
           AND (LOWER(slug) LIKE '%article%' OR metadata LIKE '%article-view%')
         ORDER BY updated_at DESC
         LIMIT 50`
    ).bind(siteId).all<any>();

    const reqNorm = requestLocale ? normalizeLocaleCode(requestLocale).toLowerCase() : '';
    const defNorm = siteDefaultLocale ? normalizeLocaleCode(siteDefaultLocale).toLowerCase() : '';
    let bestRow: any = null;
    let bestScore = 0;

    for (const row of (rows.results || [])) {
        const metaObj = parseJson<Record<string, any>>(row.metadata, {});
        if (metaObj?.page_type !== 'template') continue;

        const slugNorm = String(row.slug || '').trim().toLowerCase();
        const metaStr = typeof row.metadata === 'string' ? row.metadata.toLowerCase() : JSON.stringify(metaObj).toLowerCase();
        const isArticleSlug = slugNorm.includes('article');
        const hasArticleViewBlock = metaStr.includes('article-view');
        if (!isArticleSlug && !hasArticleViewBlock) continue;

        let score = 0;
        if (slugNorm === 'layout-article' || slugNorm === 'tpl-article-detail') score += 20;
        else if (isArticleSlug) score += 12;
        if (hasArticleViewBlock) score += 10;

        const rowLoc = normalizeLocaleCode(row.locale || defNorm || 'zh-CN').toLowerCase();
        if (reqNorm && rowLoc === reqNorm) score += 100;
        else if (defNorm && rowLoc === defNorm) score += 40;

        if (score > bestScore) {
            bestScore = score;
            bestRow = row;
        }
    }

    return bestRow ? mapContentEntityRow(bestRow, 'page') : null;
}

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

export function buildExistingPageRoutesSummary(
    pages: Array<any>,
    defaultLocale: string
): Array<{ slug: string; path: string; title: string; locale: string; translation_group?: string }> {
    const active = (pages || []).filter((p: any) => {
        if (!p || p.deleted_at || p.status !== 'published') return false;
        const meta = parseJson<Record<string, any>>(p.metadata, {});
        if (meta?.page_type === 'template') return false;
        return !isRestrictedAccess(p.visibility);
    });
    return active.slice(0, 100).map((p: any) => {
        const baseRoute = normalizeRoutePath(p.slug);
        const pageLocale = p.locale || defaultLocale || 'zh-CN';
        const tg = String(p.translation_group_id || '').trim();
        return {
            slug: String(p.slug || ''),
            path: buildLocalizedRoutePath(baseRoute, pageLocale, defaultLocale || 'zh-CN'),
            title: String(p.title || ''),
            locale: pageLocale,
            ...(tg ? { translation_group: tg } : {})
        };
    });
}
