export interface SiteLocaleRule {
    code: string;
    prefix: string;
}

export const SITE_LOCALE_RULES: readonly SiteLocaleRule[] = [
    { code: 'zh-CN', prefix: 'zh' },
    { code: 'en-US', prefix: 'en' },
    { code: 'zh-TW', prefix: 'zh-tw' },
    { code: 'ja-JP', prefix: 'ja' },
    { code: 'ko-KR', prefix: 'ko' },
    { code: 'de-DE', prefix: 'de' },
    { code: 'fr-FR', prefix: 'fr' },
    { code: 'es-ES', prefix: 'es' },
    { code: 'pt-BR', prefix: 'pt' },
    { code: 'ru-RU', prefix: 'ru' },
    { code: 'ar-SA', prefix: 'ar' }
];

export type SlugEntityKind = 'article' | 'page' | 'micro' | 'theme' | 'dataset';

export const RESERVED_WIKI_PREFIXES: ReadonlySet<string> = new Set(['article', 'page', 'micro']);

export function isReservedWikiPrefix(name: string): boolean {
    return RESERVED_WIKI_PREFIXES.has(String(name || '').trim().toLowerCase());
}

export const FORBIDDEN_ROUTE_PREFIXES: ReadonlySet<string> = new Set([
    'admin',
    'api',
    'ext',
    'shared',
    'assets',
    'content',
    'theme',
    'cdn-cgi',
    '.well-known'
]);

export function isForbiddenRoutePrefixSegment(segment: string): boolean {
    const clean = String(segment || '').trim().toLowerCase();
    if (!clean) return false;
    return FORBIDDEN_ROUTE_PREFIXES.has(clean) || clean.startsWith('_');
}

export const RESERVED_SYSTEM_EXACT_I18N: Readonly<Record<string, string>> = {
    '/sitemap.xml': 'common.route_forbidden_sitemap',
    '/robots.txt': 'common.route_forbidden_robots',
    '/favicon.ico': 'common.route_forbidden_favicon',
    '/search-index.json': 'common.route_forbidden_searchindex',
    '/feed.xml': 'common.route_forbidden_system',
    '/feed.json': 'common.route_forbidden_system',
    '/rss.xml': 'common.route_forbidden_system',
    '/llm.txt': 'common.route_forbidden_system',
    '/llms.txt': 'common.route_forbidden_system',
    '/_unlock': 'common.route_forbidden_system',
    '/connect/grain': 'common.route_forbidden_system'
};

export const RESERVED_SYSTEM_EXACT_PATHS: ReadonlySet<string> = new Set(Object.keys(RESERVED_SYSTEM_EXACT_I18N));
export const EDITABLE_ERROR_ROUTE_PATHS: ReadonlySet<string> = new Set(['/404', '/500', '/503', '/maintenance']);

export function isReservedSystemPath(
    rawPath: string | undefined | null,
    options?: { includeErrorPages?: boolean; includeRoot?: boolean; extraLocaleCodes?: readonly string[] }
): boolean {
    const norm = normalizeRoutePath(rawPath);
    const lower = norm.toLowerCase();
    if (options?.includeRoot && lower === '/') return true;
    if (options?.includeErrorPages && EDITABLE_ERROR_ROUTE_PATHS.has(lower)) return true;
    if (RESERVED_SYSTEM_EXACT_PATHS.has(lower)) return true;
    const firstSegment = lower.replace(/^\/+/, '').split('/')[0] || '';
    if (isForbiddenRoutePrefixSegment(firstSegment)) return true;
    const localeMap = buildReservedLocaleRouteMap(options?.extraLocaleCodes);
    return Boolean(firstSegment && localeMap[`/${firstSegment}`]);
}

export type CanonicalApiKind = 'dataset' | 'micro' | 'article' | 'media' | 'feed' | 'backlinks' | 'related' | 'prev' | 'next' | 'prev_next';

export const CANONICAL_API_KINDS: Readonly<Record<string, CanonicalApiKind>> = {
    dataset: 'dataset',
    datasets: 'dataset',
    micro: 'micro',
    micros: 'micro',
    article: 'article',
    articles: 'article',
    media: 'media',
    medias: 'media',
    feed: 'feed',
    feeds: 'feed',
    backlink: 'backlinks',
    backlinks: 'backlinks',
    related: 'related',
    prev: 'prev',
    next: 'next',
    prev_next: 'prev_next',
    article_nav: 'prev_next'
};

