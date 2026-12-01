import { Hono } from 'hono';
import { raw } from 'hono/html';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppHonoEnv } from '../engine';
import { AdminLayout } from './layout';
import { setupRouter } from './setup';
import { authRouter } from './routes/auth';
import { rootRouter } from './routes/root';
import { dashboardRouter } from './routes/dashboard';
import { articlesRouter } from './routes/articles';
import { pagesRouter } from './routes/pages';
import { themesRouter } from './routes/themes';
import { trashRouter } from './routes/trash';
import { graphRouter } from './routes/graph';
import { microsRouter } from './routes/micros';
import { schemasRouter } from './routes/schemas';
import { tasksRouter } from './routes/tasks';
import { usersRouter } from './routes/users';
import { auditRouter } from './routes/audit';
import { profileRouter } from './routes/profile';
import { webhooksRouter } from './routes/webhooks';
import { mediaRouter } from './routes/media';
import { datasetRouter } from './routes/datasets';
import { settingsRouter, sitesRouter } from './routes/settings';
import { uploadRouter } from './routes/upload';
import { handleSaveNode, initAdminPluginEngine, checkSystemInstalledCached, getAdminRouteContext } from './routes/common';
import {
    createHookContext,
    clearSessionCookie,
    setAdminLocaleCookie,
    getAdminLocale,
    normalizeHostKey,
    isLocalHost,
    loadAdminLocales,
    extractCFAccessIdentity,
    resolveCurrentUser,
    findActiveSites,
    findSiteById,
    findSiteMemberRole,
    findUserAdminSites,
    resolveMasterSiteId,
    fetchAsset,
    renderTemplate,
    getAdminI18nSlice,
    ensureRelativePath,
    DEFAULT_DEV_HOST,
    sanitizeHostHeader,
    resolveSiteWithMemoryCache,
    autoClaimSiteDomainIfEligible,
    isPreviewRequest,
    verifySameOriginRequest,
    getCommercialJs,
    forwardWorkerBridgeProxy
} from '../engine';

const adminApp = new Hono<AppHonoEnv>();

adminApp.use('*', async (c, next) => {
    if (isPreviewRequest(c)) {
        return c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
    }

    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Robots-Tag', 'noindex, nofollow');
    if (!c.get('host')) {
        c.set('host', sanitizeHostHeader(c.req.header('host') || new URL(c.req.url).host || DEFAULT_DEV_HOST));
    }

    // Force full-page redirect when HTMX requests originate outside /admin (e.g. boosted public pages) to prevent injecting the admin shell into a public body.
    if (c.req.header('HX-Request')) {
        const hxCur = c.req.header('HX-Current-URL');
        if (c.req.header('HX-Boosted') === 'true' || (hxCur && !new URL(hxCur, 'http://l').pathname.startsWith('/admin'))) {
            c.header('HX-Redirect', c.req.url);
            return c.body(null, 200);
        }
    }

    await loadAdminLocales(c.env);
    c.header('Clear-Site-Data', '"cache"');
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');

    const cfIdentity = await extractCFAccessIdentity(c);
    if (cfIdentity?.email) {
        c.set('cfAccessEmail', cfIdentity.email);
    }
    if (cfIdentity?.sub) {
        c.set('cfAccessSub', cfIdentity.sub);
    }

    await next();
});

adminApp.get('/switch-locale', async (c) => {
    const targetLocale = c.req.query('locale') || 'zh-CN';
    setAdminLocaleCookie(c, targetLocale);
    let redirectUrl = c.req.query('redirect') || c.req.header('referer') || '/admin';
    if (redirectUrl.includes('/switch-locale')) {
        redirectUrl = '/admin';
    }
    return c.redirect(ensureRelativePath(redirectUrl, '/admin'));
});

adminApp.route('/setup', setupRouter);

