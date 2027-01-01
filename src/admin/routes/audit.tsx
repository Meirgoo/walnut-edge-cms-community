import { Hono } from 'hono';
import type { AppHonoEnv, ScheduledTask } from '../../engine/types';
import { querySiteUsers } from '../../engine/core/dal/auth.dal';
import { queryAuditLogsWithUsers } from '../../engine/core/dal/audit.dal';
import { findTasksBySite } from '../../engine/core/dal/tasks.dal';
import { getSchedulerHealth } from '../../engine/core/dal/cron-probe.dal';
import { findWebhooksBySite } from '../../engine/core/dal/sites.dal';
import { getAdminLocale, t } from '../../engine/core/i18n';
import { isFeatureEnabled } from '../../engine/kernel';
import { getAdminRouteContext } from './context';
import { runAdminPipeline, resolveAdminErrorStatus } from './pipeline';
import { renderStatusMessage } from './common-ui';
import { fetchWebhookLogs, resolveWebhookConfigsForAdmin } from './webhooks';
import { hasAdminRootSession } from './root';
import {
    AuditListPage,
    renderAuditTabPanelHtml,
    type AuditTabId,
    type D1SnapshotListItem,
    type UserRow,
    type AuditLogRow,
    type WebhookConfigItem,
    type WebhookLogItem
} from '../pages/AuditList';

const auditRouter = new Hono<AppHonoEnv>();

function resolveRequestedAuditTab(
    rawTab: string | undefined,
    isCommercial: boolean,
    trafficEnabled: boolean
): AuditTabId {
    if (rawTab === 'logs' || rawTab === 'tab-logs') return isCommercial ? 'tab-logs' : 'tab-tasks';
    if (rawTab === 'tasks' || rawTab === 'tab-tasks') return 'tab-tasks';
    if (rawTab === 'webhooks' || rawTab === 'tab-webhooks') return isCommercial ? 'tab-webhooks' : 'tab-tasks';
    if (rawTab === 'backups' || rawTab === 'tab-backups') return isCommercial ? 'tab-backups' : 'tab-tasks';
    if (rawTab === 'blocklist' || rawTab === 'tab-blocklist') return isCommercial ? 'tab-blocklist' : 'tab-tasks';
    if (trafficEnabled && (rawTab === 'traffic' || rawTab === 'tab-traffic')) return 'tab-traffic';
    if (isCommercial && (rawTab === 'workers' || rawTab === 'tab-workers')) return 'tab-workers';
    if (rawTab === 'users' || rawTab === 'tab-users') return 'tab-users';
    return isCommercial ? 'tab-logs' : 'tab-tasks';
}

