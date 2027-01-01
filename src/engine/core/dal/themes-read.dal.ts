import type { D1Database } from '@cloudflare/workers-types';
import { type Theme, normalizeThemeComponentDataSlots } from '../../types';
import { parseJson } from '../utils-core';
import { getRawD1Database } from './d1-session';
import { getQueryCacheEpoch } from './runtime-cache.dal';

const MAX_THEME_BUNDLE_CACHE = 100;
const THEME_BUNDLE_TTL_MS = 30_000;
let themeDbSeq = 0;
const themeDbIdMap = new WeakMap<object, number>();
const themeBundleMemoryCache = new Map<string, {
    epoch: number;
    expiresAt: number;
    value: { themeNode: any | null; templates: any[]; components: any[] };
}>();

function getThemeDbPrefix(db: D1Database): string {
    const raw = (getRawD1Database(db) || db) as object;
    let id = themeDbIdMap.get(raw);
    if (!id) {
        id = ++themeDbSeq;
        themeDbIdMap.set(raw, id);
    }
    return String(id);
}

export function normalizeThemeMetadata(meta: any): any {
    if (!meta || typeof meta !== 'object') return meta;
    delete meta.componentNodes;
    delete meta.templateNodes;
    delete meta.schemaNodes;
    return meta;
}

export function buildThemePriorityOrderSql(siteIdExpr: 's.id' | '?' = 's.id'): string {
    return `CASE
        WHEN t.id = s.theme_id THEN 0
        WHEN t.slug = s.theme_id AND t.site_id = ${siteIdExpr} THEN 1
        WHEN t.slug = s.theme_id THEN 2
        WHEN t.site_id = ${siteIdExpr} THEN 3
        ELSE 4
    END ASC, t.updated_at DESC`;
}

export async function findPublishedTheme(db: D1Database, siteId: string): Promise<Theme | null> {
    const row = await db.prepare(`
        SELECT t.*,
               CASE WHEN s.theme_id IS NOT NULL AND (t.id = s.theme_id OR t.slug = s.theme_id) THEN 1 ELSE 0 END as is_active
        FROM themes t
        LEFT JOIN sites s ON s.id = ?
        WHERE t.deleted_at IS NULL
        ORDER BY ${buildThemePriorityOrderSql('?')}
        LIMIT 1
    `).bind(siteId, siteId, siteId).first<Theme & { is_active?: number }>();

    if (!row) return null;
    return {
        ...row,
        metadata: normalizeThemeMetadata(parseJson(row.metadata, {}))
    };
}

export function normalizeThemeComponentItem(rawComp: any, siteId: string): any {
    let current: any = rawComp;
    const chain: any[] = [];
    while (current && typeof current === 'object' && chain.length < 5) {
        chain.push(current);
        if (current.metadata) current = parseJson(current.metadata, null);
        else break;
    }

    const merged = Object.assign({}, ...chain);
    const slug = merged.slug || merged.type || merged.name || merged.id || `comp_${Math.random().toString(36).slice(2, 8)}`;
    const name = merged.title || merged.name || slug;
    const summary = merged.description || merged.summary || '';
    const category = merged.category || 'General';
    const icon = merged.icon || 'widgets';
    const slots = Array.isArray(merged.slots) && merged.slots.length > 0 ? merged.slots : [];
    const templateHtml = merged.template_html || merged.templateHtml || merged.template || '';
    const templatePath = merged.template_path || '';
    const allowCustomJs = merged.allow_custom_js === true;
    const defaultProps = typeof merged.default_props === 'object' && merged.default_props ? { ...merged.default_props } : {};
    if (!allowCustomJs) {
        delete defaultProps.custom_js;
    }
    const schemaFields = (merged.schema && Array.isArray(merged.schema.fields)) ? merged.schema.fields : (Array.isArray(merged.fields) ? merged.fields : []);
    const uiSchemaList = Array.isArray(merged.ui_schema) ? merged.ui_schema : [];

    const RESERVED_PROPS_BLACKLIST = new Set([
        'powered_by',
        'powered_by_html',
        'powered_by_bar',
        'whitelabel',
        'whitelabel_html',
        'custom_js',
        'content',
        'content_html',
        'content_raw',
        'translations',
        'translations_json',
        'i18n',
        '_i18n',
        'site',
        'page'
    ]);

    const fieldMap = new Map<string, any>();
    for (const f of [...schemaFields, ...uiSchemaList]) {
        const k = f.key || f.name || f.id;
        // Permit explicit markdown fields named 'content' for standalone page prose blocks while keeping article globals guarded.
        const isExplicitMarkdownContent = k === 'content' && (f.type === 'markdown' || f.widget === 'markdown');
        if (!k || (RESERVED_PROPS_BLACKLIST.has(k) && !isExplicitMarkdownContent)) continue;
        const prev = fieldMap.get(k) || {};
        const widget = f.widget || prev.widget || (f.type === 'boolean' || prev.type === 'boolean' ? 'switch' : (f.type || prev.type || 'text'));
        const fieldType = String(f.type || prev.type || (widget === 'switch' ? 'boolean' : 'text')).toLowerCase();
        const isStructuralControlField =
            widget === 'switch'
            || widget === 'checkbox'
            || widget === 'select'
            || widget === 'number'
            || widget === 'range'
            || fieldType === 'boolean'
            || fieldType === 'select'
            || fieldType === 'number'
            || fieldType === 'integer';
        const inheritedDefaultProp = isStructuralControlField ? defaultProps[k] : undefined;
        const def = f.default !== undefined
            ? f.default
            : (prev.default !== undefined ? prev.default : (inheritedDefaultProp !== undefined ? inheritedDefaultProp : (widget === 'switch' ? false : '')));
        const rawGroup = typeof f.group === 'string' ? f.group.trim() : (typeof prev.group === 'string' ? prev.group.trim() : '');
        const resolvedGroup = rawGroup && rawGroup !== 'General' ? rawGroup : undefined;
        const fieldEntry: Record<string, any> = {
            ...prev,
            ...f,
            key: k,
            label: f.label || prev.label || f.title || prev.title || f.name || prev.name || k,
            type: f.type || prev.type || (widget === 'switch' ? 'boolean' : 'text'),
            widget,
            default: def,
            placeholder: f.placeholder || prev.placeholder || ((typeof def === 'string' || typeof def === 'number') ? String(def) : ''),
            options: f.options || prev.options,
            required: f.required ?? prev.required ?? false
        };
        if (resolvedGroup) {
            fieldEntry.group = resolvedGroup;
        } else {
            delete fieldEntry.group;
        }
        fieldMap.set(k, fieldEntry);
    }
    const mergedFields = Array.from(fieldMap.values());
    const dataSlots = normalizeThemeComponentDataSlots(merged.data_slots);

    return {
        id: rawComp.id || `comp_${slug}`,
        site_id: siteId,
        slug,
        type: slug,
        componentType: slug,
        title: name,
        name,
        summary,
        description: summary,
        category,
        icon,
        template_html: templateHtml,
        template_path: templatePath,
        default_props: defaultProps,
        ...(dataSlots && dataSlots.length > 0 ? { data_slots: dataSlots } : {}),
        ui_schema: mergedFields,
        fields: mergedFields,
        schema: { fields: mergedFields },
        slots,
        allow_custom_js: allowCustomJs,
        metadata: {
            ...(chain[chain.length - 1] || {}),
            slug, type: slug, name, title: name, description: summary, category, icon,
            allow_custom_js: allowCustomJs,
            ...(dataSlots && dataSlots.length > 0 ? { data_slots: dataSlots } : {}),
            template_html: templateHtml, template_path: templatePath, default_props: defaultProps,
            ui_schema: mergedFields, fields: mergedFields, schema: { fields: mergedFields }
        },
        status: 'published'
    };
}

