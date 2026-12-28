import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { type Theme, normalizeThemeComponentDataSlots } from '../../types';
import { parseJson } from '../utils';
import { buildInsertEntityVersionStatement, findEntityVersions, findEntityVersionByIdOrNumber } from './versions.dal';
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

function unwrapComponentItem(c: any): any {
    if (!c || typeof c !== 'object') return c;
    const { metadata: nestedMeta, ...rest } = c;
    if (nestedMeta && typeof nestedMeta === 'object' && !Array.isArray(nestedMeta)) {
        const merged = { ...rest, ...nestedMeta };
        delete merged.metadata;
        return merged;
    }
    return rest;
}

export function sanitizeThemeMetadataJson(raw: unknown): string {
    const obj = typeof raw === 'string'
        ? parseJson<Record<string, any>>(raw, {})
        : (raw && typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {});
    if (!obj || typeof obj !== 'object') return '{}';

    if (Array.isArray(obj.componentNodes) && !Array.isArray(obj.components)) {
        obj.components = obj.componentNodes.map(unwrapComponentItem);
    } else if (Array.isArray(obj.components)) {
        obj.components = obj.components.map(unwrapComponentItem);
    }
    if (!Array.isArray(obj.templates) && Array.isArray(obj.templateNodes)) {
        obj.templates = obj.templateNodes;
    }
    if (!Array.isArray(obj.schemas) && Array.isArray(obj.schemaNodes)) {
        obj.schemas = obj.schemaNodes;
    }

    delete obj.componentNodes;
    delete obj.templateNodes;
    delete obj.schemaNodes;
    return JSON.stringify(obj);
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
    `).bind(siteId, siteId, siteId).first<any>();

    if (!row) return null;
    return {
        ...row,
        metadata: normalizeThemeMetadata(parseJson(row.metadata, {}))
    };
}

export async function findLatestThemeBySite(db: D1Database, siteId: string): Promise<{ id: string; site_id?: string; metadata?: any } | null> {
    try {
        const row = await db.prepare(
            `SELECT id, site_id, metadata FROM themes WHERE deleted_at IS NULL ORDER BY CASE WHEN site_id = ? THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`
        ).bind(siteId).first<{ id: string; site_id?: string; metadata?: string }>();
        return row || null;
    } catch {
        return null;
    }
}

export async function findPublishedThemeNode(db: D1Database, siteId: string): Promise<any | null> {
    const theme = await findPublishedTheme(db, siteId);
    if (!theme) return null;
    return {
        id: theme.id,
        site_id: theme.site_id,
        slug: theme.slug,
        type: 'theme',
        title: theme.name,
        name: theme.name,
        summary: theme.description,
        metadata: theme.metadata || {},
        status: theme.status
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

function resolveThemeLocaleEditorDict(
    themeLocales: Record<string, any> | undefined,
    adminLocale: string
): Record<string, any> | null {
    if (!themeLocales || typeof themeLocales !== 'object') return null;
    const requested = String(adminLocale || '').trim();
    if (!requested) return null;
    const direct = themeLocales[requested];
    if (direct && typeof direct.editor === 'object') return direct.editor;
    const lowerReq = requested.toLowerCase();
    const baseReq = lowerReq.split('-')[0];
    for (const [k, v] of Object.entries(themeLocales)) {
        const lowerKey = k.toLowerCase();
        if ((lowerKey === lowerReq || lowerKey.split('-')[0] === baseReq) && v && typeof v.editor === 'object') {
            return v.editor;
        }
    }
    return null;
}

function resolveLocalizedFieldSpec(
    overrideSpec: unknown
): { label?: string; placeholder?: string } | null {
    if (typeof overrideSpec === 'string' && overrideSpec.trim()) {
        return { label: overrideSpec.trim() };
    }
    if (overrideSpec && typeof overrideSpec === 'object' && !Array.isArray(overrideSpec)) {
        const obj = overrideSpec as Record<string, any>;
        return {
            ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
            ...(typeof obj.placeholder === 'string' ? { placeholder: obj.placeholder } : {})
        };
    }
    return null;
}

/** Applies optional theme `locales[lang].editor` labels/descriptions/options onto normalized components for PageEditor display. */
export function localizeThemeComponentsForAdmin(
    components: any[],
    themeLocales: Record<string, any> | undefined,
    adminLocale: string
): any[] {
    if (!Array.isArray(components) || components.length === 0) return [];
    const editorDict = resolveThemeLocaleEditorDict(themeLocales, adminLocale);
    if (!editorDict) return components;

    const categoriesMap = (editorDict.categories && typeof editorDict.categories === 'object') ? editorDict.categories : {};
    const commonFields = (editorDict.common_fields && typeof editorDict.common_fields === 'object') ? editorDict.common_fields : {};
    const commonOptions = (editorDict.common_options && typeof editorDict.common_options === 'object') ? editorDict.common_options : {};
    const commonItems = (editorDict.common_items && typeof editorDict.common_items === 'object') ? editorDict.common_items : {};
    const compMap = (editorDict.components && typeof editorDict.components === 'object') ? editorDict.components : {};

    return components.map((comp: any) => {
        if (!comp || typeof comp !== 'object') return comp;
        const cMeta = parseJson<Record<string, any>>(comp.metadata, {});
        const slug = String(comp.slug || comp.componentType || cMeta.slug || cMeta.type || '').trim();
        const compDict = (slug && compMap[slug] && typeof compMap[slug] === 'object') ? compMap[slug] : null;

        const nextTitle = String(compDict?.name || compDict?.title || comp.title || comp.name || slug);
        const nextSummary = String(compDict?.description || compDict?.summary || comp.summary || comp.description || '');
        const rawCat = String(comp.category || cMeta.category || '').trim();
        const nextCat = (rawCat && typeof categoriesMap[rawCat] === 'string' && categoriesMap[rawCat].trim()) ? categoriesMap[rawCat].trim() : rawCat;

        const srcFields: any[] = Array.isArray(comp.ui_schema) && comp.ui_schema.length > 0
            ? comp.ui_schema
            : (Array.isArray(cMeta.ui_schema) ? cMeta.ui_schema : (Array.isArray(comp.fields) ? comp.fields : []));

        const nextFields = srcFields.map((f: any) => {
            if (!f || typeof f !== 'object') return f;
            const fk = String(f.key || f.name || f.id || '').trim();
            if (!fk) return f;
            const fSpec = resolveLocalizedFieldSpec(compDict?.fields?.[fk] ?? commonFields[fk]);
            let nextPlaceholder = f.placeholder;
            if (fSpec?.placeholder !== undefined) {
                nextPlaceholder = fSpec.placeholder;
            } else if (fSpec?.label && typeof f.placeholder === 'string' && f.placeholder && f.default !== undefined && (typeof f.default === 'string' || typeof f.default === 'number')) {
                const rawDefStr = String(f.default);
                if (f.placeholder === rawDefStr && !rawDefStr.startsWith('@api:') && !rawDefStr.startsWith('/')) {
                    nextPlaceholder = '';
                }
            }

            const optMap = {
                ...(commonOptions[fk] && typeof commonOptions[fk] === 'object' ? commonOptions[fk] : {}),
                ...(compDict?.options?.[fk] && typeof compDict.options[fk] === 'object' ? compDict.options[fk] : {})
            };
            const nextOptions = Array.isArray(f.options)
                ? f.options.map((opt: any) => {
                    if (opt && typeof opt === 'object') {
                        const ov = String(opt.value ?? '');
                        const ovLabel = optMap[ov] ?? compDict?.options?.['*']?.[ov] ?? commonOptions['*']?.[ov];
                        return typeof ovLabel === 'string' && ovLabel.trim() ? { ...opt, label: ovLabel.trim() } : opt;
                    }
                    const ovStr = String(opt ?? '');
                    const ovLabel = optMap[ovStr];
                    return (typeof ovLabel === 'string' && ovLabel.trim()) ? { value: ovStr, label: ovLabel.trim() } : opt;
                })
                : f.options;

            const srcItems = Array.isArray(f.item_schema) ? f.item_schema : (Array.isArray(f.item_fields) ? f.item_fields : null);
            const itemOvMap = {
                ...(commonItems && typeof commonItems === 'object' ? commonItems : {}),
                ...(compDict?.items?.[fk] && typeof compDict.items[fk] === 'object' ? compDict.items[fk] : {})
            };
            const nextItemSchema = srcItems
                ? srcItems.map((sf: any) => {
                    if (!sf || typeof sf !== 'object') return sf;
                    const sk = String(sf.key || sf.name || '').trim();
                    const sSpec = sk ? resolveLocalizedFieldSpec(itemOvMap[sk]) : null;
                    if (!sSpec) return sf;
                    return {
                        ...sf,
                        ...(sSpec.label ? { label: sSpec.label } : {}),
                        ...(sSpec.placeholder !== undefined ? { placeholder: sSpec.placeholder } : {})
                    };
                })
                : undefined;

            return {
                ...f,
                ...(fSpec?.label ? { label: fSpec.label } : {}),
                ...(nextPlaceholder !== undefined ? { placeholder: nextPlaceholder } : {}),
                ...(nextOptions !== undefined ? { options: nextOptions } : {}),
                ...(nextItemSchema !== undefined ? { item_schema: nextItemSchema } : {})
            };
        });

        const srcDataSlots = Array.isArray(comp.data_slots) ? comp.data_slots : (Array.isArray(cMeta.data_slots) ? cMeta.data_slots : undefined);
        const nextDataSlots = srcDataSlots
            ? srcDataSlots.map((ds: any) => {
                if (!ds || typeof ds !== 'object' || !ds.key) return ds;
                const dsOv = compDict?.slots?.[ds.key] ?? commonFields[ds.key];
                const dsSpec = resolveLocalizedFieldSpec(dsOv);
                return dsSpec?.label ? { ...ds, label: dsSpec.label } : ds;
            })
            : undefined;

        return {
            ...comp,
            title: nextTitle,
            name: nextTitle,
            summary: nextSummary,
            description: nextSummary,
            category: nextCat,
            ui_schema: nextFields,
            fields: nextFields,
            schema: { fields: nextFields },
            ...(nextDataSlots ? { data_slots: nextDataSlots } : {}),
            metadata: {
                ...cMeta,
                title: nextTitle,
                name: nextTitle,
                summary: nextSummary,
                description: nextSummary,
                category: nextCat,
                ui_schema: nextFields,
                fields: nextFields,
                schema: { fields: nextFields },
                ...(nextDataSlots ? { data_slots: nextDataSlots } : {})
            }
        };
    });
}

export interface LocalizedThemeMdComponent {
    key: string;
    name: string;
    description: string;
    template: string;
}

/** Applies optional theme `locales[lang].editor.templates` titles/descriptions onto normalized template blueprints for Admin display. */
export function localizeThemeTemplatesForAdmin(
    templates: any[],
    themeLocales: Record<string, any> | undefined,
    adminLocale: string
): any[] {
    if (!Array.isArray(templates) || templates.length === 0) return [];
    const editorDict = resolveThemeLocaleEditorDict(themeLocales, adminLocale);
    const tplMap = (editorDict?.templates && typeof editorDict.templates === 'object') ? editorDict.templates : null;
    if (!tplMap) return templates;

    return templates.map((tpl: any) => {
        if (!tpl || typeof tpl !== 'object') return tpl;
        const tMeta = parseJson<Record<string, any>>(tpl.metadata, {});
        const slug = String(tpl.slug || tpl.key || tMeta.slug || tMeta.key || '').trim();
        const dictEntry = (slug && tplMap[slug] && typeof tplMap[slug] === 'object') ? tplMap[slug] : null;
        if (!dictEntry) return tpl;
        const nextTitle = String(dictEntry.name || dictEntry.title || tpl.title || tpl.name || slug);
        const nextSummary = String(dictEntry.description || dictEntry.summary || tpl.summary || tpl.description || '');
        return {
            ...tpl,
            title: nextTitle,
            name: nextTitle,
            summary: nextSummary,
            description: nextSummary,
            metadata: {
                ...tMeta,
                title: nextTitle,
                name: nextTitle,
                summary: nextSummary,
                description: nextSummary
            }
        };
    });
}

/** Applies optional theme `locales[lang].editor.md_components` titles/descriptions onto registered Markdown containers. */
export function localizeThemeMdComponentsForAdmin(
    mdComponents: Record<string, string> | undefined,
    themeLocales: Record<string, any> | undefined,
    adminLocale: string
): LocalizedThemeMdComponent[] {
    if (!mdComponents || typeof mdComponents !== 'object') return [];
    const editorDict = resolveThemeLocaleEditorDict(themeLocales, adminLocale);
    const mdMap = (editorDict?.md_components && typeof editorDict.md_components === 'object') ? editorDict.md_components : {};

    return Object.entries(mdComponents).map(([key, tpl]) => {
        const entry = mdMap[key];
        let name = '';
        let description = '';
        if (typeof entry === 'string') {
            description = entry.trim();
        } else if (entry && typeof entry === 'object') {
            name = String(entry.name || entry.title || '').trim();
            description = String(entry.description || entry.summary || '').trim();
        }
        return {
            key,
            name,
            description,
            template: String(tpl || '')
        };
    });
}

export function buildLocalizedMdComponentContractItems(
    mdComponents: Record<string, string> | undefined,
    themeLocales: Record<string, any> | undefined,
    adminLocale: string
): Array<string | { slug: string; label?: string; description?: string }> {
    return localizeThemeMdComponentsForAdmin(mdComponents, themeLocales, adminLocale).map((item) => {
        if (!item.name && !item.description) return item.key;
        return {
            slug: item.key,
            ...(item.name && item.name !== item.key ? { label: item.name } : {}),
            ...(item.description ? { description: item.description } : {})
        };
    });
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

export async function findPublishedComponents(db: D1Database, siteId: string): Promise<any[]> {
    return extractThemeComponentsFromTheme(await findPublishedTheme(db, siteId), siteId);
}

export async function findPublishedTemplates(db: D1Database, siteId: string): Promise<any[]> {
    return extractThemeTemplatesFromTheme(await findPublishedTheme(db, siteId), siteId);
}

export function buildUpdateThemeMetadataStatement(
    db: D1Database,
    themeId: string,
    metadataJson: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE themes 
        SET metadata = ?, updated_at = CURRENT_TIMESTAMP 
        WHERE id = ?
    `).bind(sanitizeThemeMetadataJson(metadataJson), themeId);
}