adminApp.use('*', async (c, next) => {
    const path = c.get('actualPath') || new URL(c.req.url).pathname;

    if (!path.startsWith('/admin/setup') && !path.startsWith('/admin/switch-locale')) {
        const isInstalled = await checkSystemInstalledCached(c.env.DB);
        if (!isInstalled) {
            return c.redirect('/admin/setup');
        }
    }

    const activeSiteCookie = getCookie(c, 'edge_active_site');
    let currentSiteId = activeSiteCookie || c.get('siteId');
    const hasExplicitSiteCookie = Boolean(activeSiteCookie);
    let matchedByHost = false;
    let resolvedViaSwitchCookie = false;
    let resolvedSite: any = c.get('site' as any);
    if (activeSiteCookie && (!resolvedSite || resolvedSite.id !== activeSiteCookie)) {
        try {
            const byId = await findSiteById(c.env.DB, activeSiteCookie);
            if (byId && byId.status === 'active') {
                currentSiteId = byId.id;
                resolvedSite = byId;
                resolvedViaSwitchCookie = true;
            } else {
                currentSiteId = undefined;
                resolvedSite = undefined;
            }
        } catch {}
    } else if (currentSiteId && !resolvedSite) {
        try {
            const byId = await findSiteById(c.env.DB, currentSiteId);
            if (byId && byId.status === 'active') {
                resolvedSite = byId;
            } else {
                currentSiteId = undefined;
            }
        } catch {}
    }
    if (!currentSiteId || !resolvedSite) {
        try {
            const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
            const matchedSite = await resolveSiteWithMemoryCache(c.env.DB, host);
            if (matchedSite) {
                currentSiteId = matchedSite.id;
                resolvedSite = matchedSite;
                matchedByHost = true;
            }
        } catch {}
    }
    if (currentSiteId) {
        c.set('siteId', currentSiteId);
    }
    if (resolvedSite) {
        c.set('site' as any, resolvedSite);
        if (resolvedSite.license_key && !c.get('licenseKey' as any)) {
            c.set('licenseKey' as any, resolvedSite.license_key);
        }
    }

    if (!c.get('cfAccessEmail') || !c.get('cfAccessSub')) {
        const cfIdentity = await extractCFAccessIdentity(c);
        if (cfIdentity?.email) {
            c.set('cfAccessEmail', cfIdentity.email);
        }
        if (cfIdentity?.sub) {
            c.set('cfAccessSub', cfIdentity.sub);
        }
    }

    let user = c.get('user');
    if (!user) {
        const resolvedUser = await resolveCurrentUser(c);
        if (resolvedUser) {
            user = resolvedUser;
            c.set('user', user);
            c.set('isSuperAdmin', user.global_role === 'superadmin');
        }
    }

    // Resolve missing site context strictly by user role: superadmin -> master_site_id, regular admin -> own site_members only.
    let didAutoFallbackSite = false;
    if ((!currentSiteId || !resolvedSite) && c.env?.DB) {
        try {
            if (user && user.global_role !== 'superadmin') {
                const adminSites = await findUserAdminSites(c.env.DB, user.id);
                if (adminSites.length > 0) {
                    resolvedSite = adminSites[0];
                    currentSiteId = resolvedSite.id;
                    user = { ...user, site_role: 'admin' };
                    c.set('user', user);
                    didAutoFallbackSite = true;
                }
            } else {
                const masterId = await resolveMasterSiteId(c.env.DB);
                resolvedSite = await findSiteById(c.env.DB, masterId);
                if (!resolvedSite || resolvedSite.status !== 'active') {
                    const activeSites = await findActiveSites(c.env.DB);
                    resolvedSite = activeSites?.[0];
                }
                if (resolvedSite) {
                    currentSiteId = resolvedSite.id;
                    if (user && user.global_role !== 'superadmin' && currentSiteId) {
                        const role = await findSiteMemberRole(c.env.DB, currentSiteId, user.id);
                        user = { ...user, site_role: role || undefined };
                        c.set('user', user);
                    }
                }
            }
            if (currentSiteId && resolvedSite) {
                c.set('siteId', currentSiteId);
                c.set('site' as any, resolvedSite);
                if (resolvedSite.license_key && !c.get('licenseKey' as any)) {
                    c.set('licenseKey' as any, resolvedSite.license_key);
                }
            }
        } catch {}
    }

    const pluginEngine = initAdminPluginEngine(c);
    if (pluginEngine.hasCommercialPlugins() && !path.startsWith('/admin/setup') && !path.startsWith('/admin/switch-locale')) {
        try {
            const licCtx = createHookContext({ action: 'LICENSE_READ', data: {}, c, siteId: currentSiteId });
            const licenseResult = await pluginEngine.runPipeline(licCtx);
            if (licenseResult) {
                c.set('licenseResult' as any, licenseResult);
            }
        } catch {
            // Fail closed: hasCommercialFeature returns false when license resolution fails.
        }
    }

    // Exempt media upload routes from the 512KB JSON/form body cap; media handlers enforce their own 25MB limit.
    const method = c.req.method.toUpperCase();
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
        const isMediaUploadPath = path === '/admin/api/upload' || path === '/admin/media/api/upload';
        const contentLen = Number(c.req.header('content-length') || 0);
        if (!isMediaUploadPath && contentLen > 512 * 1024) {
            return c.json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds 512KB limit' }, 413);
        }
        const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;

        if (path !== '/admin/api/login' && path !== '/admin/login' && !path.startsWith('/admin/setup') && !path.startsWith('/admin/switch-locale')) {
            const originCheck = verifySameOriginRequest(c, host);
            if (!originCheck.valid) {
                return c.json({ error: originCheck.error, code: 'CSRF_BLOCKED' }, 403);
            }

            const csrfHeader = c.req.header('X-Admin-CSRF-Token') || c.req.header('x-admin-csrf-token') || c.req.header('HX-Request');
            const isSameOrigin = c.req.header('sec-fetch-site') === 'same-origin';

            // Allow /admin/switch-site because native HTML form posts without JS/HTMX cannot set custom CSRF headers.
            if (!csrfHeader && !isSameOrigin && path !== '/admin/switch-site') {
                return c.json({
                    error: 'Forbidden: Missing required X-Admin-CSRF-Token or HX-Request header',
                    code: 'CSRF_BLOCKED'
                }, 403);
            }

            const lockedSiteId = (c.req.header('X-Walnut-Site-Id') || c.req.header('x-walnut-site-id') || '').trim();
            if (path !== '/admin/switch-site' && !path.startsWith('/admin/root/') && lockedSiteId && currentSiteId && lockedSiteId !== currentSiteId) {
                return c.json({
                    success: false,
                    code: 'SITE_CONTEXT_MISMATCH',
                    error: 'Active site changed in another tab. Refresh this page before saving.'
                }, 409);
            }
        }
    }

    if (path.startsWith('/admin/setup') || path.startsWith('/admin/switch-locale') || path === '/admin/login' || path === '/admin/api/login' || path === '/admin/auth/cf-access') {
        return await next();
    }

    if (!user) {
        clearSessionCookie(c);
        if (path.startsWith('/admin/api/') || path.includes('/api/') || c.req.header('Accept')?.includes('application/json')) {
            return c.json({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401);
        }
        return c.redirect('/admin/login');
    }

    if (path !== '/admin/logout' && user && user.global_role !== 'superadmin') {
        if (!user.site_role || user.site_role !== 'admin') {
            // Auto-switch only when entering without an explicit cross-tenant cookie or domain target.
            const masterSiteId = c.env.DB ? await resolveMasterSiteId(c.env.DB) : 'site_default';
            const canAutoSwitch = !hasExplicitSiteCookie && (!matchedByHost || currentSiteId === masterSiteId);
            const adminSites = canAutoSwitch && c.env.DB ? await findUserAdminSites(c.env.DB, user.id) : [];
            if (adminSites.length > 0) {
                const fallbackSite = adminSites[0];
                currentSiteId = fallbackSite.id;
                resolvedSite = fallbackSite;
                c.set('siteId', currentSiteId);
                c.set('site' as any, resolvedSite);
                user = { ...user, site_role: 'admin' };
                c.set('user', user);
                setCookie(c, 'edge_active_site', currentSiteId, { path: '/', httpOnly: true, sameSite: 'Lax' });
                didAutoFallbackSite = true;
            } else {
                return c.text('Forbidden: You do not have administrator permissions for this site.', 403);
            }
        }
    }

    if (resolvedSite && !didAutoFallbackSite && !resolvedViaSwitchCookie) {
        const host = c.get('host') || c.req.header('host') || '';
        await autoClaimSiteDomainIfEligible(c.env.DB, resolvedSite, host);
    }

    await next();
});