async function loadSingleAuditTabData(
    c: any,
    ctx: any,
    activeSite: any,
    activeSiteId: string,
    tabId: AuditTabId,
    isCommercial: boolean,
    trafficEnabled: boolean
) {
    let users: UserRow[] = [];
    let tasks: ScheduledTask[] = [];
    let schedulerHealth: { status: 'healthy' | 'stale' | 'unknown'; lastCompletedAt: string | null } = { status: 'unknown', lastCompletedAt: null };
    let logs: AuditLogRow[] = [];
    let webhookConfigs: WebhookConfigItem[] = [];
    let webhookLogs: WebhookLogItem[] = [];
    let backups: D1SnapshotListItem[] = [];
    let blocklist: any[] = [];
    let traffic: any = null;
    let isCfAccess = false;

    if (tabId === 'tab-users') {
        users = await querySiteUsers(ctx.db, activeSiteId).catch(() => []) as UserRow[];
    } else if (tabId === 'tab-tasks') {
        [tasks, schedulerHealth] = await Promise.all([
            findTasksBySite(ctx.db, activeSiteId, ctx.isSuperAdmin).catch(() => []),
            getSchedulerHealth(ctx.db).catch(() => ({ status: 'unknown' as const, lastCompletedAt: null }))
        ]);
    } else if (isCommercial && tabId === 'tab-logs') {
        logs = await queryAuditLogsWithUsers(ctx.db, activeSiteId, 100, ctx.isSuperAdmin).catch(() => []);
    } else if (isCommercial && tabId === 'tab-webhooks') {
        const [dbWebhooks, whLogsRes] = await Promise.all([
            findWebhooksBySite(ctx.db, activeSiteId).catch(() => []),
            fetchWebhookLogs(ctx.db, activeSiteId, 100).catch(() => [])
        ]);
        webhookConfigs = await resolveWebhookConfigsForAdmin(ctx.db, c.env, activeSiteId, activeSite?.settings, dbWebhooks);
        webhookLogs = whLogsRes;
    } else if (isCommercial && tabId === 'tab-backups') {
        const [listRes, cfOk] = await Promise.all([
            runAdminPipeline<{ siteId?: string }, { snapshots: D1SnapshotListItem[] }>(
                c,
                'D1_SNAPSHOT_LIST',
                { siteId: activeSiteId }
            ).catch(() => null),
            hasAdminRootSession(c)
        ]);
        backups = listRes?.snapshots || [];
        isCfAccess = cfOk;
    } else if (isCommercial && tabId === 'tab-blocklist') {
        const blRes = await runAdminPipeline<{ siteId?: string }, { blocklist: any[] }>(
            c,
            'BLOCKLIST_QUERY',
            { siteId: activeSiteId }
        ).catch(() => null);
        blocklist = blRes?.blocklist || [];
    } else if (isCommercial && trafficEnabled && tabId === 'tab-traffic') {
        traffic = await runAdminPipeline<{ siteId?: string; limit?: number }, any>(
            c,
            'TRAFFIC_QUERY',
            { siteId: activeSiteId, limit: 14 }
        ).catch(() => null);
    }

    return { users, tasks, schedulerHealth, logs, webhookConfigs, webhookLogs, backups, blocklist, traffic, isCfAccess };
}

auditRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);

    if (ctx.user && ctx.user.site_role === 'visitor' && !ctx.isSuperAdmin && ctx.user.global_role !== 'superadmin') {
        return c.redirect('/admin');
    }

    const activeSite = ctx.sites.find(s => s.id === ctx.activeSiteId) || ctx.sites[0];
    const activeSiteId = activeSite?.id || ctx.siteId || '';
    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    const trafficEnabled = isFeatureEnabled('trafficAnalytics', c.env) && Boolean(ctx.canUseFeature?.('cms:traffic_analytics'));
    const activeTab = resolveRequestedAuditTab(c.req.query('tab'), isCommercial, trafficEnabled);
    const data = await loadSingleAuditTabData(c, ctx, activeSite, activeSiteId, activeTab, isCommercial, trafficEnabled);

    return c.html(
        <AuditListPage
            activeTab={activeTab}
            {...data}
            {...ctx}
        />
    );
});

auditRouter.get('/tab/:tabId', async (c) => {
    const ctx = await getAdminRouteContext(c);
    if (ctx.user && ctx.user.site_role === 'visitor' && !ctx.isSuperAdmin && ctx.user.global_role !== 'superadmin') {
        return c.text('Forbidden', 403);
    }
    const activeSite = ctx.sites.find(s => s.id === ctx.activeSiteId) || ctx.sites[0];
    const activeSiteId = activeSite?.id || ctx.siteId || '';
    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    const trafficEnabled = isFeatureEnabled('trafficAnalytics', c.env) && Boolean(ctx.canUseFeature?.('cms:traffic_analytics'));
    const tabId = resolveRequestedAuditTab(c.req.param('tabId'), isCommercial, trafficEnabled);
    const data = await loadSingleAuditTabData(c, ctx, activeSite, activeSiteId, tabId, isCommercial, trafficEnabled);
    const html = await renderAuditTabPanelHtml(tabId, {
        activeTab: tabId,
        ...data,
        ...ctx
    });
    return c.html(html);
});

