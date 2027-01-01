import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppHonoEnv } from '../../engine/types';
import { getAdminLocale, getAdminI18nSlice, t } from '../../engine/core/i18n';
import { isFeatureEnabled } from '../../engine/kernel';
import { resolveMasterSiteId, inspectSiteVaultSecurity } from '../../engine/core/dal/sites.dal';
import { findArticleCapableTemplatePages } from '../../engine/core/dal/dashboard.dal';
import { getSiteRouteCompileStats } from '../../engine/core/dal/site-routes-fast.dal';
import { listSiteEcosystemTokens, MAX_ECOSYSTEM_TOKENS_PER_SITE } from '../../engine/core/dal/tokens.dal';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { isSecureContext } from '../../engine/core/url';
import { SettingsPage, renderEcosystemTokensListHtml } from '../pages/Settings';
import { SiteWizardPage } from '../pages/SiteWizard';
import { escapeHtml, parseJson } from '../../engine/core/utils';
import { hasCommercialFeature } from '../install-guard';
import { getAdminRouteContext } from './context';
import { runAdminPipeline } from './pipeline';
import { renderStatusBadge, asciiSafeJson } from './common-ui';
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
            const candidateBuckets = [c.env.BUCKET_BACKUP, c.env.BUCKET].filter(
                (b, idx, arr): b is NonNullable<typeof b> => Boolean(b) && arr.indexOf(b) === idx
            );
            const listResults = await Promise.all(
                candidateBuckets.flatMap((bucket) => [
                    bucket.list({ prefix: 'database-snapshots/', limit: 30 }),
                    bucket.list({ prefix: 'backups/', limit: 30 })
                ])
            );
            const seen = new Set<string>();
            const combined = listResults
                .flatMap((res) => res?.objects || [])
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
        } catch {}
    }

    return c.html(<SiteWizardPage {...ctx} backupSnapshots={backupSnapshots} />);
});

const handleCreateSite = async (c: Context<AppHonoEnv>) => {
    const { user, isSuperAdmin } = await getAdminRouteContext(c);
    if (!isSuperAdmin && user?.global_role !== 'superadmin') {
        if (c.req.path.endsWith('/api/create') || c.req.header('Accept')?.includes('application/json')) {
            return c.json({ success: false, error: 'Forbidden: Superadmin access required' }, 403);
        }
        return c.redirect('/admin');
    }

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
                const msg = guard.error || 'Forbidden: Root access required for site cloning';
                if (c.req.header('HX-Request')) {
                    c.header('HX-Trigger', asciiSafeJson({ showToast: { message: msg, type: 'error' } }));
                }
                return c.html(msg, 403);
            }
            const cloneRes = await runAdminPipeline<any, { newSiteId: string; success: boolean }>(c, 'SITE_CLONE', {
                sourceSiteId: initMode === 'clone' ? String(form['source_site_id'] || '').trim() : undefined,
                sourceBackupKey: initMode === 'snapshot' ? String(form['source_backup_key'] || '').trim() : undefined,
                newSiteName: name,
                newPrimaryDomain: primaryDomain,
                cloneAll: true,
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

        setCookie(c, 'edge_active_site', newSiteId, { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 2592000, secure: isSecureContext(c) });
        if (c.req.path.endsWith('/api/create') || c.req.header('HX-Request')) {
            c.header('HX-Redirect', '/admin');
            return c.json({ success: true, siteId: newSiteId }, 200);
        }
        return c.redirect('/admin');
    } catch (e: any) {
        const errMsg = e?.message || 'Site creation failed';
        if (c.req.header('HX-Request')) {
            c.header('HX-Trigger', asciiSafeJson({ showToast: { message: errMsg, type: 'error' } }));
        }
        if (c.req.path.endsWith('/api/create') || c.req.header('HX-Request')) {
            return c.json({ success: false, error: errMsg }, 400);
        }
        return c.html(escapeHtml(errMsg), 400);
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
        if (parsed.cf_api_token) parsed.cf_api_token = '';
        activeSite.settings = parsed;
    }

    const reqDb = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const [masterSiteId, articleTemplatePages, routeStats, hasRootAccess, vaultSecurity, ecosystemTokens] = await Promise.all([
        reqDb ? resolveMasterSiteId(reqDb) : Promise.resolve(''),
        (reqDb && activeSite?.id)
            ? findArticleCapableTemplatePages(reqDb, activeSite.id)
            : Promise.resolve([]),
        (reqDb && activeSite?.id) ? getSiteRouteCompileStats(reqDb, activeSite.id) : Promise.resolve({ total: 0, dirty: 0 }),
        hasAdminRootSession(c),
        (reqDb && activeSite?.id) ? inspectSiteVaultSecurity(reqDb, c.env, activeSite.id) : Promise.resolve(undefined),
        (reqDb && activeSite?.id) ? listSiteEcosystemTokens(reqDb, activeSite.id).catch(() => []) : Promise.resolve([])
    ]);
    return c.html(<SettingsPage site={activeSite} masterSiteId={masterSiteId} articleTemplatePages={articleTemplatePages} routeStats={routeStats} hasRootAccess={hasRootAccess} vaultSecurity={vaultSecurity} ecosystemTokens={ecosystemTokens} {...ctx} />);
});

