import { Hono } from 'hono';
import type { AppHonoEnv, Site } from '../types';
import { getCookie, setCookie } from 'hono/cookie';
import {
    resolveSiteWithMemoryCache,
    resolveSiteBrandInfo,
    resolveSitePublicName,
    normalizeRoutePath,
    findSiteRouteByPath,
    findSiteRouteCandidatesByPaths,
    findSiteById,
    findContentEntityById,
    findPublishedParameterizedPages,
    findSiteMemberRole,
    normalizeContentVisibility,
    compileAndSaveSiteRoute,
    buildUpsertSiteRouteStatement,
    buildCompiledSiteRoutePersistStatement,
    buildDeleteSiteRouteByPathStatement,
    rebuildSiteSitemapRoute,
    rebuildSiteFeedRoute,
    rebuildSiteLlmTxtRoute,
    rebuildSiteSearchIndexRoute,
    isSystemInstalled,
    matchSpecialRouteFromEdgeCache,
    putSpecialRouteToEdgeCache,
    recordEdgeCacheOrigin,
    persistEdgeOriginIfNeeded,
    renderFallbackErrorHtml,
    getRequestDb,
    getRequestEnv,
    checkQueryRateLimit,
    D1_BOOKMARK_COOKIE,
    type SiteRouteRow
} from '../core/dal';
import { getSessionSecret, resolveCurrentUser } from '../core/auth';
import { verifySignedPreviewToken } from '../core/crypto';
import { resolveValidAnalyticsId } from '../services';
import { DEFAULT_DEV_HOST, buildAbsoluteUrl, resolveEffectiveDomain, normalizeHostKey, isLocalHost, isSecureContext, buildForceHttpsRedirectUrl, applyPublicAssetDomainToHtml, ensureRelativePath } from '../core/url';
import { loadAdminLocales, buildLocalizedRoutePath, normalizeLocaleCode, getSiteSupportedLocales, parseUtcDate, isFutureUtcTimestamp, resolveLocaleFromPathSegment } from '../core/i18n';
import { matchParameterizedPagePattern } from '../../shared/content-rules';
import { getEdgeCache } from '../core/platform';
import { parseJson, isPreviewRequest, getCookieValue, sanitizeRedirectTarget, isSiteAdminUser, extractClientIp, resolveMostRestrictiveRobots } from '../core/utils';

const visitorApp = new Hono<AppHonoEnv>();

const VISITOR_CSP_TAIL = "base-uri 'self'; object-src 'none'; frame-ancestors 'self';";
const VISITOR_CSP_HEADER =
    `default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https: blob:; connect-src 'self' https://cloudflareinsights.com; ${VISITOR_CSP_TAIL}`;

function buildVisitorCspHeader(site?: Site | null): string {
    if (!resolveValidAnalyticsId(site?.settings)) {
        return VISITOR_CSP_HEADER;
    }
    return `default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https: blob:; connect-src 'self' https://cloudflareinsights.com https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com https://www.googletagmanager.com; ${VISITOR_CSP_TAIL}`;
}

function resolveOptionalSessionSecret(c: any): string {
    try {
        return getSessionSecret(c);
    } catch {
        return '';
    }
}

// Restrict recorded POP purge origins to the site's declared host(s) or platform preview hosts so wildcard Host headers cannot poison edge_origins.
function isTrustedSiteOriginHost(site: Site, candidateHost: string): boolean {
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

async function trackTrustedEdgeOrigin(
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

function sanitizeHeaderBrand(raw: string | undefined, fallback: string, isWhitelabel: boolean): string {
    const ascii = String(raw || '')
        .replace(/©/g, 'Copyright')
        .replace(/[^\x20-\x7E]/g, '')
        .trim();
    if (ascii) return ascii;
    return isWhitelabel ? '' : fallback;
}

function makeVisitorHeaders(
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

function makeHtmlHeaders(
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
        'Cache-Control': bypassCache ? 'private, no-store, no-cache, must-revalidate' : 'public, max-age=0, s-maxage=60, stale-while-revalidate=86400',
        'ETag': etag,
        'Content-Security-Policy': cspHeader,
        'X-Route-Version': String(ver),
        'X-Robots-Tag': robotsTag
    }, isWhitelabel);
}

async function renderPasswordGateResponse(
    site: Site,
    nodeId: string,
    targetPath: string,
    locale: string,
    env: any,
    status: 200 | 401 | 429 | 503 = 200,
    hasError = false
): Promise<Response> {
    await loadAdminLocales(env);
    const { renderPasswordGateHtml } = await import('./password-gate');
    const gateHtml = await renderPasswordGateHtml({
        siteName: resolveSitePublicName(site),
        primaryColor: site.settings?.theme_config?.primary_color || site.settings?.appearance?.primary_color,
        nodeId,
        targetPath,
        locale,
        hasError,
        env
    });
    return new Response(gateHtml, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store, private',
            'X-Robots-Tag': 'noindex, nofollow',
            'Content-Security-Policy': VISITOR_CSP_HEADER
        }
    });
}