export interface StaticParsedApiQuery {
    kind: CanonicalApiKind;
    delimiter: ':' | '?' | '&' | '';
    rawRest: string;
    bareValue: string;
    hasBareValue: boolean;
    params: URLSearchParams;
    pick: string;
    datasetTarget: string;
    datasetTargets: string[];
    deps: string[];
    hasBoundPageParam: boolean;
    hasBoundTaxonomyParam: boolean;
}

const API_QUERY_EXACT_RE = /^@api:(dataset|datasets|micro|micros|article|articles|media|medias|feed|feeds|backlink|backlinks|related|prev|next|prev_next|article_nav)(?:([:?&])(.*))?$/i;
const INLINE_API_EXPR_RE = /\{(@api:[^}\r\n{]+)\}/gi;
const API_QUERY_SCAN_RE = /\{(@api:[^}\r\n{]+)\}|(@api:(?:dataset|datasets|micro|micros|article|articles|media|medias|feed|feeds|backlink|backlinks|related|prev|next|prev_next|article_nav)(?:[:?&][^\s"'`\\<>)}]*)?)/gi;
const FORBIDDEN_API_PICK_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidApiPickField(pick: string | undefined | null): boolean {
    const clean = String(pick || '').trim();
    return Boolean(clean && !FORBIDDEN_API_PICK_KEYS.has(clean));
}

export interface InlineApiMatch {
    fullMatch: string;
    expression: string;
    start: number;
    end: number;
    parsed: StaticParsedApiQuery | null;
}

export function parseStaticApiProtocolQuery(rawVal: string): StaticParsedApiQuery | null {
    const trimmed = String(rawVal || '').trim();
    const match = trimmed.match(API_QUERY_EXACT_RE);
    if (!match) return null;

    const kind = CANONICAL_API_KINDS[match[1].toLowerCase()];
    const delimiter = (match[2] || '') as ':' | '?' | '&' | '';
    const rawRest = (match[3] || '').trim();
    const cleanRest = rawRest.replace(/^[?&]+/, '');
    const sepIdx = cleanRest.search(/[?&]/);
    const headPart = (sepIdx >= 0 ? cleanRest.slice(0, sepIdx) : cleanRest).trim();
    const tailPart = sepIdx >= 0 ? cleanRest.slice(sepIdx + 1).replace(/^[?&]+/, '') : '';

    // Only `@api:<kind>:<bareSlug>` (or `@api:<kind>:<bareSlug>?limit=10`) binds a bare identifier; query-only strings like `@api:dataset?limit=10` never treat control params as dataset slugs.
    const hasBareValue = Boolean(headPart && !headPart.includes('=') && delimiter === ':');
    const bareValue = hasBareValue ? headPart : '';
    const queryStr = hasBareValue
        ? (tailPart ? `id=${encodeURIComponent(bareValue)}&${tailPart}` : `id=${encodeURIComponent(bareValue)}`)
        : cleanRest;
    const params = new URLSearchParams(queryStr);
    const pick = (params.get('pick') || '').trim();

    let hasBoundPageParam = false;
    let hasBoundTaxonomyParam = false;
    for (const v of params.values()) {
        const lowerV = v.trim().toLowerCase();
        if (lowerV === ':page') hasBoundPageParam = true;
        else if (lowerV === ':tag' || lowerV === ':category') hasBoundTaxonomyParam = true;
    }

    const deps: string[] = [];
    const depSet = new Set<string>();
    const addDep = (dep: string) => {
        if (!depSet.has(dep)) {
            depSet.add(dep);
            deps.push(dep);
        }
    };
    const datasetTargets: string[] = [];
    const targetSet = new Set<string>();
    const addDatasetTarget = (target: string) => {
        const clean = target.trim();
        if (clean && !targetSet.has(clean)) {
            targetSet.add(clean);
            datasetTargets.push(clean);
        }
    };

    if (kind === 'backlinks' || kind === 'related' || kind === 'prev' || kind === 'next' || kind === 'prev_next') {
        addDep('article:*');
    } else if (kind === 'feed') {
        addDep('feed:*');
        const rawTypes = (params.get('types') || '').trim();
        const extraDs = [
            params.get('dataset'),
            params.get('datasets'),
            params.get('collection'),
            params.get('collection_slug'),
            params.get('schema'),
            params.get('schema_slug')
        ].filter(Boolean).join(',');
        const tokens = rawTypes
            ? rawTypes.split(',').map((s) => s.trim()).filter(Boolean)
            : (extraDs ? [] : ['article', 'micro']);
        for (const tok of tokens) {
            const lower = tok.toLowerCase();
            if (lower === 'article' || lower === 'articles') addDep('article:*');
            else if (lower === 'micro' || lower === 'micros') addDep('micro:*');
            else if (lower.startsWith('dataset:')) {
                const dsSlug = tok.slice('dataset:'.length).trim();
                if (dsSlug) {
                    addDatasetTarget(dsSlug);
                    addDep(`dataset:${dsSlug}`);
                } else {
                    addDep('dataset:*');
                }
            } else if (lower === 'dataset' || lower === 'datasets') {
                addDep('dataset:*');
            }
        }
        for (const ds of extraDs.split(',').map((s) => s.trim()).filter(Boolean)) {
            addDatasetTarget(ds);
            addDep(`dataset:${ds}`);
        }
    } else if (kind === 'dataset') {
        const explicitTarget = (
            params.get('collection')
            || params.get('collection_slug')
            || params.get('schema')
            || params.get('schema_slug')
            || bareValue
            || ''
        ).trim();
        if (explicitTarget) {
            addDatasetTarget(explicitTarget);
            addDep(`dataset:${explicitTarget}`);
        } else {
            addDep('dataset:*');
        }
    } else if (kind === 'micro') {
        addDep('micro:*');
    } else if (kind === 'media') {
        addDep('media:*');
    } else if (kind === 'article') {
        addDep('article:*');
    }

    return {
        kind,
        delimiter,
        rawRest,
        bareValue,
        hasBareValue,
        params,
        pick,
        datasetTarget: datasetTargets[0] || '',
        datasetTargets,
        deps,
        hasBoundPageParam,
        hasBoundTaxonomyParam
    };
}

export function findInlineApiMatches(text: string): InlineApiMatch[] {
    if (!text || !text.toLowerCase().includes('{@api:')) return [];
    const matches: InlineApiMatch[] = [];
    for (const m of text.matchAll(INLINE_API_EXPR_RE)) {
        const start = m.index ?? 0;
        const expression = m[1] || '';
        matches.push({
            fullMatch: m[0],
            expression,
            start,
            end: start + m[0].length,
            parsed: parseStaticApiProtocolQuery(expression)
        });
    }
    return matches;
}

export function scanInlineCodeSpans(
    src: string,
    skipPrefix: string,
    onMatch: (rawSlice: string, innerSlice: string) => string
): string {
    let out = '';
    const n = src.length;
    let i = 0;
    while (i < n) {
        if (src[i] === '\x00' && src.startsWith(skipPrefix, i)) {
            const endTok = src.indexOf('\x00', i + 1);
            if (endTok !== -1) {
                out += src.slice(i, endTok + 1);
                i = endTok + 1;
                continue;
            }
        }
        // Preserve backslash pairs (\\`) and skip escaped backticks (\`) before matching code spans.
        if (src[i] === '\\' && i + 1 < n) {
            out += src[i] + src[i + 1];
            i += 2;
            continue;
        }
        if (src[i] === '`') {
            let openEnd = i;
            while (openEnd < n && src[openEnd] === '`') openEnd++;
            const openLen = openEnd - i;
            let matchStart = -1;
            let matchEnd = -1;
            let j = openEnd;
            while (j < n && src[j] !== '\n') {
                if (src[j] === '`') {
                    let closeEnd = j;
                    while (closeEnd < n && src[closeEnd] === '`') closeEnd++;
                    if (closeEnd - j === openLen) {
                        matchStart = j;
                        matchEnd = closeEnd;
                        break;
                    }
                    j = closeEnd;
                    continue;
                }
                j++;
            }
            if (matchStart !== -1 && matchStart > openEnd) {
                out += onMatch(src.slice(i, matchEnd), src.slice(openEnd, matchStart));
                i = matchEnd;
                continue;
            }
            out += src.slice(i, openEnd);
            i = openEnd;
            continue;
        }
        out += src[i];
        i++;
    }
    return out;
}

export function shieldCodeBeforeSyntaxScan(rawInput: string): {
    masked: string;
    restore: (s: string) => string;
} {
    const fencedPreserved: string[] = [];
    const inlinePreserved: string[] = [];
    const withFences = String(rawInput || '').replace(/\r\n?/g, '\n')
        .replace(/(^|\n)[ ]{0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ ]{0,3}\2[ \t]*(?=\n|$)/g, (m) => {
            const idx = fencedPreserved.length;
            fencedPreserved.push(m);
            return `\x00WALNUTFENCE${idx}END\x00`;
        });
    const masked = scanInlineCodeSpans(withFences, '\x00WALNUTFENCE', (raw) => {
        const idx = inlinePreserved.length;
        inlinePreserved.push(raw);
        return `\x00WALNUTINLFENCE${idx}END\x00`;
    });
    const restore = (s: string): string => s
        .replace(/\x00WALNUTINLFENCE(\d+)END\x00/g, (_, idx) => inlinePreserved[Number(idx)] || '')
        .replace(/\x00WALNUTFENCE(\d+)END\x00/g, (_, idx) => fencedPreserved[Number(idx)] || '');
    return { masked, restore };
}

export function inspectBlockInlineApiSyntax(
    blocks: unknown[],
    componentSchemas: any[] = []
): { ok: boolean; errorCode?: 'INLINE_API_PICK_REQUIRED' | 'INLINE_API_INVALID_SYNTAX'; detail?: string } {
    if (!Array.isArray(blocks) || blocks.length === 0) return { ok: true };
    const markdownKeysBySlug = new Map<string, Set<string>>();
    // Guard common markdown text blocks even if component schemas are absent from minimal save calls.
    markdownKeysBySlug.set('univers-text-block', new Set(['content']));
    for (const comp of componentSchemas) {
        if (!comp || typeof comp !== 'object') continue;
        const meta = (comp.metadata && typeof comp.metadata === 'object') ? comp.metadata : {};
        const slug = String(comp.slug || comp.type || comp.componentType || meta.slug || meta.type || '').trim().toLowerCase();
        if (!slug) continue;
        const mdKeys = markdownKeysBySlug.get(slug) || new Set<string>();
        const lists = [comp.ui_schema, comp.fields, comp.schema?.fields, meta.ui_schema, meta.fields, meta.schema?.fields];
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const f of list) {
                const fk = String(f?.key || f?.name || f?.id || '').trim();
                if (fk && (f?.type === 'markdown' || f?.widget === 'markdown')) {
                    mdKeys.add(fk);
                }
            }
        }
        if (mdKeys.size > 0) markdownKeysBySlug.set(slug, mdKeys);
    }

    const inspectString = (rawStr: string, isMarkdownField: boolean): { ok: boolean; errorCode?: 'INLINE_API_PICK_REQUIRED' | 'INLINE_API_INVALID_SYNTAX'; detail?: string } => {
        if (!rawStr || !rawStr.toLowerCase().includes('{@api:') || rawStr.trim().startsWith('@api:')) {
            return { ok: true };
        }
        const scanTarget = isMarkdownField ? shieldCodeBeforeSyntaxScan(rawStr).masked : rawStr;
        if (!scanTarget.toLowerCase().includes('{@api:')) return { ok: true };
        const matches = findInlineApiMatches(scanTarget);
        let remainder = scanTarget;
        for (let i = matches.length - 1; i >= 0; i--) {
            const m = matches[i];
            if (!m.parsed) {
                return { ok: false, errorCode: 'INLINE_API_INVALID_SYNTAX', detail: m.fullMatch };
            }
            if (!isValidApiPickField(m.parsed.pick)) {
                return { ok: false, errorCode: 'INLINE_API_PICK_REQUIRED', detail: m.fullMatch };
            }
            remainder = remainder.slice(0, m.start) + remainder.slice(m.end);
        }
        if (remainder.toLowerCase().includes('{@api:')) {
            return { ok: false, errorCode: 'INLINE_API_INVALID_SYNTAX', detail: 'unclosed {@api:...}' };
        }
        return { ok: true };
    };

    const walk = (val: any, isTopLevel: boolean, topKey: string, mdKeys: Set<string> | undefined): { ok: boolean; errorCode?: 'INLINE_API_PICK_REQUIRED' | 'INLINE_API_INVALID_SYNTAX'; detail?: string } => {
        if (typeof val === 'string') {
            return inspectString(val, isTopLevel && Boolean(mdKeys && mdKeys.has(topKey)));
        }
        if (Array.isArray(val)) {
            for (const item of val) {
                const res = walk(item, false, topKey, mdKeys);
                if (!res.ok) return res;
            }
            return { ok: true };
        }
        if (val && typeof val === 'object') {
            for (const [k, v] of Object.entries(val)) {
                if (isTopLevel && k === 'custom_js') continue;
                const res = walk(v, false, isTopLevel ? k : topKey, mdKeys);
                if (!res.ok) return res;
            }
        }
        return { ok: true };
    };

    for (const blk of blocks) {
        if (!blk || typeof blk !== 'object') continue;
        const slug = String((blk as any).component || (blk as any).componentType || (blk as any).type || '').trim().toLowerCase();
        const mdKeys = markdownKeysBySlug.get(slug);
        const propsObj = ((blk as any).props && typeof (blk as any).props === 'object')
            ? (blk as any).props
            : (((blk as any).data && typeof (blk as any).data === 'object') ? (blk as any).data : null);
        if (!propsObj) continue;
        for (const [k, v] of Object.entries(propsObj)) {
            if (k === 'custom_js') continue;
            const res = walk(v, true, k, mdKeys);
            if (!res.ok) return res;
        }
    }
    return { ok: true };
}

export function collectApiDepsFromQuery(rawVal: string, outSet?: Set<string>): string[] {
    const trimmed = String(rawVal || '').trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('@api:')) {
        const parsed = parseStaticApiProtocolQuery(trimmed);
        if (!parsed) return [];
        if (outSet) {
            for (const d of parsed.deps) outSet.add(d);
        }
        return parsed.deps;
    }
    const deps: string[] = [];
    const seen = new Set<string>();
    for (const m of findInlineApiMatches(trimmed)) {
        if (!m.parsed || !isValidApiPickField(m.parsed.pick)) continue;
        for (const d of m.parsed.deps) {
            if (outSet) outSet.add(d);
            if (!seen.has(d)) {
                seen.add(d);
                deps.push(d);
            }
        }
    }
    return deps;
}

