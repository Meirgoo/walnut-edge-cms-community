import type { ScheduledEvent, ExecutionContext } from '@cloudflare/workers-types';
import type { PluginEngine } from './kernel';
import type { TaskPlugin } from './services/task.plugin';
import { createD1Session } from './core/dal/d1-session';
import { createDefaultExecutionContext, type PlatformExecutionContext, type PlatformRuntimeEnv } from './core/platform';
import {
    probeScheduledCronState,
    recordSchedulerHeartbeatIfDue,
    syncCronNextWakeAt,
    recoverZombieRunningTasks
} from './core/dal/cron-probe.dal';

let taskPluginInstance: TaskPlugin | null = null;

export async function runScheduled(
    env: PlatformRuntimeEnv,
    getRuntimePluginEngine: () => Promise<PluginEngine>,
    ctx?: PlatformExecutionContext | ExecutionContext,
    event?: Partial<ScheduledEvent> & { cron?: string; scheduledTime?: number; noRetry?: () => void }
): Promise<void> {
    if (env) {
        (globalThis as any).__CF_ENV__ = env;
    }
    const rawDb = env?.DB;
    if (!rawDb) return;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const zombieCutoffIso = new Date(nowMs - 2 * 60_000).toISOString();

    // Read-only probe hits the nearest read replica via unconstrained session; upgrade to first-primary only when work exists.
    const probeDb = createD1Session(rawDb, 'first-unconstrained').sessionDb;
    const probe = await probeScheduledCronState(probeDb, nowIso, zombieCutoffIso);
    if (!probe.hasZombie && !probe.hasWork && !probe.heartbeatNeeded && !probe.needsWakeSync) return;

    const primaryDb = createD1Session(rawDb, 'first-primary').sessionDb;
    if (probe.hasZombie) {
        await recoverZombieRunningTasks(primaryDb, zombieCutoffIso);
    }
    if (probe.hasWork) {
        const pluginEngine = await getRuntimePluginEngine();
        if (!taskPluginInstance) {
            const { TaskPlugin } = await import('./services/task.plugin');
            taskPluginInstance = new TaskPlugin();
        }
        const runtimeCtx = ctx || createDefaultExecutionContext();
        const scheduledEvent = (event && 'type' in event
            ? event
            : { cron: event?.cron || '* * * * *', scheduledTime: event?.scheduledTime ?? nowMs, noRetry: event?.noRetry || (() => {}) }
        ) as ScheduledEvent;
        await taskPluginInstance.handleScheduled(
            scheduledEvent,
            {
                ...(env || {}),
                DB: primaryDb,
                BUCKET: env.BUCKET,
                BUCKET_BACKUP: env.BUCKET_BACKUP,
                AI: env.AI,
                CF_ZONE_ID: env.CF_ZONE_ID,
                CF_API_TOKEN: env.CF_API_TOKEN
            },
            runtimeCtx as ExecutionContext,
            pluginEngine,
            { hasTaskDue: probe.hasTaskDue, hasContentScheduleDue: probe.hasContentScheduleDue }
        );
    }
    if (probe.hasZombie || probe.hasWork || probe.needsWakeSync) {
        await syncCronNextWakeAt(primaryDb, { recompute: true });
    }
    if (probe.heartbeatNeeded || probe.hasZombie || probe.hasWork) {
        await recordSchedulerHeartbeatIfDue(primaryDb, Date.now(), Boolean(probe.hasZombie || probe.hasWork));
    }
}