function parseSiteSaveFormPayload(f: Record<string, any>, targetSiteId: string, isSuperAdmin: boolean): Record<string, any> {
    const str = (key: string, def = '') => String(f[key] || def).trim();
    const p: Record<string, any> = { siteId: targetSiteId };
    const textKeys = ['name', 'brandName', 'subtitle', 'primaryDomain', 'logoUrl', 'faviconUrl', 'copyright', 'sitemapDomain', 'titleTemplate', 'description', 'seoKeywords', 'ogImage', 'robotsTxt', 'footerLinks', 'googleAnalyticsId', 'googleSiteVerification', 'licenseKey', 'formWebhookUrl', 'cfZoneId', 'cfApiToken'];
    for (const k of textKeys) {
        const formKey = k.replace(/[A-Z]/g, l => `_${l.toLowerCase()}`);
        if (formKey in f) p[k] = str(formKey);
    }
    if (f.clear_cf_api_token === '1' || f.clear_cf_api_token === 'true') p.clearCfApiToken = true;
    if (!isSuperAdmin) {
        if (f.clear_license === '1' || (typeof f.license_key === 'string' && f.license_key.trim())) {
            p.licenseKey = String(f.license_key || '').trim();
            if (f.clear_license === '1') p.clearLicense = true;
        } else {
            delete p.licenseKey;
        }
    } else if (!p.licenseKey && f.clear_license !== '1') {
        if (!('license_key' in f)) delete p.licenseKey;
    } else if (f.clear_license === '1') {
        p.clearLicense = true;
    }
    if ('default_locale' in f) p.defaultLocale = str('default_locale', 'zh-CN');
    if ('supported_locales' in f) p.supportedLocales = f.supported_locales as any;
    if ('timezone' in f) p.timezone = str('timezone', 'UTC');
    if ('robots_control' in f) p.robotsControl = str('robots_control', 'index, follow');
    if ('seo_changefreq' in f) p.seoChangefreq = str('seo_changefreq');
    if ('default_template_page_id' in f) p.defaultTemplatePageId = str('default_template_page_id');
    if ('theme_mode' in f) p.themeMode = str('theme_mode', 'system');
    if ('primary_color' in f) p.primaryColor = str('primary_color');
    if ('primary_color_dark' in f) p.primaryColorDark = str('primary_color_dark');
    if (f.maintenance_mode_present === '1' || 'maintenance_mode' in f) p.maintenanceMode = f.maintenance_mode === '1' ? 1 : 0;
    if (f.og_use_first_image_present === '1' || 'og_use_first_image' in f) p.ogUseFirstImage = f.og_use_first_image === '1' || f.og_use_first_image === 'true';
    if ('site_mode' in f || 'maintenance_mode' in f || f.maintenance_mode_present === '1') {
        const rawMode = str('site_mode');
        p.siteMode = (rawMode === 'internal' || rawMode === 'maintenance' || p.maintenanceMode === 1) ? 'internal' : 'standard';
    }
    if ('internal_status' in f) p.internalStatus = Number(f.internal_status || 503);
    if ('internal_redirect_url' in f) p.internalRedirectUrl = str('internal_redirect_url');
    if ('internal_page_title' in f) p.internalPageTitle = str('internal_page_title');
    if ('internal_page_message' in f) p.internalPageMessage = str('internal_page_message');
    if ('canonical_redirect_status' in f) p.canonicalRedirectStatus = Number(f.canonical_redirect_status) === 301 ? 301 : 302;
    if ('form_inbox_mode' in f) p.formInboxMode = str('form_inbox_mode', 'fallback');
    if (f.route_source_of_truth_present === '1' || 'route_source_of_truth' in f) p.routeSourceOfTruth = f.route_source_of_truth === '1' || f.route_source_of_truth === 'true';
    if (f.force_https_present === '1' || 'force_https' in f) p.forceHttps = f.force_https === '1' || f.force_https === 'true';
    if ('edge_swr_ttl_seconds' in f) {
        const parsedSwr = Number(f.edge_swr_ttl_seconds);
        if ([0, 300, 900, 1800, 3600, 21600].includes(parsedSwr)) p.edgeSwrTtlSeconds = parsedSwr;
    }
    if ('edge_zero_d1_ttl_seconds' in f) {
        const parsedZeroD1 = Number(f.edge_zero_d1_ttl_seconds);
        if ([0, 60, 300, 900, 1800, 3600].includes(parsedZeroD1)) p.edgeZeroD1TtlSeconds = parsedZeroD1;
    }
    if ('cdn_s_maxage_seconds' in f) {
        const parsedCdn = Number(f.cdn_s_maxage_seconds);
        if ([0, 60, 300, 900, 1800, 3600].includes(parsedCdn)) p.cdnSMaxAgeSeconds = parsedCdn;
    }
    if ('seo_feed_mode' in f) p.seoFeedMode = str('seo_feed_mode') === 'summary' ? 'summary' : 'full';
    if ('seo_feed_limit' in f) {
        const parsedFeedLimit = Number(f.seo_feed_limit);
        if ([10, 20, 50].includes(parsedFeedLimit)) p.seoFeedLimit = parsedFeedLimit;
    }
    if ('seo_indexnow_key' in f) p.seoIndexNowKey = str('seo_indexnow_key');
    const wlFormKeys = ['wl_brand_name', 'wl_system_title', 'wl_provider_name', 'wl_logo_url', 'wl_favicon_url', 'wl_login_banner_url', 'wl_support_url', 'wl_copyright', 'wl_hide_powered_by'];
    if (f.wl_whitelabel_present === '1' || wlFormKeys.some(k => k in f)) {
        const hidePoweredBy = f.wl_hide_powered_by === '1' || f.wl_hide_powered_by === 'true';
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
            hide_powered_by: hidePoweredBy,
            remove_powered_by: hidePoweredBy
        };
    }
    if (f.verify_license_key) p.verify_license_key = str('verify_license_key');
    return p;
}

