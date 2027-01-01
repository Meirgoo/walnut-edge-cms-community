import type { Site } from '../types';
import type { SiteEdgeScalarProbe } from '../core/dal/site-fast.dal';
import {
    recordEdgeCacheOrigin,
    type SiteRouteRow
} from '../core/dal/site-routes-read.dal';
import {
    normalizeHostKey,
    isLocalHost,
    buildAbsoluteUrl,
    buildForceHttpsRedirectUrl,
    resolveEffectiveDomain,
    applyPublicAssetDomainToHtml,
    encodeAsciiHeaderValue
} from '../core/url';
import {
    buildLocalizedRoutePath,
    normalizeLocaleCode,
    getSiteSupportedLocales
} from '../core/locale-utils';
import { normalizeRoutePath } from '../../shared/route-path-utils';
import { D1_BOOKMARK_COOKIE } from '../core/dal/d1-session';
import {
    getCookieValue,
    isPreviewRequest,
    parseJson,
    resolveMostRestrictiveRobots,
    resolveValidAnalyticsId
} from '../core/utils-core';

export const VISITOR_CSP_TAIL = "base-uri 'self'; object-src 'none'; frame-ancestors 'self';";
export const VISITOR_CSP_HEADER =
    `default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https: blob:; connect-src 'self' https://cloudflareinsights.com; ${VISITOR_CSP_TAIL}`;

export const EDGE_SWR_FRESH_MS = 300_000;
export const ZERO_D1_TRUST_HTML_DEFAULT_SEC = 60;
export const ZERO_D1_TRUST_AGG_MIN_MS = 300_000;
export const ZERO_D1_TRUST_ROBOTS_MS = 21_600_000;
export const EDGE_404_CACHE_TTL_SECONDS = 60;
export const EDGE_SWR_AUTO_FALLBACK_MS = 21_600_000;
export const EDGE_SWR_ROBOTS_FALLBACK_MS = 86_400_000;
export const EDGE_SWR_GRACE_MS = 86_400_000;
export const ALLOWED_EDGE_SWR_TTL_SECONDS = [0, 300, 900, 1800, 3600, 21600] as const;
export type EdgeSwrTtlSeconds = typeof ALLOWED_EDGE_SWR_TTL_SECONDS[number];
export const ALLOWED_EDGE_ZERO_D1_TTL_SECONDS = [0, 60, 300, 900, 1800, 3600] as const;
export type EdgeZeroD1TtlSeconds = typeof ALLOWED_EDGE_ZERO_D1_TTL_SECONDS[number];
export const ALLOWED_CDN_S_MAXAGE_SECONDS = [0, 60, 300, 900, 1800, 3600] as const;
export type CdnSMaxAgeSeconds = typeof ALLOWED_CDN_S_MAXAGE_SECONDS[number];
export const DEFAULT_HTML_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=86400';
const EDGE_CACHE_STORAGE_CC = 'public, max-age=86400';

export function normalizeCdnSMaxAgeSeconds(raw: unknown): CdnSMaxAgeSeconds {
    if (raw === undefined || raw === null || raw === '') return 60;
    const n = Number(raw);
    return (ALLOWED_CDN_S_MAXAGE_SECONDS as readonly number[]).includes(n)
        ? (n as CdnSMaxAgeSeconds)
        : 60;
}

export function buildHtmlCacheControl(siteOrRaw?: Site | number | null): string {
    const raw = (siteOrRaw && typeof siteOrRaw === 'object')
        ? siteOrRaw.settings?.routing?.cdn_s_maxage_seconds
        : siteOrRaw;
    const sec = normalizeCdnSMaxAgeSeconds(raw);
    if (sec === 0) return 'public, max-age=0, s-maxage=0, must-revalidate';
    return `public, max-age=0, s-maxage=${sec}, stale-while-revalidate=86400`;
}

export interface EdgeCacheMetaOptions {
    forceHttps?: boolean;
    swrTtlSeconds?: number;
    zeroD1TtlSeconds?: number;
    defaultLocale?: string;
    storageMaxAgeSeconds?: number;
}

export function normalizeEdgeZeroD1TtlSeconds(raw: unknown): EdgeZeroD1TtlSeconds {
    if (raw === undefined || raw === null || raw === '') return ZERO_D1_TRUST_HTML_DEFAULT_SEC;
    const n = Number(raw);
    return (ALLOWED_EDGE_ZERO_D1_TTL_SECONDS as readonly number[]).includes(n)
        ? (n as EdgeZeroD1TtlSeconds)
        : ZERO_D1_TRUST_HTML_DEFAULT_SEC;
}

export function resolveEffectiveZeroD1Ms(
    cfgSec: EdgeZeroD1TtlSeconds,
    opts: { isRobotsReq: boolean; isAgg: boolean; is404?: boolean }
): number {
    if (cfgSec === 0) return 0;
    if (opts.is404) return EDGE_404_CACHE_TTL_SECONDS * 1000;
    if (opts.isRobotsReq) return ZERO_D1_TRUST_ROBOTS_MS;
    if (opts.isAgg) return Math.max(ZERO_D1_TRUST_AGG_MIN_MS, cfgSec * 1000);
    return cfgSec * 1000;
}

export function buildEdgeCacheMeta(
    site: Site,
    host: string,
    extra?: Partial<EdgeCacheMetaOptions>
): EdgeCacheMetaOptions {
    return {
        forceHttps: Boolean(site.settings?.routing?.force_https !== false && site.primary_domain !== '*' && !isLocalHost(host)),
        swrTtlSeconds: normalizeEdgeSwrTtlSeconds(site.settings?.routing?.edge_swr_ttl_seconds),
        zeroD1TtlSeconds: normalizeEdgeZeroD1TtlSeconds(site.settings?.routing?.edge_zero_d1_ttl_seconds),
        defaultLocale: site.default_locale || 'zh-CN',
        ...extra
    };
}

export function normalizeEdgeSwrTtlSeconds(raw: unknown): EdgeSwrTtlSeconds {
    if (raw === undefined || raw === null || raw === '') return 0;
    const n = Number(raw);
    return (ALLOWED_EDGE_SWR_TTL_SECONDS as readonly number[]).includes(n) ? (n as EdgeSwrTtlSeconds) : 0;
}

