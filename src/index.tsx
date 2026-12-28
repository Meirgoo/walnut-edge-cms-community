import { Hono } from 'hono';
import type { ScheduledEvent, ExecutionContext } from '@cloudflare/workers-types';
import type { AppHonoEnv } from './engine/types';
import type { PluginEngine } from './engine/kernel';
import { createSubAppDispatcher } from './shared/hono-subapp';
import { tryServeVisitorEdgeHitOrFastPath } from './engine/visitor/edge-hit';
import { resolveSiteWithMemoryCache, findSiteById, resolveEffectiveSiteLicenseKey } from './engine/core/dal/site-fast.dal';
import {
    D1_BOOKMARK_COOKIE,
    D1_BOOKMARK_HEADER,
    getRequestDb,
    getRequestEnv
} from './engine/core/dal/d1-session';
import { resolveLocaleFromPathSegment } from './shared/route-path-utils';
import { DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext, isLocalHost, buildForceHttpsRedirectUrl } from './engine/core/url';
import type { PlatformExecutionContext, PlatformRuntimeEnv } from './engine/core/platform';
import { isLocalDevCFAccessBypassEnabled, isCFAccessBuildEnabled } from './engine/core/auth/cf-access-flag';
import {
    ServerTimingRecorder,
    extractClientIp,
    getCookieValue,
    isPreviewRequest,
    isSiteAdminUser,
    isStrictLocalDevEnv
} from './engine/core/utils-core';

const app = new Hono<AppHonoEnv>();