settingsRouter.post('/api/save', async (c) => {
    const f = await c.req.parseBody();
    const locale = getAdminLocale(c);
    const sessionSiteId = String(c.get('siteId') || '').trim();
    const submittedSiteId = String(f.site_id || '').trim();
    if (submittedSiteId && sessionSiteId && submittedSiteId !== sessionSiteId && !c.get('isSuperAdmin')) {
        return c.html(await renderStatusBadge('FORBIDDEN_CROSS_SITE_ACCESS', 'text-red-600'), 403);
    }
    const targetSiteId = (c.get('isSuperAdmin') && submittedSiteId) ? submittedSiteId : (sessionSiteId || submittedSiteId);
    const p = parseSiteSaveFormPayload(f as Record<string, any>, targetSiteId, Boolean(c.get('isSuperAdmin')));

    try {
        await runAdminPipeline(c, 'SITE_UPDATE', p, p.siteId);
        const i18n = getAdminI18nSlice(locale, 'settings');
        return c.html(await renderStatusBadge(i18n.save_success || i18n.settings?.save_success || 'Saved', 'text-green-600'));
    } catch (e: any) {
        const errMsg = String(e?.message || 'Error');
        const status = errMsg.includes('LICENSE_') || errMsg.includes('UNAUTHORIZED') || errMsg.includes('FORBIDDEN') || errMsg.includes('CFA_') ? 403 : 400;
        return c.html(await renderStatusBadge(errMsg, 'text-red-600'), status as any);
    }
});

async function resolveSiteMutationPayload(c: Context<AppHonoEnv>): Promise<
    | { ok: true; locale: string; acceptsJson: boolean; siteId: string; body: Record<string, any> }
    | { ok: false; response: Response }
> {
    const locale = getAdminLocale(c);
    const isJsonReq = Boolean(c.req.header('content-type')?.includes('application/json'));
    const body = (isJsonReq
        ? await c.req.json().catch(() => ({}))
        : await c.req.parseBody().catch(() => ({}))) as Record<string, any>;
    const acceptsJson = !c.req.header('HX-Request') || Boolean(c.req.header('accept')?.includes('application/json'));
    const sessionSiteId = String(c.get('siteId') || '').trim();
    const submittedSiteId = String(body.site_id || body.siteId || '').trim();
    if (submittedSiteId && sessionSiteId && submittedSiteId !== sessionSiteId && !c.get('isSuperAdmin')) {
        return {
            ok: false,
            response: acceptsJson
                ? c.json({ success: false, error: 'FORBIDDEN_CROSS_SITE_ACCESS' }, 403)
                : c.html(renderStatusBadge('FORBIDDEN_CROSS_SITE_ACCESS', 'text-red-600'), 403)
        };
    }
    const siteId = (c.get('isSuperAdmin') && submittedSiteId) ? submittedSiteId : (sessionSiteId || submittedSiteId);
    return { ok: true, locale, acceptsJson, siteId, body };
}

