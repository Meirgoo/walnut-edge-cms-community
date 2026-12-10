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
    'shared',
    'assets',
    'content',
    'theme',
    'commercial',
    'cdn-cgi',
    '.well-known'
]);

export const RESERVED_SYSTEM_EXACT_I18N: Readonly<Record<string, string>> = {
    '/sitemap.xml': 'common.route_forbidden_sitemap',
    '/robots.txt': 'common.route_forbidden_robots',
    '/favicon.ico': 'common.route_forbidden_favicon',
    '/app.css': 'common.route_forbidden_appcss',
    '/search-index.json': 'common.route_forbidden_searchindex',
    '/feed.xml': 'common.route_forbidden_system',
    '/feed.json': 'common.route_forbidden_system',
    '/rss.xml': 'common.route_forbidden_system',
    '/llm.txt': 'common.route_forbidden_system',
    '/llms.txt': 'common.route_forbidden_system',
    '/_unlock': 'common.route_forbidden_system'
};

export function normalizeSlugSegment(raw: string): string {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/** Normalizes tag and category terms into lowercase hyphenated archive slugs (e.g. "Cloudflare Workers" -> "cloudflare-workers"). */
export function normalizeTaxonomySlug(raw: string | undefined | null): string {
    return normalizeSlugSegment(String(raw || ''));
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

    if (kind === 'article' || kind === 'page') {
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
    if (localeMap[lowerPath]) {
        return {
            normPath,
            level: 'forbidden',
            code: 'RESERVED_SYSTEM',
            i18nKey: 'common.route_forbidden_locale',
            i18nParams: { path: localeMap[lowerPath] }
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
