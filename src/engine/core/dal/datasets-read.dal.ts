import type { D1Database } from '@cloudflare/workers-types';
import type { Dataset, DatasetCollection } from '../../types';
import { findPublishedTheme } from './themes-read.dal';
import { findSiteById } from './site-fast.dal';
import { parseJson } from '../utils-core';
import { normalizeTaxonomySlug } from '../../../shared/content-rules';

export interface ThemeSchemaItem {
    id: string;
    site_id: string;
    slug: string;
    title: string;
    summary?: string;
    api_only?: boolean;
    metadata?: any;
    fields?: any[];
}

export function mergeSiteAndThemeSchemas(themeSchemas: any[], siteSettings: any): any[] {
    const merged: any[] = [];
    const idxByKey = new Map<string, number>();
    const add = (s: any, forceCustom = false) => {
        if (!s || typeof s !== 'object') return;
        const key = String(s.slug || s.type || '').trim();
        if (!key) return;
        const existingIdx = idxByKey.get(key);
        if (existingIdx !== undefined) {
            // Allow siteSettings.custom_schemas overrides (e.g. appended fields) to extend theme schemas without flipping is_custom.
            if (forceCustom) {
                merged[existingIdx] = { ...merged[existingIdx], ...s, is_custom: merged[existingIdx].is_custom };
            }
            return;
        }
        idxByKey.set(key, merged.length);
        const isCustom = forceCustom || s.is_custom === true || s.source === 'custom';
        merged.push({ ...s, is_custom: isCustom });
    };
    (Array.isArray(themeSchemas) ? themeSchemas : []).forEach((s) => add(s, false));
    const custom = Array.isArray(siteSettings?.custom_schemas) ? siteSettings.custom_schemas : [];
    custom.forEach((s: any) => add(s, true));
    return merged;
}

export function extractSchemaFields(schemaItem: any): any[] {
    if (!schemaItem) return [];

    const meta = parseJson<Record<string, any>>(schemaItem.metadata, {});
    const candidateList = [
        schemaItem.fields,
        meta?.fields,
        meta?.schema?.fields,
        schemaItem.schema?.fields,
        meta?.metadata?.fields
    ];
    for (const cand of candidateList) {
        if (Array.isArray(cand) && cand.length > 0) {
            return cand;
        }
    }

    const propsObj = schemaItem.properties || meta?.properties || schemaItem.schema?.properties || meta?.schema?.properties;
    if (propsObj && typeof propsObj === 'object' && !Array.isArray(propsObj)) {
        const requiredList: string[] = Array.isArray(schemaItem.required || meta?.required || schemaItem.schema?.required)
            ? (schemaItem.required || meta?.required || schemaItem.schema?.required)
            : [];
        return Object.entries(propsObj).map(([key, prop]: [string, any]) => ({
            key,
            label: prop.title || prop.label || key,
            type: prop.type === 'boolean' ? 'boolean' : (prop.format === 'uri' ? 'url' : (prop.type === 'number' || prop.type === 'integer' ? 'number' : (prop.type === 'string' && prop.enum ? 'select' : 'text'))),
            required: requiredList.includes(key),
            placeholder: prop.description || '',
            default: prop.default,
            options: prop.enum ? prop.enum.map((v: any) => ({ value: v, label: v })) : undefined
        }));
    }

    return [];
}

export async function findSchemaBySlug(
    db: D1Database,
    siteId: string,
    schemaSlug: string
): Promise<ThemeSchemaItem | null> {
    const [theme, site] = await Promise.all([findPublishedTheme(db, siteId), findSiteById(db, siteId)]);
    const themeSchemas: any[] = theme?.metadata?.schemas || [];
    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});
    const schemas = mergeSiteAndThemeSchemas(themeSchemas, siteSettings);
    const found = schemas.find((s: any) => s.slug === schemaSlug || s.type === schemaSlug);
    if (!found) return null;
    return {
        id: found.id || `schema_${found.slug || found.type}`,
        site_id: siteId,
        slug: found.slug || found.type,
        title: found.name || found.title || found.slug,
        summary: found.description || found.summary || '',
        metadata: found,
        fields: extractSchemaFields(found)
    };
}