settingsRouter.post('/api/mark-dirty', async (c) => {
    const parsed = await resolveSiteMutationPayload(c);
    if (!parsed.ok) return parsed.response;
    const { locale, acceptsJson, siteId, body } = parsed;
    const rawPaths = body.paths ?? body.dirty_paths;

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

settingsRouter.post('/api/ecosystem-tokens/revoke', async (c) => {
    const parsed = await resolveSiteMutationPayload(c);
    if (!parsed.ok) return parsed.response;
    const { locale, acceptsJson, siteId, body } = parsed;
    const tokenId = String(body.token_id || body.tokenId || '').trim();
    try {
        const res = await runAdminPipeline<{ siteId: string; tokenId: string }, { success: boolean; tokenId: string }>(
            c,
            'ECOSYSTEM_REVOKE_TOKEN',
            { siteId, tokenId },
            siteId
        );
        const reqDb = getRequestDb(c, 'first-primary') ?? c.env.DB;
        const remaining = (reqDb && siteId) ? await listSiteEcosystemTokens(reqDb, siteId).catch(() => []) : [];
        if (acceptsJson) {
            return c.json({ ...res, remainingCount: remaining.length, maxTokens: MAX_ECOSYSTEM_TOKENS_PER_SITE });
        }
        const quotaLabel = escapeHtml(t(locale, 'settings.eco_tokens_quota', {
            count: remaining.length,
            max: MAX_ECOSYSTEM_TOKENS_PER_SITE
        }));
        return c.html(
            `${renderEcosystemTokensListHtml(remaining, locale, siteId)}<span id="settings-eco-token-quota" hx-swap-oob="true" class="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--admin-surface)] border border-[var(--admin-border)] text-[var(--admin-text-muted)]">${quotaLabel}</span>`
        );
    } catch (e: any) {
        const errMsg = String(e?.message || 'Error');
        const status = errMsg.includes('UNAUTHORIZED') || errMsg.includes('FORBIDDEN') ? 403 : 400;
        if (acceptsJson) return c.json({ success: false, error: errMsg }, status as any);
        return c.html(renderStatusBadge(errMsg, 'text-red-600'), status as any);
    }
});

settingsRouter.post('/api/vault-reencrypt', apiCall('VAULT_REENCRYPT_SECRETS', async (c, siteId) => {
    const body = await c.req.json().catch(() => ({}));
    const reqSiteId = String(body.siteId || body.site_id || '').trim();
    if (reqSiteId && reqSiteId !== siteId && !c.get('isSuperAdmin')) {
        throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
    }
    return {
        siteId: (c.get('isSuperAdmin') && reqSiteId) ? reqSiteId : siteId,
        oldSessionSecret: typeof body.oldSessionSecret === 'string' ? body.oldSessionSecret : undefined
    };
}, 'Failed to re-encrypt vault secrets'));

settingsRouter.get('/api/traffic-metrics', async (c, next) => {
    if (!isFeatureEnabled('trafficAnalytics', c.env) || !hasCommercialFeature(c, 'cms:traffic_analytics')) return c.notFound();
    await next();
}, apiCall('TRAFFIC_QUERY', (c, siteId) => ({ siteId, limit: Number(c.req.query('limit') || 14) }), 'Failed to query traffic metrics'));

settingsRouter.post('/api/client-delivery-export', apiCall('CLIENT_DELIVERY_EXPORT', async (c, siteId) => {
    const body = await c.req.json().catch(() => ({}));
    const reqSiteId = String(body.siteId || '').trim();
    if (reqSiteId && siteId && reqSiteId !== siteId && !c.get('isSuperAdmin')) {
        throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
    }
    return {
        siteId: (c.get('isSuperAdmin') && reqSiteId) ? reqSiteId : siteId,
        clientLicenseKey: body.clientLicenseKey || body.client_license_key || '',
        brandName: body.brandName || body.brand_name || '',
        supportUrl: body.supportUrl || body.support_url || ''
    };
}, 'Failed to export client delivery package'));

export { settingsRouter, sitesRouter };

