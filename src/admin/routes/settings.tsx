import { Hono, type Context } from 'hono';
import type { AppHonoEnv } from '../../engine';
import { getAdminLocale, getAdminI18nSlice, t, isFeatureEnabled, resolveMasterSiteId, findArticleCapableTemplatePages, getSiteRouteCompileStats } from '../../engine';
import { SettingsPage } from '../pages/Settings';
import { SiteWizardPage } from '../pages/SiteWizard';
import { getAdminRouteContext, runAdminPipeline, renderStatusBadge, escapeHtml, parseJson } from './common';
import { verifyRootAccess, hasAdminRootSession } from './root';

const sitesRouter = new Hono<AppHonoEnv>();
const settingsRouter = new Hono<AppHonoEnv>();

const errJson = (c: Context, e: any, def: string, extra = {}) => {
    const msg = String(e?.message || def);
    const status = msg.includes('LICENSE_') || msg.includes('UNAUTHORIZED') || msg.includes('ACTION_NOT_REGISTERED') ? 403 : 400;
    return c.json({ success: false, error: msg, ...extra }, status);
};

sitesRouter.get('/new', async (c) => {
    const ctx = await getAdminRouteContext(c);
    if (!ctx.isSuperAdmin) return c.redirect('/admin');

    let backupSnapshots: Array<{ key: string; label?: string }> = [];
    if (ctx.canUseFeature?.('cms:site_cloner')) {
        try {
            const bucket = c.env.BACKUP_BUCKET || c.env.BUCKET;
            if (bucket) {
                const [snapListed, legacyListed] = await Promise.all([
                    bucket.list({ prefix: 'database-snapshots/', limit: 30 }),
                    bucket.list({ prefix: 'backups/', limit: 30 })
                ]);
                const seen = new Set<string>();
                const combined = [...(snapListed?.objects || []), ...(legacyListed?.objects || [])]
                    .filter((o: any) => {
                        if (!o?.key || seen.has(o.key)) return false;
                        seen.add(o.key);
                        return true;
                    })
                    .sort((a: any, b: any) => {
                        const ta = a.uploaded ? new Date(a.uploaded).getTime() : 0;
                        const tb = b.uploaded ? new Date(b.uploaded).getTime() : 0;
                        return tb - ta;
                    })
                    .slice(0, 30);
                backupSnapshots = combined.map((o: any) => ({
                    key: o.key,
                    label: o.key.split('/').pop() || o.key
                }));
            }
        } catch {}
    }

    return c.html(<SiteWizardPage {...ctx} backupSnapshots={backupSnapshots} />);
});

const handleCreateSite = async (c: Context<AppHonoEnv>) => {
    const { user, isSuperAdmin } = await getAdminRouteContext(c);
    if (!isSuperAdmin && user?.global_role !== 'superadmin') return c.redirect('/admin');

    const form = await c.req.parseBody();
    const name = String(form['name'] || '').trim();
    const primaryDomain = String(form['primary_domain'] || '').trim().toLowerCase();
    if (!name || !primaryDomain) return c.redirect('/admin/sites/new');

    const initMode = String(form['init_mode'] || 'preset').trim();

    try {
        let newSiteId = '';
        if (initMode === 'clone' || initMode === 'snapshot') {
            const guard = await verifyRootAccess(c);
            if (!guard.allowed) {
                return c.html(guard.error || 'Forbidden: Root access required for site cloning', 403);
            }
            const cloneRes = await runAdminPipeline<any, { newSiteId: string; success: boolean }>(c, 'SITE_CLONE', {
                sourceSiteId: initMode === 'clone' ? String(form['source_site_id'] || '').trim() : undefined,
                sourceBackupKey: initMode === 'snapshot' ? String(form['source_backup_key'] || '').trim() : undefined,
                newSiteName: name,
                newPrimaryDomain: primaryDomain,
                cloneNodes: true,
                cloneThemesAndPages: initMode === 'snapshot' ? true : form['clone_themes_pages'] === '1',
                cloneDatasets: initMode === 'snapshot' ? true : form['clone_datasets'] === '1',
                cloneContent: initMode === 'snapshot' ? true : form['clone_content'] === '1',
                cleanFeatures: true
            });
            newSiteId = cloneRes.newSiteId;
        } else {
            const created = await runAdminPipeline<any, { siteId: string; success: boolean }>(c, 'SITE_CREATE', {
                name,
                primaryDomain,
                description: String(form['description'] || '').trim(),
                defaultLocale: String(form['default_locale'] || 'zh-CN').trim(),
                siteMode: form['site_mode'] === 'internal' ? 'internal' : 'standard',
                sitemapDomain: String(form['sitemap_domain'] || '').trim() || primaryDomain
            });
            newSiteId = created.siteId;
        }

        c.header('Set-Cookie', `edge_active_site=${newSiteId}; Path=/; SameSite=Lax; Max-Age=2592000`);
        if (c.req.path.endsWith('/api/create') || c.req.header('HX-Request')) {
            c.header('HX-Redirect', '/admin');
            return c.json({ success: true, siteId: newSiteId }, 200);
        }
        return c.redirect('/admin');
    } catch (e: any) {
        return c.html(e?.message || 'Site creation failed', 400);
    }
};