export function extractThemeComponentsFromTheme(theme: Theme | null, siteId: string): any[] {
    if (!theme || !theme.metadata) return [];
    const comps: any[] = theme.metadata.components || [];
    const seen = new Set<string>();
    const result: any[] = [];
    for (const c of comps) {
        const normalized = normalizeThemeComponentItem(c, siteId);
        if (normalized && normalized.slug && !seen.has(normalized.slug)) {
            seen.add(normalized.slug);
            result.push(normalized);
        }
    }
    return result;
}

export function extractThemeTemplatesFromTheme(theme: Theme | null, siteId: string): any[] {
    if (!theme || !theme.metadata) return [];
    const tpls: any[] = theme.metadata.templates || [];
    return tpls.map((t: any) => {
        const tMeta = parseJson<Record<string, any>>(t.metadata, {});
        const slug = t.slug || t.key || tMeta.slug || tMeta.key || '';
        const name = t.name || t.title || tMeta.name || tMeta.title || slug;
        const summary = t.summary || t.description || tMeta.summary || tMeta.description || '';
        const layout = t.layout || tMeta.layout || 'default';
        const rawBlocks = t.blocks || tMeta.blocks || (t.content && t.content.blocks) || (tMeta.content && tMeta.content.blocks) || [];
        const blocks = Array.isArray(rawBlocks) ? rawBlocks : [];

        return {
            id: t.id || tMeta.id || slug || `tpl_${slug}`,
            site_id: siteId,
            slug,
            type: 'template',
            title: name,
            name,
            summary,
            layout,
            blocks,
            content_raw: JSON.stringify(blocks),
            metadata: {
                ...tMeta,
                ...t,
                slug,
                layout,
                blocks
            },
            status: 'published'
        };
    });
}

export async function findPublishedThemeBundle(db: D1Database, siteId: string): Promise<{
    themeNode: any | null;
    templates: any[];
    components: any[];
}> {
    const now = Date.now();
    const epoch = getQueryCacheEpoch();
    const cacheKey = `${getThemeDbPrefix(db)}:${siteId}`;
    const cached = themeBundleMemoryCache.get(cacheKey);
    if (cached && cached.epoch === epoch && cached.expiresAt > now) {
        return cached.value;
    }

    const theme = await findPublishedTheme(db, siteId);
    const bundle = !theme
        ? { themeNode: null, templates: [], components: [] }
        : {
            themeNode: {
                id: theme.id,
                site_id: theme.site_id,
                slug: theme.slug,
                version: theme.version,
                updated_at: (theme as any).updated_at,
                current_version_id: theme.current_version_id,
                type: 'theme',
                title: theme.name,
                name: theme.name,
                summary: theme.description,
                metadata: theme.metadata,
                status: theme.status
            },
            templates: extractThemeTemplatesFromTheme(theme, siteId),
            components: extractThemeComponentsFromTheme(theme, siteId)
        };

    if (themeBundleMemoryCache.size >= MAX_THEME_BUNDLE_CACHE) {
        for (const [k, v] of themeBundleMemoryCache.entries()) {
            if (v.expiresAt <= now || v.epoch !== epoch) themeBundleMemoryCache.delete(k);
        }
        while (themeBundleMemoryCache.size >= MAX_THEME_BUNDLE_CACHE) {
            const firstKey = themeBundleMemoryCache.keys().next().value;
            if (!firstKey) break;
            themeBundleMemoryCache.delete(firstKey);
        }
    }
    themeBundleMemoryCache.set(cacheKey, { epoch, expiresAt: now + THEME_BUNDLE_TTL_MS, value: bundle });
    return bundle;
}
