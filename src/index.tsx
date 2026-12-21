import { Hono } from 'hono';
import type { ScheduledEvent, ExecutionContext } from '@cloudflare/workers-types';
import type { AppHonoEnv } from './engine/types';
import { commercialPlugins } from './commercial';
import { getSharedPluginEngine, forwardWorkerBridgeProxy } from './engine/kernel';
import { DAL } from './engine/dal';
import { coreServicePlugins } from './engine/services';
import type { TaskPlugin } from './engine/services/task.plugin';
import { visitorApp, handleSpecialRouteFallback } from './engine/visitor';
import { checkQueryRateLimit, checkQueryRateLimitWithRetry } from './engine/core/dal';
import { resolveSiteWithMemoryCache, findSiteById, resolveEffectiveSiteLicenseKey } from './engine/core/dal/sites.dal';
import { probeScheduledCronState, recordSchedulerHeartbeatIfDue } from './engine/core/dal/tasks.dal';
import {
    D1_BOOKMARK_COOKIE,
    D1_BOOKMARK_HEADER,
    createD1Session,
    initRequestD1Session,
    getRequestDb,
    getRequestEnv
} from './engine/core/dal/d1-session';
import { loadAdminLocales, resolveLocaleFromPathSegment, t } from './engine/core/i18n';
import { fetchAsset } from './engine/core/assets';
import { renderTemplate } from './engine/render/template';
import { ENGINE_CORE_VERSION } from './engine/version';
import { DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext, isLocalHost, buildForceHttpsRedirectUrl, resolveMediaVariantR2Key } from './engine/core/url';
import { createDefaultExecutionContext, getEdgeCache, type PlatformExecutionContext, type PlatformRuntimeEnv } from './engine/core/platform';
import { resolveCurrentUser, isLocalDevCFAccessBypassEnabled, isCFAccessBuildEnabled } from './engine/core/auth';
import {
    ServerTimingRecorder,
    escapeHtmlAttr,
    extractClientIp,
    getCookieValue,
    isSiteAdminUser,
    isStrictLocalDevEnv,
    parseJson
} from './engine/core/utils';

const app = new Hono<AppHonoEnv>();

const pluginEngine = getSharedPluginEngine();
pluginEngine.registerPlugins(coreServicePlugins);
pluginEngine.registerPlugins(commercialPlugins);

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
                    : 'public, max-age=31536000, immutable');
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

