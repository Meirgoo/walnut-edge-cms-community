import { createHookContext, type PluginEngine } from './kernel';
import { getRequestDb } from './core/dal/d1-session';
import { resolveSiteWithMemoryCache } from './core/dal/site-fast.dal';
import { checkQueryRateLimit } from './core/dal/runtime-cache.dal';
import { DEFAULT_DEV_HOST, sanitizeHostHeader } from './core/url';
import { extractClientIp, isSiteAdminUser, parseJson, verifySameOriginRequest } from './core/utils';

export async function handlePublicExtProxy(
    c: any,
    getRuntimePluginEngine: () => Promise<PluginEngine>
): Promise<Response> {
    const pluginEngine = await getRuntimePluginEngine();
    await pluginEngine.ensureGuardPluginsLoaded();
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
        const user = c.get('user') || await import('./core/auth/session').then(m => m.resolveCurrentUser(c)).catch(() => null);
        if (!isSiteAdminUser(user)) {
            return c.text('Forbidden: Internal mode closes public extension proxy', 403);
        }
        const reqMethod = (c.req.method || 'GET').toUpperCase();
        if (reqMethod !== 'GET' && reqMethod !== 'HEAD' && reqMethod !== 'OPTIONS') {
            const originCheck = verifySameOriginRequest(c, host);
            if (!originCheck.valid) {
                return c.text(originCheck.error || 'Forbidden: Cross-origin request rejected', 403);
            }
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
    return await forwardExtProxy(c, pluginEngine, 'public', '/ext', site.id);
}

export async function forwardExtProxy(
    c: any,
    pluginEngine: PluginEngine,
    scope: 'admin' | 'public',
    prefixBase: '/admin/ext' | '/ext',
    siteId: string
): Promise<Response> {
    const slug = (c.req.param('slug') || '').trim().toLowerCase();
    const contentLen = Number(c.req.header('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > 512 * 1024) {
        return c.text('Payload Too Large', 413);
    }
    const reqUrl = new URL(c.req.url);
    const prefix = `${prefixBase}/${slug}`;
    const restPath = reqUrl.pathname.toLowerCase().startsWith(prefix) ? (reqUrl.pathname.slice(prefix.length) || '/') : '/';
    const forwardPath = `${restPath}${reqUrl.search || ''}`;
    const STRIPPED_PROXY_REQ_HEADERS = new Set([
        'cookie', 'authorization', 'proxy-authorization', 'x-api-key', 'cf-access-jwt-assertion',
        'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'forwarded'
    ]);
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((v: string, k: string) => {
        if (!STRIPPED_PROXY_REQ_HEADERS.has(k.toLowerCase())) {
            headers[k] = v;
        }
    });
    const bodyText = (c.req.method !== 'GET' && c.req.method !== 'HEAD') ? await c.req.text() : '';
    if (bodyText && new TextEncoder().encode(bodyText).byteLength > 512 * 1024) {
        return c.text('Payload Too Large', 413);
    }
    try {
        const res = await pluginEngine.runPipeline(createHookContext({
            action: 'WORKER_BRIDGE_PROXY',
            data: { scope, slug, forwardPath, method: c.req.method, headers, bodyText, siteId },
            c,
            siteId,
            user: scope === 'admin' ? c.get('user') : undefined
        }));
        return new Response(res.bodyText, { status: res.status || 200, headers: res.headers });
    } catch (err: any) {
        const msg = String(err?.message || 'Worker proxy error');
        return c.text(msg, (msg.startsWith('LICENSE_') ? 403 : 502) as any);
    }
}