export function resolveEdgeSwrFreshMsFromConfig(
    rawCfg: unknown,
    opts: { isRobotsReq: boolean; isAgg: boolean; hasSiteVerMatch: boolean }
): number {
    const cfgSec = normalizeEdgeSwrTtlSeconds(rawCfg);
    if (cfgSec > 0) return cfgSec * 1000;
    if (opts.hasSiteVerMatch) {
        return opts.isRobotsReq ? EDGE_SWR_ROBOTS_FALLBACK_MS : EDGE_SWR_AUTO_FALLBACK_MS;
    }
    return EDGE_SWR_FRESH_MS;
}

export function resolveEdgeSwrFreshMs(
    site: Site | null | undefined,
    opts: { isRobotsReq: boolean; isAgg: boolean; hasSiteVerMatch: boolean }
): number {
    return resolveEdgeSwrFreshMsFromConfig(site?.settings?.routing?.edge_swr_ttl_seconds, opts);
}

export const DISCOVERY_SYSTEM_FILE_PATHS = new Set([
    '/robots.txt',
    '/sitemap.xml',
    '/feed.xml',
    '/rss.xml',
    '/feed.json',
    '/search-index.json',
    '/llm.txt',
    '/llms.txt'
]);

export const MACHINE_PROBE_EXT_RE = /\.(?:json|php\d*|phtml|phar|env|map|ya?ml|sql|sqlite|sqlite3|db|bak|ini|conf|log|asp|aspx|jsp|cgi|xml|toml|lock|gz|tar|zip|rar|7z|sh|py|rb|prisma|plist|ppk|pem|key|crt|tf|tfvars|js|mjs|cjs|css|ico|png|jpe?g|webp|gif|svg|avif|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)~?$/i;

export function isMachineProbePath(normPath: string): boolean {
    const lower = normPath.toLowerCase();
    if (lower.startsWith('/.well-known/') || lower === '/.well-known') return true;
    if (lower === '/.env' || lower === '/.git' || lower.startsWith('/.git/') || lower === '/.htaccess') return true;
    if (lower === '/_environment' || lower.endsWith('/_environment') || lower.includes('.php/')) return true;
    return MACHINE_PROBE_EXT_RE.test(normPath);
}

export function buildMachineProbe404Response(
    c: any,
    normPath: string,
    reqMethod: string
): Response {
    const acceptHdr = (c.req.header('accept') || '').toLowerCase();
    const isJsonProbe = normPath.toLowerCase().endsWith('.json') || (acceptHdr.includes('application/json') && !acceptHdr.includes('text/html'));
    const probeHeaders = new Headers({
        'X-Edge-Cache': 'MISS',
        'Content-Type': isJsonProbe ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'public, max-age=60'
    });
    return finishMethodResponse(reqMethod, new Response(isJsonProbe ? '{"error":"Not Found"}' : 'Not Found', {
        status: 404,
        headers: probeHeaders
    }));
}

export function buildRobotsResponse(
    site: Site,
    host: string,
    providerName: string,
    copyrightText: string,
    isWhitelabel: boolean,
    cacheTag = 'HIT-ROBOTS'
): Response {
    const primaryDomain = resolveEffectiveDomain(site.primary_domain, host);
    const defaultRobotsTxt = `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: ${buildAbsoluteUrl('/sitemap.xml', primaryDomain)}`;
    let robotsBody = (site.robots_txt && site.robots_txt.trim())
        ? site.robots_txt.trim().replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
        : defaultRobotsTxt;
    if (robotsBody.includes('Sitemap:')) {
        robotsBody = robotsBody.replace(/Sitemap:\s*(\S+)/g, (_m, sUrl) => {
            if (sUrl.startsWith('/') || sUrl.includes('://*') || sUrl.includes('localhost')) {
                return `Sitemap: ${buildAbsoluteUrl('/sitemap.xml', primaryDomain)}`;
            }
            return `Sitemap: ${sUrl}`;
        });
    }
    const siteDefaultRobots = site.settings?.seo?.robots || 'index, follow';
    const robotsHeaders = makeVisitorHeaders(providerName, copyrightText, cacheTag, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Robots-Tag': siteDefaultRobots
    }, isWhitelabel);
    return new Response(robotsBody, { status: 200, headers: robotsHeaders });
}

export function parseVisitorFastPathAuth(c: any): {
    cookieHeader: string;
    hasSessionAuth: boolean;
    reqUrl: URL;
    bypassEdgeCache: boolean;
    mustDeferToVisitor: boolean;
} {
    const cookieHeader = c.req.header('cookie') || '';
    const sessionToken = getCookieValue(cookieHeader, 'edge_session');
    const hasValidSessionShape = Boolean(sessionToken && sessionToken.length >= 16);
    const cfJwtHdr = c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion');
    const hasCfAccess = Boolean(
        (c.env as any)?.CF_ACCESS_TEAM_NAME
        && (c.env as any)?.CF_ACCESS_AUD
        && cfJwtHdr
        && cfJwtHdr.split('.').length === 3
        && getCookieValue(cookieHeader, 'edge_no_auto_cfa') !== '1'
    );
    const hasSessionAuth = hasValidSessionShape || hasCfAccess;
    const reqUrl: URL = c.get('reqUrl' as any) || new URL(c.req.url);
    const rawPreviewToken = (reqUrl.searchParams.get('preview_token') || '').trim();
    const wantsPreview = isPreviewRequest(c);
    const mustDeferToVisitor = Boolean(
        rawPreviewToken
        || (hasSessionAuth && (wantsPreview || cookieHeader.includes('edge_active_site=')))
    );
    const bypassEdgeCache = hasSessionAuth
        || Boolean(getCookieValue(cookieHeader, D1_BOOKMARK_COOKIE))
        || cookieHeader.includes('edge_unlock_');
    return { cookieHeader, hasSessionAuth, reqUrl, bypassEdgeCache, mustDeferToVisitor };
}

