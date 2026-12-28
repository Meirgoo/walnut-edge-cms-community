import { Hono, type Context } from 'hono';
import { raw } from 'hono/html';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppHonoEnv } from '../engine/types';
import { createHookContext } from '../engine/kernel';
import { clearSessionCookie, deriveAdminCsrfToken, verifyAdminCsrfToken, resolveCurrentUser } from '../engine/core/auth/session';
import { setAdminLocaleCookie, getAdminLocale, loadAdminLocales, getAdminI18nSlice, t, buildLocalizedRoutePath } from '../engine/core/i18n';
import { ensureRelativePath, DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext } from '../engine/core/url';
import { extractCFAccessIdentity } from '../engine/core/auth/cf-access';
import { findActiveSites, findSiteById, resolveMasterSiteId, resolveSiteWithMemoryCache, resolveEffectiveSiteLicenseKey, autoClaimSiteDomainIfEligible } from '../engine/core/dal/sites.dal';
import { findSiteMemberRole, findUserAdminSites } from '../engine/core/dal/auth.dal';
import { fetchAsset } from '../engine/core/assets';
import { renderTemplate } from '../engine/render/template';
import { isPreviewRequest, verifySameOriginRequest, parseJson, extractClientIp } from '../engine/core/utils';
import { initRequestD1Session, getRequestDb } from '../engine/core/dal/d1-session';
import { checkQueryRateLimit } from '../engine/core/dal/runtime-cache.dal';
import { normalizeContentSlug, normalizeRoutePath } from '../shared/content-rules';
import { normalizeContentVisibility } from '../engine/core/dal/content-common';
import { createSubAppDispatcher } from '../shared/hono-subapp';
import { checkSystemInstalledCached, initAdminPluginEngine } from './install-guard';

const adminApp = new Hono<AppHonoEnv>();

function applyAdminSecurityHeaders(headers: Headers): void {
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    if (!headers.has('Cache-Control')) {
        headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    }
    if (!headers.has('Pragma')) {
        headers.set('Pragma', 'no-cache');
    }
}

function mountLazyAdminPrefix(prefix: string, loader: () => Promise<Hono<AppHonoEnv>>): void {
    const dispatch = createSubAppDispatcher([`/admin${prefix}`, prefix], loader);
    adminApp.all(prefix, dispatch);
    adminApp.all(`${prefix}/*`, dispatch);
}

adminApp.use('*', async (c, next) => {
    if (isPreviewRequest(c)) {
        return c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
    }

    initRequestD1Session(c);

    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Robots-Tag', 'noindex, nofollow');
    if (!c.get('host')) {
        c.set('host', sanitizeHostHeader(c.req.header('host') || new URL(c.req.url).host || DEFAULT_DEV_HOST));
    }

    // Force full-page redirect when HTMX requests originate outside /admin (e.g. boosted public pages) to prevent injecting the admin shell into a public body.
    if (c.req.header('HX-Request')) {
        const hxCur = c.req.header('HX-Current-URL');
        let isExternalHxUrl = false;
        if (hxCur) {
            try {
                isExternalHxUrl = !new URL(hxCur, 'http://l').pathname.startsWith('/admin');
            } catch {
                isExternalHxUrl = true;
            }
        }
        if (c.req.header('HX-Boosted') === 'true' || isExternalHxUrl) {
            c.header('HX-Redirect', c.req.url);
            return c.body(null, 200);
        }
    }

    await loadAdminLocales(c.env, getAdminLocale(c));
    c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    c.header('Pragma', 'no-cache');

    const cfIdentity = await extractCFAccessIdentity(c);
    c.set('_cfaChecked' as any, true);
    if (cfIdentity?.email) {
        c.set('cfAccessEmail', cfIdentity.email);
    }
    if (cfIdentity?.sub) {
        c.set('cfAccessSub', cfIdentity.sub);
    }
    if (cfIdentity?.team) {
        c.set('cfAccessTeam', cfIdentity.team);
    }

    await next();

    if (c.res) {
        try {
            applyAdminSecurityHeaders(c.res.headers);
        } catch {
            const headers = new Headers(c.res.headers);
            applyAdminSecurityHeaders(headers);
            c.res = new Response(c.res.body, {
                status: c.res.status,
                statusText: c.res.statusText,
                headers
            });
        }
    }
});