export async function findDatasetCollectionsBySite(
    db: D1Database,
    siteId: string
): Promise<DatasetCollection[]> {
    const { results } = await db.prepare(`
        SELECT dc.*,
               COUNT(d.id) as item_count,
               COALESCE(MAX(d.updated_at), dc.updated_at) as latest_updated_at
        FROM dataset_collections dc
        LEFT JOIN datasets d ON d.collection_id = dc.id AND d.site_id = dc.site_id AND d.deleted_at IS NULL
        WHERE dc.site_id = ? AND dc.deleted_at IS NULL
        GROUP BY dc.id
        ORDER BY latest_updated_at DESC, dc.created_at DESC
    `).bind(siteId).all<DatasetCollection>();
    return results || [];
}

export async function findDatasetCollectionBySlug(
    db: D1Database,
    siteId: string,
    slug: string
): Promise<DatasetCollection | null> {
    return (await db.prepare(
        `SELECT * FROM dataset_collections WHERE site_id = ? AND slug = ? AND deleted_at IS NULL LIMIT 1`
    ).bind(siteId, slug).first<DatasetCollection>()) || null;
}

export async function findSchemasBySite(
    db: D1Database,
    siteId: string
): Promise<ThemeSchemaItem[]> {
    const [theme, site] = await Promise.all([findPublishedTheme(db, siteId), findSiteById(db, siteId)]);
    const themeSchemas: any[] = theme?.metadata?.schemas || [];
    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});
    const schemas = mergeSiteAndThemeSchemas(themeSchemas, siteSettings);
    return schemas.map((s: any) => ({
        id: s.id || `schema_${s.slug || s.type}`,
        site_id: siteId,
        slug: s.slug || s.type,
        title: s.name || s.title || s.slug,
        summary: s.description || s.summary || '',
        api_only: Boolean(s.api_only),
        metadata: s,
        fields: extractSchemaFields(s)
    }));
}

export async function queryDatasetsJson1FromDb(
    db: D1Database,
    whereSql: string,
    bindValues: any[],
    limit: number,
    offset: number,
    sortMode: 'order' | 'latest' | 'created' | 'last_read' = 'order'
): Promise<{ items: Dataset[]; total: number }> {
    const orderClause = sortMode === 'last_read'
        ? "ORDER BY COALESCE(datetime(json_extract(metadata, '$.fields.lastReadAt')), datetime(updated_at)) DESC, updated_at DESC, created_at DESC"
        : (sortMode === 'latest'
            ? 'ORDER BY updated_at DESC, created_at DESC'
            : (sortMode === 'created'
                ? 'ORDER BY created_at DESC, updated_at DESC'
                : 'ORDER BY sort_order DESC, updated_at DESC, created_at DESC'));

    const querySql = `
        SELECT id, site_id, schema_slug, slug, title, summary, metadata, status, sort_order, updated_at, created_at
        FROM datasets
        WHERE ${whereSql}
        ${orderClause}
        LIMIT ? OFFSET ?
    `;
    const [countRes, listRes] = await db.batch([
        db.prepare(`SELECT count(*) as total FROM datasets WHERE ${whereSql}`).bind(...bindValues),
        db.prepare(querySql).bind(...bindValues, limit, offset)
    ]);
    const total = Number(((countRes.results?.[0] as { total?: number } | undefined)?.total) || 0);

    return {
        items: (listRes.results || []) as Dataset[],
        total
    };
}

