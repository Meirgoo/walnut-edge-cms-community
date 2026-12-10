import type { D1Database } from '@cloudflare/workers-types';
import type { ThemeComponentManifest } from '../types';
import { renderTemplate } from './template';
import { resolveWikiLinkTargetsMap } from '../core/dal';
import {
    parseApiProtocolQuery,
    extractPickedScalar,
    resolveApiProtocolList,
    type ApiResolveContext,
    type ParsedApiQuery
} from './api-protocol';
import { processThemeMarkdownComponents, escapeHtmlAttr, sanitizeUrlAttr } from './markdown-parser';
import { extractWikiSlugs } from './md-core';
import { scanThemeSecurityCode } from '../services/theme-repo';
import { isForbiddenProtoKey } from '../core/utils';
import { buildLocalizedRoutePath, normalizeLocaleCode, resolveLocaleFromPathSegment } from '../core/i18n';
import {
    buildTemplateScope,
    applyBlockFieldMap,
    type BuiltinRenderContext
} from './field-mapping';

// Precomputed once per page to avoid repeated Markdown parsing and N+1 DB queries inside block loops.
export interface PrecomputedArticleData {
    renderedArticleHtml: string;
    rawArticleMarkdown: string;
    translations: Array<{ locale: string; url: string; isCurrent: boolean }>;
    translationsJson: string;
    themeLocaleDict?: Record<string, any>;
    markdownThemeMeta?: Record<string, any>;
    requestLocale?: string;
    siteDefaultLocale?: string;
    publicAssetsDomain?: string;
    nodeId?: string;
    nodeSlug?: string;
    nodeTitle?: string;
    nodeType?: string;
    isArticleLike?: boolean;
    backlinks?: Array<{ id?: string; title: string; slug: string; url: string; type?: string; maturity?: string }>;
    prevArticle?: any;
    nextArticle?: any;
    relatedArticles?: any[];
    archiveContext?: {
        type: 'tag' | 'category' | 'paginated';
        term?: string;
        page: number;
        perPage: number;
    };
    apiCache?: Map<string, Promise<any[]>>;
}

export async function resolveWikiTargetsForMarkdown(
    db: D1Database,
    siteId: string,
    rawMarkdown: string,
    requestLocale?: string,
    siteDefaultLocale?: string
): Promise<Record<string, string> | undefined> {
    if (!rawMarkdown || !rawMarkdown.includes('[[')) return undefined;
    const rawMatches = extractWikiSlugs(rawMarkdown);
    if (rawMatches.length === 0) return undefined;
    const defaultLoc = siteDefaultLocale || 'zh-CN';
    const currentLoc = requestLocale || defaultLoc;
    return await resolveWikiLinkTargetsMap(db, siteId, rawMatches, currentLoc, defaultLoc).catch(() => undefined);
}

export function isPageContentPlaceholder(block: any): boolean {
    if (!block || typeof block !== 'object') return false;
    const comp = String(block.component || block.componentSlug || block.componentType || block.type || block.id || '').trim();
    return comp === '@slot:page_content' || comp === 'slot:page_content';
}

export const EXT_ISLAND_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

export function isExtIslandPlaceholder(block: any): boolean {
    if (!block || typeof block !== 'object') return false;
    const comp = String(block.component || block.componentSlug || block.componentType || block.type || '').trim();
    return comp === '@ext:island' || comp === 'ext:island';
}