adminApp.post('/switch-locale', async (c) => {
    const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    const originCheck = verifySameOriginRequest(c, host);
    if (!originCheck.valid) {
        return c.json({ success: false, error: originCheck.error || 'Forbidden', code: 'CSRF_BLOCKED' }, 403);
    }
    const contentType = (c.req.header('content-type') || '').toLowerCase();
    let rawLocale = c.req.query('locale') || '';
    let rawRedirect = c.req.query('redirect') || '';
    if (contentType.includes('application/json')) {
        const body = await c.req.json().catch(() => ({})) as Record<string, any>;
        if (!rawLocale && body.locale) rawLocale = String(body.locale);
        if (!rawRedirect && body.redirect) rawRedirect = String(body.redirect);
    } else if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
        const body = await c.req.parseBody().catch(() => ({})) as Record<string, any>;
        if (!rawLocale && body.locale) rawLocale = String(body.locale);
        if (!rawRedirect && body.redirect) rawRedirect = String(body.redirect);
    }
    const targetLocale = rawLocale || 'zh-CN';
    setAdminLocaleCookie(c, targetLocale);
    let redirectUrl = rawRedirect || c.req.header('referer') || '/admin';
    if (redirectUrl.includes('/switch-locale')) {
        redirectUrl = '/admin';
    }
    const safeRedirect = ensureRelativePath(redirectUrl, '/admin');
    if (contentType.includes('application/json') || (c.req.header('accept') || '').includes('application/json')) {
        return c.json({ success: true, locale: targetLocale, redirect: safeRedirect });
    }
    return c.redirect(safeRedirect);
});

mountLazyAdminPrefix('/setup', async () => (await import('./setup')).setupRouter);