function extractMetaRobotsTag(html?: string | null, fallback = 'index, follow'): string {
    if (!html) return fallback;
    const m = html.match(/<meta\s+name=["']robots["']\s+content=["']([^"']+)["']/i);
    return (m && m[1]) ? m[1].trim() : fallback;
}

const EDGE_SWR_FRESH_MS = 15_000;
const EDGE_SWR_GRACE_MS = 86_400_000;

function cloneForEdgeCache(res: Response, isTranslationFallback = false): Response {
    const h = new Headers(res.headers);
    h.set('X-Edge-Cached-At', String(Date.now()));
    if (isTranslationFallback) {
        h.set('X-Edge-Translation-Fallback', '1');
    } else {
        h.delete('X-Edge-Translation-Fallback');
    }
    return new Response(res.body, { status: res.status, headers: h });
}

export async function handleSpecialRouteFallback(
    c: any,
    site: Site | undefined,
    code: 404 | 500 | 503,
    locale: string,
    executionCtx: any,
    db?: any,
    internalConfig?: { title?: string; message?: string }
): Promise<Response> {
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', buildVisitorCspHeader(site));
    if (code === 503 || internalConfig) {
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    if (code === 503) {
        c.header('Retry-After', '3600');
    }
    const hasCustomInternalCopy = Boolean(internalConfig?.title || internalConfig?.message);
    const sId = site?.id;
    const assetDomain = c.env?.PUBLIC_ASSETS_DOMAIN;
    if (code === 404 || code === 500 || code === 503) {
        c.header('X-Robots-Tag', 'noindex, nofollow');
    }
    if (sId && !hasCustomInternalCopy) {
        try {
            const edgeRes = await matchSpecialRouteFromEdgeCache(sId, String(code) as '404' | '500' | '503', c.env, locale);
            if (edgeRes) return c.html(applyPublicAssetDomainToHtml(edgeRes.html, assetDomain), edgeRes.status as any);
        } catch {}
    }
    if (sId && db && !hasCustomInternalCopy) {
        try {
            const route = await findSiteRouteByPath(db, sId, `/${code}`) || (code === 503 ? await findSiteRouteByPath(db, sId, '/maintenance') : null);
            const routeMatchesLocale = !route?.locale || normalizeLocaleCode(route.locale).toLowerCase() === normalizeLocaleCode(locale).toLowerCase();
            // Do not serve an auto-generated default-locale 404 snapshot to requests in another enabled locale.
            const canReuseRoute = Boolean(route && (route.entity_id || routeMatchesLocale));
            if (canReuseRoute && route?.rendered_html && route.is_dirty === 0) {
                if (code === 404 || code === 500 || code === 503) {
                    putSpecialRouteToEdgeCache(sId, String(code) as '404' | '500' | '503', route.rendered_html, code, executionCtx, c.env, locale).catch(() => {});
                }
                return c.html(applyPublicAssetDomainToHtml(route.rendered_html, assetDomain), code);
            }
            if ((code === 404 || code === 500 || code === 503) && site && route?.entity_id) {
                const targetPath = route.path || `/${code}`;
                const compiled = await compileAndSaveSiteRoute(db, site, targetPath, c.get?.('host'), getRequestEnv(c));
                if (compiled?.html) return c.html(applyPublicAssetDomainToHtml(compiled.html, assetDomain), code);
            }
        } catch {}
    }
    const fallbackHtml = applyPublicAssetDomainToHtml(
        renderFallbackErrorHtml(code, resolveSitePublicName(site), locale, internalConfig?.title, internalConfig?.message),
        assetDomain
    );
    // Precompile and persist default fallback 404 into site_routes + POP special cache so bot scans never fall through repeatedly.
    if (code === 404 && sId && db && !hasCustomInternalCopy) {
        const persistTask = (async () => {
            try {
                await buildUpsertSiteRouteStatement(db, {
                    id: `sr_${sId}_fallback_404`,
                    siteId: sId,
                    path: '/404',
                    entityType: 'error',
                    entityId: null,
                    locale: site?.default_locale || locale || 'zh-CN',
                    title: '404 Not Found',
                    renderedHtml: fallbackHtml,
                    statusCode: 404,
                    visibility: 'unlisted',
                    isDirty: 0,
                    priority: 0.1
                }).run();
                await putSpecialRouteToEdgeCache(sId, '404', fallbackHtml, 404, executionCtx, c.env, locale);
            } catch {}
        })();
        if (executionCtx && typeof executionCtx.waitUntil === 'function') {
            executionCtx.waitUntil(persistTask);
        }
    }
    return c.html(fallbackHtml, code);
}

// Abort async route persistence if a concurrent mutation deleted the route or marked it dirty mid-render.
async function hasConcurrentRouteInvalidation(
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

visitorApp.post('/_unlock', async (c) => {
    const db = getRequestDb(c, 'first-primary');
    const host = c.get('host') || DEFAULT_DEV_HOST;
    const locale = c.get('locale') || 'zh-CN';
    const body = await c.req.parseBody();
    const entityId = String(body.id || '').trim();
    const rawTargetPath = String(body.path || '/').trim();
    const safeTargetPath = ensureRelativePath(sanitizeRedirectTarget(rawTargetPath, '/'), '/');
    const submittedPw = String(body.password || '').trim();

    if (!db || !entityId) {
        return c.redirect(safeTargetPath, 302);
    }

    const site = await resolveSiteWithMemoryCache(db, host);
    if (!site) {
        return c.redirect(safeTargetPath, 302);
    }
    site.settings = parseJson<Record<string, any>>(site.settings, {});
    const node = await findContentEntityById(db, entityId);
    const nodeMeta = parseJson<Record<string, any>>(node?.metadata, {});
    const isPasswordPage = Boolean(node && node.visibility === 'password');
    const isFutureScheduled = isFutureUtcTimestamp(node?.published_at);
    if (!node || node.site_id !== site.id || node.deleted_at || node.status !== 'published' || isFutureScheduled || !isPasswordPage) {
        return c.redirect(safeTargetPath, 302);
    }

    const { getUnlockCookieName, verifyPasswordMatch, createUnlockToken } = await import('./password-gate');
    if (!checkQueryRateLimit(`unlock:${extractClientIp(c)}:${entityId}`, 15)) {
        return renderPasswordGateResponse(site, entityId, safeTargetPath, locale, c.env, 429, true);
    }
    const expectedPw = String(nodeMeta.access_password || '').trim();
    if (!verifyPasswordMatch(submittedPw, expectedPw)) {
        return renderPasswordGateResponse(site, entityId, safeTargetPath, locale, c.env, 401, true);
    }

    const secret = resolveOptionalSessionSecret(c);
    if (!secret) {
        return renderPasswordGateResponse(site, entityId, safeTargetPath, locale, c.env, 503, true);
    }
    const token = await createUnlockToken(secret, entityId, expectedPw);
    setCookie(c, getUnlockCookieName(entityId), token, {
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        secure: isSecureContext(c),
        maxAge: 24 * 60 * 60
    });
    return c.redirect(safeTargetPath, 302);
});

visitorApp.get('/*', async (c) => {
    let executionCtx: any;
    try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }

    const db = getRequestDb(c);
    const host = c.get('host') || DEFAULT_DEV_HOST;
    let locale = c.get('locale') || 'zh-CN';
    const timing = c.get('serverTiming' as any) as any;
    const wantsPreview = isPreviewRequest(c);

    const reqUrl = new URL(c.req.url);
    const rawPathname = c.get('actualPath') || reqUrl.pathname || '/';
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

    const cookieHeader = c.req.header('cookie') || '';
    const sessionToken = getCookieValue(cookieHeader, 'edge_session');
    const hasValidSessionShape = Boolean(sessionToken && sessionToken.length >= 16);
    const cfJwtHdr = c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion');
    const hasCfAccess = Boolean((c.env as any)?.CF_ACCESS_TEAM_NAME && (c.env as any)?.CF_ACCESS_AUD && cfJwtHdr && cfJwtHdr.split('.').length === 3 && getCookieValue(cookieHeader, 'edge_no_auto_cfa') !== '1');
    let user = c.get('user') || null;
    if (!user && db && (hasValidSessionShape || hasCfAccess)) {
        user = await resolveCurrentUser(c).catch(() => null);
    }

    if (!db) {
        return handleSpecialRouteFallback(c, c.get('site' as any) as Site | undefined, 500, locale, executionCtx);
    }

    const tSiteStart = performance.now();
    let site: Site | null = (c.get('site' as any) as Site | undefined) || null;
    if (cookieHeader.includes('edge_active_site=')) {
        const activeSiteCookie = getCookie(c, 'edge_active_site');
        if (activeSiteCookie) {
            try {
                const sessionUid = user?.id || null;
                if (sessionUid) {
                    const switchedSite = await findSiteById(db, activeSiteCookie);
                    if (switchedSite && switchedSite.status === 'active') {
                        const sd = normalizeHostKey(switchedSite.primary_domain);
                        const ch = normalizeHostKey(host);
                        const hasSwitchedAccess = Boolean(
                            user && (user.global_role === 'superadmin'
                            || (await findSiteMemberRole(db, switchedSite.id, user.id)) === 'admin')
                        );
                        if (hasSwitchedAccess && (wantsPreview || (!site && (!sd || switchedSite.primary_domain === '*' || sd === ch || isLocalHost(host))))) {
                            site = switchedSite;
                        }
                    }
                }
            } catch {}
        }
    }
    if (!site) {
        site = await resolveSiteWithMemoryCache(db, host);
    }
    if (timing?.add) timing.add('site', performance.now() - tSiteStart);
    if (!site) {
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        const installed = await isSystemInstalled(db).catch(() => false);
        if (!installed) {
            return c.redirect('/admin/setup', 302);
        }
        return handleSpecialRouteFallback(c, undefined, 404, locale, executionCtx, undefined);
    }

    site.settings = parseJson<Record<string, any>>(site.settings, {});
    const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;
    const forceHttpsTarget = buildForceHttpsRedirectUrl(
        c,
        site,
        wantsPreview ? (reqUrl.pathname || '/') : normalizeRoutePath(reqUrl.pathname || '/')
    );
    if (forceHttpsTarget) {
        return c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS);
    }
    if (!c.get('locale')) {
        locale = site.default_locale || 'zh-CN';
    }

    const brandInfo = resolveSiteBrandInfo(site);
    const providerName = brandInfo.providerName;
    const copyrightText = brandInfo.copyrightText;
    const isWhitelabel = Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy);
    const hdrProvider = sanitizeHeaderBrand(providerName, 'Walnut Edge CMS', isWhitelabel);
    const hdrCopyright = sanitizeHeaderBrand(copyrightText, 'Copyright Walnut Edge CMS', isWhitelabel);
    if (hdrProvider) c.header('X-Provider', hdrProvider);
    if (hdrCopyright) c.header('X-Copyright', hdrCopyright);

    // Require a verified site-admin preview (?preview=1) before bypassing internal/maintenance mode,
    // so logged-in sessions (and the admin testing normal frontend URLs) still observe 503/404/redirect closures.
    let isPreview = false;
    if (wantsPreview && user && isSiteAdminUser(user)) {
        if (user.global_role === 'superadmin') {
            isPreview = true;
        } else {
            const memberRole = await findSiteMemberRole(db, site.id, user.id).catch(() => null);
            isPreview = memberRole === 'admin';
        }
    }
    if (isPreview) {
        c.header('X-Preview-Mode', '1');
    }

    const rawPreviewToken = (reqUrl.searchParams.get('preview_token') || '').trim();
    let previewTokenTarget: { entityType: 'article' | 'page'; entityId: string } | undefined = undefined;
    if (rawPreviewToken && !isPreview) {
        const claims = await verifySignedPreviewToken(rawPreviewToken, getRequestEnv(c), db);
        if (claims.valid && claims.siteId === site.id && claims.entityType && claims.entityId) {
            previewTokenTarget = { entityType: claims.entityType, entityId: claims.entityId };
        }
    }

    // Gate internal mode before edgeCache.match so stale POP entries never leak private/internal HTML.
    const rawSiteMode = site.settings?.site_mode as string | undefined;
    const isInternalMode = rawSiteMode === 'internal'
        || rawSiteMode === 'maintenance'
        || site.settings?.routing?.maintenance_mode === 1;
    if (isInternalMode && !isPreview && !previewTokenTarget) {
        const internalCfg = site.settings?.internal || {};
        const internalStatus = Number(internalCfg.status_code || 503);
        if (internalStatus === 301 || internalStatus === 302) {
            const safeTarget = sanitizeRedirectTarget(internalCfg.redirect_url || '', '');
            if (safeTarget) {
                c.header('X-Robots-Tag', 'noindex, nofollow');
                c.header('Cache-Control', 'no-store');
                return c.redirect(safeTarget, internalStatus as 301 | 302);
            }
        }
        const fallbackCode: 404 | 503 = internalStatus === 404 ? 404 : 503;
        return handleSpecialRouteFallback(c, site, fallbackCode, locale, executionCtx, db, internalCfg);
    }

    const DISCOVERY_SYSTEM_FILE_PATHS = new Set([
        '/robots.txt',
        '/sitemap.xml',
        '/feed.xml',
        '/rss.xml',
        '/feed.json',
        '/search-index.json',
        '/llm.txt',
        '/llms.txt'
    ]);
    const reqPathHasTrailingSlash = (reqUrl.pathname || '/').length > 1 && (reqUrl.pathname || '/').endsWith('/');
    const trimmedDiscoveryPath = (rawPathname.replace(/\/+$/, '') || '/').toLowerCase();
    const cleanDiscoveryPath = trimmedDiscoveryPath.startsWith('/') ? trimmedDiscoveryPath : `/${trimmedDiscoveryPath}`;
    if (reqPathHasTrailingSlash && DISCOVERY_SYSTEM_FILE_PATHS.has(cleanDiscoveryPath)) {
        return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
    }

    const cacheCtrlHeader = (c.req.header('cache-control') || '').toLowerCase();
    const bypassEdgeCache = isPreview
        || Boolean(previewTokenTarget)
        || Boolean(user)
        || hasValidSessionShape
        || isInternalMode
        || Boolean(getCookieValue(cookieHeader, D1_BOOKMARK_COOKIE))
        || cookieHeader.split(';').some((part) => part.trim().startsWith('edge_unlock_'))
        || cacheCtrlHeader.includes('no-cache');

    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const hasExplicitLocalePrefix = Boolean(c.get('locale'));
    const localizedReqPath = buildLocalizedRoutePath(normPath, locale, siteDefaultLocale);
    const edgeCache = getEdgeCache(c.env);
    const rawReqPathname = reqUrl.pathname || '/';
    const hasTrailingSlash = rawReqPathname !== '/' && rawReqPathname.endsWith('/');
    const edgeKeyPath = normalizeRoutePath(rawReqPathname);
    // Bypass canonical POP/site_routes fast-paths when the request path carries a non-canonical or redundant default-locale prefix.
    const isPathCanonicalMatch = edgeKeyPath === localizedReqPath;
    const isLocaleHomeTrailingSlash = normPath === '/' && hasTrailingSlash;
    const trailingSlashRedirectTarget = `${edgeKeyPath}${reqUrl.search || ''}`;
    const TRAILING_SLASH_REDIRECT_STATUS = 301 as const;
    const redirectTrailingSlashIfAllowed = (forceTemporary = false) => {
        if (!hasTrailingSlash || isPreview || edgeKeyPath === rawReqPathname) {
            return null;
        }
        // Homepage variants (//, /en/, /zh/), non-canonical/redundant locale prefixes, and translation fallbacks must use 302 + no-store (never 301).
        const useTemporary = forceTemporary || isLocaleHomeTrailingSlash || !isPathCanonicalMatch;
        const targetPath = !isPathCanonicalMatch ? localizedReqPath : edgeKeyPath;
        const targetUrl = `${targetPath}${reqUrl.search || ''}`;
        if (!useTemporary) {
            return c.redirect(trailingSlashRedirectTarget, TRAILING_SLASH_REDIRECT_STATUS);
        }
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        c.header('Pragma', 'no-cache');
        return c.redirect(targetUrl, 302);
    };
    const cacheHost = normalizeHostKey(host) || reqUrl.host;
    const edgeCacheKey = new Request(`${reqUrl.protocol}//${cacheHost}${edgeKeyPath}`, { method: 'GET' });
    const allowSiteRoutePersistForHost = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));

    // Serve anonymous GET requests from caches.default with 15s SWR to bypass cross-region D1 queries on hot paths.
    if (!bypassEdgeCache && isPathCanonicalMatch && !isSitemapReq && !isSearchIndexReq && !isFeedXmlReq && !isRssXmlReq && !isFeedJsonReq && !isLlmTxtReq && !isRobotsReq && edgeCache) {
        const tEdgeStart = performance.now();
        try {
            const edgeHit = await edgeCache.match(edgeCacheKey);
            if (edgeHit) {
                const cachedAt = Number(edgeHit.headers.get('X-Edge-Cached-At') || '0');
                const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : 0;
                if (ageMs <= EDGE_SWR_GRACE_MS) {
                    const isEdgeTranslationFallback = edgeHit.headers.get('X-Edge-Translation-Fallback') === '1';
                    const slashRedirect = redirectTrailingSlashIfAllowed(isEdgeTranslationFallback);
                    if (slashRedirect) {
                        return slashRedirect;
                    }
                    const isStale = ageMs > EDGE_SWR_FRESH_MS;
                    const edgeHeaders = new Headers(edgeHit.headers);
                    edgeHeaders.delete('X-Edge-Cached-At');
                    edgeHeaders.delete('X-Edge-Translation-Fallback');
                    edgeHeaders.set('X-Edge-Cache', isStale ? 'EDGE-STALE' : 'EDGE-HIT');
                    if (timing?.add) timing.add('edge', performance.now() - tEdgeStart);

                    if (isStale && db && executionCtx?.waitUntil) {
                        executionCtx.waitUntil(
                            (async () => {
                                const evictEdgeEntry = () => edgeCache.delete(edgeCacheKey).catch(() => false);
                                try {
                                    const bgSite = await resolveSiteWithMemoryCache(db, host);
                                    if (!bgSite) { await evictEdgeEntry(); return; }
                                    bgSite.settings = parseJson<Record<string, any>>(bgSite.settings, {});
                                    const bgRawMode = bgSite.settings?.site_mode as string | undefined;
                                    if (bgRawMode === 'internal' || bgRawMode === 'maintenance' || bgSite.settings?.routing?.maintenance_mode === 1) {
                                        await evictEdgeEntry();
                                        return;
                                    }
                                    const bgBrand = resolveSiteBrandInfo(bgSite);
                                    const bgIsWl = Boolean(bgBrand.hasStickyWhitelabel || bgBrand.hidePoweredBy);
                                    const bgCsp = buildVisitorCspHeader(bgSite);
                                    const bgSiteDefaultLocale = bgSite.default_locale || 'zh-CN';
                                    const bgLocale = c.get('locale') ? locale : bgSiteDefaultLocale;
                                    const bgLocalizedPath = buildLocalizedRoutePath(normPath, bgLocale, bgSiteDefaultLocale);
                                    if (bgLocalizedPath !== edgeKeyPath) {
                                        await evictEdgeEntry();
                                        return;
                                    }
                                    const bgAllowPersist = !((bgSite.primary_domain === '*' || isLocalHost(bgSite.primary_domain)) && !isLocalHost(host));
                                    const bgDefaultRobots = bgSite.settings?.seo?.robots || 'index, follow';
                                    const bgRoute = await findSiteRouteByPath(db, bgSite.id, bgLocalizedPath);
                                    if (bgRoute && normalizeLocaleCode(bgRoute.locale || bgSiteDefaultLocale) === normalizeLocaleCode(bgLocale) && bgRoute.is_dirty === 0 && bgRoute.rendered_html) {
                                        const bgRouteVis = normalizeContentVisibility(bgRoute.visibility);
                                        if (bgRouteVis === 'password' || bgRouteVis === 'private' || bgRouteVis === 'api_only' || (bgRoute.status_code || 200) !== 200) {
                                            await evictEdgeEntry();
                                            return;
                                        }
                                        const bgVer = `v${bgRoute.version || 1}_${String(bgRoute.updated_at || bgSite.updated_at || '1').replace(/\s+/g, '_')}`;
                                        const bgEtag = `W/"${bgSite.id}-${bgLocalizedPath}-${bgVer}"`;
                                        let bgRobots = extractMetaRobotsTag(bgRoute.rendered_html, bgDefaultRobots);
                                        if (bgRouteVis === 'unlisted') {
                                            bgRobots = resolveMostRestrictiveRobots(bgRobots, 'noindex, follow');
                                        }
                                        const bgHtml = applyPublicAssetDomainToHtml(bgRoute.rendered_html, c.env?.PUBLIC_ASSETS_DOMAIN);
                                        const bgRes = new Response(bgHtml, {
                                            status: 200,
                                            headers: makeHtmlHeaders(bgBrand.providerName, bgBrand.copyrightText, 'HIT', bgEtag, bgRoute.version || 1, false, bgIsWl, bgRobots, bgCsp)
                                        });
                                        await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
                                        await edgeCache.put(edgeCacheKey, cloneForEdgeCache(bgRes));
                                        return;
                                    }
                                    await loadAdminLocales(c.env);
                                    const { renderDynamicVisitorPage } = await import('../render');
                                    const bgRendered = await renderDynamicVisitorPage(db, bgSite, normPath, host, bgLocale, undefined, false, undefined, {
                                        requestPath: edgeKeyPath,
                                        hasExplicitLocalePrefix: Boolean(c.get('locale')),
                                        env: c.env
                                    });
                                    const bgVis = normalizeContentVisibility(bgRendered.visibility);
                                    const isCacheableBg = Boolean(
                                        !bgRendered.redirectUrl &&
                                        !bgRendered.noCache &&
                                        !bgRendered.passwordRequired &&
                                        bgRendered.status === 200 &&
                                        bgRendered.html &&
                                        bgVis !== 'password' &&
                                        bgVis !== 'private' &&
                                        bgVis !== 'api_only'
                                    );
                                    if (!isCacheableBg) {
                                        await evictEdgeEntry();
                                        return;
                                    }
                                    const nextV = (bgRoute?.version || 0) + 1;
                                    const bgEtag = `W/"${bgSite.id}-${bgLocalizedPath}-v${nextV}_${new Date().toISOString()}"`;
                                    let bgRobots = extractMetaRobotsTag(bgRendered.html, bgDefaultRobots);
                                    if (bgVis === 'unlisted') {
                                        bgRobots = resolveMostRestrictiveRobots(bgRobots, 'noindex, follow');
                                    }
                                    const bgHtml = applyPublicAssetDomainToHtml(bgRendered.html, c.env?.PUBLIC_ASSETS_DOMAIN);
                                    const bgRes = new Response(bgHtml, {
                                        status: bgRendered.status,
                                        headers: makeHtmlHeaders(bgBrand.providerName, bgBrand.copyrightText, 'MISS', bgEtag, nextV, false, bgIsWl, bgRobots, bgCsp)
                                    });
                                    if (await hasConcurrentRouteInvalidation(db, bgSite.id, bgLocalizedPath, bgRoute)) {
                                        await evictEdgeEntry();
                                        return;
                                    }
                                    const bgPersisted = buildCompiledSiteRoutePersistStatement(db, {
                                        siteId: bgSite.id,
                                        siteName: resolveSitePublicName(bgSite),
                                        path: bgLocalizedPath,
                                        existingRoute: bgRoute,
                                        fallbackLocale: bgLocale,
                                        allowPersist: bgAllowPersist,
                                        renderResult: bgRendered
                                    });
                                    if (bgPersisted.action === 'upsert' && bgPersisted.statement) {
                                        await bgPersisted.statement.run();
                                    }
                                    await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
                                    const bgClone = cloneForEdgeCache(bgRes, Boolean(bgRendered.isTranslationFallback));
                                    await edgeCache.put(edgeCacheKey, bgClone);
                                } catch {}
                            })()
                        );
                    }

                    const ifNoneMatchEdge = c.req.header('if-none-match');
                    const edgeEtag = edgeHeaders.get('ETag');
                    if (!isStale && ifNoneMatchEdge && edgeEtag && ifNoneMatchEdge === edgeEtag) {
                        edgeHeaders.set('X-Edge-Cache', 'HIT-304-VERSION');
                        return new Response(null, { status: 304, headers: edgeHeaders });
                    }

                    return new Response(edgeHit.body, { status: edgeHit.status, headers: edgeHeaders });
                }
            }
        } catch {}
    }

    if (isRobotsReq) {
        if (c.get('locale')) {
            return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
        }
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
        const robotsHeaders = makeVisitorHeaders(providerName, copyrightText, 'HIT-ROBOTS', {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
            'X-Robots-Tag': siteDefaultRobots
        }, isWhitelabel);
        return new Response(robotsBody, { status: 200, headers: robotsHeaders });
    }

    // Reuse site_routes is_dirty snapshots for sitemap/search-index/feed/llm.txt routes to avoid full table scans per request.
    if (isSitemapReq || isSearchIndexReq || isFeedXmlReq || isRssXmlReq || isFeedJsonReq || isLlmTxtReq) {
        if (!isFeedXmlReq && !isRssXmlReq && !isFeedJsonReq && c.get('locale')) {
            return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
        }
        if ((isFeedXmlReq || isRssXmlReq || isFeedJsonReq) && c.get('locale')) {
            const supportedSet = new Set(getSiteSupportedLocales(site).map(l => normalizeLocaleCode(l).toLowerCase()));
            if (!supportedSet.has(normalizeLocaleCode(locale).toLowerCase())) {
                return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
            }
        }
        const aggCachePath = (isFeedXmlReq || isRssXmlReq || isFeedJsonReq)
            ? buildLocalizedRoutePath(normPath, locale, site.default_locale || 'zh-CN')
            : normPath;
        const aggRoute = allowSiteRoutePersistForHost ? await findSiteRouteByPath(db, site.id, aggCachePath) : null;
        const isHit = aggRoute && aggRoute.is_dirty === 0 && aggRoute.rendered_html;
        const payload = isHit
            ? aggRoute.rendered_html!
            : (isSitemapReq
                ? await rebuildSiteSitemapRoute(db, site, host, undefined, allowSiteRoutePersistForHost)
                : isSearchIndexReq
                    ? await rebuildSiteSearchIndexRoute(db, site, host, allowSiteRoutePersistForHost)
                    : isLlmTxtReq
                        ? await rebuildSiteLlmTxtRoute(db, site, host, normPath as '/llm.txt' | '/llms.txt', allowSiteRoutePersistForHost)
                        : await rebuildSiteFeedRoute(db, site, host, isFeedJsonReq ? 'json' : 'xml', aggCachePath, locale, allowSiteRoutePersistForHost));
        const contentType = isLlmTxtReq
            ? 'text/plain; charset=utf-8'
            : isSearchIndexReq
                ? 'application/json; charset=utf-8'
                : isFeedJsonReq
                    ? 'application/feed+json; charset=utf-8'
                    : (isFeedXmlReq || isRssXmlReq)
                        ? 'application/rss+xml; charset=utf-8'
                        : 'application/xml; charset=utf-8';
        const siteDefaultRobots = site.settings?.seo?.robots || 'index, follow';
        const aggHeaders = makeVisitorHeaders(providerName, copyrightText, isHit ? 'HIT' : 'MISS', {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=3600',
            'X-Robots-Tag': isSearchIndexReq ? 'noindex, follow' : siteDefaultRobots
        }, isWhitelabel);
        return new Response(payload, { status: 200, headers: aggHeaders });
    }

    const isRouteSourceOfTruth = site.settings?.routing?.route_source_of_truth !== false;
    const supportedLocales = getSiteSupportedLocales(site);
    const tDbStart = performance.now();

    // Fast-path: single indexed lookup on the canonical path avoids multi-locale IN (...) scans on direct hits and bot 404s.
    let routeRow: SiteRouteRow | null = isPathCanonicalMatch
        ? await findSiteRouteByPath(db, site.id, localizedReqPath)
        : null;
    let candidateRows: SiteRouteRow[] = routeRow ? [routeRow] : [];
    if (!routeRow && (!isPathCanonicalMatch || !isRouteSourceOfTruth || supportedLocales.length > 1 || hasExplicitLocalePrefix)) {
        const candidatePaths = Array.from(new Set([
            localizedReqPath,
            edgeKeyPath,
            normPath,
            ...supportedLocales.map(loc => buildLocalizedRoutePath(normPath, loc, siteDefaultLocale))
        ]));
        candidateRows = await findSiteRouteCandidatesByPaths(db, site.id, candidatePaths);
        routeRow = isPathCanonicalMatch
            ? (candidateRows.find(r => r.path === localizedReqPath) || null)
            : null;
    }
    if (timing?.add) timing.add('db', performance.now() - tDbStart);

    if (routeRow && isPathCanonicalMatch && !previewTokenTarget) {
        const routeVis = normalizeContentVisibility(routeRow.visibility);
        if (!isPreview && routeVis === 'api_only') {
            return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
        }
        if (!isPreview && routeVis === 'private') {
            const isVerifiedAdmin = Boolean(
                user && isSiteAdminUser(user)
                && (user.global_role === 'superadmin' || (await findSiteMemberRole(db, site.id, user.id)) === 'admin')
            );
            if (!isVerifiedAdmin) {
                return new Response(
                    renderFallbackErrorHtml(403 as any, resolveSitePublicName(site), locale),
                    {
                        status: 403,
                        headers: makeHtmlHeaders(providerName, copyrightText, 'BYPASS', `W/"${site.id}-403"`, 1, true, isWhitelabel, 'noindex, nofollow')
                    }
                );
            }
        }
        if (!isPreview && routeVis === 'password' && routeRow.entity_id) {
            const pwNode = await findContentEntityById(db, routeRow.entity_id, undefined, site.id);
            if (!pwNode || pwNode.deleted_at || pwNode.status !== 'published' || isFutureUtcTimestamp(pwNode.published_at)) {
                if (executionCtx?.waitUntil) {
                    executionCtx.waitUntil(buildDeleteSiteRouteByPathStatement(db, site.id, localizedReqPath).run().catch(() => {}));
                }
                return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
            }
            const { getUnlockCookieName, verifyUnlockToken } = await import('./password-gate');
            const unlockCookieName = getUnlockCookieName(routeRow.entity_id);
            const unlockCookieVal = getCookieValue(cookieHeader, unlockCookieName) || undefined;
            const pwMeta = parseJson<Record<string, any>>(pwNode.metadata, {});
            const expectedPw = String(pwMeta.access_password || '').trim();
            const unlockSecret = resolveOptionalSessionSecret(c);
            const isUnlocked = Boolean(unlockSecret && unlockCookieVal && expectedPw && await verifyUnlockToken(unlockSecret, unlockCookieVal, routeRow.entity_id, expectedPw));
            if (!isUnlocked) {
                const slashRedirect = redirectTrailingSlashIfAllowed();
                if (slashRedirect) return slashRedirect;
                return renderPasswordGateResponse(site, routeRow.entity_id, reqUrl.pathname || normPath, locale, c.env, 200, false);
            }
        }

        if (!isPreview && (routeRow.entity_type === 'redirect' || routeRow.status_code === 301 || routeRow.status_code === 302)) {
            const code = (routeRow.status_code || 302) as 301 | 302;
            const slashRedirect = redirectTrailingSlashIfAllowed(code !== 301);
            if (slashRedirect) return slashRedirect;
            const safeTarget = sanitizeRedirectTarget(routeRow.redirect_target || '/', '/');
            if (normalizeRoutePath(safeTarget) !== localizedReqPath) {
                if (code !== 301) {
                    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
                }
                return c.redirect(safeTarget, code);
            }
        }

        // Bypass cached HTML if it contains legacy fallback markers, unhydrated JSON, or empty layout shells, or if visibility is password/private.
        const isSensitiveRoute = routeVis === 'password' || routeVis === 'private';
        const renderedHtml = routeRow.rendered_html || '';
        const shouldBypassCachedHtml = isSensitiveRoute
            || !renderedHtml
            || (normPath === '/' && (!routeRow.entity_id || routeRow.entity_id === 'home' || routeRow.entity_type === 'home'))
            || renderedHtml.includes('edge-component-fallback')
            || renderedHtml.trim().startsWith('[');

        const isLocaleMatch = normalizeLocaleCode(routeRow.locale || siteDefaultLocale) === normalizeLocaleCode(locale);
        if ((isLocaleMatch || (normPath === '/404' && routeRow.entity_type === 'error')) && !user && routeRow.is_dirty === 0 && routeRow.rendered_html && !shouldBypassCachedHtml) {
            const routeStatus = normPath === '/404' ? 404 : (normPath === '/500' ? 500 : (normPath === '/503' || normPath === '/maintenance' ? 503 : (routeRow.status_code || 200)));
            if (routeStatus === 200 && !['/404', '/500', '/503', '/maintenance'].includes(normPath)) {
                const slashRedirect = redirectTrailingSlashIfAllowed();
                if (slashRedirect) return slashRedirect;
            }
            const siteDefaultRobots = site.settings?.seo?.robots || 'index, follow';
            let hitRobotsTag = routeStatus !== 200 ? 'noindex, nofollow' : extractMetaRobotsTag(routeRow.rendered_html, siteDefaultRobots);
            if (routeStatus === 200 && routeVis === 'unlisted') {
                hitRobotsTag = resolveMostRestrictiveRobots(hitRobotsTag, 'noindex, follow');
            }
            const routeVersionToken = `v${routeRow.version || 1}_${String(routeRow.updated_at || site.updated_at || '1').replace(/\s+/g, '_')}`;
            const routeEtag = `W/"${site.id}-${localizedReqPath}-${routeVersionToken}"`;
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
                executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(hitRes.clone())).catch(() => {}));
            }
            return hitRes;
        }
    } else if (isRouteSourceOfTruth && !isPreview && !previewTokenTarget && candidateRows.length === 0) {
        const isPagedSuffixPath = /^\/(?:.+\/)?page\/\d+$/i.test(normPath);
        let allowDynamicRouteProbe = isPagedSuffixPath;
        if (!allowDynamicRouteProbe) {
            const paramPages = await findPublishedParameterizedPages(db, site.id, false).catch(() => []);
            allowDynamicRouteProbe = paramPages.some((p) => matchParameterizedPagePattern(p.slug, normPath).matched);
        }
        if (!allowDynamicRouteProbe) {
            // When Route Single Source of Truth is enabled, unindexed/unknown paths return 404 without probing content tables.
            return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
        }
    }

    // Lazy-load the dynamic renderer only on cache miss or dirty routes to keep the fast-path bundle and CPU budget minimal.
    const tRenderStart = performance.now();
    let result: any;
    try {
        await loadAdminLocales(c.env);
        const { renderDynamicVisitorPage } = await import('../render');
        const verifyPasswordUnlock = async (nodeId: string, accessPassword: string) => {
            const unlockSecret = resolveOptionalSessionSecret(c);
            if (!unlockSecret) return false;
            const { getUnlockCookieName, verifyUnlockToken } = await import('./password-gate');
            const unlockCookie = getCookie(c, getUnlockCookieName(nodeId));
            return verifyUnlockToken(unlockSecret, unlockCookie, nodeId, accessPassword);
        };
        result = await renderDynamicVisitorPage(db, site, normPath, host, locale, user || undefined, isPreview, verifyPasswordUnlock, {
            requestPath: edgeKeyPath,
            hasExplicitLocalePrefix,
            env: getRequestEnv(c),
            previewTarget: previewTokenTarget
        });
    } catch (renderErr) {
        console.error(`[VisitorRouter] Render error on ${normPath}:`, renderErr);
        return handleSpecialRouteFallback(c, site, 500, locale, executionCtx, db);
    }
    if (timing?.add) timing.add('render', performance.now() - tRenderStart);
    const isTokenPreview = Boolean(result?.isTokenPreview);
    if (isInternalMode && !isPreview && !isTokenPreview) {
        const internalCfg = site.settings?.internal || {};
        const fallbackCode: 404 | 503 = Number(internalCfg.status_code || 503) === 404 ? 404 : 503;
        return handleSpecialRouteFallback(c, site, fallbackCode, locale, executionCtx, db, internalCfg);
    }

    if (result.redirectUrl) {
        if (!result.preserveQuery) {
            const slashRedirect = redirectTrailingSlashIfAllowed(result.status !== 301);
            if (slashRedirect) return slashRedirect;
        }
        if (!result.noCache && !user && executionCtx?.waitUntil) {
            executionCtx.waitUntil(
                buildUpsertSiteRouteStatement(db, {
                    id: routeRow?.id, siteId: site.id, path: localizedReqPath, entityType: 'redirect',
                    entityId: result.entityId || routeRow?.entity_id || null, locale, title: result.title || routeRow?.title || site.name,
                    renderedHtml: null, statusCode: result.status || 302, redirectTarget: result.redirectUrl || '/', isDirty: 0
                }).run().catch(() => {})
            );
        }
        if (result.status === 302 || (result.noCache && result.status !== 301)) {
            c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
            c.header('Pragma', 'no-cache');
        }
        const redirectTarget = (result.preserveQuery && reqUrl.search && !String(result.redirectUrl).includes('?'))
            ? `${result.redirectUrl}${reqUrl.search}`
            : result.redirectUrl;
        return c.redirect(redirectTarget, (result.status || 302) as any);
    }

    if (result.passwordRequired && result.entityId) {
        const slashRedirect = redirectTrailingSlashIfAllowed();
        if (slashRedirect) return slashRedirect;
        return renderPasswordGateResponse(site, result.entityId, reqUrl.pathname || normPath, locale, c.env, 200, false);
    }

    const nextVersion = (routeRow?.version || 0) + 1;
    const freshVersionToken = `v${nextVersion}_${new Date().toISOString()}`;
    const freshEtag = `W/"${site.id}-${localizedReqPath}-${freshVersionToken}"`;
    const siteDefaultRobots = site.settings?.seo?.robots || site.settings?.robots_control || 'index, follow';
    const missRobotsTag = (result.status !== 200 || isPreview || isTokenPreview)
        ? 'noindex, nofollow'
        : (result.robots || (result.noCache ? 'noindex, nofollow' : siteDefaultRobots));
    const resHeaders = makeHtmlHeaders(providerName, copyrightText, (bypassEdgeCache || result.noCache) ? 'BYPASS' : 'MISS', freshEtag, nextVersion, Boolean(bypassEdgeCache || result.noCache), isWhitelabel, missRobotsTag, buildVisitorCspHeader(site));
    if (isPreview) {
        resHeaders.set('X-Preview-Mode', '1');
    } else if (isTokenPreview) {
        resHeaders.set('X-Preview-Mode', 'token');
        resHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        resHeaders.set('Pragma', 'no-cache');
    }
    const outputHtml = applyPublicAssetDomainToHtml(result.html, c.env?.PUBLIC_ASSETS_DOMAIN);
    const finalResponse = new Response(outputHtml, { status: result.status, headers: resHeaders });

    const isSpecial500 = normPath === '/500';
    const isSpecial503 = normPath === '/503' || normPath === '/maintenance';
    const isSpecialRoute = normPath === '/404' || isSpecial500 || isSpecial503;

    if (result.status === 200 && !isSpecialRoute) {
        const slashRedirect = redirectTrailingSlashIfAllowed(Boolean(result.isTranslationFallback));
        if (slashRedirect) return slashRedirect;
    }

    const persistAllowed = !result.skipSiteRoutesPersist && allowSiteRoutePersistForHost;
    if (result.status === 404 && !isSpecialRoute && routeRow && executionCtx?.waitUntil) {
        executionCtx.waitUntil(buildDeleteSiteRouteByPathStatement(db, site.id, localizedReqPath).run().catch(() => {}));
    } else if ((result.status === 200 || isSpecialRoute) && !user && !result.noCache && executionCtx?.waitUntil) {
        const edgeClone = (!bypassEdgeCache && isPathCanonicalMatch && result.status === 200 && edgeCache)
            ? cloneForEdgeCache(finalResponse.clone(), Boolean(result.isTranslationFallback))
            : null;
        executionCtx.waitUntil(
            (async () => {
                try {
                    if (await hasConcurrentRouteInvalidation(db, site.id, localizedReqPath, routeRow)) {
                        if (edgeCache) await edgeCache.delete(edgeCacheKey).catch(() => {});
                        return;
                    }
                    const persisted = buildCompiledSiteRoutePersistStatement(db, {
                        siteId: site.id,
                        siteName: resolveSitePublicName(site),
                        path: localizedReqPath,
                        existingRoute: routeRow,
                        fallbackLocale: locale,
                        allowPersist: persistAllowed,
                        renderResult: result
                    });
                    if (persisted.action === 'upsert' && persisted.statement) {
                        await persisted.statement.run();
                    }
                    if (edgeClone && edgeCache) {
                        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost, db, true);
                        await edgeCache.put(edgeCacheKey, edgeClone).catch(() => {});
                    }
                } catch (err) {
                    console.warn('[VisitorRouter] Async site_routes prerender persist error:', err);
                }
            })()
        );
    }

    return finalResponse;
});

export { visitorApp };
