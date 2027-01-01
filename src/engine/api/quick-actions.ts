import { Hono } from 'hono';
import type { AppHonoEnv, Site } from '../types';
import { resolveCurrentUser, getSessionCookiePayload } from '../core/auth/session';
import { isLocalDevCFAccessBypassEnabled, isCFAccessBuildEnabled } from '../core/auth/cf-access-flag';
import { createHookContext, FEATURE_FLAGS, isFeatureEnabled, isLicenseFeatureGranted } from '../kernel';
import { resolveSiteWithMemoryCache, findSiteById, resolveSiteBrandInfo, resolveEffectiveSiteLicenseKey } from '../core/dal/site-fast.dal';
import { resolveMasterSiteId } from '../core/dal/sites.dal';
import { getRequestDb, getRequestEnv } from '../core/dal/d1-session';
import { findSiteMemberRole } from '../core/dal/auth.dal';
import { searchQuickActionNodes } from '../core/dal/content-read.dal';
import { countFailedTasks, findQuickActionStateBatch } from '../core/dal/cron-probe.dal';
import { t as translateLocale, loadAdminLocales, getAdminI18nSlice } from '../core/i18n';
import { DEFAULT_DEV_HOST } from '../core/url';
import { isPreviewRequest, verifySameOriginRequest, getCookieValue, isSiteAdminUser, isStrictLocalDevEnv, parseJson, replaceBrandInValue } from '../core/utils';

export const quickActionsRouter = new Hono<AppHonoEnv>();

quickActionsRouter.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
        const check = verifySameOriginRequest(c, DEFAULT_DEV_HOST);
        if (!check.valid) {
            return c.json({ error: `CSRF Blocked: ${check.error?.replace('Forbidden: ', '')}`, code: 'CSRF_BLOCKED' }, 403);
        }
    }
    await next();
});

async function assertAuthorizedAdmin(c: any) {
    const existing = c.get('user');
    const user = existing || await resolveCurrentUser(c);
    return isSiteAdminUser(user) ? user : null;
}

async function resolveScopedSiteId(c: any, user: any, requestedSiteId?: string | null): Promise<string | null> {
    const db = getRequestDb(c);
    const baseSiteId = c.get('siteId') || (db ? await resolveMasterSiteId(db) : 'site_default');
    const targetSiteId = (requestedSiteId || '').trim() || baseSiteId;
    if (targetSiteId === baseSiteId || user?.global_role === 'superadmin') {
        return targetSiteId;
    }
    if (!db) return null;
    const role = await findSiteMemberRole(db, targetSiteId, user.id);
    return role === 'admin' ? targetSiteId : null;
}

const biLabel = (key: string, extra = '') =>
    `${translateLocale('zh-CN', key)} ${translateLocale('en-US', key)}${extra}`;

let cachedCmdAliasMap: Record<string, string> | null = null;
function getCachedCmdAliasMap(env?: any): Record<string, string> {
    if (!cachedCmdAliasMap) {
        cachedCmdAliasMap = {
            '/micro': biLabel('quick_actions.record_micro', ' micro'),
            '/new-article': biLabel('quick_actions.cmd_new_article_label'),
            '/new-page': biLabel('quick_actions.cmd_new_page_label'),
            '/upload': biLabel('quick_actions.cmd_upload_label'),
            '/admin': biLabel('quick_actions.nav_admin'),
            '/articles': biLabel('quick_actions.nav_articles'),
            '/pages': biLabel('quick_actions.cmd_pages_label'),
            '/datasets': biLabel('quick_actions.cmd_datasets_label'),
            '/themes': biLabel('quick_actions.cmd_themes_label'),
            '/tasks': biLabel('quick_actions.cmd_tasks_label'),
            '/webhooks': biLabel('quick_actions.cmd_webhooks_label'),
            '/settings': biLabel('quick_actions.nav_settings'),
            '/profile': biLabel('quick_actions.nav_users'),
            '/purge-cache': biLabel('quick_actions.cmd_purge_cache_label'),
            '/export': biLabel('quick_actions.cmd_export_label'),
            '/theme': biLabel('quick_actions.cmd_theme_toggle_label', ' dark light'),
            '/backup': biLabel('quick_actions.cmd_d1_export_label'),
            '/audit': biLabel('quick_actions.cmd_audit_label')
        };
    }
    const out: Record<string, string> = { ...cachedCmdAliasMap };
    if (isFeatureEnabled('topology', env)) {
        out['/topology'] = biLabel('quick_actions.cmd_topology_label', ' graph wiki');
    }
    if (isFeatureEnabled('bulkLanding', env)) {
        out['/bulk-landing'] = biLabel('quick_actions.cmd_bulk_landing_label');
    }
    return out;
}