adminApp.use('*', async (c, next) => {
    const path = c.get('actualPath') || new URL(c.req.url).pathname;
    const db = getRequestDb(c) ?? c.env.DB;

    if (!path.startsWith('/admin/setup') && !path.startsWith('/admin/switch-locale')) {
        const isInstalled = await checkSystemInstalledCached(db);
        if (!isInstalled) {
            if (path === '/admin/api/login' && c.req.method.toUpperCase() === 'POST') {
                if (!checkQueryRateLimit(`admin_login:${extractClientIp(c)}`, 12)) {
                    c.header('Retry-After', '60');
                    return c.text('Too many login attempts', 429);
                }
            }
            return c.redirect('/admin/setup');
        }
    }

    const activeSiteCookie = getCookie(c, 'edge_active_site');
    let currentSiteId = activeSiteCookie || c.get('siteId');
    const hasExplicitSiteCookie = Boolean(activeSiteCookie);
    let resolvedSite: any = c.get('site' as any);
    let matchedByHost = !hasExplicitSiteCookie && Boolean(currentSiteId && resolvedSite);
    let resolvedViaSwitchCookie = false;
    if (activeSiteCookie && (!resolvedSite || resolvedSite.id !== activeSiteCookie)) {
        try {
            const byId = await findSiteById(db, activeSiteCookie);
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
            const byId = await findSiteById(db, currentSiteId);
            if (byId && byId.status === 'active') {
                resolvedSite = byId;
                if (!hasExplicitSiteCookie) matchedByHost = true;
            } else {
                currentSiteId = undefined;
            }
        } catch {}
    }
    if (!currentSiteId || !resolvedSite) {
        try {
            const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
            const matchedSite = await resolveSiteWithMemoryCache(db, host);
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
        c.set('licenseKey' as any, resolveEffectiveSiteLicenseKey(resolvedSite));
    }

    if (!c.get('_cfaChecked' as any) && (!c.get('cfAccessEmail') || !c.get('cfAccessSub'))) {
        const cfIdentity = await extractCFAccessIdentity(c);
        c.set('_cfaChecked' as any, true);
        if (cfIdentity?.email) {
            c.set('cfAccessEmail', cfIdentity.email);
        }
        if (cfIdentity?.sub) {
            c.set('cfAccessSub', cfIdentity.sub);
        }
        if (cfIdentity?.team) {
            c.set('cfAccessTeam', cfIdentity.team);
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
    } else if (user.global_role !== 'superadmin' && currentSiteId && db && (user.site_role === undefined || resolvedViaSwitchCookie || matchedByHost)) {
        try {
            const role = await findSiteMemberRole(db, currentSiteId, user.id);
            user = { ...user, site_role: role || undefined };
            c.set('user', user);
        } catch {}
    }

    // Resolve missing site context strictly by user role: superadmin -> master_site_id, regular admin -> own site_members only.
    let didAutoFallbackSite = false;
    if ((!currentSiteId || !resolvedSite) && db) {
        try {
            if (user && user.global_role !== 'superadmin') {
                const adminSites = await findUserAdminSites(db, user.id);
                if (adminSites.length > 0) {
                    resolvedSite = adminSites[0];
                    currentSiteId = resolvedSite.id;
                    user = { ...user, site_role: 'admin' };
                    c.set('user', user);
                    didAutoFallbackSite = true;
                }
            } else {
                const masterId = await resolveMasterSiteId(db);
                resolvedSite = await findSiteById(db, masterId);
                if (!resolvedSite || resolvedSite.status !== 'active') {
                    const activeSites = await findActiveSites(db);
                    resolvedSite = activeSites?.[0];
                }
                if (resolvedSite) {
                    currentSiteId = resolvedSite.id;
                    if (user && user.global_role !== 'superadmin' && currentSiteId) {
                        const role = await findSiteMemberRole(db, currentSiteId, user.id);
                        user = { ...user, site_role: role || undefined };
                        c.set('user', user);
                    }
                }
            }
            if (currentSiteId && resolvedSite) {
                c.set('siteId', currentSiteId);
                c.set('site' as any, resolvedSite);
                const resolvedInstKey = (resolvedSite as any).__has_instance_license_row
                    ? ((resolvedSite as any).__instance_license_key || '')
                    : ((resolvedSite as any).__instance_license_key || resolvedSite.license_key || '');
                c.set('licenseKey' as any, resolvedInstKey);
            }
        } catch {}
    }

    const isPublicAuthRoute =
        path.startsWith('/admin/setup')
        || path.startsWith('/admin/switch-locale')
        || path === '/admin/login'
        || path === '/admin/api/login'
        || path === '/admin/auth/cf-access';
    const pluginEngine = initAdminPluginEngine(c);
    if (pluginEngine.hasCommercialPlugins() && !isPublicAuthRoute) {
        try {
            const licCtx = createHookContext({ action: 'LICENSE_READ', data: {}, c, siteId: currentSiteId, dbConstraint: 'first-unconstrained' });
            const licenseResult = await pluginEngine.runPipeline(licCtx);
            if (licenseResult) {
                c.set('licenseResult' as any, licenseResult);
                c.set('commercialVfs' as any, (licenseResult as any).commercialVfs ?? null);
            }
        } catch {
            // Fail closed: hasCommercialFeature returns false when license resolution fails.
        }
    }

    // Exempt media upload routes from the 512KB JSON/form body cap; media handlers enforce their own 25MB limit.
    const method = c.req.method.toUpperCase();
    const isMutatingMethod = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method);
    const isProtectedAdminMutation = isMutatingMethod
        && path !== '/admin/api/login'
        && path !== '/admin/login'
        && !path.startsWith('/admin/setup')
        && !path.startsWith('/admin/switch-locale');
    const providedCsrfToken = (c.req.header('X-Admin-CSRF-Token') || c.req.header('x-admin-csrf-token') || '').trim();

    if (isMutatingMethod) {
        const isMediaUploadPath = path === '/admin/api/upload' || path === '/admin/media/api/upload';
        const contentLen = Number(c.req.header('content-length') || 0);
        if (!isMediaUploadPath && contentLen > 512 * 1024) {
            return c.json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds 512KB limit' }, 413);
        }
        const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;

        if (isProtectedAdminMutation) {
            const originCheck = verifySameOriginRequest(c, host);
            if (!originCheck.valid) {
                return c.json({ error: originCheck.error, code: 'CSRF_BLOCKED' }, 403);
            }

            const lockedSiteId = (c.req.header('X-Walnut-Site-Id') || c.req.header('x-walnut-site-id') || '').trim();
            if (path !== '/admin/switch-site' && lockedSiteId && currentSiteId && lockedSiteId !== currentSiteId) {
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
        if (c.req.header('HX-Request')) {
            c.header('HX-Redirect', '/admin/login');
            return c.body(null, 401);
        }
        return c.redirect('/admin/login', 302);
    }

    if (isProtectedAdminMutation && path !== '/admin/switch-site') {
        if (!providedCsrfToken) {
            return c.json({
                error: 'Forbidden: Missing required X-Admin-CSRF-Token header',
                code: 'CSRF_BLOCKED'
            }, 403);
        }
        const csrfOk = await verifyAdminCsrfToken(c, providedCsrfToken, user);
        if (!csrfOk) {
            return c.json({
                error: 'Forbidden: Invalid or expired X-Admin-CSRF-Token',
                code: 'CSRF_BLOCKED'
            }, 403);
        }
    }

    c.set('adminCsrfToken' as any, await deriveAdminCsrfToken(c, user));

    if (path !== '/admin/logout' && user && user.global_role !== 'superadmin') {
        if (!user.site_role || user.site_role !== 'admin') {
            // Auto-switch only when entering without an explicit cross-tenant cookie or domain target.
            const masterSiteId = db ? await resolveMasterSiteId(db) : 'site_default';
            const canAutoSwitch = !hasExplicitSiteCookie && (!matchedByHost || currentSiteId === masterSiteId);
            const adminSites = canAutoSwitch && db ? await findUserAdminSites(db, user.id) : [];
            if (adminSites.length > 0) {
                const fallbackSite = adminSites[0];
                currentSiteId = fallbackSite.id;
                resolvedSite = fallbackSite;
                c.set('siteId', currentSiteId);
                c.set('site' as any, resolvedSite);
                user = { ...user, site_role: 'admin' };
                c.set('user', user);
                setCookie(c, 'edge_active_site', currentSiteId, { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
                didAutoFallbackSite = true;
                const fallbackInstKey = (resolvedSite as any).__has_instance_license_row
                    ? ((resolvedSite as any).__instance_license_key || '')
                    : ((resolvedSite as any).__instance_license_key || resolvedSite.license_key || '');
                c.set('licenseKey' as any, fallbackInstKey);
                c.set('licenseResult' as any, null);
                c.set('commercialVfs' as any, null);
                if (pluginEngine.hasCommercialPlugins() && !path.startsWith('/admin/setup') && !path.startsWith('/admin/switch-locale')) {
                    try {
                        const fallbackLicCtx = createHookContext({ action: 'LICENSE_READ', data: {}, c, siteId: currentSiteId, dbConstraint: 'first-unconstrained' });
                        const fallbackLic = await pluginEngine.runPipeline(fallbackLicCtx);
                        if (fallbackLic) {
                            c.set('licenseResult' as any, fallbackLic);
                            c.set('commercialVfs' as any, (fallbackLic as any).commercialVfs ?? null);
                        }
                    } catch {}
                }
            } else {
                if (resolvedViaSwitchCookie) {
                    deleteCookie(c, 'edge_active_site', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
                }
                return c.text('Forbidden: You do not have administrator permissions for this site.', 403);
            }
        }
    }

    if (resolvedSite && !didAutoFallbackSite && !resolvedViaSwitchCookie) {
        const host = c.get('host') || c.req.header('host') || '';
        const claimed = await autoClaimSiteDomainIfEligible(db, resolvedSite, host);
        if (claimed && resolvedSite.primary_domain) {
            c.set('autoClaimedDomain' as any, resolvedSite.primary_domain);
        }
    }

    await next();

    if (didAutoFallbackSite && currentSiteId && c.res) {
        const cookieVal = `edge_active_site=${encodeURIComponent(currentSiteId)}; Path=/; HttpOnly; SameSite=Lax${isSecureContext(c) ? '; Secure' : ''}`;
        if (!(c.res.headers.get('Set-Cookie') || '').includes(`edge_active_site=${encodeURIComponent(currentSiteId)}`)) {
            try {
                c.res.headers.append('Set-Cookie', cookieVal);
            } catch {
                const headers = new Headers(c.res.headers);
                headers.append('Set-Cookie', cookieVal);
                c.res = new Response(c.res.body, {
                    status: c.res.status,
                    statusText: c.res.statusText,
                    headers
                });
            }
        }
    }
});

adminApp.post('/switch-site', async (c) => {
    const db = getRequestDb(c) ?? c.env.DB;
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
    setCookie(c, 'edge_active_site', targetSiteId, { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 2592000, secure: isSecureContext(c) });
    if (c.req.header('HX-Request')) {
        c.header('HX-Redirect', '/admin');
        return c.text('OK', 200);
    }
    return c.redirect('/admin');
});

const dispatchAuthRouter = createSubAppDispatcher(['/admin', '/'], async () => (await import('./routes/auth')).authRouter);
adminApp.get('/login', dispatchAuthRouter);
adminApp.get('/auth/cf-access', dispatchAuthRouter);
adminApp.get('/logout', dispatchAuthRouter);
adminApp.post('/api/login', dispatchAuthRouter);
adminApp.get('/api/session', dispatchAuthRouter);

const dispatchDashboardRouter = createSubAppDispatcher(['/admin', '/'], async () => (await import('./routes/dashboard')).dashboardRouter);
adminApp.get('/', dispatchDashboardRouter);
adminApp.post('/api/rebuild-dirty-routes', dispatchDashboardRouter);
adminApp.get('/api/storage-usage', dispatchDashboardRouter);

mountLazyAdminPrefix('/root', async () => (await import('./routes/root')).rootRouter);
mountLazyAdminPrefix('/articles', async () => (await import('./routes/articles')).articlesRouter);
mountLazyAdminPrefix('/pages', async () => (await import('./routes/pages')).pagesRouter);
mountLazyAdminPrefix('/themes', async () => (await import('./routes/themes')).themesRouter);
mountLazyAdminPrefix('/trash', async () => (await import('./routes/trash')).trashRouter);
mountLazyAdminPrefix('/micros', async () => (await import('./routes/micros')).microsRouter);
mountLazyAdminPrefix('/graph', async () => (await import('./routes/graph')).graphRouter);
mountLazyAdminPrefix('/schemas', async () => (await import('./routes/schemas')).schemasRouter);
mountLazyAdminPrefix('/audit', async () => (await import('./routes/audit')).auditRouter);
mountLazyAdminPrefix('/tasks', async () => (await import('./routes/tasks')).tasksRouter);
mountLazyAdminPrefix('/users', async () => (await import('./routes/users')).usersRouter);
mountLazyAdminPrefix('/profile', async () => (await import('./routes/profile')).profileRouter);
mountLazyAdminPrefix('/media', async () => (await import('./routes/media')).mediaRouter);
mountLazyAdminPrefix('/datasets', async () => (await import('./routes/datasets')).datasetRouter);
mountLazyAdminPrefix('/settings', async () => (await import('./routes/settings')).settingsRouter);
mountLazyAdminPrefix('/sites', async () => (await import('./routes/settings')).sitesRouter);
adminApp.get('/logs', (c) => c.redirect('/admin/audit?tab=logs', 302));
mountLazyAdminPrefix('/webhooks', async () => (await import('./routes/webhooks')).webhooksRouter);
mountLazyAdminPrefix('/api/upload', async () => (await import('./routes/upload')).uploadRouter);

adminApp.get('/connect/:app', async (c) => {
    const appParam = (c.req.param('app') || 'grain').trim();
    if (appParam !== 'grain') {
        return c.notFound();
    }
    const [{ getAdminRouteContext }, { AdminLayout }, { listSiteEcosystemTokens, MAX_ECOSYSTEM_TOKENS_PER_SITE }] = await Promise.all([
        import('./routes/common'),
        import('./layout'),
        import('../engine/core/dal/tokens.dal')
    ]);
    const ctx = await getAdminRouteContext(c);
    const i18n = getAdminI18nSlice(ctx.locale, 'connect');
    const tpl = await fetchAsset('/admin/pages/connect-epub.html');
    const rawCallback = (c.req.query('callback') || '').trim();
    let safeCallback = '';
    if (rawCallback && !/[\x00-\x1f\x7f<>'"]/.test(rawCallback)) {
        try {
            const parsed = new URL(rawCallback);
            const protocol = parsed.protocol.toLowerCase();
            const isGrainScheme = protocol === 'grain:';
            const hostname = parsed.hostname.toLowerCase();
            const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
            const reqHostOnly = String(c.get('host') || c.req.header('host') || '').toLowerCase().split(':')[0];
            const siteSettings = parseJson<Record<string, any>>(ctx.activeSite?.settings, {});
            const allowedList = Array.isArray(siteSettings.ecosystem_allowed_origins)
                ? siteSettings.ecosystem_allowed_origins.map((o: any) => String(o || '').trim().toLowerCase()).filter(Boolean)
                : [];
            const isAllowedHost = isLocal || (reqHostOnly && hostname === reqHostOnly) || allowedList.includes(parsed.origin.toLowerCase()) || allowedList.includes(hostname);
            if (!parsed.username && !parsed.password && (isGrainScheme || (isAllowedHost && (protocol === 'https:' || (isLocal && protocol === 'http:'))))) {
                safeCallback = parsed.toString();
            }
        } catch {}
    }
    const reqDb = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const existingTokens = (reqDb && ctx.activeSiteId)
        ? await listSiteEcosystemTokens(reqDb, ctx.activeSiteId).catch(() => [])
        : [];
    const htmlStr = renderTemplate(tpl, {
        site_id: ctx.activeSiteId,
        ecosystem_app: appParam,
        callback_url: safeCallback,
        epub_token_quota_text: t(ctx.locale, 'connect.epub_token_quota', {
            count: existingTokens.length,
            max: MAX_ECOSYSTEM_TOKENS_PER_SITE
        })
    }, i18n);
    return c.html(
        <AdminLayout title={i18n.epub_title} clientI18nSections={['connect']} {...ctx}>
            {raw(htmlStr)}
        </AdminLayout>
    );
});

adminApp.get('/commercial-assets/:file', async (c) => {
    const { getAdminRouteContext } = await import('./routes/common');
    const ctx = await getAdminRouteContext(c);
    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    if (!isCommercial) {
        return c.notFound();
    }
    const file = c.req.param('file') || '';
    const { getCommercialJs } = await import('../engine/core/crypto/vault');
    const js = getCommercialJs(file, ctx.commercialVfs ?? null);
    if (!js) {
        return c.notFound();
    }
    return c.body(js, 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'private, no-cache, must-revalidate'
    });
});

adminApp.post('/api/save', async (c) => {
    const { handleSaveEntity } = await import('./routes/common');
    return handleSaveEntity(c);
});

async function parseScopedAdminJsonRequest(c: Context<AppHonoEnv>) {
    const { getAdminRouteContext } = await import('./routes/common');
    const ctx = await getAdminRouteContext(c);
    if (!ctx.isSuperAdmin && ctx.user?.site_role !== 'admin') {
        return { ok: false as const, response: c.json({ success: false, error: 'Forbidden' }, 403) };
    }
    let body: Record<string, any> = {};
    try {
        body = (await c.req.json()) || {};
    } catch {
        return { ok: false as const, response: c.json({ success: false, error: 'Invalid JSON body' }, 400) };
    }
    const reqSiteId = String(body.site_id || '').trim();
    if (reqSiteId && ctx.activeSiteId && reqSiteId !== ctx.activeSiteId && !ctx.isSuperAdmin) {
        return { ok: false as const, response: c.json({ success: false, error: 'Forbidden cross-site access' }, 403) };
    }
    return { ok: true as const, ctx, body, reqSiteId };
}

adminApp.post('/api/preview-token', async (c) => {
    const parsed = await parseScopedAdminJsonRequest(c);
    if (!parsed.ok) return parsed.response;
    const { ctx, body, reqSiteId } = parsed;
    const targetSiteId = reqSiteId || ctx.activeSiteId || ctx.siteId || '';
    const entityId = String(body.entity_id || '').trim();
    const rawType = String(body.entity_type || '').trim().toLowerCase();
    const entityType = rawType === 'page' ? 'page' : (rawType === 'article' ? 'article' : '');
    if (!targetSiteId || !entityId || !entityType) {
        return c.json({ success: false, error: 'Missing required parameters' }, 400);
    }

    const ttlSeconds = body.ttl_seconds !== undefined ? Number(body.ttl_seconds) : undefined;
    const { runAdminPipeline, resolveAdminErrorStatus } = await import('./routes/common');
    try {
        const result = await runAdminPipeline(
            c,
            'PREVIEW_TOKEN_ISSUE',
            { siteId: targetSiteId, entityType, entityId, ttlSeconds },
            targetSiteId
        );
        return c.json({ success: true, ...result });
    } catch (err: any) {
        const status = resolveAdminErrorStatus(err);
        return c.json({ success: false, error: String(err?.message || 'Failed to issue preview token') }, status as any);
    }
});

// Stateless in-memory SSR preview endpoint: never mutates D1 or VCS history.
adminApp.post('/preview/render', async (c) => {
    const parsed = await parseScopedAdminJsonRequest(c);
    if (!parsed.ok) return parsed.response;
    const { ctx, body, reqSiteId } = parsed;
    const targetSite = (reqSiteId ? ctx.sites.find((s: any) => s.id === reqSiteId) : null)
        || (reqSiteId ? await findSiteById(ctx.db, reqSiteId) : null)
        || ctx.activeSite;
    if (!targetSite) {
        return c.json({ success: false, error: 'Site not found' }, 404);
    }

    const rawType = String(body.type || 'article').trim().toLowerCase();
    const nodeType: 'article' | 'page' | 'micro' = rawType === 'page' ? 'page' : (rawType === 'micro' ? 'micro' : 'article');
    const siteDefaultLocale = targetSite.default_locale || 'zh-CN';
    const nodeLocale = String(body.locale || siteDefaultLocale).trim() || siteDefaultLocale;
    const rawSlug = String(body.slug || '').trim();
    const cleanSlug = normalizeContentSlug(rawSlug, nodeType, nodeType === 'page' ? '/' : 'preview');
    const contentRaw = String(body.content_raw ?? body.content ?? '');

    const rawMeta = (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata))
        ? { ...body.metadata }
        : parseJson<Record<string, any>>(body.metadata, {});
    if (body.template_page_id !== undefined && rawMeta.template_page_id === undefined) {
        const cleanTpl = String(body.template_page_id || '').trim();
        if (cleanTpl) {
            rawMeta.template_page_id = cleanTpl;
        }
    }

    const visibility = normalizeContentVisibility(body.visibility);
    const bareRoutePath = normalizeRoutePath(cleanSlug);
    const localizedPreviewPath = buildLocalizedRoutePath(bareRoutePath, nodeLocale, siteDefaultLocale);
    const previewTitle = String(body.title || '').trim() || (nodeType === 'page' ? 'Untitled Page' : 'Untitled Article');
    const nowIso = new Date().toISOString();

    const previewNode = {
        id: String(body.id || '').trim() || 'preview_mem_node',
        site_id: targetSite.id,
        type: nodeType,
        slug: cleanSlug,
        locale: nodeLocale,
        status: String(body.status || 'draft').trim() || 'draft',
        visibility,
        title: previewTitle,
        summary: String(body.summary || ''),
        cover_image_url: String(body.cover_image_url ?? '').trim(),
        progress: String(body.progress || 'none'),
        translation_group_id: String(body.translation_group_id || '').trim() || null,
        metadata: JSON.stringify(rawMeta),
        current_version_id: 'preview_mem_ver',
        published_at: body.published_at || nowIso,
        created_at: nowIso,
        updated_at: nowIso
    };

    const { renderDynamicVisitorPage } = await import('../engine/render/dynamic-renderer');
    const rendered = await renderDynamicVisitorPage(
        ctx.db,
        targetSite,
        bareRoutePath,
        ctx.requestHost,
        nodeLocale,
        ctx.user,
        true,
        undefined,
        {
            requestPath: bareRoutePath,
            env: c.env,
            previewOverride: { node: previewNode, contentRaw }
        }
    );

    c.header('Cache-Control', 'no-store');
    return c.json({
        success: true,
        html: rendered.html || '',
        title: previewTitle,
        path: localizedPreviewPath
    });
});

const handleAdminExtProxy = async (c: any) => {
    const pluginEngine = c.get('pluginEngine');
    if (!pluginEngine?.hasService('WORKER_BRIDGE_PROXY')) {
        return c.notFound();
    }
    const { forwardExtProxy } = await import('../engine/ext-proxy');
    return await forwardExtProxy(c, pluginEngine, 'admin', '/admin/ext', c.get('siteId') || '');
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