export function extractApiProtocolReferences(text: string): StaticParsedApiQuery[] {
    if (!text || !text.includes('@api:')) return [];
    const results: StaticParsedApiQuery[] = [];
    for (const m of text.matchAll(API_QUERY_SCAN_RE)) {
        if (m[1]) {
            const parsed = parseStaticApiProtocolQuery(m[1]);
            if (parsed && isValidApiPickField(parsed.pick)) results.push(parsed);
        } else if (m[2]) {
            const idx = m.index ?? 0;
            // Ignore unclosed `{@api:...` fragments so malformed inline expressions never register as bare queries.
            if (idx > 0 && text[idx - 1] === '{') continue;
            const parsed = parseStaticApiProtocolQuery(m[2]);
            if (parsed) results.push(parsed);
        }
    }
    return results;
}

export function normalizeSlugSegment(raw: string): string {
    const trimmed = String(raw || '').trim();
    // Preserve exact ".well-known" segment before punctuation stripping so downstream route guards always intercept it.
    if (trimmed.toLowerCase() === '.well-known') {
        return '.well-known';
    }
    return trimmed
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/** Normalizes tag and category terms into lowercase hyphenated archive slugs (e.g. "Cloudflare Workers" -> "cloudflare-workers"). */
export function normalizeTaxonomySlug(raw: string | undefined | null): string {
    return normalizeSlugSegment(String(raw || ''));
}

export const ALLOWED_PAGE_PARAM_NAMES: ReadonlySet<string> = new Set(['tag', 'category']);

function normalizePageSlugSegment(raw: string): string {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith(':')) {
        const key = trimmed.slice(1).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        return key ? `:${key}` : ':';
    }
    if (trimmed.includes(':')) {
        return trimmed.toLowerCase().replace(/\s+/g, '-');
    }
    return normalizeSlugSegment(trimmed);
}