adminApp.post('/switch-site', async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    let targetSiteId = '';
    try {
        const ct = c.req.header('content-type') || '';
        if (ct.includes('application/json')) {
            const body = await c.req.json();
            targetSiteId = String(body?.site_id || body?.siteId || '').trim();
        } else {
            const body = await c.req.parseBody();
            targetSiteId = String((body as any)?.site_id || (body as any)?.siteId || '').trim();
        }
    } catch {}

    if (!targetSiteId) {
        return c.redirect('/admin');
    }

    const targetSite = await findSiteById(db, targetSiteId);
    if (!targetSite || targetSite.status !== 'active') {
        return c.text('Site not found', 404);
    }

    if (user && user.global_role !== 'superadmin') {
        const role = await findSiteMemberRole(db, targetSiteId, user.id);
        if (role !== 'admin') {
            return c.text('Forbidden: You do not have administrator permissions for this site.', 403);
        }
    }

    // Always stay on current admin origin so edge_session & edge_active_site cookies remain intact across sites.
    c.header('Set-Cookie', `edge_active_site=${targetSiteId}; Path=/; SameSite=Lax; Max-Age=2592000`);
    if (c.req.header('HX-Request')) {
        c.header('HX-Redirect', '/admin');
        return c.text('OK', 200);
    }
    return c.redirect('/admin');
});

