import { Hono } from 'hono';
import type { ScheduledEvent, ExecutionContext } from '@cloudflare/workers-types';
import type { AppHonoEnv } from './engine/types';
import { createSubAppDispatcher } from './shared/hono-subapp';
import { tryServeVisitorEdgeHitOrFastPath } from './engine/visitor/edge-hit';
import {
    D1_BOOKMARK_COOKIE,
    getRequestDb,
    getRequestEnv
} from './engine/core/dal/d1-session';
import { resolveLocaleFromPathSegment } from './shared/route-path-utils';
import { DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext } from './engine/core/url';
import type { PlatformExecutionContext, PlatformRuntimeEnv } from './engine/core/platform';
import {
    ServerTimingRecorder,
    extractClientIp,
    finalizeEdgeResponseHeaders,
    getCookieValue,
    isSiteAdminUser
} from './engine/core/utils-core';

const app = new Hono<AppHonoEnv>();

// Registered before dynamic routes to serve static assets with zero D1 queries.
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

// Non-visitor routes (/admin/*, /api/*, /ext/*, /connect/grain*) lazily import app-gateway.ts
// so public visitor GET/HEAD cold starts never compile or execute the 10KB admin/API middleware.
const dispatchNonVisitor = async (c: any) => {
    const { handleNonVisitorGateway } = await import('./engine/app-gateway');
    return handleNonVisitorGateway(c);
};
app.all('/admin', dispatchNonVisitor);
app.all('/admin/*', dispatchNonVisitor);
app.all('/api', dispatchNonVisitor);
app.all('/api/*', dispatchNonVisitor);
app.all('/ext/:slug', dispatchNonVisitor);
app.all('/ext/:slug/*', dispatchNonVisitor);
app.get('/connect/grain/', dispatchNonVisitor);
app.get('/connect/grain', dispatchNonVisitor);

let visitorModulePromise: Promise<typeof import('./engine/visitor')> | null = null;
const getVisitorModule = () => {
    if (!visitorModulePromise) {
        visitorModulePromise = import('./engine/visitor');
    }
    return visitorModulePromise;
};

const dispatchVisitorApp = createSubAppDispatcher('/', async () => (await getVisitorModule()).visitorApp, getRequestEnv);

app.all('*', async (c) => {
    const tTotalStart = performance.now();
    const timing = new ServerTimingRecorder();
    c.set('serverTiming' as any, timing);
    (globalThis as any).__CF_ENV__ = c.env;

    const url = new URL(c.req.url);
    c.set('reqUrl' as any, url);
    const rawHostHeader = c.req.header('host');
    const host = (rawHostHeader ? sanitizeHostHeader(rawHostHeader) : '') || sanitizeHostHeader(url.host) || DEFAULT_DEV_HOST;
    c.set('host', host);

    const rawPath = url.pathname;
    let locale = '';
    let actualPath = rawPath;
    if (rawPath.length > 1) {
        const secondSlash = rawPath.indexOf('/', 1);
        const firstSeg = secondSlash === -1 ? rawPath.slice(1) : rawPath.slice(1, secondSlash);
        const matched = firstSeg ? resolveLocaleFromPathSegment(firstSeg) : '';
        if (matched) {
            locale = matched;
            actualPath = secondSlash === -1 ? '/' : (rawPath.slice(secondSlash) || '/');
        }
    }
    if (locale) c.set('locale', locale);
    c.set('actualPath', actualPath);

    const method = (c.req.method || 'GET').toUpperCase();
    const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    let loadedEngine = (globalThis as any).__walnutSharedPluginEngine;
    // Visitor write endpoints (e.g. POST /_unlock) must always enforce ApiShield firewall even on cold isolates.
    if (isWrite && !loadedEngine) {
        const { getRuntimePluginEngine } = await import('./engine/app-gateway');
        loadedEngine = await getRuntimePluginEngine();
        await loadedEngine.ensureGuardPluginsLoaded();
    }
    if (loadedEngine?.hasFirewallHandler?.()) {
        const cookieStr = c.req.header('cookie') || '';
        let isAdminSession = false;
        const sessToken = getCookieValue(cookieStr, 'edge_session');
        const hasCfJwt = Boolean(c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion'));
        if ((sessToken && sessToken.length >= 16) || hasCfJwt) {
            const { resolveCurrentUser } = await import('./engine/core/auth/session');
            const fwUser = await resolveCurrentUser(c).catch(() => null);
            if (fwUser) {
                c.set('user', fwUser);
                c.set('isSuperAdmin', fwUser.global_role === 'superadmin');
                isAdminSession = isSiteAdminUser(fwUser);
            }
        }
        const fwResult = await loadedEngine.checkFirewall(extractClientIp(c), isWrite, url, getRequestEnv(c), c.req.raw.headers, { isAdminSession });
        if (!fwResult.allowed) {
            return c.text(fwResult.reason || 'Forbidden', (fwResult.status || 403) as any);
        }
    }

    let res: Response | null = null;
    if (method === 'GET' || method === 'HEAD') {
        res = await tryServeVisitorEdgeHitOrFastPath(c);
    }
    if (!res) {
        res = await dispatchVisitorApp(c);
    }

    if (!rawPath.startsWith('/shared')) {
        try {
            (c.env as any)?.PAGE_METRICS?.writeDataPoint?.({
                blobs: [
                    host,
                    actualPath,
                    c.req.header('cf-ipcountry') || 'XX',
                    (c.req.header('user-agent') || '').slice(0, 100),
                    (c.req.header('referer') || '').slice(0, 100)
                ],
                doubles: [res.status || 200, 1],
                indexes: [host]
            });
        } catch {}
    }

    timing.add('total', performance.now() - tTotalStart);
    const activeSession = c.get('d1Session') as any;
    const latestBookmark = activeSession?.isPrimaryWritePath ? activeSession.getBookmark() : null;
    const bookmarkCookie = (latestBookmark && c.get('user'))
        ? `${D1_BOOKMARK_COOKIE}=${encodeURIComponent(latestBookmark)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${isSecureContext(c) ? '; Secure' : ''}`
        : undefined;
    return finalizeEdgeResponseHeaders(res, {
        serverTiming: timing.header(),
        bookmarkCookie
    });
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
    const [{ runScheduled: runScheduledImpl }, { getRuntimePluginEngine }] = await Promise.all([
        import('./engine/scheduled'),
        import('./engine/app-gateway')
    ]);
    return runScheduledImpl(env, getRuntimePluginEngine, ctx, event);
}

export { app };
export default {
    fetch: app.fetch,
    scheduled: async (event: ScheduledEvent, env: any, ctx: ExecutionContext) => {
        await runScheduled(env, ctx, event);
    }
};