export function extractPageSlugParams(slugOrPath?: string | null): string[] {
    const raw = String(slugOrPath || '').trim().split('?')[0].split('#')[0];
    const segments = raw.split('/').map((s) => s.trim()).filter(Boolean);
    const params: string[] = [];
    for (const seg of segments) {
        if (seg.includes(':')) {
            params.push(seg.startsWith(':') ? seg.slice(1).toLowerCase() : seg.toLowerCase());
        }
    }
    return params;
}

export function isParameterizedPageSlug(slugOrPath?: string | null): boolean {
    const segments = String(slugOrPath || '').trim().split('?')[0].split('#')[0].split('/').map((s) => s.trim()).filter(Boolean);
    return segments.some((seg) => seg.includes(':'));
}

export interface PageParamValidationResult {
    ok: boolean;
    errorCode?: 'PAGE_PARAM_NOT_ALLOWED_FOR_TYPE' | 'INVALID_PAGE_PARAM' | 'MULTIPLE_PAGE_PARAMS_FORBIDDEN';
    params: string[];
    paramKey?: 'tag' | 'category';
}

export function validatePageSlugParams(slugOrPath?: string | null, pageType = 'single'): PageParamValidationResult {
    const raw = String(slugOrPath || '').trim().split('?')[0].split('#')[0];
    const segments = raw.split('/').map((s) => s.trim()).filter(Boolean);
    const paramNames: string[] = [];
    for (const seg of segments) {
        if (!seg.includes(':')) continue;
        if (!seg.startsWith(':')) {
            return { ok: false, errorCode: 'INVALID_PAGE_PARAM', params: [seg] };
        }
        const name = seg.slice(1).toLowerCase();
        if (!ALLOWED_PAGE_PARAM_NAMES.has(name)) {
            return { ok: false, errorCode: 'INVALID_PAGE_PARAM', params: [name] };
        }
        paramNames.push(name);
    }
    if (paramNames.length === 0) {
        return { ok: true, params: [] };
    }
    if (String(pageType || 'single').toLowerCase() !== 'single') {
        return { ok: false, errorCode: 'PAGE_PARAM_NOT_ALLOWED_FOR_TYPE', params: paramNames };
    }
    if (paramNames.length > 1) {
        return { ok: false, errorCode: 'MULTIPLE_PAGE_PARAMS_FORBIDDEN', params: paramNames };
    }
    return { ok: true, params: paramNames, paramKey: paramNames[0] as 'tag' | 'category' };
}