sitesRouter.post('/create', handleCreateSite);
sitesRouter.post('/api/create', handleCreateSite);

settingsRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    if (ctx.user && ctx.user.site_role === 'visitor' && !ctx.isSuperAdmin && ctx.user.global_role !== 'superadmin') {
        return c.redirect('/admin');
    }

    const activeSite = (ctx.siteId ? ctx.sites.find(s => s.id === ctx.siteId) : ctx.sites[0]) || ctx.sites[0];
    if (activeSite) {
        const parsed = parseJson<Record<string, any>>(activeSite.settings, {});
        if (parsed.cf_api_token) parsed.cf_api_token = '******';
        activeSite.settings = parsed;
    }

    const [masterSiteId, articleTemplatePages, routeStats, hasRootAccess] = await Promise.all([
        c.env.DB ? resolveMasterSiteId(c.env.DB) : Promise.resolve(''),
        (c.env.DB && activeSite?.id) ? findArticleCapableTemplatePages(c.env.DB, activeSite.id) : Promise.resolve([]),
        (c.env.DB && activeSite?.id) ? getSiteRouteCompileStats(c.env.DB, activeSite.id) : Promise.resolve({ total: 0, dirty: 0 }),
        hasAdminRootSession(c)
    ]);
    return c.html(<SettingsPage site={activeSite} masterSiteId={masterSiteId} articleTemplatePages={articleTemplatePages} routeStats={routeStats} hasRootAccess={hasRootAccess} {...ctx} />);
});

settingsRouter.post('/api/save', async (c) => {
    const f = await c.req.parseBody();
    const locale = getAdminLocale(c);
    const str = (key: string, def = '') => String(f[key] || def).trim();

    const p: Record<string, any> = { siteId: f.site_id as string };
    const textKeys = ['name', 'brandName', 'subtitle', 'primaryDomain', 'logoUrl', 'faviconUrl', 'copyright', 'sitemapDomain', 'titleTemplate', 'description', 'seoKeywords', 'ogImage', 'robotsTxt', 'footerLinks', 'googleAnalyticsId', 'googleSiteVerification', 'footerScripts', 'licenseKey', 'formWebhookUrl', 'cfZoneId', 'cfApiToken'];
    for (const k of textKeys) {
        p[k] = str(k.replace(/[A-Z]/g, l => `_${l.toLowerCase()}`));
    }
    p.defaultLocale = str('default_locale', 'zh-CN');
    if ('supported_locales' in f) {
        p.supportedLocales = f.supported_locales as any;
    }
    p.timezone = str('timezone', '+08:00');
    p.robotsControl = str('robots_control', 'index, follow');
    if ('seo_changefreq' in f) p.seoChangefreq = str('seo_changefreq');
    if ('default_template_page_id' in f) p.defaultTemplatePageId = str('default_template_page_id');
    p.themeMode = f.theme_mode || 'system';
    if ('primary_color' in f) p.primaryColor = str('primary_color');
    if ('primary_color_dark' in f) p.primaryColorDark = str('primary_color_dark');
    p.brandColor = str('brand_color') || str('primary_color') || '#10b981';
    p.maintenanceMode = f.maintenance_mode === '1' ? 1 : 0;
    p.ogUseFirstImage = f.og_use_first_image === '1' || f.og_use_first_image === 'true';
    const rawMode = str('site_mode');
    p.siteMode = (rawMode === 'internal' || rawMode === 'maintenance' || p.maintenanceMode === 1) ? 'internal' : 'standard';
    p.internalStatus = Number(f.internal_status || 503);
    p.internalRedirectUrl = str('internal_redirect_url');
    p.internalPageTitle = str('internal_page_title');
    p.internalPageMessage = str('internal_page_message');
    p.canonicalRedirectStatus = Number(f.canonical_redirect_status) === 301 ? 301 : 302;
    if (f.route_source_of_truth_present === '1' || 'route_source_of_truth' in f) {
        p.routeSourceOfTruth = f.route_source_of_truth === '1' || f.route_source_of_truth === 'true';
    }
    p.whitelabel = {
        brand_name: str('wl_brand_name') || str('wl_system_title'),
        system_title: str('wl_system_title') || str('wl_brand_name'),
        provider_name: str('wl_provider_name'),
        logo_url: str('wl_logo_url'),
        favicon_url: str('wl_favicon_url'),
        login_banner_url: str('wl_login_banner_url'),
        support_url: str('wl_support_url'),
        copyright: str('wl_copyright'),
        copyright_text: str('wl_copyright'),
        ...(f.wl_hide_powered_by === '1' || f.wl_hide_powered_by === 'true' ? { hide_powered_by: true, remove_powered_by: true } : {})
    };
    if (f.verify_license_key) {
        p.verify_license_key = str('verify_license_key');
    }

    try {
        await runAdminPipeline(c, 'SITE_UPDATE', p, p.siteId);
        const i18n = getAdminI18nSlice(locale, 'settings');
        return c.html(await renderStatusBadge(i18n.save_success || i18n.settings?.save_success || 'Saved', 'text-green-600'));
    } catch (e: any) {
        return c.html(await renderStatusBadge(e.message || 'Error', 'text-red-600'));
    }
});