export function evaluateVisitorPathEnvelope(c: any, site: Site, reqUrl: URL, host: string) {
    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const hasExplicitLocalePrefix = Boolean(c.get('locale'));
    const locale = c.get('locale') || siteDefaultLocale;
    const rawPathname = decodeRoutePathname(c.get('actualPath') || reqUrl.pathname || '/');
    const cls = classifyVisitorPath(rawPathname);

    const reqPathHasTrailingSlash = (reqUrl.pathname || '/').length > 1 && (reqUrl.pathname || '/').endsWith('/');
    const trimmedDiscoveryPath = (rawPathname.replace(/\/+$/, '') || '/').toLowerCase();
    const cleanDiscoveryPath = trimmedDiscoveryPath.startsWith('/') ? trimmedDiscoveryPath : `/${trimmedDiscoveryPath}`;
    if (reqPathHasTrailingSlash && DISCOVERY_SYSTEM_FILE_PATHS.has(cleanDiscoveryPath)) {
        return null;
    }

    const siteDefaultRobots = site.settings?.seo?.robots || 'index, follow';
    const aggMeta = resolveAggregateMeta(
        cls.isSitemapReq, cls.isSearchIndexReq, cls.isFeedXmlReq, cls.isRssXmlReq, cls.isFeedJsonReq, cls.isLlmTxtReq, siteDefaultRobots
    );
    if ((cls.isRobotsReq || aggMeta.isAgg) && hasExplicitLocalePrefix) {
        if (!cls.isFeedXmlReq && !cls.isRssXmlReq && !cls.isFeedJsonReq) {
            return null;
        }
        const supportedSet = new Set(getSiteSupportedLocales(site).map(l => normalizeLocaleCode(l).toLowerCase()));
        if (!supportedSet.has(normalizeLocaleCode(locale).toLowerCase())) {
            return null;
        }
    }

    const routeCtx = buildVisitorRouteContext(c, reqUrl, host, cls.normPath, locale, siteDefaultLocale, false);
    return {
        siteDefaultLocale,
        hasExplicitLocalePrefix,
        locale,
        ...cls,
        aggMeta,
        ...routeCtx
    };
}

export function buildVisitorCspHeader(site?: Site | null): string {
    if (!resolveValidAnalyticsId(site?.settings)) {
        return VISITOR_CSP_HEADER;
    }
    return `default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https: blob:; connect-src 'self' https://cloudflareinsights.com https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com https://www.googletagmanager.com; ${VISITOR_CSP_TAIL}`;
}

// Restrict recorded POP purge origins to the site's declared host(s) or platform preview hosts so wildcard Host headers cannot poison edge_origins.
export function isTrustedSiteOriginHost(site: Site, candidateHost: string): boolean {
    const cleanHost = normalizeHostKey(candidateHost);
    if (!cleanHost) return false;
    const primaryNorm = normalizeHostKey(site.primary_domain);
    const seoDomainNorm = normalizeHostKey(site.settings?.seo?.sitemap_domain);
    if (primaryNorm && primaryNorm !== '*' && !isLocalHost(primaryNorm)) {
        if (cleanHost === primaryNorm || (seoDomainNorm && cleanHost === seoDomainNorm)) return true;
        return cleanHost.endsWith('.workers.dev') || cleanHost.endsWith('.pages.dev');
    }
    return isLocalHost(cleanHost)
        || (seoDomainNorm ? cleanHost === seoDomainNorm : false)
        || cleanHost.endsWith('.workers.dev')
        || cleanHost.endsWith('.pages.dev');
}

export function trackTrustedEdgeOrigin(
    site: Site,
    protocol: string,
    cacheHost: string
): boolean {
    if (!isTrustedSiteOriginHost(site, cacheHost)) return false;
    return recordEdgeCacheOrigin(site.id, `${protocol}//${cacheHost}`);
}

export function sanitizeHeaderBrand(raw: string | undefined, fallback: string, isWhitelabel: boolean): string {
    const ascii = String(raw || '')
        .replace(/©/g, 'Copyright')
        .replace(/[^\x20-\x7E]/g, '')
        .trim();
    if (ascii) return ascii;
    return isWhitelabel ? '' : fallback;
}

export function makeVisitorHeaders(
    provider: string,
    copyright: string,
    cacheTag: string,
    extra: Record<string, string> = {},
    isWhitelabel = false
): Headers {
    const safeProvider = sanitizeHeaderBrand(provider, 'Walnut Edge CMS', isWhitelabel);
    const safeCopyright = sanitizeHeaderBrand(copyright, 'Copyright Walnut Edge CMS', isWhitelabel);
    const base: Record<string, string> = {
        'X-Edge-Cache': cacheTag,
        ...extra
    };
    if (safeProvider) base['X-Provider'] = safeProvider;
    if (safeCopyright) base['X-Copyright'] = safeCopyright;
    return new Headers(base);
}

export function makeHtmlHeaders(
    provider: string,
    copyright: string,
    cacheTag: string,
    etag: string,
    ver: string | number,
    bypassCache = false,
    isWhitelabel = false,
    robotsTag = 'index, follow',
    cspHeader = VISITOR_CSP_HEADER,
    htmlCacheControl = DEFAULT_HTML_CACHE_CONTROL
): Headers {
    return makeVisitorHeaders(provider, copyright, cacheTag, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': bypassCache ? 'private, no-store, no-cache, must-revalidate' : htmlCacheControl,
        'ETag': etag,
        'Content-Security-Policy': cspHeader,
        'X-Route-Version': String(ver),
        'X-Robots-Tag': robotsTag
    }, isWhitelabel);
}