// Force same-origin /ext/:slug/... paths so @ext:island cannot be turned into an open external fetch or XSS sink.
export function buildSafeExtIslandSrc(slug: string, rawPath: unknown, rawParams?: unknown): string | null {
    if (!EXT_ISLAND_SLUG_RE.test(slug)) return null;
    let p = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!p) p = '/widget';
    if (p.includes('://') || p.startsWith('//') || p.includes('..') || p.includes('\\') || p.includes('#') || /[<>"'\s\x00-\x1f]/.test(p)) {
        return null;
    }
    if (!p.startsWith('/')) p = '/' + p;
    const qIdx = p.indexOf('?');
    const pathOnly = qIdx >= 0 ? p.slice(0, qIdx) : p;
    const sp = new URLSearchParams(qIdx >= 0 ? p.slice(qIdx + 1) : '');
    if (typeof rawParams === 'string' && rawParams.trim()) {
        const trimmed = rawParams.trim();
        if (trimmed.startsWith('{')) {
            try {
                const obj = JSON.parse(trimmed);
                if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                    for (const [k, v] of Object.entries(obj)) {
                        if (v !== undefined && v !== null) sp.set(k, String(v));
                    }
                }
            } catch {
                return null;
            }
        } else {
            const extra = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
            extra.forEach((v, k) => sp.set(k, v));
        }
    } else if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
        for (const [k, v] of Object.entries(rawParams)) {
            if (v !== undefined && v !== null) sp.set(k, String(v));
        }
    }
    const qs = sp.toString();
    const fullSrc = `/ext/${slug}${pathOnly}${qs ? `?${qs}` : ''}`;
    if (!fullSrc.startsWith(`/ext/${slug}/`) || fullSrc.includes('//') || /[\s"'<>\\]/.test(fullSrc)) {
        return null;
    }
    return fullSrc;
}