settingsRouter.post('/api/mark-dirty', async (c) => {
    const locale = getAdminLocale(c);
    const isJsonReq = Boolean(c.req.header('content-type')?.includes('application/json'));
    const body = isJsonReq
        ? await c.req.json().catch(() => ({}))
        : await c.req.parseBody().catch(() => ({}));
    const siteId = String((body as any).site_id || (body as any).siteId || c.get('siteId') || '').trim();
    const rawPaths = (body as any).paths ?? (body as any).dirty_paths;
    const acceptsJson = !c.req.header('HX-Request') || Boolean(c.req.header('accept')?.includes('application/json'));

    try {
        const res = await runAdminPipeline<any, { success: boolean; siteId: string; scope: 'all' | 'selected'; paths: string[]; total: number; dirty: number }>(
            c,
            'SITE_ROUTES_MARK_DIRTY',
            { siteId, paths: rawPaths },
            siteId
        );
        if (acceptsJson) {
            return c.json(res);
        }
        const okMsg = t(locale, 'settings.mark_dirty_success', { total: res.total, dirty: res.dirty });
        const statsMsg = t(locale, 'settings.dirty_stats_label', { total: res.total, dirty: res.dirty });
        return c.html(
            `${renderStatusBadge(okMsg, 'text-green-600')}<span id="settings-dirty-stats" hx-swap-oob="true" class="text-[11px] font-mono text-[var(--admin-text-muted)]">${escapeHtml(statsMsg)}</span>`
        );
    } catch (e: any) {
        const errMsg = String(e?.message || 'Error');
        const status = errMsg.includes('UNAUTHORIZED') ? 403 : 400;
        if (acceptsJson) {
            return c.json({ success: false, error: errMsg }, status as any);
        }
        return c.html(renderStatusBadge(errMsg, 'text-red-600'), status as any);
    }
});

const apiCall = (action: string, getParams: (c: Context<AppHonoEnv>, siteId: string) => Promise<any> | any, failMsg: string, transform?: (res: any, body?: any, locale?: string) => any) => async (c: Context<AppHonoEnv>) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const params = await getParams(c, siteId);
        const result = await runAdminPipeline(c, action, params, siteId);
        return c.json({ success: true, data: result, ...result, ...(transform ? transform(result, params, locale) : {}) });
    } catch (e: any) {
        return errJson(c, e, failMsg);
    }
};

settingsRouter.post('/api/traffic-sync', async (c, next) => {
    if (!isFeatureEnabled('trafficAnalytics', c.env)) return c.notFound();
    await next();
}, apiCall('TRAFFIC_SYNC', async (c, siteId) => {
    const body = await c.req.json().catch(() => ({}));
    return { siteId, zoneId: body.cfZoneId || body.zoneId || body.cf_zone_id, cfApiToken: body.cfApiToken || body.cf_api_token };
}, 'Failed to sync traffic'));

settingsRouter.get('/api/traffic-metrics', async (c, next) => {
    if (!isFeatureEnabled('trafficAnalytics', c.env)) return c.notFound();
    await next();
}, apiCall('TRAFFIC_QUERY', (c, siteId) => ({ siteId, limit: Number(c.req.query('limit') || 14) }), 'Failed to query traffic metrics'));

settingsRouter.post('/api/client-delivery-export', apiCall('CLIENT_DELIVERY_EXPORT', async (c, siteId) => {
    const body = await c.req.json().catch(() => ({}));
    return {
        siteId: body.siteId || siteId,
        clientLicenseKey: body.clientLicenseKey || body.client_license_key || '',
        brandName: body.brandName || body.brand_name || '',
        supportUrl: body.supportUrl || body.support_url || ''
    };
}, 'Failed to export client delivery package'));

export { settingsRouter, sitesRouter };