export function extractMetaRobotsTag(html?: string | null, fallback = 'index, follow'): string {
    if (!html) return fallback;
    const m = html.match(/<meta\s+name=["']robots["']\s+content=["']([^"']+)["']/i);
    return (m && m[1]) ? m[1].trim() : fallback;
}

function stripInternalEdgeHeaders(headers: Headers): void {
    headers.delete('X-Edge-Client-CC');
    headers.delete('X-Edge-Cached-At');
    headers.delete('X-Edge-Site-Ver');
    headers.delete('X-Edge-Translation-Fallback');
    headers.delete('X-Edge-Force-Https');
    headers.delete('X-Edge-Swr-Ttl');
    headers.delete('X-Edge-Zero-D1-Ttl');
    headers.delete('X-Edge-Default-Locale');
}

export function cloneForEdgeCache(
    res: Response,
    isTranslationFallback = false,
    siteUpdatedAt?: string | null,
    meta?: EdgeCacheMetaOptions
): Response {
    const h = new Headers(res.headers);
    const clientCc = h.get('Cache-Control');
    if (clientCc) {
        h.set('X-Edge-Client-CC', clientCc);
    }
    // Store POP entry with full SWR grace TTL (or explicit short TTL for 404) so caches.default does not evict at s-maxage=60 before EDGE-STALE triggers.
    h.set('Cache-Control', meta?.storageMaxAgeSeconds ? `public, max-age=${meta.storageMaxAgeSeconds}` : EDGE_CACHE_STORAGE_CC);
    h.set('X-Edge-Cached-At', String(Date.now()));
    const siteVer = typeof siteUpdatedAt === 'string' ? siteUpdatedAt.trim() : '';
    if (siteVer) {
        h.set('X-Edge-Site-Ver', siteVer);
    } else {
        h.delete('X-Edge-Site-Ver');
    }
    if (isTranslationFallback) {
        h.set('X-Edge-Translation-Fallback', '1');
    } else {
        h.delete('X-Edge-Translation-Fallback');
    }
    if (meta?.forceHttps !== undefined) {
        h.set('X-Edge-Force-Https', meta.forceHttps ? '1' : '0');
    }
    if (meta?.swrTtlSeconds !== undefined) {
        h.set('X-Edge-Swr-Ttl', String(normalizeEdgeSwrTtlSeconds(meta.swrTtlSeconds)));
    }
    if (meta?.zeroD1TtlSeconds !== undefined) {
        h.set('X-Edge-Zero-D1-Ttl', String(normalizeEdgeZeroD1TtlSeconds(meta.zeroD1TtlSeconds)));
    }
    if (meta?.defaultLocale) {
        h.set('X-Edge-Default-Locale', meta.defaultLocale);
    }
    return new Response(res.body, { status: res.status, headers: h });
}

export function decodeRoutePathname(rawPath: string): string {
    if (!rawPath || !rawPath.includes('%')) return rawPath;
    return rawPath.split('/').map((seg) => {
        if (!seg || !seg.includes('%')) return seg;
        try {
            const dec = decodeURIComponent(seg);
            if (dec.includes('/') || dec.includes('\\') || dec === '.' || dec === '..') return seg;
            return dec;
        } catch {
            return seg;
        }
    }).join('/');
}

export function resolveAggregateMeta(
    isSitemapReq: boolean,
    isSearchIndexReq: boolean,
    isFeedXmlReq: boolean,
    isRssXmlReq: boolean,
    isFeedJsonReq: boolean,
    isLlmTxtReq: boolean,
    siteDefaultRobots: string
) {
    const isAgg = isSitemapReq || isSearchIndexReq || isFeedXmlReq || isRssXmlReq || isFeedJsonReq || isLlmTxtReq;
    const contentType = isLlmTxtReq
        ? 'text/plain; charset=utf-8'
        : isSearchIndexReq
            ? 'application/json; charset=utf-8'
            : isFeedJsonReq
                ? 'application/feed+json; charset=utf-8'
                : (isFeedXmlReq || isRssXmlReq)
                    ? 'application/rss+xml; charset=utf-8'
                    : 'application/xml; charset=utf-8';
    return {
        isAgg,
        contentType,
        robotsTag: isSearchIndexReq ? 'noindex, follow' : siteDefaultRobots
    };
}

export function finishMethodResponse(reqMethod: string, res: Response): Response {
    if (reqMethod === 'HEAD' && res.body !== null) {
        return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    return res;
}

export function classifyVisitorPath(rawPathname: string) {
    const isSitemapReq = rawPathname === '/sitemap.xml' || rawPathname === 'sitemap.xml';
    const isFeedXmlReq = rawPathname === '/feed.xml' || rawPathname === 'feed.xml';
    const isRssXmlReq = rawPathname === '/rss.xml' || rawPathname === 'rss.xml';
    const isFeedJsonReq = rawPathname === '/feed.json' || rawPathname === 'feed.json';
    const isSearchIndexReq = rawPathname === '/search-index.json' || rawPathname === 'search-index.json';
    const isLlmTxtReq = rawPathname === '/llm.txt' || rawPathname === 'llm.txt' || rawPathname === '/llms.txt' || rawPathname === 'llms.txt';
    const isRobotsReq = rawPathname === '/robots.txt' || rawPathname === 'robots.txt';
    const normPath = isSitemapReq
        ? '/sitemap.xml'
        : isSearchIndexReq
            ? '/search-index.json'
            : isFeedXmlReq
                ? '/feed.xml'
                : isRssXmlReq
                    ? '/rss.xml'
                    : isFeedJsonReq
                        ? '/feed.json'
                        : isLlmTxtReq
                            ? (rawPathname.includes('llms.txt') ? '/llms.txt' : '/llm.txt')
                            : (isRobotsReq ? '/robots.txt' : normalizeRoutePath(rawPathname));
    return {
        isSitemapReq,
        isFeedXmlReq,
        isRssXmlReq,
        isFeedJsonReq,
        isSearchIndexReq,
        isLlmTxtReq,
        isRobotsReq,
        normPath
    };
}

export function buildVisitorRouteContext(
    c: any,
    reqUrl: URL,
    host: string,
    normPath: string,
    locale: string,
    siteDefaultLocale: string,
    isPreview = false
) {
    const localizedReqPath = buildLocalizedRoutePath(normPath, locale, siteDefaultLocale);
    const rawReqPathname = reqUrl.pathname || '/';
    const decodedReqPathname = decodeRoutePathname(rawReqPathname);
    const hasTrailingSlash = rawReqPathname !== '/' && rawReqPathname.endsWith('/');
    const edgeKeyPath = normalizeRoutePath(decodedReqPathname);
    // Bypass canonical POP/site_routes fast-paths when the request path carries a non-canonical or redundant default-locale prefix.
    const isPathCanonicalMatch = edgeKeyPath === localizedReqPath;
    const isLocaleHomeTrailingSlash = normPath === '/' && hasTrailingSlash;
    const trailingSlashRedirectTarget = encodeAsciiHeaderValue(`${edgeKeyPath}${reqUrl.search || ''}`);
    const TRAILING_SLASH_REDIRECT_STATUS = 301 as const;
    const redirectTrailingSlashIfAllowed = (forceTemporary = false) => {
        if (!hasTrailingSlash || isPreview || edgeKeyPath === decodedReqPathname) return null;
        // Homepage variants (//, /en/, /zh/), non-canonical/redundant locale prefixes, and translation fallbacks must use 302 + no-store (never 301).
        const useTemporary = forceTemporary || isLocaleHomeTrailingSlash || !isPathCanonicalMatch;
        const targetPath = !isPathCanonicalMatch ? localizedReqPath : edgeKeyPath;
        const targetUrl = encodeAsciiHeaderValue(`${targetPath}${reqUrl.search || ''}`);
        if (!useTemporary) {
            return c.redirect(trailingSlashRedirectTarget, TRAILING_SLASH_REDIRECT_STATUS);
        }
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        c.header('Pragma', 'no-cache');
        return c.redirect(targetUrl, 302);
    };
    const cacheHost = normalizeHostKey(host) || reqUrl.host;
    const edgeCacheKey = new Request(`${reqUrl.protocol}//${cacheHost}${encodeAsciiHeaderValue(edgeKeyPath)}`, { method: 'GET' });
    return {
        localizedReqPath,
        edgeKeyPath,
        isPathCanonicalMatch,
        redirectTrailingSlashIfAllowed,
        cacheHost,
        edgeCacheKey
    };
}

const SWR_INFLIGHT_TTL_MS = 15_000;
const swrInFlightByUrl = new Map<string, number>();

function tryAcquireSwrRevalidationSlot(cacheUrl: string): boolean {
    const now = Date.now();
    const prev = swrInFlightByUrl.get(cacheUrl);
    if (prev && now < prev) return false;
    if (swrInFlightByUrl.size >= 256) {
        for (const [k, exp] of swrInFlightByUrl.entries()) {
            if (now >= exp) swrInFlightByUrl.delete(k);
        }
        if (swrInFlightByUrl.size >= 256) {
            const oldest = swrInFlightByUrl.keys().next().value;
            if (oldest !== undefined) swrInFlightByUrl.delete(oldest);
        }
    }
    swrInFlightByUrl.set(cacheUrl, now + SWR_INFLIGHT_TTL_MS);
    return true;
}

export async function matchEdgeCacheSwrHit(params: {
    c: any;
    site?: Site | null;
    reqMethod: string;
    edgeCache: any;
    edgeCacheKey: Request;
    prefetchedEdgeHit?: Response | null;
    isRobotsReq: boolean;
    isAgg: boolean;
    redirectTrailingSlashIfAllowed: (forceTemporary?: boolean) => Response | null;
    timing?: any;
    onStale?: () => void;
}): Promise<Response | null> {
    const {
        c, site, reqMethod, edgeCache, edgeCacheKey, prefetchedEdgeHit, isRobotsReq, isAgg,
        redirectTrailingSlashIfAllowed, timing, onStale
    } = params;
    const tEdgeStart = performance.now();
    try {
        const edgeHit = prefetchedEdgeHit !== undefined ? prefetchedEdgeHit : await edgeCache.match(edgeCacheKey);
        if (!edgeHit) return null;
        const cachedAt = Number(edgeHit.headers.get('X-Edge-Cached-At') || '0');
        const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : 0;
        if (ageMs > EDGE_SWR_GRACE_MS) return null;

        const cachedSiteVer = (edgeHit.headers.get('X-Edge-Site-Ver') || '').trim();
        const currentSiteVer = typeof site?.updated_at === 'string' ? site.updated_at.trim() : '';
        const siteVerChanged = Boolean(cachedSiteVer && currentSiteVer && cachedSiteVer !== currentSiteVer);
        const hasSiteVerMatch = Boolean(cachedSiteVer && currentSiteVer && cachedSiteVer === currentSiteVer);
        const effectiveFreshMs = resolveEdgeSwrFreshMs(site, { isRobotsReq, isAgg, hasSiteVerMatch });

        const isEdgeTranslationFallback = edgeHit.headers.get('X-Edge-Translation-Fallback') === '1';
        if (!isRobotsReq && !isAgg) {
            const slashRedirect = redirectTrailingSlashIfAllowed(isEdgeTranslationFallback);
            if (slashRedirect) return slashRedirect;
        }
        // Respect per-route POP purge isolation within the 5m fresh window; beyond 5m, any site-wide watermark bump triggers immediate revalidation.
        const isStale = ageMs > effectiveFreshMs || (siteVerChanged && ageMs > EDGE_SWR_FRESH_MS);
        const edgeHeaders = new Headers(edgeHit.headers);
        const clientCc = edgeHeaders.get('X-Edge-Client-CC');
        if (clientCc) {
            edgeHeaders.set('Cache-Control', clientCc);
        } else if (!isRobotsReq && !isAgg) {
            edgeHeaders.set('Cache-Control', DEFAULT_HTML_CACHE_CONTROL);
        }
        stripInternalEdgeHeaders(edgeHeaders);
        edgeHeaders.set('X-Edge-Cache', isStale ? 'EDGE-STALE' : 'EDGE-HIT');
        if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);

        if (isStale && onStale && tryAcquireSwrRevalidationSlot(edgeCacheKey.url)) {
            onStale();
        }

        const ifNoneMatchEdge = c.req.header('if-none-match');
        const edgeEtag = edgeHeaders.get('ETag');
        if (!isStale && edgeHit.status === 200 && ifNoneMatchEdge && edgeEtag && ifNoneMatchEdge === edgeEtag) {
            edgeHeaders.set('X-Edge-Cache', 'HIT-304-VERSION');
            return new Response(null, { status: 304, headers: edgeHeaders });
        }
        return finishMethodResponse(reqMethod, new Response(edgeHit.body, { status: edgeHit.status, headers: edgeHeaders }));
    } catch {
        return null;
    }
}

/**
 * Cold-isolate zero-D1 POP cache fast lane (Path A + configurable trust window):
 * Strictly serves hits within the configured trust window (default 60s HTML/404, >=300s aggregates, 6h /robots.txt;
 * 0 disables 0-D1 across all routes). Beyond the window, returns null so edge-hit.ts runs synchronous Path B scalar check.
 */
export function tryServeZeroD1EdgeHit(params: {
    c: any;
    host: string;
    reqUrl: URL;
    reqMethod: string;
    prefetchedEdgeHit: Response;
    preRawPathname: string;
    timing?: any;
}): Response | null {
    const {
        c, host, reqUrl, reqMethod, prefetchedEdgeHit, preRawPathname, timing
    } = params;
    const tEdgeStart = performance.now();
    try {
        const cachedDefaultLocale = (prefetchedEdgeHit.headers.get('X-Edge-Default-Locale') || '').trim();
        const cachedAtRaw = prefetchedEdgeHit.headers.get('X-Edge-Cached-At');
        if (!cachedDefaultLocale || !cachedAtRaw) return null;

        const cachedAt = Number(cachedAtRaw);
        const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : 0;
        if (ageMs > EDGE_SWR_GRACE_MS) return null;

        const rawReqPathname = reqUrl.pathname || '/';
        const reqPathHasTrailingSlash = rawReqPathname.length > 1 && rawReqPathname.endsWith('/');
        const trimmedDiscoveryPath = (preRawPathname.replace(/\/+$/, '') || '/').toLowerCase();
        const cleanDiscoveryPath = trimmedDiscoveryPath.startsWith('/') ? trimmedDiscoveryPath : `/${trimmedDiscoveryPath}`;
        if (reqPathHasTrailingSlash && DISCOVERY_SYSTEM_FILE_PATHS.has(cleanDiscoveryPath)) {
            return null;
        }

        const cls = classifyVisitorPath(preRawPathname);
        const isAgg = cls.isSitemapReq || cls.isSearchIndexReq || cls.isFeedXmlReq || cls.isRssXmlReq || cls.isFeedJsonReq || cls.isLlmTxtReq;
        const cfgZeroD1Sec = normalizeEdgeZeroD1TtlSeconds(prefetchedEdgeHit.headers.get('X-Edge-Zero-D1-Ttl'));
        const effectiveZeroD1Ms = resolveEffectiveZeroD1Ms(cfgZeroD1Sec, {
            isRobotsReq: cls.isRobotsReq,
            isAgg,
            is404: prefetchedEdgeHit.status === 404
        });
        if (effectiveZeroD1Ms <= 0 || ageMs > effectiveZeroD1Ms) return null;

        const forceHttpsFlag = prefetchedEdgeHit.headers.get('X-Edge-Force-Https');
        if (forceHttpsFlag === '1' && reqUrl.protocol === 'http:' && !isLocalHost(host)) {
            const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;
            const target = `https://${host}${normalizeRoutePath(rawReqPathname)}${reqUrl.search || ''}`;
            return c.redirect(encodeAsciiHeaderValue(target), FORCE_HTTPS_REDIRECT_STATUS);
        }

        const locale = c.get('locale') || cachedDefaultLocale;
        const routeCtx = buildVisitorRouteContext(c, reqUrl, host, cls.normPath, locale, cachedDefaultLocale, false);
        if (!routeCtx.isPathCanonicalMatch) return null;

        if (prefetchedEdgeHit.status === 404) {
            if (reqUrl.search || reqPathHasTrailingSlash) return null;
            const edgeHeaders = new Headers(prefetchedEdgeHit.headers);
            const clientCc = edgeHeaders.get('X-Edge-Client-CC');
            edgeHeaders.set('Cache-Control', clientCc || 'public, max-age=60');
            stripInternalEdgeHeaders(edgeHeaders);
            edgeHeaders.set('X-Edge-Cache', 'EDGE-HIT');
            if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);
            return finishMethodResponse(reqMethod, new Response(prefetchedEdgeHit.body, { status: 404, headers: edgeHeaders }));
        }

        if (prefetchedEdgeHit.status !== 200) return null;

        const isTranslationFallback = prefetchedEdgeHit.headers.get('X-Edge-Translation-Fallback') === '1';
        if (!cls.isRobotsReq && !isAgg) {
            const slashRedirect = routeCtx.redirectTrailingSlashIfAllowed(isTranslationFallback);
            if (slashRedirect) return slashRedirect;
        }

        const edgeHeaders = new Headers(prefetchedEdgeHit.headers);
        const clientCc = edgeHeaders.get('X-Edge-Client-CC');
        if (clientCc) {
            edgeHeaders.set('Cache-Control', clientCc);
        } else if (!cls.isRobotsReq && !isAgg) {
            edgeHeaders.set('Cache-Control', DEFAULT_HTML_CACHE_CONTROL);
        }
        stripInternalEdgeHeaders(edgeHeaders);
        edgeHeaders.set('X-Edge-Cache', 'EDGE-HIT');
        if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);

        const ifNoneMatchEdge = c.req.header('if-none-match');
        const edgeEtag = edgeHeaders.get('ETag');
        if (ifNoneMatchEdge && edgeEtag && ifNoneMatchEdge === edgeEtag) {
            edgeHeaders.set('X-Edge-Cache', 'HIT-304-VERSION');
            return new Response(null, { status: 304, headers: edgeHeaders });
        }
        return finishMethodResponse(reqMethod, new Response(prefetchedEdgeHit.body, { status: 200, headers: edgeHeaders }));
    } catch {
        return null;
    }
}

/**
 * Synchronous Path B validator for cold POP hits beyond the 0-D1 trust window:
 * Uses the 6-scalar zero-JSON.parse probe to immediately block maintenance/internal mode, enforce HTTPS/locale,
 * and return EDGE-HIT (200/304) with zero Response.clone()/edgeCache.put()/waitUntil when the site watermark is unchanged.
 */
export function serveEdgeHitWithScalarProbe(params: {
    c: any;
    probe: SiteEdgeScalarProbe;
    host: string;
    reqUrl: URL;
    reqMethod: string;
    edgeCacheKey: Request;
    prefetchedEdgeHit: Response;
    preRawPathname: string;
    timing?: any;
    onStale?: (meta: {
        isRobotsReq: boolean;
        isAgg: boolean;
        normPath: string;
        hasExplicitLocalePrefix: boolean;
        locale: string;
        defaultLocale: string;
        localizedReqPath: string;
        edgeKeyPath: string;
    }) => void;
}): { response?: Response; evictAndDefer?: boolean; defer?: boolean } {
    const {
        c, probe, host, reqUrl, reqMethod, edgeCacheKey, prefetchedEdgeHit, preRawPathname, timing, onStale
    } = params;
    const tEdgeStart = performance.now();
    try {
        const rawReqPathname = reqUrl.pathname || '/';
        const forceHttpsEnabled = probe.force_https !== false && probe.force_https !== 0 && probe.primary_domain !== '*' && !isLocalHost(host);
        if (forceHttpsEnabled && reqUrl.protocol === 'http:') {
            const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;
            const target = `https://${host}${normalizeRoutePath(rawReqPathname)}${reqUrl.search || ''}`;
            return { response: c.redirect(encodeAsciiHeaderValue(target), FORCE_HTTPS_REDIRECT_STATUS) };
        }

        const isInternalOrMaintenance = probe.site_mode === 'internal'
            || probe.site_mode === 'maintenance'
            || Number(probe.maintenance_mode) === 1
            || probe.maintenance_mode === true;
        if (isInternalOrMaintenance) {
            return { evictAndDefer: true };
        }

        const reqPathHasTrailingSlash = rawReqPathname.length > 1 && rawReqPathname.endsWith('/');
        const trimmedDiscoveryPath = (preRawPathname.replace(/\/+$/, '') || '/').toLowerCase();
        const cleanDiscoveryPath = trimmedDiscoveryPath.startsWith('/') ? trimmedDiscoveryPath : `/${trimmedDiscoveryPath}`;
        if (reqPathHasTrailingSlash && DISCOVERY_SYSTEM_FILE_PATHS.has(cleanDiscoveryPath)) {
            return { defer: true };
        }

        const cls = classifyVisitorPath(preRawPathname);
        const isAgg = cls.isSitemapReq || cls.isSearchIndexReq || cls.isFeedXmlReq || cls.isRssXmlReq || cls.isFeedJsonReq || cls.isLlmTxtReq;
        const defaultLocale = probe.default_locale || 'zh-CN';
        const hasExplicitLocalePrefix = Boolean(c.get('locale'));
        const locale = c.get('locale') || defaultLocale;
        const routeCtx = buildVisitorRouteContext(c, reqUrl, host, cls.normPath, locale, defaultLocale, false);
        if (!routeCtx.isPathCanonicalMatch) {
            return { defer: true };
        }

        const cachedAt = Number(prefetchedEdgeHit.headers.get('X-Edge-Cached-At') || '0');
        const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : 0;
        if (ageMs > EDGE_SWR_GRACE_MS) return { defer: true };

        if (prefetchedEdgeHit.status === 404) {
            if (reqUrl.search || reqPathHasTrailingSlash || ageMs > EDGE_404_CACHE_TTL_SECONDS * 1000) {
                return { defer: true };
            }
            const edgeHeaders = new Headers(prefetchedEdgeHit.headers);
            const clientCc = edgeHeaders.get('X-Edge-Client-CC');
            edgeHeaders.set('Cache-Control', clientCc || 'public, max-age=60');
            stripInternalEdgeHeaders(edgeHeaders);
            edgeHeaders.set('X-Edge-Cache', 'EDGE-HIT');
            if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);
            return { response: finishMethodResponse(reqMethod, new Response(prefetchedEdgeHit.body, { status: 404, headers: edgeHeaders })) };
        }

        if (prefetchedEdgeHit.status !== 200) return { defer: true };

        const isTranslationFallback = prefetchedEdgeHit.headers.get('X-Edge-Translation-Fallback') === '1';
        if (!cls.isRobotsReq && !isAgg) {
            const slashRedirect = routeCtx.redirectTrailingSlashIfAllowed(isTranslationFallback);
            if (slashRedirect) return { response: slashRedirect };
        }

        const cachedSiteVer = (prefetchedEdgeHit.headers.get('X-Edge-Site-Ver') || '').trim();
        const currentSiteVer = typeof probe.updated_at === 'string' ? probe.updated_at.trim() : '';
        const siteVerChanged = Boolean(cachedSiteVer && currentSiteVer && cachedSiteVer !== currentSiteVer);
        const hasSiteVerMatch = Boolean(cachedSiteVer && currentSiteVer && cachedSiteVer === currentSiteVer);
        const effectiveFreshMs = resolveEdgeSwrFreshMsFromConfig(probe.edge_swr_ttl_seconds, {
            isRobotsReq: cls.isRobotsReq,
            isAgg,
            hasSiteVerMatch
        });
        const isStale = ageMs > effectiveFreshMs || (siteVerChanged && ageMs > EDGE_SWR_FRESH_MS);

        const edgeHeaders = new Headers(prefetchedEdgeHit.headers);
        const clientCc = edgeHeaders.get('X-Edge-Client-CC');
        if (clientCc) {
            edgeHeaders.set('Cache-Control', clientCc);
        } else if (!cls.isRobotsReq && !isAgg) {
            edgeHeaders.set('Cache-Control', DEFAULT_HTML_CACHE_CONTROL);
        }
        stripInternalEdgeHeaders(edgeHeaders);
        edgeHeaders.set('X-Edge-Cache', isStale ? 'EDGE-STALE' : 'EDGE-HIT');
        if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);

        if (isStale && onStale && tryAcquireSwrRevalidationSlot(edgeCacheKey.url)) {
            onStale({
                isRobotsReq: cls.isRobotsReq,
                isAgg,
                normPath: cls.normPath,
                hasExplicitLocalePrefix,
                locale,
                defaultLocale,
                localizedReqPath: routeCtx.localizedReqPath,
                edgeKeyPath: routeCtx.edgeKeyPath
            });
        }

        const ifNoneMatchEdge = c.req.header('if-none-match');
        const edgeEtag = edgeHeaders.get('ETag');
        if (!isStale && ifNoneMatchEdge && edgeEtag && ifNoneMatchEdge === edgeEtag) {
            edgeHeaders.set('X-Edge-Cache', 'HIT-304-VERSION');
            return { response: new Response(null, { status: 304, headers: edgeHeaders }) };
        }
        return { response: finishMethodResponse(reqMethod, new Response(prefetchedEdgeHit.body, { status: 200, headers: edgeHeaders })) };
    } catch {
        return { defer: true };
    }
}

