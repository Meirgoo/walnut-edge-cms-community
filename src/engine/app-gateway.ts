import type { PluginEngine } from './kernel';
import { apiApp } from './api';
import { handlePublicExtProxy } from './ext-proxy';
import { createSubAppDispatcher } from '../shared/hono-subapp';
import { resolveSiteWithMemoryCache, findSiteById, resolveEffectiveSiteLicenseKey } from './core/dal/site-fast.dal';
import {
    D1_BOOKMARK_COOKIE,
    D1_BOOKMARK_HEADER,
    getRequestDb,
    getRequestEnv
} from './core/dal/d1-session';
import { resolveLocaleFromPathSegment } from '../shared/route-path-utils';
import { DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext, isLocalHost, buildForceHttpsRedirectUrl } from './core/url';
import { isLocalDevCFAccessBypassEnabled, isCFAccessBuildEnabled } from './core/auth/cf-access-flag';
import {
    ServerTimingRecorder,
    extractClientIp,
    finalizeEdgeResponseHeaders,
    getCookieValue,
    isPreviewRequest,
    isSiteAdminUser,
    isStrictLocalDevEnv
} from './core/utils-core';

const loadGuardPlugins = async (engine: PluginEngine) => {
    const commercialMod = await (
        (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
            ? Promise.resolve({ commercialPlugins: [] })
            : import('../commercial')
    );
    engine.registerPlugins(commercialMod.commercialPlugins);
};

const loadDefaultPlugins = async (engine: PluginEngine) => {
    const [{ coreLazyServicePlugins }, commercialMod] = await Promise.all([
        import('./services/lazy-plugins'),
        (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
            ? Promise.resolve({ commercialPlugins: [] })
            : import('../commercial')
    ]);
    engine.registerPlugins(coreLazyServicePlugins);
    engine.registerPlugins(commercialMod.commercialPlugins);
};

export function getLoadedSharedPluginEngine(): PluginEngine | undefined {
    return (globalThis as any).__walnutSharedPluginEngine as PluginEngine | undefined;
}

export async function getRuntimePluginEngine(): Promise<PluginEngine> {
    let engine = getLoadedSharedPluginEngine();
    if (!engine) {
        const { getSharedPluginEngine } = await import('./kernel');
        engine = getSharedPluginEngine();
    }
    if (!engine.hasPluginLoader()) {
        engine.setGuardPluginLoader(() => loadGuardPlugins(engine!));
        engine.setPluginLoader(() => loadDefaultPlugins(engine!));
    }
    return engine;
}

export async function getRuntimePluginEngineAndContext() {
    const [engine, kernel] = await Promise.all([
        getRuntimePluginEngine(),
        import('./kernel')
    ]);
    return { pluginEngine: engine, createHookContext: kernel.createHookContext };
}

const dispatchAdminApp = createSubAppDispatcher('/admin', async () => (await import('../admin')).adminApp, getRequestEnv);
const dispatchApiApp = createSubAppDispatcher('/api', async () => apiApp, getRequestEnv);

function applyGatewayResponseHeaders(
    c: any,
    res: Response,
    timing: ServerTimingRecorder,
    tTotalStart: number,
    opts: { isExtProxyPath: boolean; isAdminRoute: boolean; isApiPathRoute: boolean; hasSessionOrAccess: boolean; isWriteEndpoint: boolean }
): Response {
    timing.add('total', performance.now() - tTotalStart);
    const activeSession = c.get('d1Session') as any;
    const latestBookmark = (!opts.isExtProxyPath && activeSession?.isPrimaryWritePath) ? activeSession.getBookmark() : null;
    // Never emit D1 bookmark cookies on anonymous GET /admin/login or failed /admin/auth/cf-access,
    // which would otherwise bypass POP edge cache on subsequent public visitor requests for 60s.
    const emitBookmarkCookie = Boolean(latestBookmark && (opts.hasSessionOrAccess || c.get('user') || (opts.isAdminRoute && opts.isWriteEndpoint)));
    return finalizeEdgeResponseHeaders(res, {
        serverTiming: timing.header(),
        bookmarkCookie: (emitBookmarkCookie && latestBookmark)
            ? `${D1_BOOKMARK_COOKIE}=${encodeURIComponent(latestBookmark)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${isSecureContext(c) ? '; Secure' : ''}`
            : undefined,
        bookmarkHeaderName: (latestBookmark && (opts.isApiPathRoute || opts.isAdminRoute)) ? D1_BOOKMARK_HEADER : undefined,
        bookmarkHeaderValue: latestBookmark || undefined
    });
}

/**
 * Lazily-loaded gateway for /admin/*, /api/*, /ext/*, and /connect/grain* routes.
 * Kept physically out of src/index.tsx so cold public visitor GET/HEAD requests never compile or execute it.
 */
export async function handleNonVisitorGateway(c: any): Promise<Response> {
    const tTotalStart = performance.now();
    const timing = new ServerTimingRecorder();
    c.set('serverTiming' as any, timing);
    (globalThis as any).__CF_ENV__ = c.env;

    const url = new URL(c.req.url);
    c.set('reqUrl' as any, url);
    const reqMethod = (c.req.method || 'GET').toUpperCase();
    const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;

    const rawPathname = url.pathname;
    const cookieStr = c.req.header('cookie') || '';
    const sessionToken = getCookieValue(cookieStr, 'edge_session');
    const hasValidFormatSession = Boolean(sessionToken && sessionToken.length >= 16);
    const cfJwtHeader = c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion');
    const cfaBuildOn = isCFAccessBuildEnabled();
    const hasPlausibleCfJwt = Boolean(cfaBuildOn && (c.env as any)?.CF_ACCESS_TEAM_NAME && (c.env as any)?.CF_ACCESS_AUD && cfJwtHeader && cfJwtHeader.split('.').length === 3 && getCookieValue(cookieStr, 'edge_no_auto_cfa') !== '1');
    const hasCfAccess = cfaBuildOn && (hasPlausibleCfJwt || isLocalDevCFAccessBypassEnabled(c));

    if (rawPathname === '/api/quick-actions/state') {
        const rawHost = c.req.header('host') || url.host || '';
        const isLocalDevProbe = isStrictLocalDevEnv(c.env, rawHost);
        const hasDevAuth = isLocalDevProbe && c.req.header('X-Edge-Dev-Auth') === 'admin';
        if (!hasValidFormatSession && !hasCfAccess && !hasDevAuth) {
            return c.json({ authenticated: false });
        }
    }

    if (rawPathname === '/admin/switch-locale' && reqMethod !== 'POST') {
        return c.text('Method Not Allowed', 405);
    }
    if (rawPathname === '/admin/api/login' && reqMethod !== 'POST') {
        c.header('Allow', 'POST');
        return c.text('Method Not Allowed', 405);
    }

    const isAdminPath = rawPathname === '/admin' || rawPathname.startsWith('/admin/');
    const isApiAdminPath = rawPathname === '/api/admin' || rawPathname.startsWith('/api/admin/');
    if (isAdminPath || isApiAdminPath) {
        const isPublicAdminAuthPath =
            rawPathname === '/admin/login' ||
            rawPathname === '/admin/api/login' ||
            rawPathname === '/admin/auth/cf-access' ||
            rawPathname.startsWith('/admin/setup') ||
            rawPathname === '/admin/switch-locale';
        if (!isPublicAdminAuthPath) {
            const authHeader = c.req.header('authorization') || '';
            const hasBearer = authHeader.startsWith('Bearer ') && authHeader.length > 16;

            if (!hasValidFormatSession && !hasCfAccess && !(isApiAdminPath && hasBearer)) {
                if ((reqMethod === 'GET' || reqMethod === 'HEAD') && !isSecureContext(c) && !isLocalHost(url.hostname) && c.env?.DB) {
                    const reqHost = sanitizeHostHeader(c.req.header('host')) || sanitizeHostHeader(url.host) || DEFAULT_DEV_HOST;
                    if (!isLocalHost(reqHost)) {
                        const targetSite = await resolveSiteWithMemoryCache(c.env.DB, reqHost).catch(() => null);
                        const forceHttpsTarget = buildForceHttpsRedirectUrl(c, targetSite);
                        if (forceHttpsTarget) {
                            return c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS);
                        }
                    }
                }
                if (isApiAdminPath || rawPathname.includes('/api/') || c.req.header('Accept')?.includes('application/json')) {
                    return c.json({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401);
                }
                if (c.req.header('HX-Request')) {
                    c.header('HX-Redirect', '/admin/login');
                    return c.body(null, 401);
                }
                return c.redirect('/admin/login', 302);
            }
        }
    }

    const rawHostHeader = c.req.header('host');
    const host = (rawHostHeader ? sanitizeHostHeader(rawHostHeader) : '') || sanitizeHostHeader(url.host) || DEFAULT_DEV_HOST;
    c.set('host', host);

    const pathParts = url.pathname.split('/').filter(Boolean);
    let locale = '';
    let actualPath = url.pathname;
    const matchedPathLocale = pathParts.length > 0 ? resolveLocaleFromPathSegment(pathParts[0]) : '';
    if (matchedPathLocale) {
        locale = matchedPathLocale;
        actualPath = '/' + pathParts.slice(1).join('/');
        if (actualPath === '') actualPath = '/';
    }
    if (locale) c.set('locale', locale);
    c.set('actualPath', actualPath);

    const isAdminRoute = isAdminPath;
    const isPublicAdminEntry =
        rawPathname === '/admin/login'
        || rawPathname === '/admin/api/login'
        || rawPathname === '/admin/auth/cf-access'
        || rawPathname.startsWith('/admin/setup')
        || rawPathname === '/admin/switch-locale';
    const isQuickActionsState = rawPathname === '/api/quick-actions/state';
    const isQuickActionsRoute = isQuickActionsState || rawPathname.startsWith('/api/quick-actions/');
    const isApiPathRoute = rawPathname === '/api' || rawPathname.startsWith('/api/');
    const isApiRoute = isApiPathRoute && !isQuickActionsState;
    const isApiV1Route = rawPathname === '/api/v1' || rawPathname.startsWith('/api/v1/');
    const isExtRoute = rawPathname === '/ext' || rawPathname.startsWith('/ext/');
    const isConnectHandoffRoute = rawPathname === '/connect/grain' || rawPathname === '/connect/grain/';
    const hasSessionOrAccess = hasValidFormatSession || hasCfAccess;

    const authHeader = c.req.header('authorization') || '';
    const hasBearer = authHeader.startsWith('Bearer ') && authHeader.length > 16;
    const hasApiKeyHeader = Boolean(c.req.header('x-api-key'));
    if (isApiV1Route && !hasBearer && !hasApiKeyHeader) {
        return c.json({ error: 'TOKEN_EMPTY: Missing Authorization Bearer token', code: 'UNAUTHORIZED_TOKEN' }, 401);
    }

    if (isApiPathRoute && !isApiV1Route && !isApiAdminPath) {
        const isPostOnlyApi =
            rawPathname === '/api/upload'
            || rawPathname === '/api/forms/submit'
            || rawPathname.startsWith('/api/forms/submit/')
            || rawPathname === '/api/webhooks/submit'
            || rawPathname.startsWith('/api/webhooks/submit/')
            || rawPathname === '/api/quick-actions/purge-cache'
            || rawPathname === '/api/quick-actions/micro'
            || rawPathname === '/api/ecosystem/pair'
            || rawPathname === '/api/ecosystem/exchange'
            || rawPathname === '/api/ecosystem/media/upload'
            || rawPathname === '/api/ecosystem/sync';
        const isGetOnlyApi =
            rawPathname === '/api/health'
            || rawPathname === '/api/status'
            || rawPathname === '/api/articles'
            || rawPathname === '/api/micros'
            || rawPathname === '/api/datasets'
            || rawPathname === '/api/media'
            || rawPathname === '/api/feed'
            || rawPathname === '/api/search'
            || rawPathname === '/api/quick-actions/state'
            || rawPathname === '/api/quick-actions/search'
            || rawPathname === '/api/ecosystem/status'
            || rawPathname === '/api/ecosystem/me';
        if (isPostOnlyApi) {
            if (reqMethod !== 'POST' && reqMethod !== 'OPTIONS') {
                c.header('Allow', 'POST');
                return c.json({ success: false, error: 'Method Not Allowed' }, 405);
            }
        } else if (isGetOnlyApi) {
            if (reqMethod !== 'GET' && reqMethod !== 'HEAD' && reqMethod !== 'OPTIONS') {
                c.header('Allow', 'GET, HEAD');
                return c.json({ success: false, error: 'Method Not Allowed' }, 405);
            }
        } else {
            return c.json({ success: false, error: 'Not Found' }, 404);
        }
    }

    const isWriteEndpoint = reqMethod !== 'GET' && reqMethod !== 'HEAD' && reqMethod !== 'OPTIONS';
    const isStandalonePublicLogin = (rawPathname === '/admin/login' || rawPathname === '/admin/auth/cf-access')
        && (reqMethod === 'GET' || reqMethod === 'HEAD');
    const isStandaloneAdminSession = rawPathname === '/admin/api/session'
        && (reqMethod === 'GET' || reqMethod === 'HEAD');
    const isStandaloneApiStatus = rawPathname === '/api/status'
        && (reqMethod === 'GET' || reqMethod === 'HEAD');

    const needsRegistry =
        !isStandaloneAdminSession && (
            isWriteEndpoint
            || isApiAdminPath
            || (isAdminRoute && !isPublicAdminEntry)
            || (isApiV1Route && (hasBearer || hasApiKeyHeader))
            || isExtRoute
            || (isApiPathRoute && (hasBearer || hasApiKeyHeader || hasSessionOrAccess))
        );
    let pluginEngine = getLoadedSharedPluginEngine();
    if (needsRegistry || (isAdminRoute && !isStandalonePublicLogin && !isStandaloneAdminSession) || (isApiPathRoute && !isStandaloneApiStatus) || isExtRoute) {
        pluginEngine = await getRuntimePluginEngine();
    }
    // Load only the lightweight (~6 KB) lazy descriptor registry here; individual service/commercial
    // chunks are materialized on demand inside runPipeline(ctx) / checkFirewall() for the active action.
    if ((isWriteEndpoint || isApiAdminPath) && pluginEngine) {
        await pluginEngine.ensurePluginsLoaded();
    } else if (needsRegistry && pluginEngine) {
        await pluginEngine.ensureGuardPluginsLoaded();
    }

    const resolveAndBindSite = async () => {
        if (!c.env?.DB || c.get('siteId')) return;
        const tSiteStart = performance.now();
        try {
            const rawSwitchedSite = (isAdminPath || isQuickActionsRoute) ? getCookieValue(cookieStr, 'edge_active_site') : '';
            let switchedSiteId = '';
            if (rawSwitchedSite) {
                try { switchedSiteId = decodeURIComponent(rawSwitchedSite); } catch { switchedSiteId = rawSwitchedSite; }
            }
            const primaryDbForAdmin = (isAdminPath || isApiAdminPath)
                ? getRequestDb(c, 'first-primary')
                : getRequestDb(c);
            if (!primaryDbForAdmin) return;
            const site = (switchedSiteId ? await findSiteById(primaryDbForAdmin, switchedSiteId).catch(() => null) : null)
                || await resolveSiteWithMemoryCache(primaryDbForAdmin, host);
            if (site && site.status === 'active') {
                c.set('siteId', site.id);
                c.set('siteDomain', site.primary_domain);
                c.set('site' as any, site);
                const resolvedInstKey = resolveEffectiveSiteLicenseKey(site);
                if (resolvedInstKey) {
                    c.set('licenseKey' as any, resolvedInstKey);
                }
            }
        } catch {}
        timing.add('site', performance.now() - tSiteStart);
    };

    if ((isAdminPath || isApiAdminPath || isQuickActionsRoute) && (hasSessionOrAccess || hasBearer)) {
        await resolveAndBindSite();
    }

    let isAdminSession = false;
    if ((isAdminPath || isApiAdminPath || isQuickActionsRoute) && (hasSessionOrAccess || hasBearer) && c.env?.DB) {
        if (isAdminPath || isApiAdminPath || isWriteEndpoint) {
            getRequestDb(c, 'first-primary');
        }
        const { resolveCurrentUser } = await import('./core/auth/session');
        const fwUser = await resolveCurrentUser(c).catch(() => null);
        if (fwUser) {
            c.set('user', fwUser);
            c.set('isSuperAdmin', fwUser.global_role === 'superadmin');
        }
        isAdminSession = isSiteAdminUser(fwUser);
    }
    if (pluginEngine?.hasFirewallHandler()) {
        const reqEnv = getRequestEnv(c);
        const firewallResult = await pluginEngine.checkFirewall(extractClientIp(c), isWriteEndpoint, url, reqEnv, c.req.raw.headers, { isAdminSession });
        if (!firewallResult.allowed) {
            return c.text(firewallResult.reason || 'Forbidden', (firewallResult.status || 403) as any);
        }
    }

    const hasValidConnectCode = isConnectHandoffRoute && /^wn_code_[a-zA-Z0-9_-]{8,128}$/.test((url.searchParams.get('code') || '').trim());

    if (isAdminRoute && !isStandalonePublicLogin && !isStandaloneAdminSession && (hasSessionOrAccess || rawPathname.startsWith('/admin/setup'))) {
        const { loadAdminLocales, getAdminLocale } = await import('./core/i18n');
        await loadAdminLocales(c.env, getAdminLocale(c));
    }

    if (isApiRoute && rawPathname !== '/api/health' && !isStandaloneApiStatus) {
        await resolveAndBindSite();
    }

    if ((isAdminRoute || isApiPathRoute || isExtRoute || hasValidConnectCode) && (reqMethod === 'GET' || reqMethod === 'HEAD') && !isSecureContext(c) && !isLocalHost(url.hostname) && !isLocalHost(host) && c.env?.DB) {
        await resolveAndBindSite();
        const forceHttpsTarget = buildForceHttpsRedirectUrl(c, c.get('site' as any) as any);
        if (forceHttpsTarget) {
            return c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS);
        }
    }

    if ((isAdminRoute || isApiPathRoute || isExtRoute) && pluginEngine) {
        c.set('pluginEngine', pluginEngine);
    }

    let res: Response;
    if (rawPathname === '/admin/login' && (reqMethod === 'GET' || reqMethod === 'HEAD')) {
        const { handlePublicAdminLoginPage } = await import('../admin/public-login');
        res = await handlePublicAdminLoginPage(c);
    } else if (rawPathname === '/admin/auth/cf-access' && (reqMethod === 'GET' || reqMethod === 'HEAD')) {
        const { handlePublicAdminCfAccess } = await import('../admin/public-login');
        res = await handlePublicAdminCfAccess(c);
    } else if (isStandaloneAdminSession) {
        if (isPreviewRequest(c)) {
            res = c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
        } else {
            c.header('X-Frame-Options', 'DENY');
            c.header('Content-Security-Policy', "frame-ancestors 'none'");
            c.header('X-Robots-Tag', 'noindex, nofollow');
            c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
            c.header('Pragma', 'no-cache');
            const user = c.get('user');
            res = !user
                ? c.json({ success: false, authenticated: false }, 401)
                : c.json({ success: true, authenticated: true, userId: user.id, siteId: c.get('siteId') || '' });
        }
    } else if (isAdminRoute) {
        res = await dispatchAdminApp(c);
    } else if (isApiPathRoute) {
        res = await dispatchApiApp(c);
    } else if (isExtRoute) {
        res = await handlePublicExtProxy(c, getRuntimePluginEngine);
    } else if (rawPathname === '/connect/grain/' && (reqMethod === 'GET' || reqMethod === 'HEAD')) {
        const { handleConnectGrainSlash } = await import('./connect-grain');
        res = await handleConnectGrainSlash(c);
    } else if (rawPathname === '/connect/grain' && (reqMethod === 'GET' || reqMethod === 'HEAD')) {
        const { handleConnectGrain } = await import('./connect-grain');
        res = await handleConnectGrain(c);
    } else {
        res = c.notFound();
    }

    return applyGatewayResponseHeaders(c, res, timing, tTotalStart, {
        isExtProxyPath: isExtRoute || rawPathname.startsWith('/admin/ext/'),
        isAdminRoute,
        isApiPathRoute,
        hasSessionOrAccess,
        isWriteEndpoint
    });
}