export async function queryDatasetsWithJson1Filter(
    db: D1Database,
    siteId: string,
    schemaSlug?: string,
    filters?: Record<string, string>,
    limit = 50,
    offset = 0,
    onlyPublished = false,
    excludeApiOnly = false,
    sortMode: 'order' | 'latest' | 'created' | 'last_read' = 'order',
    maxLimit = 100,
    updatedSince?: string
): Promise<{ items: Dataset[]; total: number }> {
    const safeLimit = Math.max(1, Math.min(maxLimit, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const whereParts: string[] = ["site_id = ?", "deleted_at IS NULL"];
    const bindValues: any[] = [siteId];

    if (onlyPublished) {
        whereParts.push(excludeApiOnly ? "status = 'published'" : "(status = 'published' OR status = 'api_only')");
    }
    if (updatedSince) {
        whereParts.push("strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) >= ?");
        bindValues.push(updatedSince);
    }

    if (schemaSlug) {
        const matchedCollection = await findDatasetCollectionBySlug(db, siteId, schemaSlug);
        if (matchedCollection) {
            if (excludeApiOnly) {
                const schemaItem = await findSchemaBySlug(db, siteId, matchedCollection.schema_key);
                if (schemaItem && (schemaItem.metadata?.api_only || (schemaItem as any).api_only)) {
                    return { items: [], total: 0 };
                }
            }
            whereParts.push("(collection_id = ? OR ((collection_id IS NULL OR collection_id = '') AND schema_slug = ?))");
            bindValues.push(matchedCollection.id, matchedCollection.slug);
        } else {
            const directSchema = await findSchemaBySlug(db, siteId, schemaSlug);
            if (directSchema) {
                if (excludeApiOnly && (directSchema.metadata?.api_only || (directSchema as any).api_only)) {
                    return { items: [], total: 0 };
                }
                whereParts.push("schema_slug = ?");
                bindValues.push(directSchema.slug);
            } else {
                whereParts.push("schema_slug = ? AND (collection_id IS NULL OR collection_id = '')");
                bindValues.push(schemaSlug);
            }
        }
    } else if (excludeApiOnly) {
        const [siteSchemas, siteCollections] = await Promise.all([
            findSchemasBySite(db, siteId),
            findDatasetCollectionsBySite(db, siteId)
        ]);
        const apiOnlySchemaSlugs = Array.from(new Set(
            siteSchemas.filter((s: any) => s.api_only || s.metadata?.api_only).map((s: any) => String(s.slug || '').trim()).filter(Boolean)
        ));
        if (apiOnlySchemaSlugs.length > 0) {
            const apiOnlySet = new Set(apiOnlySchemaSlugs);
            const ph = apiOnlySchemaSlugs.map(() => '?').join(', ');
            whereParts.push(`(schema_slug IS NULL OR schema_slug NOT IN (${ph}))`);
            bindValues.push(...apiOnlySchemaSlugs);
            const blockedColIds = siteCollections
                .filter(c => apiOnlySet.has(String(c.schema_key || '').trim()))
                .map(c => c.id)
                .filter(Boolean);
            if (blockedColIds.length > 0) {
                const cPh = blockedColIds.map(() => '?').join(', ');
                whereParts.push(`(collection_id IS NULL OR collection_id NOT IN (${cPh}))`);
                bindValues.push(...blockedColIds);
            }
        }
    }

    if (filters) {
        for (const [key, value] of Object.entries(filters)) {
            if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) {
                throw new Error(`SECURITY_INVALID_FILTER_KEY: Illegal dataset filter field name "${key}"`);
            }
            if (key === 'id') {
                whereParts.push(`id = ?`);
                bindValues.push(value);
            } else if (key === 'collection_id') {
                whereParts.push(`collection_id = ?`);
                bindValues.push(value);
            } else if (key === 'slug') {
                whereParts.push(`slug = ?`);
                bindValues.push(value);
            } else if (key === 'schema_slug') {
                whereParts.push(`schema_slug = ?`);
                bindValues.push(value);
            } else if (value === 'true' || value === 'false') {
                // SQLite json_extract stores JSON true/false as integer 1/0; match both native JSON booleans and stringified values.
                whereParts.push(`(json_extract(metadata, '$.fields.${key}') = ? OR json_extract(metadata, '$.fields.${key}') = ?)`);
                bindValues.push(value === 'true' ? 1 : 0, value);
            } else if (/^-?(?:\d+|\d+\.\d+)$/.test(value) && Number.isFinite(Number(value))) {
                // Match both numeric JSON scalars (e.g. 42) and stringified numbers ("42") cleanly under NONE affinity.
                whereParts.push(`(json_extract(metadata, '$.fields.${key}') = ? OR json_extract(metadata, '$.fields.${key}') = ?)`);
                bindValues.push(Number(value), value);
            } else if (key === 'category') {
                const normCat = normalizeTaxonomySlug(value);
                if (normCat) {
                    whereParts.push(`(LOWER(TRIM(COALESCE(json_extract(metadata, '$.fields.category'), json_extract(metadata, '$.category'), ''))) = ? OR LOWER(REPLACE(TRIM(COALESCE(json_extract(metadata, '$.fields.category'), json_extract(metadata, '$.category'), '')), ' ', '-')) = ?)`);
                    bindValues.push(String(value).trim().toLowerCase(), normCat);
                } else {
                    whereParts.push(`json_extract(metadata, '$.fields.category') = ?`);
                    bindValues.push(value);
                }
            } else {
                whereParts.push(`json_extract(metadata, '$.fields.${key}') = ?`);
                bindValues.push(value);
            }
        }
    }

    return await queryDatasetsJson1FromDb(db, whereParts.join(' AND '), bindValues, safeLimit, safeOffset, sortMode);
}