export async function serveCompiledSiteRouteHit(params: {
    c: any;
    site: Site;
    routeRow: SiteRouteRow;
    routeVis: string;
    normPath: string;
    locale: string;
    siteDefaultLocale: string;
    localizedReqPath: string;
    reqUrl: URL;
    cacheHost: string;
    edgeCache: any;
    edgeCacheKey: Request;
    executionCtx: any;
    bypassEdgeCache: boolean;
    hasUser: boolean;
    providerName: string;
    copyrightText: string;
    isWhitelabel: boolean;
    reqMethod: string;
    redirectTrailingSlashIfAllowed: (forceTemporary?: boolean) => Response | null;
}): Promise<Response | null> {
    const {
        c, site, routeRow, routeVis, normPath, locale, siteDefaultLocale,
        localizedReqPath, reqUrl, cacheHost, edgeCache, edgeCacheKey, executionCtx,
        bypassEdgeCache, hasUser, providerName, copyrightText, isWhitelabel,
        reqMethod, redirectTrailingSlashIfAllowed
    } = params;
    const isSensitiveRoute = routeVis === 'password' || routeVis === 'private';
    const renderedHtml = routeRow.rendered_html || '';
    const shouldBypassCachedHtml = isSensitiveRoute
        || !renderedHtml
        || (normPath === '/' && (!routeRow.entity_id || routeRow.entity_id === 'home' || routeRow.entity_type === 'home'))
        || renderedHtml.includes('edge-component-fallback')
        || renderedHtml.trim().startsWith('[');
    const isLocaleMatch = normalizeLocaleCode(routeRow.locale || siteDefaultLocale) === normalizeLocaleCode(locale);

    if (!(isLocaleMatch || (normPath === '/404' && routeRow.entity_type === 'error')) || hasUser || routeRow.is_dirty !== 0 || !routeRow.rendered_html || shouldBypassCachedHtml) {
        return null;
    }

    const routeStatus = normPath === '/404' ? 404 : (normPath === '/500' ? 500 : (normPath === '/503' || normPath === '/maintenance' ? 503 : (routeRow.status_code || 200)));
    const isFallbackRoute = routeRow.entity_type === 'fallback';
    if (routeStatus === 200 && !['/404', '/500', '/503', '/maintenance'].includes(normPath)) {
        const slashRedirect = redirectTrailingSlashIfAllowed(isFallbackRoute);
        if (slashRedirect) return slashRedirect;
    }
    const siteDefaultRobots = site.settings?.seo?.robots || 'index, follow';
    let hitRobotsTag = routeStatus !== 200 ? 'noindex, nofollow' : extractMetaRobotsTag(routeRow.rendered_html, siteDefaultRobots);
    if (routeStatus === 200 && (routeVis === 'unlisted' || isFallbackRoute)) {
        hitRobotsTag = resolveMostRestrictiveRobots(hitRobotsTag, 'noindex, follow');
    }
    const routeVersionToken = `v${routeRow.version || 1}_${String(routeRow.updated_at || site.updated_at || '1').replace(/\s+/g, '_')}`;
    const routeEtag = encodeAsciiHeaderValue(`W/"${site.id}-${localizedReqPath}-${routeVersionToken}"`);
    const siteCspHeader = buildVisitorCspHeader(site);

    const ifNoneMatch = c.req.header('if-none-match');
    const htmlCc = buildHtmlCacheControl(site);
    if (ifNoneMatch && ifNoneMatch === routeEtag) {
        return new Response(null, {
            status: 304,
            headers: makeHtmlHeaders(providerName, copyrightText, bypassEdgeCache ? 'BYPASS' : 'HIT-304-VERSION', routeEtag, routeRow.version || 1, bypassEdgeCache, isWhitelabel, hitRobotsTag, siteCspHeader, htmlCc)
        });
    }

    const hitHeaders = makeHtmlHeaders(providerName, copyrightText, bypassEdgeCache ? 'BYPASS' : 'HIT', routeEtag, routeRow.version || 1, bypassEdgeCache, isWhitelabel, hitRobotsTag, siteCspHeader, htmlCc);
    const hitHtml = applyPublicAssetDomainToHtml(routeRow.rendered_html, c.env?.PUBLIC_ASSETS_DOMAIN);
    const hitRes = new Response(hitHtml, { status: routeStatus, headers: hitHeaders });
    if (!bypassEdgeCache && routeStatus === 200 && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
        executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(hitRes.clone(), isFallbackRoute, site.updated_at, buildEdgeCacheMeta(site, cacheHost))).catch(() => {}));
    }
    return finishMethodResponse(reqMethod, hitRes);
}