const failedTasksCache = new Map<string, { count: number; expiresAt: number }>();

// Short-circuit anonymous requests with zero D1 queries and reuse short TTL caches for admins to stay within the Workers Free 10ms CPU budget.
quickActionsRouter.get('/state', async (c) => {
    if (isPreviewRequest(c)) {
        return c.json({ authenticated: false });
    }

    const cookieHeader = c.req.header('cookie') || '';
    const sessionToken = getCookieValue(cookieHeader, 'edge_session');
    const hasSession = Boolean(sessionToken && sessionToken.length >= 16);
    const hasCfAccess = Boolean(((c.env as any)?.CF_ACCESS_TEAM_NAME && (c.env as any)?.CF_ACCESS_AUD && (c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion')) && getCookieValue(cookieHeader, 'edge_no_auto_cfa') !== '1') || isLocalDevCFAccessBypassEnabled(c));
    const reqHost = c.get('host') || c.req.header('host') || '';
    const isLocalDevProbe = isStrictLocalDevEnv(c.env, reqHost);
    const hasDevAuth = isLocalDevProbe && c.req.header('X-Edge-Dev-Auth') === 'admin';
    if (!hasSession && !hasCfAccess && !hasDevAuth) {
        return c.json({ authenticated: false });
    }

    const db = getRequestDb(c);
    const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    let site: Site | null = (c.get('site' as any) as Site | undefined) || null;
    if (!site && db) {
        try {
            const rawSiteCookie = getCookieValue(cookieHeader, 'edge_active_site');
            const activeSiteId = c.get('siteId') || (rawSiteCookie ? decodeURIComponent(rawSiteCookie) : '');
            if (activeSiteId) {
                site = await findSiteById(db, activeSiteId);
            }
            if (!site) {
                site = await resolveSiteWithMemoryCache(db, host);
            }
        } catch {}
    }

    const targetSiteId = site?.id || (db ? await resolveMasterSiteId(db) : 'site_default');
    let user: any = isSiteAdminUser(c.get('user')) ? c.get('user') : null;
    let failedTasksCount = 0;
    let batchFailedFetched = false;

    if (!user && hasSession && !hasCfAccess && db) {
        const sessionPayload = await getSessionCookiePayload(c);
        if (sessionPayload?.userId) {
            const batch = await findQuickActionStateBatch(db, sessionPayload.userId, targetSiteId);
            const uMeta = parseJson<Record<string, any>>(batch.user?.metadata, {});
            const currentTv = Number(batch.user?.token_version ?? uMeta.token_version) || 1;
            if (batch.user && sessionPayload.tokenVersion === currentTv && (batch.user.global_role === 'superadmin' || batch.siteRole === 'admin')) {
                user = { ...batch.user, site_role: batch.siteRole };
                failedTasksCount = batch.failedTasksCount;
                batchFailedFetched = true;
                failedTasksCache.set(targetSiteId, { count: failedTasksCount, expiresAt: Date.now() + 10_000 });
            }
        }
    }

    if (!user && (hasCfAccess || hasDevAuth)) {
        user = await assertAuthorizedAdmin(c);
        if (user && user.global_role !== 'superadmin' && db && targetSiteId && targetSiteId !== c.get('siteId')) {
            const targetRole = await findSiteMemberRole(db, targetSiteId, user.id).catch(() => null);
            if (targetRole !== 'admin') {
                user = null;
            }
        }
    }
    if (!user) {
        return c.json({ authenticated: false });
    }
    if (!batchFailedFetched) {
        const now = Date.now();
        const cachedFailed = failedTasksCache.get(targetSiteId);
        if (cachedFailed && cachedFailed.expiresAt > now) {
            failedTasksCount = cachedFailed.count;
        } else if (db) {
            failedTasksCount = await countFailedTasks(db, targetSiteId);
            failedTasksCache.set(targetSiteId, { count: failedTasksCount, expiresAt: now + 10_000 });
        }
    }

    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});

    const userMeta = parseJson<Record<string, any>>(user?.metadata, {});
    const shortcut = userMeta.quick_action_shortcut || siteSettings.quick_action_shortcut || 'alt+k,cmd+k';
    const pluginEngine = c.get('pluginEngine');
    const isBuildCommunity = typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community';
    const hasCommercialExt = !isBuildCommunity && Boolean(pluginEngine?.hasCommercialPlugins());
    const envAny = (c.env || {}) as Record<string, any>;
    const licenseKey = resolveEffectiveSiteLicenseKey(site) || envAny.WALNUT_LICENSE_KEY || envAny.LICENSE_KEY;
    let verifiedLicense: any = c.get('licenseResult' as any) || null;
    if (!verifiedLicense && hasCommercialExt && pluginEngine?.hasService('LICENSE_READ')) {
        try {
            verifiedLicense = await pluginEngine.runPipeline(createHookContext({
                action: 'LICENSE_READ',
                data: {},
                c,
                siteId: targetSiteId,
                dbConstraint: 'first-unconstrained'
            }));
        } catch {
            verifiedLicense = null;
        }
    }
    const isLicensed = hasCommercialExt && Boolean(verifiedLicense ? verifiedLicense.valid : false);
    const licenseTier = isLicensed ? (verifiedLicense?.tier || 'community') : 'community';
    const grantedFeatures: string[] = isLicensed
        ? (Array.isArray(verifiedLicense?.features)
            ? verifiedLicense.features
            : (Array.isArray(verifiedLicense?.payload?.limits?.features) ? verifiedLicense.payload.limits.features : []))
        : [];
    const hasCap = (req: string) => isLicensed && isLicenseFeatureGranted(grantedFeatures, req);
    const rawCommercialCommands = (isLicensed && pluginEngine) ? pluginEngine.getQuickActions(licenseTier) : [];
    const isSuperAdmin = user.global_role === 'superadmin';
    const isCfAccess = user.auth_provider === 'cf_access';
    const canBulkLanding = isFeatureEnabled('bulkLanding', c.env) && hasCap('cms:bulk_landing');
    const canBackup = hasCap('cms:d1_snapshot') && isSuperAdmin && (!isCFAccessBuildEnabled() || isCfAccess);
    const commercialCommands = rawCommercialCommands.filter((cmd: any) => {
        const key = String(cmd.id || cmd.cmd || '').replace(/^\//, '');
        if (key === 'bulk-landing' && !canBulkLanding) return false;
        if (key === 'topology' && (!isFeatureEnabled('topology', c.env) || !hasCap('cms:topology'))) return false;
        if ((key === 'traffic-analytics' || key === 'analytics') && (!isFeatureEnabled('trafficAnalytics', c.env) || !hasCap('cms:traffic_analytics'))) return false;
        if (key === 'clone-site' && !hasCap('cms:site_cloner')) return false;
        if (key === 'backup' && !canBackup) return false;
        return true;
    });

    await loadAdminLocales(c.env);
    const adminCookieLocale = getCookieValue(cookieHeader, 'edge_admin_locale');
    const reqLocale = (adminCookieLocale === 'zh-CN' || adminCookieLocale === 'en-US')
        ? adminCookieLocale
        : ((c.get('locale') as string) || 'zh-CN');
    const qaSlice = getAdminI18nSlice(reqLocale, 'quick_actions');
    const navSlice = getAdminI18nSlice(reqLocale, 'nav');
    const siteBrand = site ? resolveSiteBrandInfo(site) : null;
    const brandName = siteBrand?.hasStickyWhitelabel ? (siteBrand.systemTitle || siteBrand.effectiveWhitelabel?.brand_name) : '';
    let i18nQuick: Record<string, any> = {
        quick_actions: qaSlice.quick_actions || {},
        nav: navSlice.nav || {}
    };
    if (brandName) {
        i18nQuick = replaceBrandInValue(i18nQuick, brandName);
    }

    return c.json({
        authenticated: true,
        capabilities: {
            bulkLanding: canBulkLanding,
            backup: canBackup,
            isSuperAdmin
        },
        user: {
            id: user.id,
            username: user.username,
            email: user.email,
            role: user.site_role || user.global_role
        },
        siteId: targetSiteId,
        shortcut,
        failedTasksCount,
        i18n: i18nQuick,
        bilingual_aliases: getCachedCmdAliasMap(c.env),
        commercial_commands: commercialCommands
    });
});

quickActionsRouter.get('/search', async (c) => {
    const user = await assertAuthorizedAdmin(c);
    if (!user) {
        return c.json({ error: 'Unauthorized' }, 403);
    }
    const db = getRequestDb(c);
    if (!db) {
        return c.json({ success: true, items: [] });
    }
    const q = (c.req.query('q') || '').trim();
    if (!q) {
        return c.json({ success: true, items: [] });
    }
    const siteId = await resolveScopedSiteId(c, user, c.req.query('siteId'));
    if (!siteId) {
        return c.json({ error: 'Forbidden' }, 403);
    }
    const items = await searchQuickActionNodes(db, siteId, q, 12);
    return c.json({ success: true, items });
});

quickActionsRouter.post('/purge-cache', async (c) => {
    const user = await assertAuthorizedAdmin(c);
    if (!user) {
        return c.json({ error: 'Unauthorized' }, 403);
    }
    const body = await c.req.json().catch(() => ({})) as { path?: string; siteId?: string };
    const siteId = await resolveScopedSiteId(c, user, body.siteId);
    if (!siteId) {
        return c.json({ error: 'Forbidden' }, 403);
    }
    const pluginEngine = c.get('pluginEngine');
    let compiledCount = 0;
    if (pluginEngine) {
        try {
            const dirtyPaths = body.path && body.path !== 'all' ? [body.path] : undefined;
            await pluginEngine.runPipeline(createHookContext({
                action: 'SITE_ROUTES_MARK_DIRTY',
                data: { siteId, paths: dirtyPaths },
                c,
                user,
                siteId
            }));
            const res = await pluginEngine.runPipeline<{ siteId: string; limit: number }, { compiledCount?: number }>(createHookContext({
                action: 'SITE_ROUTES_RECOMPILE',
                data: { siteId, limit: 30 },
                c,
                user,
                siteId
            }));
            compiledCount = res?.compiledCount || 0;
        } catch {
            // ignore non-fatal recompile errors
        }
    }
    return c.json({
        success: true,
        purgedPath: body.path || 'all',
        compiledCount
    });
});

async function runQuickActionPipeline(c: any, user: any, action: string, data: any, message: string) {
    const pluginEngine = c.get('pluginEngine');
    if (!pluginEngine) {
        return c.json({ error: 'PluginEngine unavailable' }, 500);
    }
    const reqDb = getRequestDb(c, 'first-primary');
    const siteId = data.siteId || c.get('siteId') || (reqDb ? await resolveMasterSiteId(reqDb) : 'site_default');
    try {
        const txContext = createHookContext({
            action,
            data,
            c,
            user,
            siteId
        });
        const result = await pluginEngine.runPipeline(txContext);
        return c.json({ success: true, data: result, message });
    } catch (err: any) {
        console.error(`[QuickAction] Failed to execute ${action}:`, err);
        return c.json({ error: err.message || `Failed to execute ${action}` }, 500);
    }
}

quickActionsRouter.post('/micro', async (c) => {
    const user = await assertAuthorizedAdmin(c);
    if (!user) {
        return c.json({ error: 'Unauthorized: Admin privileges required' }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const contentRaw = (body.contentRaw || body.content || '').trim();
    if (!contentRaw) {
        return c.json({ error: 'Content cannot be empty' }, 400);
    }

    const title = (body.title || '').trim() || contentRaw.slice(0, 30).split('\n')[0] || 'Flash Memo';
    const progress = typeof body.progress === 'string' ? (body.progress.trim() === 'none' ? '' : body.progress.trim()) : '';
    const siteId = await resolveScopedSiteId(c, user, body.siteId);
    if (!siteId) {
        return c.json({ error: 'Forbidden' }, 403);
    }
    return runQuickActionPipeline(c, user, 'MICRO_SAVE', {
        title,
        contentRaw,
        progress,
        visibility: body.visibility || 'public',
        type: 'micro',
        status: body.status === 'published' ? 'published' : 'draft',
        siteId,
        commitMessage: 'Quick action flash memo'
    }, 'Micro content memo persisted with VCS version snapshot');
});