export interface ParameterizedPageMatch {
    matched: boolean;
    paramName?: 'tag' | 'category';
    rawValue?: string;
    normalizedValue?: string;
    canonicalPath?: string;
}

export function matchParameterizedPagePattern(patternSlug: string, requestPath: string): ParameterizedPageMatch {
    const cleanPattern = String(patternSlug || '').trim().replace(/^\/+|\/+$/g, '');
    const cleanReq = String(requestPath || '').trim().split('?')[0].split('#')[0].replace(/^\/+|\/+$/g, '');
    if (!cleanPattern || !cleanReq) return { matched: false };
    const patSegs = cleanPattern.split('/').filter(Boolean);
    const reqSegs = cleanReq.split('/').filter(Boolean);
    if (patSegs.length !== reqSegs.length) return { matched: false };

    let matchedParamName: 'tag' | 'category' | undefined;
    let rawValue = '';
    let normalizedValue = '';
    const canonicalSegs: string[] = [];

    for (let i = 0; i < patSegs.length; i++) {
        const pSeg = patSegs[i];
        const rSeg = reqSegs[i];
        if (pSeg === ':tag' || pSeg === ':category') {
            matchedParamName = pSeg.slice(1) as 'tag' | 'category';
            let decoded = rSeg;
            try {
                decoded = decodeURIComponent(rSeg);
            } catch {
                decoded = rSeg;
            }
            rawValue = rSeg;
            normalizedValue = normalizeTaxonomySlug(decoded);
            if (!normalizedValue) return { matched: false };
            canonicalSegs.push(normalizedValue);
        } else {
            if (pSeg.toLowerCase() !== rSeg.toLowerCase()) return { matched: false };
            canonicalSegs.push(pSeg.toLowerCase());
        }
    }

    if (!matchedParamName) return { matched: false };
    return {
        matched: true,
        paramName: matchedParamName,
        rawValue,
        normalizedValue,
        canonicalPath: `/${canonicalSegs.join('/')}`
    };
}