/**
 * Shared site-envelope preparation for both edge-hit.ts and fast-path.ts:
 * parses settings, enforces force_https and maintenance bypass, and computes the canonical path envelope.
 */
export function prepareVisitorSiteEnvelope(
    c: any,
    site: Site,
    reqUrl: URL,
    host: string
): { redirect?: Response; envCtx?: ReturnType<typeof evaluateVisitorPathEnvelope> } {
    site.settings = parseJson<Record<string, any>>(site.settings, {});
    c.set('site', site);

    const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;
    const forceHttpsTarget = buildForceHttpsRedirectUrl(c, site, normalizeRoutePath(reqUrl.pathname || '/'));
    if (forceHttpsTarget) {
        return { redirect: c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS) };
    }

    const rawSiteMode = site.settings?.site_mode as string | undefined;
    if (rawSiteMode === 'internal' || rawSiteMode === 'maintenance' || site.settings?.routing?.maintenance_mode === 1) {
        return {};
    }

    const envCtx = evaluateVisitorPathEnvelope(c, site, reqUrl, host);
    return envCtx ? { envCtx } : {};
}

/**
 * Serve /robots.txt and optionally populate POP edge cache with 24h SWR storage TTL.
 */
export async function serveVisitorRobotsHit(params: {
    site: Site;
    host: string;
    reqUrl: URL;
    cacheHost: string;
    edgeCache: any;
    edgeCacheKey: Request;
    executionCtx: any;
    bypassEdgeCache: boolean;
    reqMethod: string;
    providerName: string;
    copyrightText: string;
    isWhitelabel: boolean;
    trackOrigin?: (site: Site, protocol: string, cacheHost: string) => Promise<void>;
}): Promise<Response> {
    const robotsRes = buildRobotsResponse(
        params.site,
        params.host,
        params.providerName,
        params.copyrightText,
        params.isWhitelabel,
        'HIT-ROBOTS'
    );
    if (!params.bypassEdgeCache && params.edgeCache && params.executionCtx?.waitUntil && isTrustedSiteOriginHost(params.site, params.cacheHost)) {
        await (params.trackOrigin || trackTrustedEdgeOrigin)(params.site, params.reqUrl.protocol, params.cacheHost);
        params.executionCtx.waitUntil(params.edgeCache.put(params.edgeCacheKey, cloneForEdgeCache(robotsRes.clone(), false, params.site.updated_at, buildEdgeCacheMeta(params.site, params.cacheHost))).catch(() => {}));
    }
    return finishMethodResponse(params.reqMethod, robotsRes);
}
