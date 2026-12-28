import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../types';
import {
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded,
    findSiteRouteByPath,
    type SiteRouteRow
} from '../core/dal/site-routes-fast.dal';
import {
    normalizeHostKey,
    isLocalHost,
    buildAbsoluteUrl,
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
    resolveMostRestrictiveRobots,
    resolveValidAnalyticsId
} from '../core/utils-core';

export const VISITOR_CSP_TAIL = "base-uri 'self'; object-src 'none'; frame-ancestors 'self';";
export const VISITOR_CSP_HEADER =
    `default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https: blob:; connect-src 'self' https://cloudflareinsights.com; ${VISITOR_CSP_TAIL}`;

export const EDGE_SWR_FRESH_MS = 300_000;
export const EDGE_SWR_GRACE_MS = 86_400_000;
export const DEFAULT_HTML_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=86400';
const EDGE_CACHE_STORAGE_CC = 'public, max-age=86400';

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

export const MACHINE_PROBE_EXT_RE = /\.(?:json|php|env|map|ya?ml|sql|sqlite|sqlite3|db|bak|ini|conf|log|asp|aspx|jsp|cgi|xml|toml|lock|gz|tar|zip|rar|7z|sh|py|rb)$/i;

export function isMachineProbePath(normPath: string): boolean {
    const lower = normPath.toLowerCase();
    if (lower.startsWith('/.well-known/') || lower === '/.well-known') return true;
    if (lower === '/.env' || lower === '/.git' || lower.startsWith('/.git/') || lower === '/.htaccess') return true;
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

export async function trackTrustedEdgeOrigin(
    site: Site,
    protocol: string,
    cacheHost: string,
    db?: any,
    persistToDb = false
): Promise<void> {
    if (!isTrustedSiteOriginHost(site, cacheHost)) return;
    const originUrl = `${protocol}//${cacheHost}`;
    const isNewOrigin = recordEdgeCacheOrigin(site.id, originUrl);
    if (persistToDb && db && isNewOrigin && !isLocalHost(cacheHost)) {
        await persistEdgeOriginIfNeeded(db, site.id, originUrl).catch(() => {});
    }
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
    cspHeader = VISITOR_CSP_HEADER
): Headers {
    return makeVisitorHeaders(provider, copyright, cacheTag, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': bypassCache ? 'private, no-store, no-cache, must-revalidate' : DEFAULT_HTML_CACHE_CONTROL,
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

export function cloneForEdgeCache(res: Response, isTranslationFallback = false): Response {
    const h = new Headers(res.headers);
    const clientCc = h.get('Cache-Control');
    if (clientCc) {
        h.set('X-Edge-Client-CC', clientCc);
    }
    // Store POP entry with full SWR grace TTL so caches.default does not evict at s-maxage=60 before EDGE-STALE triggers.
    h.set('Cache-Control', EDGE_CACHE_STORAGE_CC);
    h.set('X-Edge-Cached-At', String(Date.now()));
    if (isTranslationFallback) {
        h.set('X-Edge-Translation-Fallback', '1');
    } else {
        h.delete('X-Edge-Translation-Fallback');
    }
    return new Response(res.body, { status: res.status, headers: h });
}

// Abort async route persistence if a concurrent mutation deleted the route or marked it dirty mid-render.
export async function hasConcurrentRouteInvalidation(
    db: D1Database,
    siteId: string,
    path: string,
    snapshotRoute: SiteRouteRow | null | undefined
): Promise<boolean> {
    const latest = await findSiteRouteByPath(db, siteId, path).catch(() => null);
    if (!latest) return Boolean(snapshotRoute);
    if (!snapshotRoute) return latest.is_dirty === 1;
    return latest.is_dirty === 1 && (latest.version !== (snapshotRoute.version || 0) || snapshotRoute.is_dirty === 0);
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

export async function matchEdgeCacheSwrHit(params: {
    c: any;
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
        c, reqMethod, edgeCache, edgeCacheKey, prefetchedEdgeHit, isRobotsReq, isAgg,
        redirectTrailingSlashIfAllowed, timing, onStale
    } = params;
    const tEdgeStart = performance.now();
    try {
        const edgeHit = prefetchedEdgeHit !== undefined ? prefetchedEdgeHit : await edgeCache.match(edgeCacheKey);
        if (!edgeHit) return null;
        const cachedAt = Number(edgeHit.headers.get('X-Edge-Cached-At') || '0');
        const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : 0;
        if (ageMs > EDGE_SWR_GRACE_MS) return null;

        const isEdgeTranslationFallback = edgeHit.headers.get('X-Edge-Translation-Fallback') === '1';
        if (!isRobotsReq && !isAgg) {
            const slashRedirect = redirectTrailingSlashIfAllowed(isEdgeTranslationFallback);
            if (slashRedirect) return slashRedirect;
        }
        const isStale = ageMs > EDGE_SWR_FRESH_MS;
        const edgeHeaders = new Headers(edgeHit.headers);
        const clientCc = edgeHeaders.get('X-Edge-Client-CC');
        if (clientCc) {
            edgeHeaders.set('Cache-Control', clientCc);
        } else if (!isRobotsReq && !isAgg) {
            edgeHeaders.set('Cache-Control', DEFAULT_HTML_CACHE_CONTROL);
        }
        edgeHeaders.delete('X-Edge-Client-CC');
        edgeHeaders.delete('X-Edge-Cached-At');
        edgeHeaders.delete('X-Edge-Translation-Fallback');
        edgeHeaders.set('X-Edge-Cache', isStale ? 'EDGE-STALE' : 'EDGE-HIT');
        if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);

        if (isStale && onStale) {
            onStale();
        }

        const ifNoneMatchEdge = c.req.header('if-none-match');
        const edgeEtag = edgeHeaders.get('ETag');
        if (!isStale && ifNoneMatchEdge && edgeEtag && ifNoneMatchEdge === edgeEtag) {
            edgeHeaders.set('X-Edge-Cache', 'HIT-304-VERSION');
            return new Response(null, { status: 304, headers: edgeHeaders });
        }
        return finishMethodResponse(reqMethod, new Response(edgeHit.body, { status: edgeHit.status, headers: edgeHeaders }));
    } catch {
        return null;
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
    if (ifNoneMatch && ifNoneMatch === routeEtag) {
        return new Response(null, {
            status: 304,
            headers: makeHtmlHeaders(providerName, copyrightText, bypassEdgeCache ? 'BYPASS' : 'HIT-304-VERSION', routeEtag, routeRow.version || 1, bypassEdgeCache, isWhitelabel, hitRobotsTag, siteCspHeader)
        });
    }

    const hitHeaders = makeHtmlHeaders(providerName, copyrightText, bypassEdgeCache ? 'BYPASS' : 'HIT', routeEtag, routeRow.version || 1, bypassEdgeCache, isWhitelabel, hitRobotsTag, siteCspHeader);
    const hitHtml = applyPublicAssetDomainToHtml(routeRow.rendered_html, c.env?.PUBLIC_ASSETS_DOMAIN);
    const hitRes = new Response(hitHtml, { status: routeStatus, headers: hitHeaders });
    if (!bypassEdgeCache && routeStatus === 200 && edgeCache && executionCtx?.waitUntil) {
        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
        executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(hitRes.clone(), isFallbackRoute)).catch(() => {}));
    }
    return finishMethodResponse(reqMethod, hitRes);
}
