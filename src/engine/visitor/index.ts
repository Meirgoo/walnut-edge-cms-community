import { Hono } from 'hono';
import type { AppHonoEnv, Site } from '../types';
import { getCookie, setCookie } from 'hono/cookie';
import {
    resolveSiteWithMemoryCache,
    resolveSiteBrandInfo,
    resolveSitePublicName,
    findSiteById
} from '../core/dal/site-fast.dal';
import {
    normalizeRoutePath,
    matchSpecialRouteFromEdgeCache,
    putSpecialRouteToEdgeCache,
    renderFallbackErrorHtml
} from '../core/dal/route-fallback.dal';
import {
    findSiteRouteByPath,
    findSiteRouteCandidatesByPaths,
    buildUpsertSiteRouteStatement,
    buildCompiledSiteRoutePersistStatement,
    buildDeleteSiteRouteByPathStatement,
    type SiteRouteRow
} from '../core/dal/site-routes-fast.dal';
import { normalizeContentVisibility, matchParameterizedPagePattern } from '../../shared/route-path-utils';
import { findPublishedParameterizedPages } from '../core/dal/pages-route.dal';
import { checkQueryRateLimit, isSystemInstalled } from '../core/dal/runtime-cache.dal';
import { getRequestDb, getRequestEnv, D1_BOOKMARK_COOKIE } from '../core/dal/d1-session';
import { DEFAULT_DEV_HOST, normalizeHostKey, isLocalHost, isSecureContext, buildForceHttpsRedirectUrl, applyPublicAssetDomainToHtml, ensureRelativePath, encodeAsciiHeaderValue } from '../core/url';
import { buildLocalizedRoutePath, normalizeLocaleCode, getSiteSupportedLocales, isFutureUtcTimestamp, resolveLocaleFromPathSegment } from '../core/locale-utils';
import { getEdgeCache } from '../core/platform';
import { parseJson, isPreviewRequest, getCookieValue, sanitizeRedirectTarget, isSiteAdminUser, extractClientIp, resolveMostRestrictiveRobots } from '../core/utils';
import {
    tryServeVisitorFastPath,
    classifyVisitorPath,
    buildVisitorRouteContext,
    serveCompiledSiteRouteHit,
    VISITOR_CSP_HEADER,
    DISCOVERY_SYSTEM_FILE_PATHS,
    buildVisitorCspHeader,
    isTrustedSiteOriginHost,
    trackTrustedEdgeOrigin,
    sanitizeHeaderBrand,
    makeVisitorHeaders,
    makeHtmlHeaders,
    buildHtmlCacheControl,
    buildEdgeCacheMeta,
    cloneForEdgeCache,
    hasConcurrentRouteInvalidation,
    decodeRoutePathname,
    buildRobotsResponse
} from './fast-path';

const visitorApp = new Hono<AppHonoEnv>();