const serveR2MediaAsset = async (c: any, r2Key: string) => {
    if (r2Key.includes('\0') || r2Key.includes('%00')) {
        return c.text('Bad Request: Invalid path characters', 400);
    }

    let decoded = r2Key;
    try {
        decoded = decodeURIComponent(r2Key);
    } catch {
        return c.text('Bad Request: Malformed URI encoding', 400);
    }

    if (decoded.includes('\0')) {
        return c.text('Bad Request: Invalid path characters', 400);
    }

    const segments = decoded.split(/[/\\]+/).filter(Boolean);
    if (segments.some(seg => seg === '..' || seg === '.')) {
        return c.text('Forbidden: Directory traversal attempt detected', 403);
    }

    const cleanKey = segments.join('/');

    // Restrict R2 reads to content/ and theme/ prefixes to prevent leaking snapshots, backups, or root objects.
    if (!cleanKey.startsWith('content/') && !cleanKey.startsWith('theme/')) {
        return c.text('Forbidden: Access outside allowed asset root is prohibited', 403);
    }

    const reqMethod = (c.req.method || 'GET').toUpperCase();
    const edgeCache = (reqMethod === 'GET' || reqMethod === 'HEAD') ? getEdgeCache(c.env) : null;
    let edgeCacheKey: Request | null = null;
    if (edgeCache) {
        const rawReqUrl = new URL(c.req.url);
        const canonicalCacheUrl = new URL(`${rawReqUrl.origin}/${cleanKey}`);
        if (cleanKey.startsWith('content/')) {
            const qW = c.req.query('w');
            const qSize = c.req.query('size');
            if (qW) canonicalCacheUrl.searchParams.set('w', qW);
            if (qSize) canonicalCacheUrl.searchParams.set('size', qSize);
        }
        const qVer = c.req.query('v');
        if (qVer) canonicalCacheUrl.searchParams.set('v', qVer);
        edgeCacheKey = new Request(canonicalCacheUrl.toString(), { method: 'GET' });
    }
    const ifNoneMatch = c.req.header('if-none-match');

    if (edgeCache && edgeCacheKey) {
        try {
            const edgeHit = await edgeCache.match(edgeCacheKey);
            if (edgeHit) {
                const hitEtag = edgeHit.headers.get('etag');
                if (ifNoneMatch && hitEtag && ifNoneMatch === hitEtag) {
                    const headers304 = new Headers(edgeHit.headers);
                    headers304.set('X-Edge-Cache', 'HIT-304');
                    return new Response(null, { status: 304, headers: headers304 });
                }
                const hitHeaders = new Headers(edgeHit.headers);
                hitHeaders.set('X-Edge-Cache', 'HIT');
                return new Response(reqMethod === 'HEAD' ? null : edgeHit.body, {
                    status: edgeHit.status,
                    headers: hitHeaders
                });
            }
        } catch {}
    }

    const bucket = c.env?.BUCKET;
    if (!bucket) {
        return c.text('R2 Storage Not Configured', 500);
    }

    const variantReq = cleanKey.startsWith('content/')
        ? resolveMediaVariantR2Key(cleanKey, c.req.query('w'), c.req.query('size'))
        : null;
    let object = variantReq ? await bucket.get(variantReq.variantKey) : null;
    let servedVariant: string = object && variantReq ? variantReq.tier : 'original';
    if (!object) {
        object = await bucket.get(cleanKey);
        servedVariant = 'original';
    }
    if (!object) {
        return c.notFound();
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    // Only content/* (immutable unique keys) or explicitly versioned ?v= assets qualify for 1-year immutable caching across POPs.
    const isImmutableR2Url = cleanKey.startsWith('content/') || Boolean(c.req.query('v'));
    headers.set('Cache-Control', isImmutableR2Url ? 'public, max-age=31536000, immutable' : 'public, max-age=300, s-maxage=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (cleanKey.startsWith('content/')) {
        headers.set('Vary', 'Accept');
        headers.set('X-Media-Variant', servedVariant);
        const contentTypeLower = (headers.get('content-type') || '').toLowerCase();
        const isActiveNonRaster = /\.(?:svg|html?|xhtml|xml|pdf)$/i.test(cleanKey)
            || contentTypeLower.includes('svg')
            || contentTypeLower.includes('html')
            || contentTypeLower.includes('xml')
            || contentTypeLower.includes('pdf');
        if (isActiveNonRaster && !headers.has('content-disposition')) {
            const rawFileName = segments[segments.length - 1] || 'download';
            const asciiFallback = rawFileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
            // Escape parentheses/apostrophes/asterisks per RFC 5987 since encodeURIComponent leaves them unencoded.
            const rfc5987Name = encodeURIComponent(rawFileName).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
            headers.set('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Name}`);
        }
    } else if (cleanKey.startsWith('theme/')) {
        // Sandboxed srcdoc preview runs from an opaque null origin, requiring CORS for ESM scripts and @font-face.
        headers.set('Access-Control-Allow-Origin', '*');
    }

    if (ifNoneMatch && object.httpEtag && ifNoneMatch === object.httpEtag) {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response(null, { status: 304, headers });
    }

    if (reqMethod === 'HEAD') {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response(null, { headers, status: 200 });
    }

    const r2Res = new Response(object.body, {
        headers,
        status: 200,
    });
    let execCtx: any;
    try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
    if (edgeCache && edgeCacheKey && reqMethod === 'GET' && execCtx?.waitUntil) {
        const cacheHeaders = new Headers(headers);
        // Strip Vary: Accept when putting into caches.default so CF Cache API accepts the entry cleanly.
        cacheHeaders.delete('Vary');
        const cacheableClone = r2Res.clone();
        execCtx.waitUntil(
            edgeCache.put(edgeCacheKey, new Response(cacheableClone.body, { status: 200, headers: cacheHeaders })).catch(() => {})
        );
    }
    return r2Res;
};

app.get('/content/*', (c) => serveR2MediaAsset(c, c.req.path.replace(/^\//, '')));
app.get('/theme/*', (c) => serveR2MediaAsset(c, c.req.path.replace(/^\//, '')));

// On-the-fly R2 -> Cloudflare Images binding endpoint with canonical cache keys, stream cleanup, and raw quota fallback.
app.get('/_image', async (c) => {
    const rawKeyParam = String(c.req.query('key') || c.req.query('src') || '').trim();
    if (!rawKeyParam || rawKeyParam.includes('\0') || rawKeyParam.includes('%00')) {
        return c.text('Bad Request: Missing or invalid media key', 400);
    }
    let decodedKey = rawKeyParam;
    try {
        decodedKey = decodeURIComponent(rawKeyParam);
    } catch {
        return c.text('Bad Request: Malformed URI encoding', 400);
    }
    const segs = decodedKey.replace(/^\/+/, '').split(/[/\\]+/).filter(Boolean);
    if (segs.some(s => s === '..' || s === '.')) {
        return c.text('Forbidden: Directory traversal attempt detected', 403);
    }
    const cleanKey = segs.join('/');
    if (!cleanKey.startsWith('content/')) {
        return c.text('Forbidden: Only /content/* assets can be transformed', 403);
    }

    const rawW = Number(c.req.query('w') || c.req.query('width') || 0);
    const width = Number.isFinite(rawW) && rawW > 0 ? Math.min(2400, Math.max(32, Math.round(rawW))) : 0;
    const rawQ = Number(c.req.query('q') || c.req.query('quality') || 85);
    const quality = Number.isFinite(rawQ) && rawQ > 0 ? Math.min(100, Math.max(20, Math.round(rawQ))) : 85;
    const fitRaw = String(c.req.query('fit') || 'scale-down').trim().toLowerCase();
    const fit = (fitRaw === 'contain' || fitRaw === 'cover' || fitRaw === 'crop' || fitRaw === 'pad') ? fitRaw : 'scale-down';
    const fmtRaw = String(c.req.query('f') || c.req.query('format') || 'webp').trim().toLowerCase();
    const targetFormat = fmtRaw === 'avif' ? 'image/avif' : (fmtRaw === 'jpeg' || fmtRaw === 'jpg' ? 'image/jpeg' : (fmtRaw === 'png' ? 'image/png' : 'image/webp'));

    const reqMethod = (c.req.method || 'GET').toUpperCase();
    const edgeCache = (reqMethod === 'GET' || reqMethod === 'HEAD') ? getEdgeCache(c.env) : null;
    let cacheKeyReq: Request | null = null;
    if (edgeCache) {
        const canon = new URL(`${new URL(c.req.url).origin}/_image`);
        canon.searchParams.set('key', cleanKey);
        if (width) canon.searchParams.set('w', String(width));
        if (targetFormat !== 'image/png') canon.searchParams.set('q', String(quality));
        canon.searchParams.set('fit', fit);
        canon.searchParams.set('f', targetFormat.split('/')[1]);
        cacheKeyReq = new Request(canon.toString(), { method: 'GET' });
    }
    const ifNoneMatch = c.req.header('if-none-match');
    if (edgeCache && cacheKeyReq) {
        try {
            const cached = await edgeCache.match(cacheKeyReq);
            if (cached) {
                const hitEtag = cached.headers.get('etag');
                if (ifNoneMatch && hitEtag && ifNoneMatch === hitEtag) {
                    const h304 = new Headers(cached.headers);
                    h304.set('X-Edge-Cache', 'HIT-304');
                    return new Response(null, { status: 304, headers: h304 });
                }
                const hitH = new Headers(cached.headers);
                hitH.set('X-Edge-Cache', 'HIT');
                return new Response(reqMethod === 'HEAD' ? null : cached.body, { status: cached.status, headers: hitH });
            }
        } catch {}
    }

    const bucket = c.env?.BUCKET;
    if (!bucket) return c.text('R2 Storage Not Configured', 500);
    const object = await bucket.get(cleanKey);
    if (!object) return c.notFound();

    const baseHeaders = new Headers();
    object.writeHttpMetadata(baseHeaders);
    const fingerprint = `${width}:${fit}:${targetFormat}:${targetFormat === 'image/png' ? 'lossless' : quality}`;
    const transformEtag = object.httpEtag ? `"${object.httpEtag.replace(/"/g, '')}-${fingerprint}"` : '';

    if (ifNoneMatch && transformEtag && ifNoneMatch === transformEtag) {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        baseHeaders.set('etag', transformEtag);
        return new Response(null, { status: 304, headers: baseHeaders });
    }

    const canTransform = Boolean(c.env?.IMAGES) && !/\.svg$/i.test(cleanKey) && (width > 0 || fmtRaw !== '');
    if (canTransform && reqMethod === 'GET') {
        try {
            let pipeline = (c.env as any).IMAGES.input(object.body);
            if (width > 0) {
                pipeline = pipeline.transform({ width, fit });
            }
            // Omit quality for PNG so Cloudflare Images binding preserves lossless RGB/RGBA instead of PNG8 quantization.
            const outputOpts: Record<string, any> = { format: targetFormat };
            if (targetFormat !== 'image/png') {
                outputOpts.quality = quality;
            }
            const transformedRes = await pipeline.output(outputOpts).response();
            const outHeaders = new Headers(transformedRes.headers);
            outHeaders.set('Content-Type', targetFormat);
            outHeaders.set('Cache-Control', 'public, max-age=31536000, immutable');
            outHeaders.set('X-Content-Type-Options', 'nosniff');
            if (transformEtag) outHeaders.set('etag', transformEtag);
            const finalRes = new Response(transformedRes.body, { status: 200, headers: outHeaders });
            let execCtx: any;
            try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
            if (edgeCache && cacheKeyReq && execCtx?.waitUntil) {
                execCtx.waitUntil(edgeCache.put(cacheKeyReq, finalRes.clone()).catch(() => {}));
            }
            return finalRes;
        } catch {
            // Re-fetch original body after failed stream read and serve unpinned fallback so quota outages don't stick in caches.
            const fallbackObj = await bucket.get(cleanKey);
            if (!fallbackObj) return c.notFound();
            const fbHeaders = new Headers();
            fallbackObj.writeHttpMetadata(fbHeaders);
            fbHeaders.delete('last-modified');
            if (fallbackObj.httpEtag) fbHeaders.set('etag', `"${fallbackObj.httpEtag.replace(/"/g, '')}-raw"`);
            fbHeaders.set('Cache-Control', 'public, max-age=60, no-transform');
            fbHeaders.set('X-Content-Type-Options', 'nosniff');
            fbHeaders.set('X-Image-Fallback', 'original');
            return new Response(fallbackObj.body, { status: 200, headers: fbHeaders });
        }
    }

    if (reqMethod === 'HEAD') {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response(null, { status: 200, headers: baseHeaders });
    }
    baseHeaders.set('Cache-Control', 'public, max-age=300, no-transform');
    baseHeaders.set('X-Content-Type-Options', 'nosniff');
    baseHeaders.delete('last-modified');
    if (object.httpEtag) baseHeaders.set('etag', `"${object.httpEtag.replace(/"/g, '')}-raw"`);
    return new Response(object.body, { status: 200, headers: baseHeaders });
});

let taskPluginInstance: TaskPlugin | null = null;

app.use('*', async (c, next) => {
    const tTotalStart = performance.now();
    const timing = new ServerTimingRecorder();
    c.set('serverTiming' as any, timing);
    (globalThis as any).__CF_ENV__ = c.env;

    const url = new URL(c.req.url);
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

    const isAdminPath = rawPathname === '/admin' || rawPathname.startsWith('/admin/');
    const isApiAdminPath = rawPathname === '/api/admin' || rawPathname.startsWith('/api/admin/');
    if (isAdminPath || isApiAdminPath) {
        const isPublicAdminAuthPath =
            rawPathname === '/admin/login' ||
            rawPathname === '/admin/api/login' ||
            rawPathname === '/admin/auth/cf-access' ||
            rawPathname.startsWith('/admin/setup') ||
            rawPathname.startsWith('/admin/switch-locale');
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

    const d1Session = initRequestD1Session(c);
    const reqEnv = getRequestEnv(c);
    const db = d1Session?.sessionDb ?? c.env?.DB;

    const isAdminRoute = rawPathname === '/admin' || rawPathname.startsWith('/admin/');
    const isQuickActionsState = rawPathname === '/api/quick-actions/state';
    const isApiPathRoute = rawPathname === '/api' || rawPathname.startsWith('/api/');
    const isApiRoute = isApiPathRoute && !isQuickActionsState;
    const isExtRoute = rawPathname === '/ext' || rawPathname.startsWith('/ext/');
    const isConnectHandoffRoute = rawPathname === '/connect/grain' || rawPathname === '/connect/grain/';
    const hasSessionOrAccess = hasValidFormatSession || hasCfAccess;

    const authHeader = c.req.header('authorization') || '';
    const hasBearer = authHeader.startsWith('Bearer ') && authHeader.length > 16;
    const resolveAndBindSite = async () => {
        if (!db || c.get('siteId')) return;
        const tSiteStart = performance.now();
        try {
            const switchedSiteId = isAdminPath ? getCookieValue(cookieStr, 'edge_active_site') : '';
            const primaryDbForAdmin = (isAdminPath || isApiAdminPath) ? (getRequestDb(c, 'first-primary') ?? db) : db;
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

    if ((isAdminPath || isApiAdminPath) && (hasSessionOrAccess || hasBearer)) {
        await resolveAndBindSite();
    }

    const clientIp = extractClientIp(c);
    const isWriteEndpoint = c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS';
    let isAdminSession = false;
    if ((isAdminPath || isApiAdminPath) && (hasSessionOrAccess || hasBearer) && db) {
        getRequestDb(c, 'first-primary');
        const fwUser = await resolveCurrentUser(c).catch(() => null);
        if (fwUser) {
            c.set('user', fwUser);
            c.set('isSuperAdmin', fwUser.global_role === 'superadmin');
        }
        isAdminSession = isSiteAdminUser(fwUser);
    }
    if (pluginEngine && typeof (pluginEngine as any).checkFirewall === 'function') {
        const firewallResult = await (pluginEngine as any).checkFirewall(clientIp, isWriteEndpoint, url, reqEnv, c.req.raw.headers, { isAdminSession });
        if (!firewallResult.allowed) {
            return c.text(firewallResult.reason || 'Forbidden', (firewallResult.status || 403) as any);
        }
    }

    if (!url.pathname.startsWith('/shared') && !url.pathname.startsWith('/admin/js')) {
        try {
            (c.env as any)?.PAGE_METRICS?.writeDataPoint?.({
                blobs: [
                    host,
                    actualPath,
                    c.req.header('cf-ipcountry') || 'XX',
                    (c.req.header('user-agent') || '').slice(0, 100),
                    (c.req.header('referer') || '').slice(0, 100)
                ],
                doubles: [200, 1],
                indexes: [host]
            });
        } catch {}
    }

    const hasValidConnectCode = isConnectHandoffRoute && /^wn_code_[a-zA-Z0-9_-]{8,128}$/.test((url.searchParams.get('code') || '').trim());

    // Defer i18n dictionary loading unless serving an authenticated admin route, login, or setup;
    // connect handoff loads locales lazily only after rate-limit & code checks inside its route handler.
    if (isAdminRoute && (hasSessionOrAccess || rawPathname === '/admin/login' || rawPathname === '/admin/auth/cf-access' || rawPathname.startsWith('/admin/setup'))) {
        await loadAdminLocales(c.env);
    }

    // Skip site D1 lookup and JSON.parse on anonymous visitor GET/* so visitorApp can hit caches.default first.
    if (isApiRoute) {
        await resolveAndBindSite();
    }

    if ((isAdminRoute || isApiPathRoute || isExtRoute || hasValidConnectCode) && (reqMethod === 'GET' || reqMethod === 'HEAD') && !isSecureContext(c) && !isLocalHost(url.hostname) && !isLocalHost(host) && db) {
        await resolveAndBindSite();
        const forceHttpsTarget = buildForceHttpsRedirectUrl(c, c.get('site' as any) as any);
        if (forceHttpsTarget) {
            return c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS);
        }
    }

    // Skip DAL allocation on visitor routes; visitorApp only uses lightweight DAL helpers directly.
    if (isAdminRoute || isApiPathRoute || isExtRoute) {
        c.set('dal', new DAL({
            DB: db as any,
            BUCKET: c.env.BUCKET,
            BUCKET_BACKUP: (c.env as any).BUCKET_BACKUP
        }));
        c.set('pluginEngine', pluginEngine);
    }

    await next();

    timing.add('total', performance.now() - tTotalStart);
    const stHeader = timing.header();
    const isWorkerBridgeProxyPath = isExtRoute || rawPathname.startsWith('/admin/ext/');
    const activeSession = (c.get('d1Session') as typeof d1Session | undefined) || d1Session;
    const latestBookmark = (!isWorkerBridgeProxyPath && activeSession?.isPrimaryWritePath) ? activeSession.getBookmark() : null;
    const emitBookmarkCookie = Boolean(latestBookmark && (isAdminRoute || hasSessionOrAccess || c.get('user')));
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

const subAppVarsMap = new WeakMap<Request, { vars: Record<string, any>; parentC: any }>();

function createSubAppDispatcher(mountPath: '/admin' | '/api', loadSubApp: () => Promise<Hono<AppHonoEnv>>) {
    let cachedWrapper: Hono<AppHonoEnv> | null = null;
    return async (c: any) => {
        if (!cachedWrapper) {
            const subApp = await loadSubApp();
            const wrapper = new Hono<AppHonoEnv>();
            wrapper.use('*', async (subC, next) => {
                const inherited = subAppVarsMap.get(subC.req.raw);
                if (inherited) {
                    for (const [k, v] of Object.entries(inherited.vars)) {
                        subC.set(k as any, v);
                    }
                }
                await next();
                const upgradedSession = subC.get('d1Session' as any);
                if (inherited?.parentC && upgradedSession) {
                    inherited.parentC.set('d1Session', upgradedSession);
                    inherited.parentC.set('db', upgradedSession.sessionDb);
                    inherited.parentC.set('sessionEnv', undefined);
                }
            });
            wrapper.route(mountPath, subApp);
            cachedWrapper = wrapper;
        }
        subAppVarsMap.set(c.req.raw, { vars: { ...(c.var || {}) }, parentC: c });
        let execCtx: any;
        try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
        return cachedWrapper.fetch(c.req.raw, getRequestEnv(c), execCtx);
    };
}

const dispatchAdminApp = createSubAppDispatcher('/admin', async () => (await import('./admin')).adminApp);
app.all('/admin', dispatchAdminApp);
app.all('/admin/*', dispatchAdminApp);

const dispatchApiApp = createSubAppDispatcher('/api', async () => (await import('./engine/api')).apiApp);
app.all('/api', dispatchApiApp);
app.all('/api/*', dispatchApiApp);

const handlePublicExtProxy = async (c: any) => {
    if (!pluginEngine.hasService('WORKER_BRIDGE_PROXY')) {
        return c.notFound();
    }
    const contentLen = Number(c.req.header('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > 512 * 1024) {
        return c.text('Payload Too Large', 413);
    }
    const db = getRequestDb(c);
    if (!db) return c.text('Database unavailable', 500);
    const host = (c.get('host') as string | undefined) || sanitizeHostHeader(c.req.header('host')) || DEFAULT_DEV_HOST;
    const site = await resolveSiteWithMemoryCache(db, host);
    if (!site) return c.notFound();
    c.set('siteId', site.id);
    c.set('siteDomain', site.primary_domain);
    c.set('site' as any, site);
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const rawSiteMode = siteSettings.site_mode as string | undefined;
    const isInternalMode = rawSiteMode === 'internal' || rawSiteMode === 'maintenance' || siteSettings.routing?.maintenance_mode === 1;
    if (isInternalMode) {
        const user = c.get('user') || await resolveCurrentUser(c).catch(() => null);
        if (!isSiteAdminUser(user)) {
            return c.text('Forbidden: Internal mode closes public extension proxy', 403);
        }
    }
    if (siteSettings.ext_degrade_mode === true) {
        c.header('X-Edge-Degraded', '1');
        c.header('Cache-Control', 'no-store');
        return c.text('Service Unavailable: Extension proxy temporarily degraded', 503);
    }
    const slug = (c.req.param('slug') || '').trim().toLowerCase();
    const clientIp = extractClientIp(c);
    const method = (c.req.method || 'GET').toUpperCase();
    const isRead = method === 'GET' || method === 'HEAD';
    const allowed = checkQueryRateLimit(`${isRead ? 'ext_read' : 'ext_write'}:${clientIp}:${site.id}:${slug}`, isRead ? 120 : 20);
    if (!allowed) {
        c.header('Retry-After', '60');
        return c.text('Too Many Requests: Extension rate limit exceeded', 429);
    }

    return await forwardWorkerBridgeProxy(c, pluginEngine, 'public', '/ext', site.id);
};
app.all('/ext/:slug', handlePublicExtProxy);
app.all('/ext/:slug/*', handlePublicExtProxy);

const GRAIN_CODE_PATTERN = /^wn_code_[a-zA-Z0-9_-]{8,128}$/;

function enforceConnectHandoffRateLimit(c: any): Response | null {
    const clientIp = extractClientIp(c);
    const rl = checkQueryRateLimitWithRetry(`connect_handoff:${clientIp}`, 30);
    if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSeconds));
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        c.header('X-Robots-Tag', 'noindex, nofollow');
        return c.text('Too Many Requests: Pairing handoff rate limit exceeded', 429);
    }
    return null;
}

app.get('/connect/grain/', (c) => {
    const limited = enforceConnectHandoffRateLimit(c);
    if (limited) return limited;
    const reqUrl = new URL(c.req.url);
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.redirect(`/connect/grain${reqUrl.search}`, 302);
});

app.get('/connect/grain', async (c) => {
    const limited = enforceConnectHandoffRateLimit(c);
    if (limited) return limited;

    const reqUrl = new URL(c.req.url);
    const host = (c.get('host') as string | undefined) || sanitizeHostHeader(c.req.header('host')) || reqUrl.host || DEFAULT_DEV_HOST;
    const scheme = isSecureContext(c) ? 'https:' : reqUrl.protocol;
    const currentOrigin = `${scheme}//${host}`;

    const rawCode = (c.req.query('code') || '').trim();
    const validCode = GRAIN_CODE_PATTERN.test(rawCode) ? rawCode : '';
    const isValid = Boolean(validCode);

    // Skip D1 entirely on invalid/missing code scans so arbitrary probing cannot touch SQLite.
    const db = isValid ? getRequestDb(c) : null;
    const site = (isValid && db) ? await resolveSiteWithMemoryCache(db, host).catch(() => null) : null;
    await loadAdminLocales(c.env);
    const acceptLang = c.req.header('accept-language') || '';
    const langQuery = (c.req.query('lang') || '').trim();
    const resolvedLocale = langQuery === 'en-US' || langQuery === 'zh-CN'
        ? langQuery
        : (/^en\b/i.test(acceptLang) ? 'en-US' : (/^zh\b/i.test(acceptLang) ? 'zh-CN' : (site?.default_locale || 'zh-CN')));

    const rawVersion = Number.parseInt((c.req.query('v') || '1').trim(), 10);
    const protocolVersion = Number.isFinite(rawVersion) && rawVersion > 0 ? rawVersion : 1;

    // Bind origin strictly to the verified request origin to prevent open-redirect phishing via spoofed ?origin=.
    const rawOriginQuery = (c.req.query('origin') || '').trim();
    let effectiveOrigin = currentOrigin;
    if (rawOriginQuery) {
        try {
            const parsedOrigin = new URL(rawOriginQuery);
            if (parsedOrigin.origin === currentOrigin) {
                effectiveOrigin = parsedOrigin.origin;
            }
        } catch {}
    }

    const cbParams = new URLSearchParams();
    if (validCode) cbParams.set('code', validCode);
    cbParams.set('v', String(protocolVersion));
    cbParams.set('origin', effectiveOrigin);
    const qs = cbParams.toString();
    const grainUrl = validCode ? `grain://connect/callback?${qs}` : '';
    const intentUrl = validCode
        ? `intent://connect/callback?${qs}#Intent;scheme=grain;package=net.meirgoo.reader;end`
        : '';

    const tpl = await fetchAsset('/shared/connect-grain.html', c.env);
    const siteName = site?.name || 'Walnut Edge CMS';
    const html = renderTemplate(tpl, {
        lang: resolvedLocale === 'en-US' ? 'en' : 'zh-CN',
        engine_version: ENGINE_CORE_VERSION,
        title: t(resolvedLocale, isValid ? 'connect.handoff_title' : 'connect.handoff_invalid_title'),
        site_name: siteName,
        heading: t(resolvedLocale, isValid ? 'connect.handoff_title' : 'connect.handoff_invalid_title'),
        description: t(resolvedLocale, isValid ? 'connect.handoff_desc' : 'connect.handoff_invalid_desc'),
        is_valid: isValid ? '1' : '0',
        grain_url: grainUrl,
        intent_url: intentUrl,
        valid_section_class: isValid ? '' : 'hidden',
        invalid_section_class: isValid ? 'hidden' : '',
        open_btn_label: t(resolvedLocale, 'connect.handoff_open_btn'),
        scheme_fallback_label: t(resolvedLocale, 'connect.handoff_scheme_fallback'),
        origin_label: t(resolvedLocale, 'connect.epub_origin_label'),
        code_label: t(resolvedLocale, 'connect.epub_code_label'),
        copy_btn_label: t(resolvedLocale, 'connect.handoff_copy_btn'),
        copy_done_label: t(resolvedLocale, 'connect.handoff_copied'),
        display_origin: effectiveOrigin,
        display_code: validCode,
        invalid_desc: t(resolvedLocale, 'connect.handoff_invalid_desc')
    });

    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    return c.html(html, isValid ? 200 : 400);
});

app.route('/', visitorApp);

app.onError(async (err, c) => {
    console.error('[Global App Error]', err);

    const url = new URL(c.req.url);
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
    return handleSpecialRouteFallback(c, site, 500, locale, execCtx, getRequestDb(c));
});

export async function runScheduled(
    env: PlatformRuntimeEnv,
    ctx?: PlatformExecutionContext | ExecutionContext,
    event?: Partial<ScheduledEvent> & { cron?: string; scheduledTime?: number; noRetry?: () => void }
): Promise<void> {
    if (env) {
        (globalThis as any).__CF_ENV__ = env;
    }
    const rawDb = env?.DB;
    if (!rawDb) return;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const zombieCutoffIso = new Date(nowMs - 2 * 60_000).toISOString();

    // Read-only probe hits the nearest read replica via unconstrained session; upgrade to first-primary only when work exists.
    const probeDb = createD1Session(rawDb, 'first-unconstrained').sessionDb;
    const probe = await probeScheduledCronState(probeDb, nowIso, zombieCutoffIso);
    if (!probe.hasZombie && !probe.hasWork && !probe.heartbeatNeeded) return;

    const primaryDb = createD1Session(rawDb, 'first-primary').sessionDb;
    if (probe.hasZombie) {
        const { recoverZombieRunningTasks } = await import('./engine/core/dal/tasks.dal');
        await recoverZombieRunningTasks(primaryDb, zombieCutoffIso);
    }
    if (probe.hasWork) {
        if (!taskPluginInstance) {
            const { TaskPlugin } = await import('./engine/services/task.plugin');
            taskPluginInstance = new TaskPlugin();
        }
        const runtimeCtx = ctx || createDefaultExecutionContext();
        const scheduledEvent = (event && 'type' in event
            ? event
            : { cron: event?.cron || '* * * * *', scheduledTime: event?.scheduledTime ?? nowMs, noRetry: event?.noRetry || (() => {}) }
        ) as ScheduledEvent;
        await taskPluginInstance.handleScheduled(
            scheduledEvent,
            {
                ...(env || {}),
                DB: primaryDb,
                BUCKET: env.BUCKET,
                BUCKET_BACKUP: env.BUCKET_BACKUP,
                AI: env.AI,
                CF_ZONE_ID: env.CF_ZONE_ID,
                CF_API_TOKEN: env.CF_API_TOKEN
            },
            runtimeCtx as ExecutionContext,
            getSharedPluginEngine()
        );
    }
    await recordSchedulerHeartbeatIfDue(primaryDb, Date.now(), Boolean(probe.hasZombie || probe.hasWork));
}

export { app };
export default {
    fetch: app.fetch,
    scheduled: async (event: ScheduledEvent, env: any, ctx: ExecutionContext) => {
        await runScheduled(env, ctx, event);
    }
};