export function normalizeContentSlug(
    rawInput: string | undefined | null,
    kind: SlugEntityKind = 'article',
    fallbackSlug = ''
): string {
    const trimmed = String(rawInput || '')
        .trim()
        .split('?')[0]
        .split('#')[0]
        .replace(/\\+/g, '/');

    if (kind === 'page' && (trimmed === '/' || trimmed.replace(/\/+/g, '/') === '/' || trimmed.toLowerCase() === 'index')) {
        return '/';
    }

    if (kind === 'page') {
        const segments = trimmed
            .split('/')
            .map(normalizePageSlugSegment)
            .filter(Boolean);
        return segments.length > 0 ? segments.join('/') : fallbackSlug;
    }

    if (kind === 'article') {
        const segments = trimmed
            .split('/')
            .map(normalizeSlugSegment)
            .filter(Boolean);
        return segments.length > 0 ? segments.join('/') : fallbackSlug;
    }

    const single = normalizeSlugSegment(trimmed);
    return single || fallbackSlug;
}

export function normalizeRoutePath(rawSlugOrPath?: string | null, parentSlugOrPath?: string | null): string {
    const rawWithoutQuery = String(rawSlugOrPath || '').trim().split('?')[0].split('#')[0];
    const cleaned = rawWithoutQuery.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');

    if (parentSlugOrPath) {
        const cleanParent = String(parentSlugOrPath).trim().split('?')[0].split('#')[0].replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
        if (cleanParent && cleanParent !== 'index') {
            if (!cleaned || cleaned === 'index') {
                return `/${cleanParent}`;
            }
            return `/${cleanParent}/${cleaned}`;
        }
    }

    if (!cleaned || cleaned === 'index') {
        return '/';
    }
    return `/${cleaned}`;
}

