import { Hono } from 'hono';
import type { AppHonoEnv, ScheduledTask } from '../../engine';
import {
    querySiteUsers,
    queryAuditLogsWithUsers,
    findTasksBySite,
    getSchedulerHealth,
    findWebhooksBySite,
    getAdminLocale,
    t,
    isFeatureEnabled
} from '../../engine';
import { getAdminRouteContext, runAdminPipeline, renderStatusMessage, resolveAdminErrorStatus } from './common';
import { fetchWebhookLogs, resolveWebhookConfigsForAdmin } from './webhooks';
import { hasAdminRootSession } from './root';
import {
    AuditListPage,
    type D1SnapshotListItem,
    type UserRow,
    type AuditLogRow,
    type WebhookConfigItem,
    type WebhookLogItem
} from '../pages/AuditList';

const auditRouter = new Hono<AppHonoEnv>();

auditRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);

    if (ctx.user && ctx.user.site_role === 'visitor' && !ctx.isSuperAdmin && ctx.user.global_role !== 'superadmin') {
        return c.redirect('/admin');
    }

    const activeSite = ctx.sites.find(s => s.id === ctx.activeSiteId) || ctx.sites[0];
    const activeSiteId = activeSite?.id || ctx.siteId || '';

    let users: UserRow[] = [];
    let tasks: ScheduledTask[] = [];
    const [usersRes, tasksAlwaysRes, schedulerHealth] = await Promise.all([
        querySiteUsers(ctx.db, activeSiteId).catch(() => []),
        findTasksBySite(ctx.db, activeSiteId, ctx.isSuperAdmin).catch(() => []),
        getSchedulerHealth(ctx.db).catch(() => ({ status: 'unknown' as const, lastCompletedAt: null }))
    ]);
    users = usersRes as UserRow[];
    tasks = tasksAlwaysRes;

    // Skip commercial queries in community edition to avoid unnecessary D1/pipeline overhead.
    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    let logs: AuditLogRow[] = [];
    let webhookConfigs: WebhookConfigItem[] = [];
    let webhookLogs: WebhookLogItem[] = [];
    let backups: D1SnapshotListItem[] = [];
    let blocklist: any[] = [];
    let traffic: any = null;
    const isCfAccess = await hasAdminRootSession(c);

    const trafficEnabled = isFeatureEnabled('trafficAnalytics', c.env) && Boolean(ctx.canUseFeature?.('cms:traffic_analytics'));

    if (isCommercial) {
        const [dbWebhooks, logsRes, whLogsRes, listRes, blRes, trRes] = await Promise.all([
            findWebhooksBySite(ctx.db, activeSiteId).catch(() => []),
            queryAuditLogsWithUsers(ctx.db, activeSiteId, 100, ctx.isSuperAdmin).catch(() => []),
            fetchWebhookLogs(ctx.db, activeSiteId, 100).catch(() => []),
            runAdminPipeline<{ siteId?: string }, { snapshots: D1SnapshotListItem[] }>(
                c,
                'D1_SNAPSHOT_LIST',
                { siteId: activeSiteId }
            ).catch(() => null),
            runAdminPipeline<{ siteId?: string }, { blocklist: any[] }>(
                c,
                'BLOCKLIST_QUERY',
                { siteId: activeSiteId }
            ).catch(() => null),
            trafficEnabled
                ? runAdminPipeline<{ siteId?: string; limit?: number }, any>(
                    c,
                    'TRAFFIC_QUERY',
                    { siteId: activeSiteId, limit: 14 }
                ).catch(() => null)
                : Promise.resolve(null),
        ]);
        webhookConfigs = await resolveWebhookConfigsForAdmin(ctx.db, c.env, activeSiteId, activeSite?.settings, dbWebhooks);
        logs = logsRes;
        webhookLogs = whLogsRes;
        backups = listRes?.snapshots || [];
        blocklist = blRes?.blocklist || [];
        traffic = trRes || null;
    }

    const tabParam = c.req.query('tab');
    let activeTab: 'tab-logs' | 'tab-tasks' | 'tab-webhooks' | 'tab-backups' | 'tab-blocklist' | 'tab-traffic' | 'tab-workers' | 'tab-users' | undefined = undefined;
    if (tabParam === 'logs' || tabParam === 'tab-logs') activeTab = 'tab-logs';
    else if (tabParam === 'tasks' || tabParam === 'tab-tasks') activeTab = 'tab-tasks';
    else if (tabParam === 'webhooks' || tabParam === 'tab-webhooks') activeTab = 'tab-webhooks';
    else if (tabParam === 'backups' || tabParam === 'tab-backups') activeTab = 'tab-backups';
    else if (tabParam === 'blocklist' || tabParam === 'tab-blocklist') activeTab = 'tab-blocklist';
    else if (trafficEnabled && (tabParam === 'traffic' || tabParam === 'tab-traffic')) activeTab = 'tab-traffic';
    else if (isCommercial && (tabParam === 'workers' || tabParam === 'tab-workers')) activeTab = 'tab-workers';
    else if (tabParam === 'users' || tabParam === 'tab-users') activeTab = 'tab-users';

    return c.html(
        <AuditListPage
            activeTab={activeTab}
            users={users}
            logs={logs}
            tasks={tasks}
            webhookConfigs={webhookConfigs}
            webhookLogs={webhookLogs}
            backups={backups}
            blocklist={blocklist}
            traffic={traffic}
            schedulerHealth={schedulerHealth}
            isCfAccess={isCfAccess}
            {...ctx}
        />
    );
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