adminApp.route('/', authRouter);
adminApp.route('/root', rootRouter);
adminApp.route('/', dashboardRouter);

adminApp.route('/articles', articlesRouter);
adminApp.route('/pages', pagesRouter);
adminApp.route('/themes', themesRouter);
adminApp.route('/trash', trashRouter);
adminApp.route('/micros', microsRouter);
adminApp.route('/graph', graphRouter);
adminApp.route('/schemas', schemasRouter);

adminApp.route('/audit', auditRouter);
adminApp.route('/tasks', tasksRouter);
adminApp.route('/users', usersRouter);
adminApp.route('/profile', profileRouter);
adminApp.route('/media', mediaRouter);
adminApp.route('/datasets', datasetRouter);
adminApp.route('/settings', settingsRouter);
adminApp.route('/sites', sitesRouter);
adminApp.get('/logs', (c) => c.redirect('/admin/audit?tab=logs', 302));
adminApp.route('/webhooks', webhooksRouter);
adminApp.route('/api/upload', uploadRouter);

adminApp.get('/connect/:app', async (c) => {
    const appParam = (c.req.param('app') || 'grain').trim();
    if (appParam !== 'grain') {
        return c.notFound();
    }
    const ctx = await getAdminRouteContext(c);
    const i18n = getAdminI18nSlice(ctx.locale, 'connect');
    const tpl = await fetchAsset('/admin/pages/connect-epub.html');
    const rawCallback = (c.req.query('callback') || '').trim();
    const safeCallback = (rawCallback.startsWith('https://') || rawCallback.startsWith('http://localhost') || rawCallback.startsWith('http://127.0.0.1'))
        ? rawCallback
        : '';
    const htmlStr = renderTemplate(tpl, {
        site_id: ctx.activeSiteId,
        ecosystem_app: appParam,
        callback_url: safeCallback
    }, i18n);
    return c.html(
        <AdminLayout title={i18n.epub_title} {...ctx}>
            {raw(htmlStr)}
        </AdminLayout>
    );
});

adminApp.get('/commercial-assets/:file', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    if (!isCommercial) {
        return c.notFound();
    }
    const file = c.req.param('file') || '';
    const js = getCommercialJs(file);
    if (!js) {
        return c.notFound();
    }
    return c.body(js, 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'private, no-cache, must-revalidate'
    });
});

adminApp.post('/api/save', handleSaveNode);

const handleAdminExtProxy = async (c: any) => {
    const pluginEngine = c.get('pluginEngine');
    if (!pluginEngine?.hasService('WORKER_BRIDGE_PROXY')) {
        return c.notFound();
    }
    return await forwardWorkerBridgeProxy(c, pluginEngine, 'admin', '/admin/ext', c.get('siteId') || '');
};

adminApp.all('/ext/:slug', handleAdminExtProxy);
adminApp.all('/ext/:slug/*', handleAdminExtProxy);

adminApp.all('*', async (c) => {
    const locale = getAdminLocale(c);
    const i18n = getAdminI18nSlice(locale, 'common');
    const notFoundTpl = await fetchAsset('/shared/not-found.html', c.env);
    return c.html(renderTemplate(notFoundTpl, {}, i18n), 404);
});

export { adminApp };