export function buildReservedLocaleRouteMap(extraLocaleCodes?: readonly string[]): Record<string, string> {
    const map: Record<string, string> = {};
    for (const item of SITE_LOCALE_RULES) {
        map[`/${item.code.toLowerCase()}`] = `/${item.code}`;
        map[`/${item.prefix.toLowerCase()}`] = `/${item.prefix}`;
    }
    if (Array.isArray(extraLocaleCodes)) {
        for (const raw of extraLocaleCodes) {
            const clean = String(raw || '').trim().replace(/_/g, '-');
            if (!clean) continue;
            map[`/${clean.toLowerCase()}`] = `/${clean}`;
            const shortSeg = clean.split('-')[0].toLowerCase();
            if (shortSeg && !map[`/${shortSeg}`]) {
                map[`/${shortSeg}`] = `/${shortSeg}`;
            }
        }
    }
    return map;
}

export interface SpecialRouteInspection {
    normPath: string;
    level: 'none' | 'warning' | 'forbidden';
    code?: 'HOME_INDEX' | 'CUSTOM_404' | 'CUSTOM_500' | 'CUSTOM_503' | 'RESERVED_SYSTEM';
    i18nKey?: string;
    i18nParams?: Record<string, string | number>;
}

export function inspectSpecialRouteRule(
    rawSlugOrPath?: string | null,
    parentSlugOrPath?: string | null,
    extraLocaleCodes?: readonly string[]
): SpecialRouteInspection {
    const rawTrimmed = String(rawSlugOrPath || '').trim();
    const normPath = normalizeRoutePath(rawTrimmed, parentSlugOrPath);
    const lowerPath = normPath.toLowerCase();
    const firstSegment = lowerPath.replace(/^\/+/, '').split('/')[0] || '';

    const localeMap = buildReservedLocaleRouteMap(extraLocaleCodes);
    if (firstSegment && localeMap[`/${firstSegment}`]) {
        return {
            normPath,
            level: 'forbidden',
            code: 'RESERVED_SYSTEM',
            i18nKey: 'common.route_forbidden_locale',
            i18nParams: { path: localeMap[`/${firstSegment}`] }
        };
    }

    const exactI18nKey = RESERVED_SYSTEM_EXACT_I18N[lowerPath];
    if (exactI18nKey) {
        return {
            normPath,
            level: 'forbidden',
            code: 'RESERVED_SYSTEM',
            i18nKey: exactI18nKey,
            i18nParams: exactI18nKey === 'common.route_forbidden_system' ? { path: lowerPath } : undefined
        };
    }

    if (firstSegment.startsWith('_')) {
        return {
            normPath,
            level: 'forbidden',
            code: 'RESERVED_SYSTEM',
            i18nKey: 'common.route_forbidden_system',
            i18nParams: { path: `/${firstSegment}` }
        };
    }

    if (FORBIDDEN_ROUTE_PREFIXES.has(firstSegment)) {
        return {
            normPath,
            level: 'forbidden',
            code: 'RESERVED_SYSTEM',
            i18nKey: `common.route_forbidden_${firstSegment.replace(/[^a-z0-9]/g, '')}`
        };
    }

    if (normPath === '/') {
        const isRawIndex = rawTrimmed.replace(/^\/+|\/+$/g, '').toLowerCase() === 'index';
        return {
            normPath: '/',
            level: 'warning',
            code: 'HOME_INDEX',
            i18nKey: isRawIndex ? 'common.route_warn_home_index' : 'common.route_warn_home_root'
        };
    }

    if (lowerPath === '/404') {
        return { normPath: '/404', level: 'warning', code: 'CUSTOM_404', i18nKey: 'common.route_warn_404' };
    }
    if (lowerPath === '/500') {
        return { normPath: '/500', level: 'warning', code: 'CUSTOM_500', i18nKey: 'common.route_warn_500' };
    }
    if (lowerPath === '/503' || lowerPath === '/maintenance') {
        return {
            normPath,
            level: 'warning',
            code: 'CUSTOM_503',
            i18nKey: 'common.route_warn_503',
            i18nParams: { path: normPath }
        };
    }

    return { normPath, level: 'none' };
}

