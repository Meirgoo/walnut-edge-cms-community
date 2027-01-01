import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { getDashboardOverviewData, findBrokenPageBlocksBySite } from '../../engine/core/dal/dashboard.dal';
import { inspectSiteVaultSecurity } from '../../engine/core/dal/sites.dal';
import { getStorageUsageSummary } from '../../engine/core/dal/storage.dal';
import { t, getUserTimezone } from '../../engine/core/i18n';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { DashboardPage } from '../pages/Dashboard';
import { getAdminRouteContext } from './context';
import { runAdminPipeline } from './pipeline';

const dashboardRouter = new Hono<AppHonoEnv>();

dashboardRouter.get('/', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
        const siteName = ctx.activeSite?.name || t(ctx.locale, 'common.default_site');
        const timezone = getUserTimezone(ctx.currentUser, ctx.activeSite);
        const hasR2Bucket = Boolean((c.env as any)?.BUCKET);

        const [{ stats, recentFeed, recentContent, recentSystem, actionAlerts }, brokenDiagnostic, vaultSecurity] = await Promise.all([
            getDashboardOverviewData(ctx.db, activeSiteId, siteName, ctx.locale, timezone, hasR2Bucket, ctx.isSuperAdmin),
            findBrokenPageBlocksBySite(ctx.db, activeSiteId),
            inspectSiteVaultSecurity(ctx.db, c.env, activeSiteId)
        ]);

        if (vaultSecurity.mode === 'db_system_salt') {
            actionAlerts.push({
                id: 'vault_fallback_mode',
                tier: 'warning',
                icon: 'vpn_key',
                titleKey: 'dashboard.alert_vault_fallback',
                actionType: 'link',
                actionLabelKey: 'dashboard.action_check_settings',
                actionHref: '/admin/settings'
            });
        } else if (vaultSecurity.mode === 'env_session_secret' && vaultSecurity.legacySaltCount > 0) {
            actionAlerts.push({
                id: 'vault_legacy_migration',
                tier: 'warning',
                icon: 'vpn_key',
                titleKey: 'dashboard.alert_vault_legacy_migrate',
                titleParams: { count: vaultSecurity.legacySaltCount },
                actionType: 'link',
                actionLabelKey: 'dashboard.action_check_settings',
                actionHref: '/admin/settings'
            });
        }

        return c.html(
            <DashboardPage
                stats={stats}
                recentFeed={recentFeed}
                recentContent={recentContent}
                recentSystem={recentSystem}
                actionAlerts={actionAlerts}
                brokenDiagnostic={brokenDiagnostic}
                hasR2Bucket={hasR2Bucket}
                {...ctx}
            />
        );
    } catch (error) {
        console.error('Failed to load dashboard:', error);
        return c.text('Internal Server Error', 500);
    }
});

dashboardRouter.post('/api/rebuild-dirty-routes', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
        const res = await runAdminPipeline<{ siteId: string; limit: number }, { compiledCount: number; syncedCount: number }>(
            c,
            'SITE_ROUTES_RECOMPILE',
            { siteId: activeSiteId, limit: 50 },
            activeSiteId
        );
        return c.json({
            success: true,
            syncedCount: res.syncedCount,
            compiledCount: res.compiledCount,
            message: t(ctx.locale, 'dashboard.rebuild_success', { count: res.compiledCount })
        });
    } catch (error: any) {
        return c.json({ success: false, error: error?.message || 'Rebuild failed' }, 500);
    }
});

dashboardRouter.get('/api/storage-usage', async (c) => {
    const user = c.get('user');
    if (!user || user.global_role !== 'superadmin') {
        return c.json({ success: false, error: 'Forbidden' }, 403);
    }
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const summary = await getStorageUsageSummary(db);
    return c.json({ success: true, data: summary });
});

export { dashboardRouter };