export function buildActivateThemeStatements(
    db: D1Database,
    siteId: string,
    themeId: string
): D1PreparedStatement[] {
    return [
        db.prepare(`UPDATE sites SET theme_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(themeId, siteId)
    ];
}

export function buildActivateThemeBySlugStatements(
    db: D1Database,
    siteId: string,
    _themeSlug: string,
    themeNodeId: string
): D1PreparedStatement[] {
    return [
        db.prepare(`UPDATE sites SET theme_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(themeNodeId, siteId)
    ];
}

export function buildUpsertThemeStatement(
    db: D1Database,
    theme: {
        id: string;
        siteId: string;
        slug: string;
        name: string;
        author?: string;
        version?: string;
        description?: string;
        previewImage?: string;
        metadataJson: string;
        currentVersionId: string;
    }
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO themes (
            id, site_id, slug, name, author, version, description, preview_image, status, metadata, current_version_id
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?
        )
        ON CONFLICT(site_id, slug) DO UPDATE SET
            name = excluded.name,
            author = excluded.author,
            version = excluded.version,
            description = excluded.description,
            preview_image = excluded.preview_image,
            metadata = excluded.metadata,
            current_version_id = excluded.current_version_id,
            updated_at = CURRENT_TIMESTAMP
    `).bind(
        theme.id,
        theme.siteId || 'site_default',
        theme.slug,
        theme.name,
        theme.author || 'Admin',
        theme.version || '1.0.0',
        theme.description || '',
        theme.previewImage || '',
        sanitizeThemeMetadataJson(theme.metadataJson),
        theme.currentVersionId
    );
}

export function buildCreateThemeStatement(
    db: D1Database,
    theme: {
        id: string;
        siteId: string;
        slug: string;
        name: string;
        author?: string;
        version?: string;
        description?: string;
        previewImage?: string;
        metadataJson: string;
        currentVersionId: string;
    }
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO themes (
            id, site_id, slug, name, author, version, description, preview_image, status, metadata, current_version_id
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?
        )
    `).bind(
        theme.id,
        theme.siteId || 'site_default',
        theme.slug,
        theme.name,
        theme.author || 'Admin',
        theme.version || '1.0.0',
        theme.description || '',
        theme.previewImage || '',
        sanitizeThemeMetadataJson(theme.metadataJson),
        theme.currentVersionId
    );
}