export const COLLECTION_SCOPE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const WORKER_BRIDGE_TIMEOUT_LIMITS = {
    min: 100,
    default: 1500,
    max: 5000
} as const;

// Restrict WorkerBridge frontend embed script paths to relative subpaths under /ext/:slug/.
export function sanitizeExtScriptPath(rawPath: unknown): string | null {
    if (rawPath === undefined || rawPath === null) return 'embed.js';
    const trimmed = String(rawPath).trim();
    if (!trimmed) return 'embed.js';
    if (
        trimmed.startsWith('/')
        || trimmed.startsWith('\\')
        || trimmed.includes('://')
        || trimmed.includes('//')
        || trimmed.includes('\\')
        || trimmed.includes(':')
        || trimmed.includes('?')
        || trimmed.includes('#')
        || /[<>"'\s\x00-\x1f]/.test(trimmed)
    ) {
        return null;
    }
    const segments = trimmed.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
        return null;
    }
    return trimmed;
}

// Strip up to 2-level nested {{#each ...}} loops before scanning so feed/timeline item loops are not flagged as article body slots.
export function hasTopLevelArticleContentSlot(tplHtml: unknown): boolean {
    const raw = String(tplHtml || '');
    if (!raw) return false;
    let topLevel = raw;
    for (let pass = 0; pass < 3; pass++) {
        const stripped = topLevel.replace(/\{\{#each\b(?:(?!\{\{#each\b)[\s\S])*?\{\{\/each\}\}/gi, '');
        if (stripped === topLevel) break;
        topLevel = stripped;
    }
    return /\{\{\{?\s*(?:content_html|page\.content)\s*\}?\}\}/.test(topLevel);
}

export function normalizeOptionalSortOrder(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return undefined;
    if (typeof raw === 'string' && !raw.trim()) return undefined;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) return undefined;
    return Math.trunc(n);
}

export type ContentApiSortMode = 'latest' | 'oldest' | 'title' | 'order';

export function normalizeContentApiSortMode(raw: unknown): ContentApiSortMode {
    const v = String(raw ?? '').trim().toLowerCase();
    if (v === 'oldest' || v === 'title' || v === 'order') return v;
    return 'latest';
}