async function resolveOptionalSessionSecret(c: any): Promise<string> {
    try {
        const { getSessionSecret } = await import('../core/auth/session');
        return getSessionSecret(c);
    } catch {
        return '';
    }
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

visitorApp.post('/_unlock', async (c) => {
    const db = getRequestDb(c, 'first-primary');
    const host = c.get('host') || DEFAULT_DEV_HOST;
    let locale = c.get('locale') || 'zh-CN';
    const body = await c.req.parseBody();
    const entityId = String(body.id || '').trim();
    const rawTargetPath = String(body.path || '/').trim();
    const safeTargetPath = ensureRelativePath(sanitizeRedirectTarget(rawTargetPath, '/'), '/');
    const firstSeg = safeTargetPath.split('/').filter(Boolean)[0] || '';
    const pathTargetLocale = firstSeg ? resolveLocaleFromPathSegment(firstSeg) : '';
    if (pathTargetLocale) {
        locale = pathTargetLocale;
    }
    const submittedPw = String(body.password || '').trim();

    const site = db ? await resolveSiteWithMemoryCache(db, host) : null;
    if (!pathTargetLocale && site?.default_locale) {
        locale = site.default_locale;
    }
    if (!db || !entityId || !site) {
        return c.redirect(encodeAsciiHeaderValue(safeTargetPath), 302);
    }
    site.settings = parseJson<Record<string, any>>(site.settings, {});
    const { findContentEntityById } = await import('../core/dal/content-read.dal');
    const node = await findContentEntityById(db, entityId);
    const nodeMeta = parseJson<Record<string, any>>(node?.metadata, {});
    const isPasswordPage = Boolean(node && node.visibility === 'password');
    const isFutureScheduled = isFutureUtcTimestamp(node?.published_at);
    if (!node || node.site_id !== site.id || node.deleted_at || node.status !== 'published' || isFutureScheduled || !isPasswordPage) {
        return c.redirect(encodeAsciiHeaderValue(safeTargetPath), 302);
    }
    if (!pathTargetLocale && node.locale) {
        locale = node.locale;
    }

    const { getUnlockCookieName, verifyPasswordMatch, createUnlockToken } = await import('./password-gate');
    if (!checkQueryRateLimit(`unlock:${extractClientIp(c)}:${entityId}`, 15)) {
        return renderPasswordGateResponse(site, entityId, safeTargetPath, locale, c.env, 429, true);
    }
    const expectedPw = String(nodeMeta.access_password || '').trim();
    if (!verifyPasswordMatch(submittedPw, expectedPw)) {
        return renderPasswordGateResponse(site, entityId, safeTargetPath, locale, c.env, 401, true);
    }

    const secret = await resolveOptionalSessionSecret(c);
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
    return c.redirect(encodeAsciiHeaderValue(safeTargetPath), 302);
});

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
            const siteDefaultLocale = site?.default_locale || 'zh-CN';
            const localizedErrPath = buildLocalizedRoutePath(`/${code}`, locale, siteDefaultLocale);
            const route = (localizedErrPath !== `/${code}` ? await findSiteRouteByPath(db, sId, localizedErrPath) : null)
                || await findSiteRouteByPath(db, sId, `/${code}`)
                || (code === 503 ? await findSiteRouteByPath(db, sId, '/maintenance') : null);
            const routeMatchesLocale = !route?.locale || normalizeLocaleCode(route.locale).toLowerCase() === normalizeLocaleCode(locale).toLowerCase();
            // Never reuse or cross-cache a non-matching-locale error snapshot under a foreign locale key.
            const canReuseRoute = Boolean(route && routeMatchesLocale);
            if (canReuseRoute && route?.rendered_html && route.is_dirty === 0) {
                if (code === 404 || code === 500 || code === 503) {
                    putSpecialRouteToEdgeCache(sId, String(code) as '404' | '500' | '503', route.rendered_html, code, executionCtx, c.env, locale).catch(() => {});
                }
                return c.html(applyPublicAssetDomainToHtml(route.rendered_html, assetDomain), code);
            }
            if ((code === 404 || code === 500 || code === 503) && site && canReuseRoute && route?.entity_id) {
                const targetPath = route.path || `/${code}`;
                const { compileAndSaveSiteRoute } = await import('../core/dal/cache-index.dal');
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

// Handle authenticated, preview, internal-mode, missing/dirty, or dynamic fallback visitor routes.
visitorApp.get('/*', async (c) => {
    const fastRes = await tryServeVisitorFastPath(c);
    if (fastRes) return fastRes;

    let executionCtx: any;
    try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }

    const db = getRequestDb(c);
    const host = c.get('host') || DEFAULT_DEV_HOST;
    let locale = c.get('locale') || 'zh-CN';
    const timing = c.get('serverTiming' as any) as any;
    const wantsPreview = isPreviewRequest(c);

    const reqUrl = new URL(c.req.url);
    const rawPathname = decodeRoutePathname(c.get('actualPath') || reqUrl.pathname || '/');
    const {
        isSitemapReq,
        isFeedXmlReq,
        isRssXmlReq,
        isFeedJsonReq,
        isSearchIndexReq,
        isLlmTxtReq,
        isRobotsReq,
        normPath
    } = classifyVisitorPath(rawPathname);

    const cookieHeader = c.req.header('cookie') || '';
    const sessionToken = getCookieValue(cookieHeader, 'edge_session');
    const hasValidSessionShape = Boolean(sessionToken && sessionToken.length >= 16);
    const cfJwtHdr = c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion');
    const hasCfAccess = Boolean((c.env as any)?.CF_ACCESS_TEAM_NAME && (c.env as any)?.CF_ACCESS_AUD && cfJwtHdr && cfJwtHdr.split('.').length === 3 && getCookieValue(cookieHeader, 'edge_no_auto_cfa') !== '1');
    let user = c.get('user') || null;
    if (!user && db && (hasValidSessionShape || hasCfAccess)) {
        const { resolveCurrentUser } = await import('../core/auth/session');
        user = await resolveCurrentUser(c).catch(() => null);
    }

    if (!db) {
        return handleSpecialRouteFallback(c, c.get('site' as any) as Site | undefined, 500, locale, executionCtx);
    }

    const tSiteStart = performance.now();
    const rawCtxSite = (c.get('site' as any) as Site | undefined) || null;
    let site: Site | null = (rawCtxSite && !(rawCtxSite as any).__edge_lite) ? rawCtxSite : null;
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
                            || (await import('../core/dal/auth.dal').then(m => m.findSiteMemberRole(db, switchedSite.id, user.id))) === 'admin')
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
            const memberRole = await import('../core/dal/auth.dal').then(m => m.findSiteMemberRole(db, site.id, user.id)).catch(() => null);
            isPreview = memberRole === 'admin';
        }
    }
    if (isPreview) {
        c.header('X-Preview-Mode', '1');
    }

    const rawPreviewToken = (reqUrl.searchParams.get('preview_token') || '').trim();
    let previewTokenTarget: { entityType: 'article' | 'page'; entityId: string } | undefined = undefined;
    if (rawPreviewToken && !isPreview) {
        const { verifySignedPreviewToken } = await import('../core/crypto/preview-token');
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
    const isDiscoveryOrAggregateReq = isRobotsReq || isSitemapReq || isSearchIndexReq || isFeedXmlReq || isRssXmlReq || isFeedJsonReq || isLlmTxtReq;
    if (isInternalMode && !isPreview && (!previewTokenTarget || isDiscoveryOrAggregateReq)) {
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

    const bypassEdgeCache = isPreview
        || Boolean(previewTokenTarget)
        || Boolean(user)
        || hasValidSessionShape
        || isInternalMode
        || Boolean(getCookieValue(cookieHeader, D1_BOOKMARK_COOKIE))
        || cookieHeader.split(';').some((part) => part.trim().startsWith('edge_unlock_'));

    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const hasExplicitLocalePrefix = Boolean(c.get('locale'));
    const edgeCache = getEdgeCache(c.env);
    const {
        localizedReqPath,
        edgeKeyPath,
        isPathCanonicalMatch,
        redirectTrailingSlashIfAllowed,
        cacheHost,
        edgeCacheKey
    } = buildVisitorRouteContext(c, reqUrl, host, normPath, locale, siteDefaultLocale, isPreview);
    const allowSiteRoutePersistForHost = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));

    if (isRobotsReq) {
        if (c.get('locale')) {
            return handleSpecialRouteFallback(c, site, 404, locale, executionCtx, db);
        }
        const robotsRes = buildRobotsResponse(site, host, providerName, copyrightText, isWhitelabel, 'HIT-ROBOTS');
        if (!bypassEdgeCache && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
            await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
            executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(robotsRes.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost))).catch(() => {}));
        }
        return robotsRes;
    }

    // Dedicated cacheable Markdown endpoint (/:slug.md) & non-cacheable Accept: text/markdown 302 redirect (anti-CDN cache poisoning).
    if (normPath.toLowerCase().endsWith('.md') && normPath.length > 4) {
        const { handleMarkdownRouteRequest } = await import('./markdown-route');
        return handleMarkdownRouteRequest({
            c,
            db,
            site,
            normPath,
            locale,
            siteDefaultLocale,
            host,
            reqUrl,
            cacheHost,
            edgeCache,
            edgeCacheKey,
            executionCtx,
            bypassEdgeCache,
            isPreview,
            providerName,
            copyrightText,
            isWhitelabel,
            reqMethod: (c.req.method || 'GET').toUpperCase()
        });
    }
    if (!isDiscoveryOrAggregateReq && (c.req.header('accept') || '').toLowerCase().includes('text/markdown')) {
        const { tryRedirectAcceptMarkdown } = await import('./markdown-route');
        const mdRedirect = await tryRedirectAcceptMarkdown({
            c,
            db,
            site,
            normPath,
            locale,
            siteDefaultLocale,
            isPreview
        });
        if (mdRedirect) return mdRedirect;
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
        let payload: string;
        if (isHit) {
            payload = aggRoute.rendered_html!;
        } else {
            const {
                rebuildSiteSitemapRoute,
                rebuildSiteSearchIndexRoute,
                rebuildSiteLlmTxtRoute,
                rebuildSiteFeedRoute
            } = await import('../core/dal/site-feeds.dal');
            payload = isSitemapReq
                ? await rebuildSiteSitemapRoute(db, site, host, undefined, allowSiteRoutePersistForHost)
                : isSearchIndexReq
                    ? await rebuildSiteSearchIndexRoute(db, site, host, allowSiteRoutePersistForHost)
                    : isLlmTxtReq
                        ? await rebuildSiteLlmTxtRoute(db, site, host, normPath as '/llm.txt' | '/llms.txt', allowSiteRoutePersistForHost)
                        : await rebuildSiteFeedRoute(db, site, host, isFeedJsonReq ? 'json' : 'xml', aggCachePath, locale, allowSiteRoutePersistForHost);
        }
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
        const aggRes = new Response(payload, { status: 200, headers: aggHeaders });
        if (!bypassEdgeCache && isPathCanonicalMatch && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
            await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
            executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(aggRes.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost))).catch(() => {}));
        }
        return aggRes;
    }

    const isRouteSourceOfTruth = site.settings?.routing?.route_source_of_truth !== false;
    const supportedLocales = getSiteSupportedLocales(site);
    const tDbStart = performance.now();

    // Fast-path: single indexed lookup on the canonical path avoids multi-locale IN (...) scans on direct hits and bot 404s.
    const prefetchedFastRoute = c.get('_fastRouteRow' as any) as SiteRouteRow | null | undefined;
    let routeRow: SiteRouteRow | null = isPathCanonicalMatch
        ? (prefetchedFastRoute !== undefined ? prefetchedFastRoute : await findSiteRouteByPath(db, site.id, localizedReqPath))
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
            let memberRole: string | null = null;
            if (user && isSiteAdminUser(user) && user.global_role !== 'superadmin') {
                const { findSiteMemberRole } = await import('../core/dal/auth.dal');
                memberRole = await findSiteMemberRole(db, site.id, user.id);
            }
            const isVerifiedAdmin = Boolean(
                user && isSiteAdminUser(user)
                && (user.global_role === 'superadmin' || memberRole === 'admin')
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
            const { findContentEntityById } = await import('../core/dal/content-read.dal');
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
            const unlockSecret = await resolveOptionalSessionSecret(c);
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
                return c.redirect(encodeAsciiHeaderValue(safeTarget), code);
            }
        }

        const hitRes = await serveCompiledSiteRouteHit({
            c, site, routeRow, routeVis, normPath, locale, siteDefaultLocale,
            localizedReqPath, reqUrl, cacheHost, edgeCache, edgeCacheKey, executionCtx,
            bypassEdgeCache, hasUser: Boolean(isPreview || previewTokenTarget), providerName, copyrightText, isWhitelabel,
            reqMethod: c.req.method || 'GET', redirectTrailingSlashIfAllowed
        });
        if (hitRes) return hitRes;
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
        const { renderDynamicVisitorPage } = await import('../render/dynamic-renderer');
        const verifyPasswordUnlock = async (nodeId: string, accessPassword: string) => {
            const unlockSecret = await resolveOptionalSessionSecret(c);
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
        return c.redirect(encodeAsciiHeaderValue(redirectTarget), (result.status || 302) as any);
    }

    if (result.passwordRequired && result.entityId) {
        const slashRedirect = redirectTrailingSlashIfAllowed();
        if (slashRedirect) return slashRedirect;
        return renderPasswordGateResponse(site, result.entityId, reqUrl.pathname || normPath, locale, c.env, 200, false);
    }

    const nextVersion = (routeRow?.version || 0) + 1;
    const freshVersionToken = `v${nextVersion}_${new Date().toISOString()}`;
    const freshEtag = encodeAsciiHeaderValue(`W/"${site.id}-${localizedReqPath}-${freshVersionToken}"`);
    const siteDefaultRobots = site.settings?.seo?.robots || site.settings?.robots_control || 'index, follow';
    const missRobotsTag = (result.status !== 200 || isPreview || isTokenPreview)
        ? 'noindex, nofollow'
        : (result.robots || (result.noCache ? 'noindex, nofollow' : siteDefaultRobots));
    const resHeaders = makeHtmlHeaders(providerName, copyrightText, (bypassEdgeCache || result.noCache) ? 'BYPASS' : 'MISS', freshEtag, nextVersion, Boolean(bypassEdgeCache || result.noCache), isWhitelabel, missRobotsTag, buildVisitorCspHeader(site), buildHtmlCacheControl(site));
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
            ? cloneForEdgeCache(finalResponse.clone(), Boolean(result.isTranslationFallback), site.updated_at, buildEdgeCacheMeta(site, cacheHost))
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
                    if (edgeClone && edgeCache && isTrustedSiteOriginHost(site, cacheHost)) {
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