const loadGuardPlugins = async (engine: PluginEngine) => {
    const commercialMod = await (
        (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
            ? Promise.resolve({ commercialPlugins: [] })
            : import('./commercial')
    );
    engine.registerPlugins(commercialMod.commercialPlugins);
};

const loadDefaultPlugins = async (engine: PluginEngine) => {
    const [{ coreServicePlugins }, commercialMod] = await Promise.all([
        import('./engine/services'),
        (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
            ? Promise.resolve({ commercialPlugins: [] })
            : import('./commercial')
    ]);
    engine.registerPlugins(coreServicePlugins);
    engine.registerPlugins(commercialMod.commercialPlugins);
};

function getLoadedSharedPluginEngine(): PluginEngine | undefined {
    return (globalThis as any).__walnutSharedPluginEngine as PluginEngine | undefined;
}

async function getRuntimePluginEngine(): Promise<PluginEngine> {
    let engine = getLoadedSharedPluginEngine();
    if (!engine) {
        const { getSharedPluginEngine } = await import('./engine/kernel');
        engine = getSharedPluginEngine();
    }
    if (!engine.hasPluginLoader()) {
        engine.setGuardPluginLoader(() => loadGuardPlugins(engine!));
        engine.setPluginLoader(() => loadDefaultPlugins(engine!));
    }
    return engine;
}

// Registered before global middleware to serve static assets with zero D1 queries.
const serveStaticAsset = async (c: any) => {
    const assets = c.env?.ASSETS;
    if (assets) {
        const reqHeaders = new Headers(c.req.raw.headers);
        reqHeaders.delete('if-none-match');
        reqHeaders.delete('if-modified-since');

        const cleanReq = new Request(c.req.raw.url, {
            method: c.req.method,
            headers: reqHeaders
        });

        const res = await assets.fetch(cleanReq);
        if (res.status !== 404) {
            const newHeaders = new Headers(res.headers);
            const assetPath = new URL(c.req.raw.url).pathname;
            // Align runtime Worker Assets cache headers with public/_headers.
            const cachePolicy = assetPath === '/favicon.ico'
                ? 'public, max-age=86400'
                : (assetPath === '/shared/material-symbols-subset.woff2'
                    ? 'public, max-age=604800, stale-while-revalidate=86400'
                    : (assetPath === '/admin/theme-contract.md'
                        ? 'public, max-age=3600, stale-while-revalidate=86400'
                        : 'public, max-age=31536000, immutable'));
            newHeaders.set('Cache-Control', cachePolicy);
            return new Response(res.body, {
                status: res.status,
                statusText: res.statusText,
                headers: newHeaders
            });
        }
    }
    return c.notFound();
};

app.get('/favicon.ico', serveStaticAsset);
app.get('/shared/*', serveStaticAsset);
app.get('/admin/js/*', serveStaticAsset);
app.get('/admin/palettes.css', serveStaticAsset);
app.get('/admin/theme-contract.md', serveStaticAsset);
app.get('/api/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }));

const dispatchR2Asset = async (c: any) => {
    const { serveR2MediaAsset } = await import('./engine/r2-assets');
    return serveR2MediaAsset(c, c.req.path.replace(/^\//, ''));
};
app.get('/content/*', dispatchR2Asset);
app.get('/theme/*', dispatchR2Asset);

app.use('*', async (c, next) => {
    const tTotalStart = performance.now();
    const timing = new ServerTimingRecorder();
    c.set('serverTiming' as any, timing);
    (globalThis as any).__CF_ENV__ = c.env;

    const url = new URL(c.req.url);
    c.set('reqUrl' as any, url);
    const reqMethod = (c.req.method || 'GET').toUpperCase();
    const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;

    // Reject unauthenticated admin/API requests before loading admin modules or querying D1.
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
        const hasDevAuth = isLocalDevProbe && (c.req.header('X-Edge-Dev-Auth') === 'admin' || url.searchParams.get('__edge_dev_auth') === 'admin');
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

    if (locale) {
        c.set('locale', locale);
    }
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

    // Short-circuit unknown /api/* paths and wrong-method probes before plugin hydration, D1 site lookup, or 167KB API chunk loading.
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

    // Load full write plugins only on mutating requests or admin API writes; read-only admin/API/ext paths load only guard/license plugins
    // (0 KB in Community edition; skips all 10 core write service plugins in Pro).
    const needsFullPlugins = isWriteEndpoint || isApiAdminPath;
    const needsGuardPlugins =
        !needsFullPlugins && !isStandaloneAdminSession && (
            (isAdminRoute && !isPublicAdminEntry)
            || (isApiV1Route && (hasBearer || hasApiKeyHeader))
            || isExtRoute
            || (isApiPathRoute && (hasBearer || hasApiKeyHeader || hasSessionOrAccess))
        );
    let pluginEngine = getLoadedSharedPluginEngine();
    if (needsFullPlugins || needsGuardPlugins || (isAdminRoute && !isStandalonePublicLogin && !isStandaloneAdminSession) || isApiPathRoute || isExtRoute) {
        pluginEngine = await getRuntimePluginEngine();
    }
    if (needsFullPlugins && pluginEngine) {
        await pluginEngine.ensurePluginsLoaded();
    } else if (needsGuardPlugins && pluginEngine) {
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
        const { resolveCurrentUser } = await import('./engine/core/auth/session');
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

    // Defer i18n dictionary loading unless serving an authenticated admin route or setup;
    // standalone /admin/login loads locales in parallel with D1 checks, /admin/api/session needs no i18n, and /connect/grain loads lazily after code checks.
    if (isAdminRoute && !isStandalonePublicLogin && !isStandaloneAdminSession && (hasSessionOrAccess || rawPathname.startsWith('/admin/setup'))) {
        const { loadAdminLocales, getAdminLocale } = await import('./engine/core/i18n');
        await loadAdminLocales(c.env, getAdminLocale(c));
    }

    // Skip site D1 lookup and JSON.parse on anonymous visitor GET/* so visitor fast-path can hit caches.default first.
    if (isApiRoute && rawPathname !== '/api/health') {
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

    await next();

    if (!isAdminRoute && !isApiPathRoute && !isExtRoute && !isConnectHandoffRoute && !rawPathname.startsWith('/shared')) {
        try {
            (c.env as any)?.PAGE_METRICS?.writeDataPoint?.({
                blobs: [
                    host,
                    actualPath,
                    c.req.header('cf-ipcountry') || 'XX',
                    (c.req.header('user-agent') || '').slice(0, 100),
                    (c.req.header('referer') || '').slice(0, 100)
                ],
                doubles: [c.res?.status || 200, 1],
                indexes: [host]
            });
        } catch {}
    }

    timing.add('total', performance.now() - tTotalStart);
    const stHeader = timing.header();
    const isWorkerBridgeProxyPath = isExtRoute || rawPathname.startsWith('/admin/ext/');
    const activeSession = c.get('d1Session') as any;
    const latestBookmark = (!isWorkerBridgeProxyPath && activeSession?.isPrimaryWritePath) ? activeSession.getBookmark() : null;
    // Never emit D1 bookmark cookies on anonymous GET /admin/login or failed /admin/auth/cf-access,
    // which would otherwise bypass POP edge cache on subsequent public visitor requests for 60s.
    const emitBookmarkCookie = Boolean(latestBookmark && (hasSessionOrAccess || c.get('user') || (isAdminRoute && isWriteEndpoint)));
    if (c.res && (emitBookmarkCookie || latestBookmark || stHeader)) {
        const applyHeaders = (headers: Headers) => {
            if (emitBookmarkCookie && latestBookmark) {
                const secureFlag = isSecureContext(c) ? '; Secure' : '';
                headers.append(
                    'Set-Cookie',
                    `${D1_BOOKMARK_COOKIE}=${encodeURIComponent(latestBookmark)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${secureFlag}`
                );
            }
            if (latestBookmark && (isApiPathRoute || isAdminRoute)) {
                headers.set(D1_BOOKMARK_HEADER, latestBookmark);
            }
            if (stHeader) {
                const existing = headers.get('Server-Timing');
                headers.set('Server-Timing', existing ? `${existing}, ${stHeader}` : stHeader);
            }
        };
        try {
            applyHeaders(c.res.headers);
        } catch {
            // Sub-app fetch() / redirect responses can expose immutable headers in Edge/Node fetch runtimes.
            const headers = new Headers(c.res.headers);
            applyHeaders(headers);
            c.res = new Response(c.res.body, {
                status: c.res.status,
                statusText: c.res.statusText,
                headers
            });
        }
    }
});

app.get('/admin/login', async (c) => {
    const { handlePublicAdminLoginPage } = await import('./admin/public-login');
    return handlePublicAdminLoginPage(c);
});
app.get('/admin/auth/cf-access', async (c) => {
    const { handlePublicAdminCfAccess } = await import('./admin/public-login');
    return handlePublicAdminCfAccess(c);
});
app.get('/admin/api/session', (c) => {
    if (isPreviewRequest(c)) {
        return c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
    }
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    c.header('Pragma', 'no-cache');
    const user = c.get('user');
    if (!user) {
        return c.json({ success: false, authenticated: false }, 401);
    }
    return c.json({
        success: true,
        authenticated: true,
        userId: user.id,
        siteId: c.get('siteId') || ''
    });
});

const dispatchAdminApp = createSubAppDispatcher('/admin', async () => (await import('./admin')).adminApp, getRequestEnv);
app.all('/admin', dispatchAdminApp);
app.all('/admin/*', dispatchAdminApp);

const dispatchApiApp = createSubAppDispatcher('/api', async () => (await import('./engine/api')).apiApp, getRequestEnv);
app.all('/api', dispatchApiApp);
app.all('/api/*', dispatchApiApp);

const dispatchPublicExt = async (c: any) => {
    const { handlePublicExtProxy } = await import('./engine/ext-proxy');
    return handlePublicExtProxy(c, getRuntimePluginEngine);
};
app.all('/ext/:slug', dispatchPublicExt);
app.all('/ext/:slug/*', dispatchPublicExt);

app.get('/connect/grain/', async (c) => {
    const { handleConnectGrainSlash } = await import('./engine/connect-grain');
    return handleConnectGrainSlash(c);
});
app.get('/connect/grain', async (c) => {
    const { handleConnectGrain } = await import('./engine/connect-grain');
    return handleConnectGrain(c);
});

let visitorModulePromise: Promise<typeof import('./engine/visitor')> | null = null;
const getVisitorModule = () => {
    if (!visitorModulePromise) {
        visitorModulePromise = import('./engine/visitor');
    }
    return visitorModulePromise;
};

const dispatchVisitorApp = createSubAppDispatcher('/', async () => (await getVisitorModule()).visitorApp, getRequestEnv);
app.all('*', async (c) => {
    const method = (c.req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
        const fastRes = await tryServeVisitorEdgeHitOrFastPath(c);
        if (fastRes) return fastRes;
    }
    return dispatchVisitorApp(c);
});

app.onError(async (err, c) => {
    console.error('[Global App Error]', err);

    const url = (c.get('reqUrl' as any) as URL | undefined) || new URL(c.req.url);
    if (url.pathname.startsWith('/admin')) {
        return c.text(`Admin Error (500): ${err.message || 'Internal Server Error'}`, 500);
    }
    if (url.pathname.startsWith('/api')) {
        return c.json({ success: false, error: err.message || 'Internal Server Error' }, 500);
    }

    const site = c.get('site' as any) as any;
    const locale = c.get('locale') || 'zh-CN';
    let execCtx: any;
    try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    const { handleSpecialRouteFallback } = await getVisitorModule();
    return handleSpecialRouteFallback(c, site, 500, locale, execCtx, getRequestDb(c));
});

export async function runScheduled(
    env: PlatformRuntimeEnv,
    ctx?: PlatformExecutionContext | ExecutionContext,
    event?: Partial<ScheduledEvent> & { cron?: string; scheduledTime?: number; noRetry?: () => void }
): Promise<void> {
    const { runScheduled: runScheduledImpl } = await import('./engine/scheduled');
    return runScheduledImpl(env, getRuntimePluginEngine, ctx, event);
}

export { app };
export default {
    fetch: app.fetch,
    scheduled: async (event: ScheduledEvent, env: any, ctx: ExecutionContext) => {
        await runScheduled(env, ctx, event);
    }
};
