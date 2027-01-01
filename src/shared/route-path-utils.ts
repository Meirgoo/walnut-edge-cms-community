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

const LOCALE_PREFIX_TO_CODE = new Map<string, string>();
for (const rule of SITE_LOCALE_RULES) {
    LOCALE_PREFIX_TO_CODE.set(rule.code.toLowerCase(), rule.code);
    if (!LOCALE_PREFIX_TO_CODE.has(rule.prefix.toLowerCase())) {
        LOCALE_PREFIX_TO_CODE.set(rule.prefix.toLowerCase(), rule.code);
    }
}

export function resolveLocaleFromPathSegment(segment?: string | null): string {
    const clean = String(segment || '').trim().toLowerCase();
    if (!clean) return '';
    return LOCALE_PREFIX_TO_CODE.get(clean) || '';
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

export function isRestrictedAccess(visibility?: string | null): boolean {
    return normalizeContentVisibility(visibility) !== 'public';
}

export type SlugEntityKind = 'article' | 'page' | 'micro' | 'theme' | 'dataset';

export function normalizePageSlugSegment(raw: string): string {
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