auditRouter.post('/api/blocklist/add', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const body = await c.req.parseBody();
    const ip = String(body.ip || '').trim();
    const reason = String(body.reason || 'Manual Block').trim();
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
    if (!ip) {
        return renderStatusMessage(c, 'IP is required', 'error', 400);
    }
    try {
        await runAdminPipeline(c, 'BLOCKLIST_ADD', { ip, reason, siteId: activeSiteId });
        c.header('HX-Refresh', 'true');
        return renderStatusMessage(c, 'IP added to blocklist', 'success');
    } catch (err: any) {
        return renderStatusMessage(c, err?.message || 'Failed to add IP', 'error', resolveAdminErrorStatus(err));
    }
});

auditRouter.post('/api/blocklist/remove/:id', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const id = c.req.param('id');
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
    try {
        await runAdminPipeline(c, 'BLOCKLIST_REMOVE', { id, siteId: activeSiteId });
        c.header('HX-Refresh', 'true');
        return renderStatusMessage(c, 'IP removed from blocklist', 'success');
    } catch (err: any) {
        return renderStatusMessage(c, err?.message || 'Failed to remove IP', 'error', resolveAdminErrorStatus(err));
    }
});

auditRouter.post('/api/traffic/sync', async (c) => {
    const ctx = await getAdminRouteContext(c);
    if (!isFeatureEnabled('trafficAnalytics', c.env) || !ctx.canUseFeature?.('cms:traffic_analytics')) return c.notFound();
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
    const wantsJson = (c.req.header('accept') || '').includes('application/json') && c.req.header('hx-request') !== 'true';
    try {
        const body = wantsJson ? await c.req.json().catch(() => ({})) as Record<string, any> : {};
        const data = await runAdminPipeline(c, 'TRAFFIC_SYNC', {
            siteId: activeSiteId,
            zoneId: body.cfZoneId || body.zoneId || body.cf_zone_id,
            cfApiToken: body.cfApiToken || body.cf_api_token
        });
        if (wantsJson) return c.json({ success: true, data });
        c.header('HX-Refresh', 'true');
        return renderStatusMessage(c, 'Traffic metrics synchronized', 'success');
    } catch (err: any) {
        if (wantsJson) return c.json({ success: false, error: err?.message || 'Traffic sync failed' }, resolveAdminErrorStatus(err) as any);
        return renderStatusMessage(c, err?.message || 'Traffic sync failed', 'error', resolveAdminErrorStatus(err));
    }
});

auditRouter.get('/api/workers', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const res = await runAdminPipeline(c, 'WORKER_BRIDGE_LIST', { siteId }, siteId);
        return c.json(res);
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Error' }, e?.message?.startsWith('LICENSE_') ? 403 : 400);
    }
});

auditRouter.post('/api/workers/save', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json();
        const res = await runAdminPipeline(c, 'WORKER_BRIDGE_SAVE', { ...body, siteId }, siteId);
        return c.json(res);
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Error' }, e?.message?.startsWith('LICENSE_') ? 403 : 400);
    }
});

auditRouter.post('/api/workers/degrade', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json();
        const res = await runAdminPipeline(c, 'WORKER_BRIDGE_DEGRADE_SET', { ...body, siteId }, siteId);
        return c.json(res);
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Error' }, e?.message?.startsWith('LICENSE_') ? 403 : 400);
    }
});

auditRouter.delete('/api/workers/:id', async (c) => {
    const siteId = c.get('siteId') || '';
    const id = c.req.param('id');
    try {
        const res = await runAdminPipeline(c, 'WORKER_BRIDGE_DELETE', { id, siteId }, siteId);
        return c.json(res);
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Error' }, e?.message?.startsWith('LICENSE_') ? 403 : 400);
    }
});

export { auditRouter };
