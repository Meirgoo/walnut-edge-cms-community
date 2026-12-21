import { Hono, type Context } from 'hono';
import type { AppHonoEnv, ScheduledTask, TaskType } from '../../engine';
import { findTasksBySite, getSchedulerHealth, getAdminLocale, getAdminI18nSlice, getUserTimezone, parseDateTimeLocalInZoneToUtcIso } from '../../engine';
import { getAdminRouteContext, runAdminPipeline, renderStatusMessage, resolveAdminErrorStatus, asciiSafeJson } from './common';
import { TasksListPage } from '../pages/TasksList';

const tasksRouter = new Hono<AppHonoEnv>();

const handleTaskByIdAction = (action: string) => async (c: Context<AppHonoEnv>) => {
    const id = c.req.param('id') || '';
    try {
        await runAdminPipeline<{ id: string }, { success: boolean }>(c, action, { id });
        return c.body(null, 200);
    } catch (err: any) {
        const msg = String(err?.message || 'Error');
        if (c.req.header('HX-Request')) {
            c.header('HX-Trigger', asciiSafeJson({ showToast: { message: msg, type: 'error' } }));
        }
        return renderStatusMessage(c, msg, 'error', resolveAdminErrorStatus(err));
    }
};

tasksRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';

    const [tasks, schedulerHealth] = await Promise.all([
        findTasksBySite(ctx.db, activeSiteId).catch(() => [] as ScheduledTask[]),
        getSchedulerHealth(ctx.db).catch(() => ({ status: 'unknown' as const, lastCompletedAt: null }))
    ]);

    return c.html(
        <TasksListPage
            tasks={tasks}
            schedulerHealth={schedulerHealth}
            {...ctx}
        />
    );
});

tasksRouter.post('/api/save', async (c) => {
    const formData = await c.req.parseBody();
    const locale = getAdminLocale(c);

    const id = (formData.id as string) || undefined;
    const sessionSiteId = String(c.get('siteId') || '').trim();
    const submittedSiteId = String(formData.site_id || '').trim();
    if (submittedSiteId && sessionSiteId && submittedSiteId !== sessionSiteId && !c.get('isSuperAdmin')) {
        return renderStatusMessage(c, 'FORBIDDEN_CROSS_SITE_ACCESS', 'error', 403);
    }
    const siteId = (c.get('isSuperAdmin') && submittedSiteId) ? submittedSiteId : (submittedSiteId || undefined);
    const taskType = (formData.task_type as TaskType) || 'publish_node';
    const scheduleType = ((formData.schedule_type as string) === 'once' ? 'once' : 'recurring') as 'once' | 'recurring';
    const intervalPreset = (formData.interval_preset as string) || 'custom';
    const cronIntervalMinutes = parseInt((formData.cron_interval_minutes as string) || '5', 10);
    const rawRunAt = ((formData.next_run_at as string) || '').trim();
    const userTz = getUserTimezone(c.get('user'), c.get('site'));
    const nextRunAt = rawRunAt ? (parseDateTimeLocalInZoneToUtcIso(rawRunAt, userTz) || new Date(rawRunAt).toISOString()) : undefined;
    const effectiveSiteId = siteId || c.get('siteId') || undefined;

    const payload: Record<string, any> = {};
    const targetEntityId = ((formData.target_id as string) || '').trim();
    if (targetEntityId) payload.entity_id = targetEntityId;
    if (formData.retention_days !== undefined && formData.retention_days !== '') {
        const days = parseInt(formData.retention_days as string, 10);
        if (!Number.isNaN(days) && days > 0) payload.retention_days = days;
    }
    if (formData.retention_count !== undefined && formData.retention_count !== '') {
        const count = parseInt(formData.retention_count as string, 10);
        if (!Number.isNaN(count) && count > 0) payload.retention_count = count;
    }

    try {
        await runAdminPipeline(
            c,
            'TASK_CREATE',
            {
                id,
                siteId,
                taskType,
                scheduleType,
                intervalPreset,
                cronIntervalMinutes,
                nextRunAt,
                payload,
                emit_activity: true
            },
            effectiveSiteId
        );

        const i18n = getAdminI18nSlice(locale, 'tasks');
        c.header('HX-Refresh', 'true');
        return renderStatusMessage(c, i18n.tasks.save_success, 'success');
    } catch (err: any) {
        return renderStatusMessage(c, `${err.message || 'Error'}`, 'error', resolveAdminErrorStatus(err));
    }
});

tasksRouter.post('/api/trigger/:id', handleTaskByIdAction('TASK_EXECUTE'));

tasksRouter.post('/:id/run', async (c) => {
    const id = c.req.param('id') || '';
    const locale = getAdminLocale(c);
    try {
        const result = await runAdminPipeline<{ id: string }, { success: boolean; details: string }>(
            c,
            'TASK_RUN_NOW',
            { id }
        );
        const i18n = getAdminI18nSlice(locale, 'tasks');
        c.header('HX-Refresh', 'true');
        if (c.req.header('Accept')?.includes('application/json')) {
            return c.json(result);
        }
        return renderStatusMessage(c, `${i18n.tasks.run_now_success}: ${result.details}`, result.success ? 'success' : 'error');
    } catch (err: any) {
        return renderStatusMessage(c, `${err.message || 'Error'}`, 'error', resolveAdminErrorStatus(err));
    }
});

tasksRouter.delete('/api/delete/:id', handleTaskByIdAction('TASK_DELETE'));

export { tasksRouter };