export function buildUpdateThemeInfoStatement(
    db: D1Database,
    params: {
        id: string;
        siteId?: string;
        name?: string;
        slug?: string;
        author?: string;
        description?: string;
        metadataJson?: string;
    }
): D1PreparedStatement {
    const metaVal = params.metadataJson !== undefined ? sanitizeThemeMetadataJson(params.metadataJson) : null;
    if (params.siteId) {
        return db.prepare(`
            UPDATE themes
            SET name = COALESCE(?, name),
                slug = COALESCE(?, slug),
                author = COALESCE(?, author),
                description = COALESCE(?, description),
                metadata = COALESCE(?, metadata),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND site_id = ?
        `).bind(
            params.name ?? null,
            params.slug ?? null,
            params.author ?? null,
            params.description ?? null,
            metaVal,
            params.id,
            params.siteId
        );
    }
    return db.prepare(`
        UPDATE themes
        SET name = COALESCE(?, name),
            slug = COALESCE(?, slug),
            author = COALESCE(?, author),
            description = COALESCE(?, description),
            metadata = COALESCE(?, metadata),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(
        params.name ?? null,
        params.slug ?? null,
        params.author ?? null,
        params.description ?? null,
        metaVal,
        params.id
    );
}

export function buildUpdateThemeMetadataOnlyStatement(
    db: D1Database,
    themeId: string,
    metadataJson: string
): D1PreparedStatement {
    return buildUpdateThemeMetadataStatement(db, themeId, metadataJson);
}

export function buildInsertThemeVersionStatement(
    db: D1Database,
    version: {
        id: string;
        siteId?: string;
        themeId: string;
        versionNumber?: number;
        versionTag?: string;
        metadataSnapshot: string;
        commitMessage?: string;
        authorId?: string | null;
    }
): D1PreparedStatement {
    return buildInsertEntityVersionStatement(db, {
        id: version.id,
        siteId: version.siteId || 'site_default',
        entityType: 'theme',
        entityId: version.themeId,
        versionNumber: version.versionNumber || 1,
        versionTag: version.versionTag || '1.0.0',
        metadataSnapshot: sanitizeThemeMetadataJson(version.metadataSnapshot),
        commitMessage: version.commitMessage || 'Theme import snapshot',
        authorId: version.authorId || null,
        ignoreConflict: true
    });
}

export async function findThemeById(
    db: D1Database,
    themeId: string,
    siteId?: string
): Promise<(Theme & { is_active?: number }) | null> {
    const query = siteId
        ? `SELECT t.*,
                  CASE WHEN s.theme_id IS NOT NULL AND (t.id = s.theme_id OR t.slug = s.theme_id) THEN 1 ELSE 0 END as is_active
           FROM themes t
           LEFT JOIN sites s ON s.id = ?
           WHERE t.id = ? LIMIT 1`
        : `SELECT * FROM themes WHERE id = ? LIMIT 1`;
    const params = siteId ? [siteId, themeId] : [themeId];
    const row = await db.prepare(query).bind(...params).first<any>();
    if (!row) return null;
    return {
        ...row,
        metadata: normalizeThemeMetadata(parseJson(row.metadata, {}))
    };
}

export async function findThemesBySite(
    db: D1Database,
    siteId: string,
    includeDeleted = false
): Promise<Array<Theme & { is_active?: number }>> {
    const query = includeDeleted
        ? `SELECT t.*,
                  CASE WHEN s.theme_id IS NOT NULL AND (t.id = s.theme_id OR t.slug = s.theme_id) THEN 1 ELSE 0 END as is_active
           FROM themes t
           LEFT JOIN sites s ON s.id = ?
           ORDER BY is_active DESC, t.updated_at DESC`
        : `SELECT t.*,
                  CASE WHEN s.theme_id IS NOT NULL AND (t.id = s.theme_id OR t.slug = s.theme_id) THEN 1 ELSE 0 END as is_active
           FROM themes t
           LEFT JOIN sites s ON s.id = ?
           WHERE t.deleted_at IS NULL
           ORDER BY is_active DESC, t.updated_at DESC`;
    const { results } = await db.prepare(query).bind(siteId).all<any>();
    return (results || []).map((row: any) => ({
        ...row,
        metadata: normalizeThemeMetadata(parseJson(row.metadata, {}))
    }));
}

export async function findThemeVersions(
    db: D1Database,
    themeId: string
): Promise<any[]> {
    return await findEntityVersions(db, 'theme', themeId);
}

export async function countActiveThemesBySite(
    db: D1Database,
    _siteId?: string
): Promise<number> {
    const row = await db.prepare(
        `SELECT COUNT(*) as count FROM themes WHERE deleted_at IS NULL`
    ).first<{ count: number }>();
    return row?.count || 0;
}

export async function isThemeActiveOnAnySite(
    db: D1Database,
    themeId: string,
    themeSlug?: string
): Promise<boolean> {
    const row = await db.prepare(
        `SELECT id FROM sites WHERE (theme_id = ? OR theme_id = ?) LIMIT 1`
    ).bind(themeId, themeSlug || themeId).first<{ id: string }>();
    return Boolean(row);
}

export async function findSiteIdsUsingTheme(
    db: D1Database,
    themeId: string,
    themeSlug?: string
): Promise<string[]> {
    const { results } = await db.prepare(
        `SELECT id FROM sites WHERE status = 'active' AND (theme_id = ? OR theme_id = ?)`
    ).bind(themeId, themeSlug || themeId).all<{ id: string }>();
    return (results || []).map(r => r.id);
}

export function buildSoftDeleteThemeStatement(
    db: D1Database,
    themeId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`UPDATE themes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(themeId, siteId)
        : db.prepare(`UPDATE themes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(themeId);
}

export function buildRestoreThemeStatement(
    db: D1Database,
    themeId: string,
    siteId?: string
): D1PreparedStatement {
    const b: any[] = siteId ? [themeId, siteId] : [themeId];
    return db.prepare(`UPDATE themes SET deleted_at = NULL WHERE id = ?${siteId ? ' AND site_id = ?' : ''}`).bind(...b);
}

export function buildPurgeThemeStatements(
    db: D1Database,
    themeId: string,
    siteId?: string
): D1PreparedStatement[] {
    const s = siteId ? ' AND site_id = ?' : '';
    const b: any[] = siteId ? [themeId, siteId] : [themeId];
    return [
        db.prepare(`DELETE FROM entity_versions WHERE entity_type = 'theme' AND entity_id = ?${s}`).bind(...b),
        db.prepare(`DELETE FROM themes WHERE id = ?${s}`).bind(...b)
    ];
}

export function buildRollbackThemeStatement(
    db: D1Database,
    themeId: string,
    metadataSnapshot: string,
    versionTag: string,
    versionId: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE themes
        SET version = ?, metadata = ?, current_version_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(versionTag, sanitizeThemeMetadataJson(metadataSnapshot), versionId, themeId);
}

export async function findThemeVersionByIdOrNumber(
    db: D1Database,
    themeId: string,
    versionId?: string,
    versionNumber?: number
): Promise<any> {
    return await findEntityVersionByIdOrNumber(db, 'theme', themeId, versionId, versionNumber);
}

export async function findThemeRawById(
    db: D1Database,
    themeId: string,
    siteId?: string
): Promise<{ id: string; slug: string; site_id: string | null; deleted_at: string | null } | null> {
    const b: any[] = siteId ? [themeId, siteId] : [themeId];
    return await db.prepare(
        `SELECT id, slug, site_id, deleted_at FROM themes WHERE id = ?${siteId ? ' AND site_id = ?' : ''} LIMIT 1`
    ).bind(...b).first<{ id: string; slug: string; site_id: string | null; deleted_at: string | null }>();
}

export async function checkThemeSlugExists(
    db: D1Database,
    _siteId: string,
    slug: string
): Promise<boolean> {
    const row = await db.prepare(`SELECT id FROM themes WHERE slug = ? AND deleted_at IS NULL LIMIT 1`).bind(slug).first<{ id: string }>();
    return Boolean(row);
}