// Prefix relative theme asset keys with /theme/{slug} while preserving absolute, data/blob, anchor, and template values.
const ASSET_KEY_RE = /(logo|image|img|src|avatar|cover|banner|favicon|poster)/i;
const NON_RELATIVE_RE = /^(\/|[a-z][a-z0-9+.-]*:|#|\{\{)/i;

export function resolveThemeAssetUrl(value: string, base: string): string {
    const v = value.trim();
    if (!v || !base || NON_RELATIVE_RE.test(v)) return value;
    return `${base.replace(/\/+$/, '')}/${v.replace(/^\.?\/+/, '')}`;
}

function resolveThemeAssetProps(props: Record<string, any>, base: string): void {
    for (const [key, val] of Object.entries(props)) {
        if (typeof val === 'string' && ASSET_KEY_RE.test(key)) {
            props[key] = resolveThemeAssetUrl(val, base);
        } else if (Array.isArray(val)) {
            for (const item of val) {
                if (item && typeof item === 'object') resolveThemeAssetProps(item, base);
            }
        }
    }
}

const RESERVED_INTERNAL_PREFIX_RE = /^\/(?:admin|api|shared|assets|content|theme|commercial|ext|cdn-cgi|\.well-known)(?:\/|$)/i;
const RESERVED_INTERNAL_EXACT = new Set([
    '/sitemap.xml', '/search-index.json',
    '/llm.txt', '/llms.txt', '/robots.txt', '/favicon.ico', '/app.css'
]);
const NAV_URL_KEY_RE = /^(?:.*_)?(?:url|href|link)$/i;

export function localizeInternalNavHref(rawUrl: string, currentLocale: string, siteDefaultLocale: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    const trimmed = rawUrl.trim();
    if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return rawUrl;

    const splitIdx = trimmed.search(/[?#]/);
    const pathname = splitIdx === -1 ? trimmed : trimmed.slice(0, splitIdx);
    const suffix = splitIdx === -1 ? '' : trimmed.slice(splitIdx);
    if (RESERVED_INTERNAL_PREFIX_RE.test(pathname) || RESERVED_INTERNAL_EXACT.has(pathname.toLowerCase())) {
        return rawUrl;
    }

    const parts = pathname.split('/').filter(Boolean);
    const firstSeg = (parts[0] || '').toLowerCase();
    const matchedPrefixLocale = resolveLocaleFromPathSegment(firstSeg);
    if (matchedPrefixLocale) {
        // Strip redundant default-locale prefixes (e.g. /en/about on an en-US primary site) while keeping explicit cross-locale links intact.
        if (
            normalizeLocaleCode(matchedPrefixLocale) === normalizeLocaleCode(currentLocale)
            && normalizeLocaleCode(currentLocale) === normalizeLocaleCode(siteDefaultLocale)
        ) {
            const strippedPath = parts.length > 1 ? `/${parts.slice(1).join('/')}` : '/';
            return `${buildLocalizedRoutePath(strippedPath, currentLocale, siteDefaultLocale)}${suffix}`;
        }
        return rawUrl;
    }

    return `${buildLocalizedRoutePath(pathname, currentLocale, siteDefaultLocale)}${suffix}`;
}

function localizeBlockNavProps(
    props: Record<string, any>,
    currentLocale: string,
    siteDefaultLocale: string,
    extraUrlKeys?: Set<string>
): void {
    for (const [key, val] of Object.entries(props)) {
        if (typeof val === 'string') {
            if (key === 'form_action' || key === 'action' || ASSET_KEY_RE.test(key)) continue;
            if (NAV_URL_KEY_RE.test(key) || extraUrlKeys?.has(key)) {
                props[key] = localizeInternalNavHref(val, currentLocale, siteDefaultLocale);
            }
        } else if (Array.isArray(val)) {
            for (const item of val) {
                if (item && typeof item === 'object' && !Array.isArray(item)) {
                    localizeBlockNavProps(item, currentLocale, siteDefaultLocale, extraUrlKeys);
                }
            }
        }
    }
}

export function findComponentInMap(compSlug: string, map: Map<string, ThemeComponentManifest>): ThemeComponentManifest | undefined {
    if (!compSlug) return undefined;

    const exact = map.get(compSlug);
    if (exact) return exact;

    const lower = compSlug.toLowerCase();
    const lowerMatch = map.get(lower);
    if (lowerMatch) return lowerMatch;

    const clean = lower.replace(/[-_]/g, '');
    const cleanMatch = map.get(clean);
    if (cleanMatch) return cleanMatch;

    const stripped = lower.replace(/^[a-z0-9]+[-_]/, '');
    if (stripped) {
        return map.get(stripped) || map.get(stripped.replace(/[-_]/g, ''));
    }

    return undefined;
}

function injectBlockIdToHtml(html: string, blockId: string): string {
    if (!html || !blockId) return html;
    if (html.includes('data-block-id=')) return html;

    const safeBlockId = escapeHtmlAttr(blockId);
    const trimmed = html.trim();
    const tagMatch = trimmed.match(/^((?:<!--[\s\S]*?-->\s*)*<[a-zA-Z0-9-]+)([\s>])/i);
    if (tagMatch) {
        return trimmed.replace(
            /^((?:<!--[\s\S]*?-->\s*)*<[a-zA-Z0-9-]+)([\s>])/i,
            `$1 data-block-id="${safeBlockId}"$2`
        );
    }
    return `<div data-block-id="${safeBlockId}">${trimmed}</div>`;
}

function collectApiDep(raw: string, deps?: Set<string>): void {
    if (!deps || !raw) return;
    const m = raw.trim().match(/^@api:(dataset|datasets|micro|micros|article|articles|feed|feeds|media|medias|backlink|backlinks|related|prev|next|prev_next|article_nav)(?:[:?&]([^\s]*))?/i);
    if (!m) return;
    const kind = m[1].toLowerCase();
    const rest = (m[2] || '').trim();
    if (kind.startsWith('backlink') || kind === 'related' || kind === 'prev' || kind === 'next' || kind === 'prev_next' || kind === 'article_nav') {
        deps.add('article:*');
        return;
    }
    if (kind.startsWith('feed')) {
        deps.add('feed:*');
        const params = new URLSearchParams(rest.includes('=') ? rest.replace(/^[?&]+/, '') : '');
        const rawTypes = (params.get('types') || '').trim();
        const extraDs = [params.get('dataset'), params.get('datasets')].filter(Boolean).join(',');
        const tokens = rawTypes
            ? rawTypes.split(',').map(s => s.trim()).filter(Boolean)
            : (extraDs ? [] : ['article', 'micro']);
        for (const t of tokens) {
            const lower = t.toLowerCase();
            if (lower === 'article' || lower === 'articles') deps.add('article:*');
            else if (lower === 'micro' || lower === 'micros') deps.add('micro:*');
            else if (lower.startsWith('dataset:')) {
                const dsSlug = t.slice('dataset:'.length).trim();
                deps.add(dsSlug ? `dataset:${dsSlug}` : 'dataset:*');
            } else if (lower === 'dataset' || lower === 'datasets') {
                deps.add('dataset:*');
            }
        }
        for (const ds of extraDs.split(',').map(s => s.trim()).filter(Boolean)) {
            deps.add(`dataset:${ds}`);
        }
        return;
    }
    if (kind.startsWith('dataset')) {
        const isQueryStringOnly = rest.startsWith('?') || (rest.includes('=') && !/^[a-z0-9_-]+\?/i.test(rest));
        if (isQueryStringOnly) {
            const params = new URLSearchParams(rest.replace(/^[?&]+/, ''));
            const schema = (params.get('collection') || params.get('collection_slug') || params.get('schema') || params.get('schema_slug') || '').trim();
            deps.add(schema ? `dataset:${schema}` : 'dataset:*');
        } else {
            const slugPart = rest.split(/[?&]/)[0].trim();
            deps.add(slugPart ? `dataset:${slugPart}` : 'dataset:*');
        }
    } else if (kind.startsWith('micro')) {
        deps.add('micro:*');
    } else if (kind.startsWith('media')) {
        deps.add('media:*');
    } else if (kind.startsWith('article')) {
        deps.add('article:*');
    }
}

export async function renderBlockItem(
    block: any,
    blockId: string,
    componentMap: Map<string, ThemeComponentManifest>,
    db: D1Database,
    siteId: string,
    cleanSlug: string,
    precomputed: PrecomputedArticleData,
    builtinContext: BuiltinRenderContext,
    collectedDeps?: Set<string>
): Promise<{ html: string; hasCustomJs: boolean }> {
    if (!block || typeof block !== 'object') return { html: '', hasCustomJs: false };
    const compSlug = block.component || block.componentSlug || block.componentType || block.type || '';
    if (!compSlug) return { html: '', hasCustomJs: false };

    const compMeta = findComponentInMap(compSlug, componentMap);
    const tplHtml = compMeta?.template_html || compMeta?.templateHtml || '';
    if (!compMeta || !tplHtml) {
        return { html: '', hasCustomJs: false };
    }

    const rawProps = (block.props && typeof block.props === 'object')
        ? block.props
        : (block.data && typeof block.data === 'object' ? block.data : {});

    // Apply structural defaults from ui_schema, and initialize omitted non-structural scalar props to ""
    // so top-level page/site aliases (e.g. title -> page.title) cannot shadow a component's own unset fields.
    const defaultProps: Record<string, any> = {};
    if (Array.isArray(compMeta.ui_schema)) {
        for (const field of compMeta.ui_schema) {
            if (!field || !field.key) continue;
            const isObjectDefault = typeof field.default === 'object' && field.default !== null;
            const isStructuralOption = field.type === 'boolean'
                || field.type === 'select'
                || field.type === 'number'
                || field.widget === 'switch'
                || field.widget === 'select'
                || field.key === 'form_action';
            if (isStructuralOption && field.default !== undefined && !isObjectDefault) {
                defaultProps[field.key] = field.default;
            } else if (!isObjectDefault && field.type !== 'json' && field.type !== 'array' && field.type !== 'object') {
                defaultProps[field.key] = '';
            }
        }
    }

    const mergedProps: Record<string, any> = { ...defaultProps };
    for (const [k, v] of Object.entries(rawProps)) {
        if (v !== undefined) {
            mergedProps[k] = v;
        }
    }

    let hasDatasetApiBinding = false;
    const rawBlockFieldMap = (block.field_map && typeof block.field_map === 'object' && !Array.isArray(block.field_map))
        ? block.field_map
        : (rawProps.field_map && typeof rawProps.field_map === 'object' && !Array.isArray(rawProps.field_map)
            ? rawProps.field_map
            : (mergedProps.field_map && typeof mergedProps.field_map === 'object' && !Array.isArray(mergedProps.field_map) ? mergedProps.field_map : undefined));

    const apiLocale = precomputed.requestLocale || builtinContext?.page?.locale;
    const apiDefaultLocale = precomputed.siteDefaultLocale || builtinContext?.site?.default_locale;

    const STATIC_COPY_KEYS = new Set([
        'title', 'subtitle', 'gallery_subtitle', 'feed_subtitle',
        'section_subtitle', 'heading', 'text', 'label', 'description', 'summary'
    ]);
    const apiContext: ApiResolveContext = {
        currentEntityId: precomputed.nodeId,
        currentEntitySlug: precomputed.nodeSlug || cleanSlug,
        currentEntityTitle: precomputed.nodeTitle || builtinContext?.page?.title,
        currentEntityType: precomputed.nodeType,
        precomputedBacklinks: precomputed.backlinks,
        precomputedPrevArticle: precomputed.prevArticle,
        precomputedNextArticle: precomputed.nextArticle,
        precomputedRelatedArticles: precomputed.relatedArticles,
        archiveContext: precomputed.archiveContext
    };
    const apiCache = precomputed.apiCache || (precomputed.apiCache = new Map<string, Promise<any[]>>());
    const resolveCachedApiList = (parsed: ParsedApiQuery): Promise<any[]> => {
        let cached = apiCache.get(parsed.cacheKey);
        if (!cached) {
            // Cache the in-flight Promise so concurrent blocks/props on one page share a single D1 lookup.
            cached = resolveApiProtocolList(parsed, db, siteId, apiLocale, precomputed.publicAssetsDomain, apiDefaultLocale, apiContext)
                .catch((e) => {
                    console.warn(`[DynamicRenderer] @api protocol resolve failed (${parsed.cacheKey}):`, e);
                    return [];
                });
            apiCache.set(parsed.cacheKey, cached);
        }
        return cached;
    };

    const SSR_API_URL_KEYS = new Set([
        'url', 'link', 'href', 'src', 'cover_image', 'cover_image_url', 'image', 'avatar_url',
        'thumbnail', 'logo_url', 'cta_link', 'action_url', 'primary_url', 'secondary_url',
        'site_url', 'repo_url', 'preview_image'
    ]);
    const SSR_API_RAW_HTML_KEYS = new Set(['content_html', 'rendered_html', 'excerpt_html']);
    const isBlockUrlKey = (keyName: string): boolean => Boolean(
        keyName && (
            SSR_API_URL_KEYS.has(keyName)
            || NAV_URL_KEY_RE.test(keyName)
            || ASSET_KEY_RE.test(keyName)
            || keyName === 'form_action'
            || keyName === 'action'
            || keyName === 'background_image'
            || keyName === 'bg_image'
        )
    );
    const sanitizeFormAction = (rawUrl: string): string => {
        const safe = rawUrl.trim() ? sanitizeUrlAttr(rawUrl) : '';
        if (!safe) return '';
        return (safe.startsWith('/') && !safe.startsWith('//')) ? safe : sanitizeUrlAttr(safe);
    };

    const sanitizeSsrApiValue = (val: any, keyName = '', allowRawHtml = true): any => {
        if (val === null || val === undefined) return val;
        if (typeof val === 'string') {
            if (allowRawHtml && SSR_API_RAW_HTML_KEYS.has(keyName)) return val;
            if (isBlockUrlKey(keyName)) return val.trim() ? sanitizeUrlAttr(val) : '';
            return escapeHtmlAttr(val);
        }
        if (Array.isArray(val)) {
            return val.map((item) => sanitizeSsrApiValue(item, '', allowRawHtml));
        }
        if (typeof val === 'object') {
            const safeObj: Record<string, any> = {};
            for (const [k, v] of Object.entries(val)) {
                if (!isForbiddenProtoKey(k)) {
                    // Never bypass HTML escaping for raw HTML keys nested inside metadata.* objects.
                    safeObj[k] = sanitizeSsrApiValue(v, k, allowRawHtml && k !== 'metadata');
                }
            }
            return safeObj;
        }
        return val;
    };

    const schemaFieldSources = [
        ...(Array.isArray(compMeta.ui_schema) ? compMeta.ui_schema : []),
        ...(Array.isArray((compMeta as any).fields) ? (compMeta as any).fields : []),
        ...(Array.isArray((compMeta as any).schema?.fields) ? (compMeta as any).schema.fields : [])
    ];
    const urlFieldKeys = new Set<string>();
    const markdownFieldKeys = new Set<string>();
    for (const f of schemaFieldSources) {
        if (!f || typeof f !== 'object') continue;
        const fKey = f.key || f.name || f.id;
        if (fKey && f.type === 'url') {
            urlFieldKeys.add(String(fKey));
        }
        if (fKey && (f.type === 'markdown' || f.widget === 'markdown')) {
            markdownFieldKeys.add(String(fKey));
        }
    }

    const apiResolvedTopKeys = new Set<string>();
    const resolvePropApiBindings = async (val: any, isTopLevel: boolean, topPropKey?: string): Promise<any> => {
        if (typeof val === 'string') {
            if (!val.trim().startsWith('@api:')) return val;
            const parsed = parseApiProtocolQuery(val, apiLocale, apiContext);
            if (!parsed) return val;
            if (!parsed.pick && (!isTopLevel || (topPropKey && STATIC_COPY_KEYS.has(topPropKey)))) {
                return val;
            }
            collectApiDep(val, collectedDeps);
            const list = await resolveCachedApiList(parsed);
            const allowRawHtml = parsed.kind !== 'dataset';
            if (topPropKey) apiResolvedTopKeys.add(topPropKey);
            if (parsed.pick) {
                const picked = extractPickedScalar(list, parsed.pick);
                if (topPropKey && markdownFieldKeys.has(topPropKey)) {
                    return typeof picked === 'string' ? picked : (picked ?? '');
                }
                return sanitizeSsrApiValue(picked, parsed.pick, allowRawHtml);
            }
            if (parsed.kind === 'dataset') {
                hasDatasetApiBinding = true;
            }
            return Array.isArray(list) ? list.map((item) => sanitizeSsrApiValue(item, '', allowRawHtml)) : [];
        }
        if (Array.isArray(val)) {
            return await Promise.all(val.map((item) => resolvePropApiBindings(item, false)));
        }
        if (val && typeof val === 'object') {
            const out: Record<string, any> = {};
            await Promise.all(
                Object.entries(val).map(async ([k, v]) => {
                    if (!isForbiddenProtoKey(k)) {
                        out[k] = await resolvePropApiBindings(v, false, k);
                    }
                })
            );
            return out;
        }
        return val;
    };

    let mirroredListResult: any[] | null = null;
    for (const [propKey, propVal] of Object.entries(mergedProps)) {
        const isScalarPickTop = typeof propVal === 'string' && propVal.trim().startsWith('@api:') && Boolean(parseApiProtocolQuery(propVal, apiLocale, apiContext)?.pick);
        const resolved = await resolvePropApiBindings(propVal, true, propKey);
        mergedProps[propKey] = resolved;
        if (!isScalarPickTop && Array.isArray(resolved) && typeof propVal === 'string' && propVal.trim().startsWith('@api:') && propKey !== 'items' && mirroredListResult === null) {
            mirroredListResult = resolved;
        }
    }
    if (mirroredListResult !== null && !Array.isArray(mergedProps.items)) {
        mergedProps.items = mirroredListResult;
        apiResolvedTopKeys.add('items');
    }

    if (hasDatasetApiBinding && Array.isArray(mergedProps.items) && rawBlockFieldMap) {
        mergedProps.items = applyBlockFieldMap(mergedProps.items, rawBlockFieldMap).map((item: any) => {
            if (!item || typeof item !== 'object') return item;
            const out = { ...item };
            for (const [k, v] of Object.entries(out)) {
                if (typeof v === 'string' && isBlockUrlKey(k)) {
                    out[k] = v.trim() ? sanitizeUrlAttr(v) : '';
                }
            }
            return out;
        });
    }

    const themeAssetsBase = builtinContext?.site?.assetsBase || '';
    resolveThemeAssetProps(mergedProps, themeAssetsBase);

    const navLocale = precomputed.requestLocale || builtinContext?.page?.locale || builtinContext?.site?.default_locale || 'zh-CN';
    const navDefaultLocale = precomputed.siteDefaultLocale || builtinContext?.site?.default_locale || 'zh-CN';
    localizeBlockNavProps(mergedProps, navLocale, navDefaultLocale, urlFieldKeys);
    if (markdownFieldKeys.size > 0) {
        const mdLocale = precomputed.requestLocale || builtinContext?.page?.locale;
        const mdDefaultLocale = precomputed.siteDefaultLocale || builtinContext?.site?.default_locale || 'zh-CN';
        for (const mdKey of markdownFieldKeys) {
            const rawVal = mergedProps[mdKey];
            if (typeof rawVal === 'string' && rawVal.trim()) {
                const wikiMap = await resolveWikiTargetsForMarkdown(db, siteId, rawVal, mdLocale, mdDefaultLocale);
                mergedProps[mdKey] = processThemeMarkdownComponents(rawVal, precomputed.markdownThemeMeta, {
                    currentLocale: mdLocale,
                    defaultLocale: mdDefaultLocale,
                    targetPathMap: wikiMap
                });
            }
        }
    }

    const baseExtra: Record<string, any> = {
        translations: precomputed.translations,
        translations_json: precomputed.translationsJson,
        i18n: precomputed.themeLocaleDict || {},
        _i18n: precomputed.themeLocaleDict || {}
    };

    const allowCustomJs = compMeta.allow_custom_js === true;
    delete mergedProps.custom_js;
    let mountScriptTag = '';
    if (allowCustomJs && typeof rawProps.custom_js === 'string' && rawProps.custom_js.trim()) {
        // Strip optional wrapper <script> tags so editors accept either bare JS or tagged snippets cleanly.
        const jsBody = rawProps.custom_js.trim()
            .replace(/^<script\b[^>]*>/i, '')
            .replace(/<\/script\b[^>]*>\s*$/i, '')
            .trim()
            .replace(/<\/script\b[^>]*>/gi, '<\\/script>');
        if (jsBody && scanThemeSecurityCode(jsBody, 'js').safe) {
            mountScriptTag = `<script>window.__edgeMount(document.currentScript,function(root,$,$$,onCleanup){${jsBody}\n})</script>`;
        }
    }

    const decodeHtmlEntitiesForScheme = (val: string): string => val
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
        .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCharCode(parseInt(dec, 10) || 0))
        .replace(/&colon;/gi, ':')
        .replace(/&tab;/gi, '\t')
        .replace(/&newline;/gi, '\n')
        .replace(/[\u0000-\u0020]+/g, '');

    const sanitizeCompiledHtmlProp = (html: string): string => {
        let out = html;
        let prev = '';
        while (prev !== out) {
            prev = out;
            out = out
                .replace(/<(script|iframe|object|embed|svg|math|style|link|meta|base|form|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
                .replace(/<(script|iframe|object|embed|svg|math|style|link|meta|base|form|input|button|textarea|select|noscript)\b[^>]*\/?>/gi, '')
                .replace(/(^|[\s/]+|["'])(?:on[a-z0-9_-]+|srcdoc|style)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '$1');
        }
        return out.replace(
            /(\b(?:href|src|action|formaction|poster|data|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
            (m, prefix, dq, sq, bare) => {
                const rawVal = dq ?? sq ?? bare ?? '';
                const decoded = decodeHtmlEntitiesForScheme(rawVal).trim().toLowerCase();
                if (/^(?:javascript|vbscript|blob|data\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i.test(decoded)) {
                    const quote = dq !== undefined ? '"' : (sq !== undefined ? "'" : '');
                    return `${prefix}${quote}#blocked${quote}`;
                }
                return m;
            }
        );
    };

    const sanitizeStaticBlockValue = (val: any, keyName = ''): any => {
        if (val === null || val === undefined) return val;
        if (typeof val === 'string') {
            if (keyName === 'content_html' || keyName === 'body_html') return sanitizeCompiledHtmlProp(val);
            if (keyName === 'form_action' || keyName === 'action') return sanitizeFormAction(val);
            if (isBlockUrlKey(keyName) || urlFieldKeys.has(keyName)) return val.trim() ? sanitizeUrlAttr(val) : '';
            return escapeHtmlAttr(val);
        }
        if (Array.isArray(val)) {
            return val.map((item) => sanitizeStaticBlockValue(item, ''));
        }
        if (typeof val === 'object') {
            const safeObj: Record<string, any> = {};
            for (const [k, v] of Object.entries(val)) {
                if (!isForbiddenProtoKey(k)) {
                    safeObj[k] = sanitizeStaticBlockValue(v, k);
                }
            }
            return safeObj;
        }
        return val;
    };
    const sanitizedMergedProps: Record<string, any> = {};
    for (const [k, v] of Object.entries(mergedProps)) {
        if (isForbiddenProtoKey(k)) continue;
        if (markdownFieldKeys.has(k) || apiResolvedTopKeys.has(k)) {
            sanitizedMergedProps[k] = v;
        } else {
            sanitizedMergedProps[k] = sanitizeStaticBlockValue(v, k);
        }
    }

    // Order mergedProps after baseExtra so explicit "" overrides globals, while protecting reserved content/i18n/powered_by data.
    const blockScope = buildTemplateScope(builtinContext, {
        ...baseExtra,
        ...sanitizedMergedProps,
        custom_js: '',
        powered_by: builtinContext.site.powered_by,
        translations: precomputed.translations,
        translations_json: precomputed.translationsJson,
        ...(precomputed.renderedArticleHtml && !markdownFieldKeys.has('content') ? {
            content: precomputed.renderedArticleHtml,
            content_html: precomputed.renderedArticleHtml,
            content_raw: precomputed.rawArticleMarkdown
        } : {})
    });

    const blockHtml = renderTemplate(tplHtml, blockScope, true);
    let finalBlockHtml = injectBlockIdToHtml(blockHtml.trim(), blockId);
    if (mountScriptTag) {
        // Use a replacer function because user JS contains "$" and "$$" which String.replace treats as special patterns.
        finalBlockHtml = /<\/[a-zA-Z0-9-]+\s*>$/.test(finalBlockHtml)
            ? finalBlockHtml.replace(/(<\/[a-zA-Z0-9-]+\s*>)$/, (_m, closeTag) => `${mountScriptTag}${closeTag}`)
            : `${finalBlockHtml}${mountScriptTag}`;
    }
    return {
        html: finalBlockHtml,
        hasCustomJs: mountScriptTag.length > 0
    };
}

// Require every element to carry a valid component identifier so plain prose JSON is never treated as blocks.
export function extractBlocksFromNode(node: any, version?: any): any[] {
    if (!node) return [];

    const isValidBlockArray = (arr: any): arr is any[] => {
        return Array.isArray(arr) && arr.length > 0 && arr.every(
            item => item && typeof item === 'object' && (item.component || item.componentSlug || item.componentType || item.type || item.id === '@slot:page_content')
        );
    };

    const candidates = [
        version?.content_raw,
        node.content_raw
    ];

    for (const raw of candidates) {
        if (typeof raw === 'string' && raw.trim().startsWith('[')) {
            try {
                const parsed = JSON.parse(raw.trim());
                if (isValidBlockArray(parsed)) return parsed;
                if (parsed && isValidBlockArray(parsed.blocks)) return parsed.blocks;
            } catch {}
        }
    }

    try {
        const meta = typeof node.metadata === 'string' ? JSON.parse(node.metadata) : (node.metadata || {});
        if (isValidBlockArray(meta.blocks)) return meta.blocks;
        if (meta.content && isValidBlockArray(meta.content.blocks)) return meta.content.blocks;
    } catch {}

    if (isValidBlockArray(node.blocks)) return node.blocks;

    return [];
}
