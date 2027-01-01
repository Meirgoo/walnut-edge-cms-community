import type { ScheduledEvent, ExecutionContext, D1Database } from '@cloudflare/workers-types';
import type {
    EngineStorageBindings,
    WalnutPlugin,
    IPluginEngine,
    TaskType
} from '../types';
import { createHookContext, nanoId } from '../kernel';
import { DAL } from '../dal';
import { assertSiteAdmin, resolveActiveSiteId, assertPresent } from './auth-guard.helper';
import { buildLocalizedRoutePath } from '../core/locale-utils';
import { resolveMediaVariantR2Key } from '../core/url';
import { loadInstanceCommercialMeta } from '../core/dal/site-fast.dal';
import { resolveMasterSiteId, findActiveSites } from '../core/dal/sites.dal';
import { calibrateStorageUsage } from '../core/dal/storage.dal';
import {
    findDueTasks,
    findTaskById,
    buildUpdateTaskRunningStatement,
    buildResetFinishedTaskToPendingStatement,
    buildUpdateTaskCompletedStatement,
    buildMarkTaskFailedStatement,
    buildRescheduleTaskStatement,
    buildInsertTaskStatement,
    buildUpdateTaskStatement,
    buildTriggerTaskNowStatement,
    buildDeleteTaskStatement,
    buildPublishNodesByIdStatements,
    hasUnindexedDuePublishedNodes,
    buildUnpublishNodesByIdStatements,
    findExpiredDeletedMediaAssets,
    buildCleanupSoftDeletedEntitiesStatements
} from '../core/dal/tasks.dal';
import {
    registerTaskHandler,
    hasRegisteredTaskHandler,
    getRegisteredTaskHandler,
    type TaskHandlerContext,
    type TaskHandlerResult,
    type TaskHandlerFn
} from './task-registry';
import { syncCronNextWakeAt } from '../core/dal/cron-probe.dal';
import {
    RECOMMENDED_TASK_SCHEDULES,
    normalizeTaskType,
    resolveDefaultIntervalForTaskType
} from '../../shared/task-schedules';

export {
    RECOMMENDED_TASK_SCHEDULES,
    normalizeTaskType,
    resolveDefaultIntervalForTaskType,
    registerTaskHandler,
    type TaskHandlerContext,
    type TaskHandlerResult,
    type TaskHandlerFn
};

const BACKOFF_ELIGIBLE_TASKS = new Set(['recompile_dirty_routes', 'cache_warmup', 'update_sitemap']);

function computeTaskBackoffSchedule(
    taskType: string,
    baseMinutes: number,
    payloadObj: Record<string, any>,
    didWork: boolean,
    isManualRun: boolean,
    nowIso: string
): { intervalMinutes: number; nextPayloadJson?: string; backoffResetOrAdjusted: boolean } {
    const cleanBase = Math.max(1, baseMinutes || 60);
    if (isManualRun || !BACKOFF_ELIGIBLE_TASKS.has(taskType)) {
        if (payloadObj._backoff !== undefined) {
            const cleaned = { ...payloadObj };
            delete cleaned._backoff;
            return { intervalMinutes: cleanBase, nextPayloadJson: JSON.stringify(cleaned), backoffResetOrAdjusted: true };
        }
        return { intervalMinutes: cleanBase, backoffResetOrAdjusted: false };
    }

    const existingBackoff = payloadObj._backoff && typeof payloadObj._backoff === 'object' ? payloadObj._backoff : null;
    const effectiveBase = Math.max(1, Number(existingBackoff?.baseMinutes || cleanBase));

    if (didWork) {
        if (payloadObj._backoff !== undefined) {
            const cleaned = { ...payloadObj };
            delete cleaned._backoff;
            return { intervalMinutes: effectiveBase, nextPayloadJson: JSON.stringify(cleaned), backoffResetOrAdjusted: true };
        }
        return { intervalMinutes: effectiveBase, backoffResetOrAdjusted: false };
    }

    const prevStreak = Math.max(0, Number(existingBackoff?.idleStreak || 0));
    const nextStreak = prevStreak + 1;
    const ladder = effectiveBase <= 60
        ? [
            Math.min(60, Math.max(effectiveBase * 2, 10)),
            Math.min(60, Math.max(effectiveBase * 6, 30)),
            60,
            240
        ]
        : [
            Math.min(1440, effectiveBase * 2),
            Math.min(1440, effectiveBase * 4)
        ];
    const currentMinutes = ladder[Math.min(nextStreak - 1, ladder.length - 1)] || effectiveBase;
    const nextPayload = {
        ...payloadObj,
        _backoff: {
            baseMinutes: effectiveBase,
            currentMinutes,
            idleStreak: nextStreak,
            lastIdleAt: nowIso
        }
    };
    return { intervalMinutes: currentMinutes, nextPayloadJson: JSON.stringify(nextPayload), backoffResetOrAdjusted: true };
}

export function resolveIntervalMinutes(preset?: string | null, customMinutes = 5): number {
    switch (preset) {
        case 'hourly': return 60;
        case 'daily': return 1440;
        case 'weekly': return 10080;
        case 'monthly': return 43200;
        default: return customMinutes;
    }
}

export class TaskPlugin {
    public async executeTaskItem(
        task: any,
        bindings: EngineStorageBindings & Record<string, any>,
        ctx?: ExecutionContext,
        pluginEngine?: IPluginEngine,
        opts?: { isManualRun?: boolean }
    ): Promise<{ status: 'success' | 'failed'; details: string; didWork?: boolean }> {
        const db = bindings.DB || (bindings as any).db;
        if (!db) return { status: 'failed', details: 'Database binding unavailable', didWork: false };
        const isManualRun = Boolean(opts?.isManualRun);

        const dal = new DAL({
            DB: db,
            BUCKET: bindings.BUCKET,
            BUCKET_BACKUP: bindings.BUCKET_BACKUP
        });

        const buildSystemHookContext = <TData = any, TResult = any>(
            action: string,
            siteId: string,
            data: TData,
            licenseKey?: string | null
        ) => {
            return createHookContext<TData, TResult>({
                action,
                data,
                env: {
                    ...(bindings as any),
                    DB: db,
                    BUCKET: bindings.BUCKET as any,
                    BUCKET_BACKUP: bindings.BUCKET_BACKUP as any,
                    LICENSE_KEY: licenseKey || (bindings as any).LICENSE_KEY || undefined
                } as any,
                executionCtx: ctx,
                dal,
                siteId,
                // Site-scoped tasks must not elevate to global superadmin privileges.
                user: task.site_id
                    ? {
                        id: 'system:cron',
                        username: 'system:cron',
                        email: 'cron@system.local',
                        global_role: 'user',
                        site_role: 'admin',
                        auth_provider: 'api_token',
                        token_site_id: siteId
                    }
                    : {
                        id: 'system:cron',
                        username: 'system:cron',
                        email: 'cron@system.local',
                        global_role: 'superadmin',
                        site_role: 'admin',
                        auth_provider: 'session'
                    }
            });
        };

        const startTime = Date.now();
        let taskStatus: 'success' | 'failed' = 'success';
        let executionDetails = '';
        const targetSiteId = task.site_id || await resolveMasterSiteId(db);
        let payloadObj: Record<string, any> = {};

        const claimNowIso = new Date().toISOString();
        const claimRes = await buildUpdateTaskRunningStatement(db, task.id, claimNowIso).run();
        if ((claimRes.meta?.changes || 0) !== 1) {
            return { status: 'failed', details: `Skipped concurrent or non-pending task [${task.id}]` };
        }

        let isMalformedPayload = false;
        let didWork = true;
        try {
            if (task.payload) {
                try {
                    payloadObj = typeof task.payload === 'string' ? JSON.parse(task.payload) : task.payload;
                    if (!payloadObj || typeof payloadObj !== 'object') {
                        payloadObj = {};
                    }
                } catch (parseErr: any) {
                    isMalformedPayload = true;
                    throw new Error(`Invalid task payload JSON: ${parseErr?.message || 'parse error'}`);
                }
            }

            const siteRow = await dal.findSiteById(targetSiteId);

            switch (task.task_type) {
                case 'publish_node': {
                    const targetEntityId = payloadObj.entity_id || payloadObj.id;
                    if (targetEntityId) {
                        const [{ findInboundRelationSourcePaths }, { invalidateSiteCache }, { recompileDirtySiteRoutes }, { rebuildSiteSitemapRoute }] = await Promise.all([
                            import('../core/dal/relations.dal'),
                            import('../core/dal/cache-purge.dal'),
                            import('../core/dal/cache-index.dal'),
                            import('../core/dal/sitemap.dal')
                        ]);
                        await db.batch(buildPublishNodesByIdStatements(db, targetEntityId, targetSiteId));
                        const inboundPaths = await findInboundRelationSourcePaths(
                            db,
                            targetSiteId,
                            targetEntityId,
                            payloadObj.slug ? [String(payloadObj.slug)] : [],
                            siteRow?.default_locale || 'zh-CN'
                        );
                        await invalidateSiteCache(db, {
                            siteId: targetSiteId,
                            invalidateQuery: true,
                            dependencies: ['article:*', 'page:*', 'micro:*', 'dataset:*'],
                            dirtyPaths: inboundPaths,
                            includeSystemFeeds: true,
                            siteOverride: siteRow,
                            env: bindings
                        });
                        await recompileDirtySiteRoutes(db, targetSiteId, 8, bindings);
                        if (siteRow) {
                            await rebuildSiteSitemapRoute(db, siteRow, siteRow.primary_domain);
                        }
                        executionDetails = `Scheduled publishing and precompilation succeeded for content [${payloadObj.title || targetEntityId}]`;
                    } else {
                        const nowStr = new Date().toISOString();
                        const { executePublishDueArticles } = await import('../core/dal/tasks-schedule-exec.dal');
                        const changes = await executePublishDueArticles(db, targetSiteId, nowStr);
                        const hasUnindexed = changes > 0 || await hasUnindexedDuePublishedNodes(db, targetSiteId, nowStr);
                        if (hasUnindexed) {
                            const [{ invalidateSiteCache }, { recompileDirtySiteRoutes }, { rebuildSiteSitemapRoute }] = await Promise.all([
                                import('../core/dal/cache-purge.dal'),
                                import('../core/dal/cache-index.dal'),
                                import('../core/dal/sitemap.dal')
                            ]);
                            await invalidateSiteCache(db, {
                                siteId: targetSiteId,
                                invalidateQuery: true,
                                dependencies: ['article:*', 'page:*', 'micro:*', 'dataset:*'],
                                includeSystemFeeds: true,
                                siteOverride: siteRow,
                                env: bindings
                            });
                            await recompileDirtySiteRoutes(db, targetSiteId, 8, bindings);
                            if (siteRow) {
                                await rebuildSiteSitemapRoute(db, siteRow, siteRow.primary_domain);
                            }
                        }
                        didWork = hasUnindexed;
                        executionDetails = `Scheduled publishing batch check completed (changes: ${changes})`;
                    }
                    break;
                }
                case 'scheduled_unpublish': {
                    const targetEntityId = payloadObj.entity_id || payloadObj.id;
                    if (targetEntityId) {
                        const [{ findInboundRelationSourcePaths }, { invalidateSiteCache }, { rebuildSiteSitemapRoute }] = await Promise.all([
                            import('../core/dal/relations.dal'),
                            import('../core/dal/cache-purge.dal'),
                            import('../core/dal/sitemap.dal')
                        ]);
                        await db.batch(buildUnpublishNodesByIdStatements(db, targetEntityId, targetSiteId));
                        const nodeSlug = payloadObj.slug ? String(payloadObj.slug) : '';
                        const localNodePath = nodeSlug
                            ? buildLocalizedRoutePath(nodeSlug, payloadObj.locale || siteRow?.default_locale || 'zh-CN', siteRow?.default_locale || 'zh-CN')
                            : '';
                        const inboundPaths = await findInboundRelationSourcePaths(
                            db,
                            targetSiteId,
                            targetEntityId,
                            nodeSlug ? [nodeSlug] : [],
                            siteRow?.default_locale || 'zh-CN'
                        );
                        await invalidateSiteCache(db, {
                            siteId: targetSiteId,
                            invalidateQuery: true,
                            dependencies: ['article:*', 'page:*', 'micro:*'],
                            dirtyPaths: [...(localNodePath ? [localNodePath] : []), ...inboundPaths],
                            includeSystemFeeds: true,
                            siteOverride: siteRow,
                            env: bindings
                        });
                        if (siteRow) {
                            await rebuildSiteSitemapRoute(db, siteRow, siteRow.primary_domain);
                        }
                        executionDetails = `Scheduled unpublish succeeded for content [${payloadObj.title || targetEntityId}]`;
                    } else {
                        const { executeUnpublishDueContent } = await import('../core/dal/tasks-schedule-exec.dal');
                        const changes = await executeUnpublishDueContent(db, targetSiteId, new Date().toISOString(), bindings);
                        if (changes > 0 && siteRow) {
                            const { rebuildSiteSitemapRoute } = await import('../core/dal/sitemap.dal');
                            await rebuildSiteSitemapRoute(db, siteRow, siteRow.primary_domain);
                        }
                        didWork = changes > 0;
                        executionDetails = `Scheduled unpublish batch check completed (unpublished: ${changes})`;
                    }
                    break;
                }
                case 'cache_warmup':
                case 'update_sitemap':
                case 'recompile_dirty_routes': {
                    const { recompileDirtySiteRoutes } = await import('../core/dal/cache-index.dal');
                    // Cap each Cron tick to 8 routes to flatten post-purge CPU spikes and drain across ticks.
                    const res = await recompileDirtySiteRoutes(db, targetSiteId, 8, bindings, { skipIfClean: true });
                    didWork = !res.skippedClean;
                    executionDetails = res.skippedClean
                        ? 'Route, cache & sitemap refresh skipped: 0 dirty routes'
                        : `Route, cache & sitemap refresh completed: synced ${res.syncedCount} routes, recompiled ${res.compiledCount} dirty pages, updated /sitemap.xml`;
                    break;
                }
                case 'purge_deleted': {
                    const rawRetention = Number(payloadObj.retention_days ?? 30);
                    const retentionDays = Math.max(1, Number.isFinite(rawRetention) ? Math.floor(rawRetention) : 30);
                    const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
                    const scopedSite = task.site_id || targetSiteId;
                    const expiredMedia = await findExpiredDeletedMediaAssets(db, cutoffIso, scopedSite);
                    const cleanupRes = await db.batch(buildCleanupSoftDeletedEntitiesStatements(db, cutoffIso, scopedSite));
                    const deletedDbRows = cleanupRes.reduce((sum, r) => sum + Number(r?.meta?.changes || 0), 0);
                    if (expiredMedia.length > 0 && bindings.BUCKET) {
                        const keysToDelete = new Set<string>();
                        for (const asset of expiredMedia) {
                            if (!asset.r2_key) continue;
                            keysToDelete.add(asset.r2_key);
                            const smVariant = resolveMediaVariantR2Key(asset.r2_key, 'sm');
                            const mdVariant = resolveMediaVariantR2Key(asset.r2_key, 'md');
                            if (smVariant?.variantKey) keysToDelete.add(smVariant.variantKey);
                            if (mdVariant?.variantKey) keysToDelete.add(mdVariant.variantKey);
                        }
                        const keyList = Array.from(keysToDelete);
                        for (let i = 0; i < keyList.length; i += 100) {
                            await bindings.BUCKET!.delete(keyList.slice(i, i + 100)).catch(() => {});
                        }
                    }
                    didWork = expiredMedia.length > 0 || deletedDbRows > 0;
                    executionDetails = didWork
                        ? `Purged items exceeding ${retentionDays}-day retention in trash (media: ${expiredMedia.length}, rows: ${deletedDbRows})`
                        : `Trash cleanup skipped: 0 expired items older than ${retentionDays} days`;
                    break;
                }
                case 'calibrate_storage_usage': {
                    const summary = await calibrateStorageUsage(db, bindings.BUCKET, bindings.BUCKET_BACKUP);
                    executionDetails = `Storage calibrated: D1=${summary.d1SizeBytes}B, R2Primary=${summary.r2PrimaryBytes}B, R2Backup=${summary.r2BackupBytes}B`;
                    break;
                }
                default: {
                    if (!hasRegisteredTaskHandler(task.task_type)) {
                        if (pluginEngine?.ensureTaskHandlerLoaded) {
                            await pluginEngine.ensureTaskHandlerLoaded(task.task_type);
                        } else if (pluginEngine?.ensurePluginsLoaded) {
                            await pluginEngine.ensurePluginsLoaded();
                        }
                    }
                    const registeredHandler = getRegisteredTaskHandler(task.task_type);
                    if (registeredHandler) {
                        const handlerOut = await registeredHandler({
                            db,
                            dal,
                            task,
                            payloadObj,
                            targetSiteId,
                            siteRow,
                            bindings,
                            executionCtx: ctx as ExecutionContext,
                            pluginEngine,
                            buildSystemHookContext
                        });
                        if (typeof handlerOut === 'string') {
                            executionDetails = handlerOut;
                        } else {
                            executionDetails = handlerOut.details;
                            if (handlerOut.didWork !== undefined) {
                                didWork = handlerOut.didWork;
                            }
                        }
                    } else {
                        didWork = false;
                        executionDetails = `Skipped unregistered task type: ${task.task_type}`;
                    }
                    break;
                }
            }

            const finishIso = new Date().toISOString();
            const isOnce = task.schedule_type === 'once' || ((task.cron_interval_minutes || 0) <= 0 && (!task.interval_preset || task.interval_preset === 'custom'));
            if (isOnce) {
                await buildUpdateTaskCompletedStatement(db, task.id, executionDetails, finishIso).run();
            } else {
                const hadFailStreak = payloadObj._failStreak !== undefined;
                const cleanPayloadObj = hadFailStreak ? (() => {
                    const copy = { ...payloadObj };
                    delete copy._failStreak;
                    return copy;
                })() : payloadObj;
                const baseIntervalMins = resolveIntervalMinutes(task.interval_preset, task.cron_interval_minutes || resolveDefaultIntervalForTaskType(task.task_type));
                const backoffPlan = computeTaskBackoffSchedule(
                    task.task_type,
                    baseIntervalMins,
                    cleanPayloadObj,
                    didWork,
                    isManualRun,
                    finishIso
                );
                const nextPayloadJson = backoffPlan.nextPayloadJson ?? (hadFailStreak ? JSON.stringify(cleanPayloadObj) : undefined);
                const stepMs = Math.max(1, backoffPlan.intervalMinutes) * 60 * 1000;
                const nowMs = Date.now();
                const nowMinuteFloorMs = Math.floor(nowMs / 60_000) * 60_000;
                let nextMs = task.next_run_at ? new Date(task.next_run_at).getTime() : NaN;
                if (backoffPlan.backoffResetOrAdjusted || !Number.isFinite(nextMs)) {
                    nextMs = nowMinuteFloorMs + stepMs;
                } else if (nextMs <= nowMs) {
                    const steps = Math.floor((nowMs - nextMs) / stepMs) + 1;
                    nextMs += steps * stepMs;
                }
                // Snap next_run_at down to :00s so Cloudflare Cron (:05s trigger) never slips +1 minute per cycle.
                nextMs = Math.floor(nextMs / 60_000) * 60_000;
                await buildRescheduleTaskStatement(
                    db,
                    task.id,
                    new Date(nextMs).toISOString(),
                    executionDetails,
                    finishIso,
                    nextPayloadJson
                ).run();
            }
        } catch (err: any) {
            taskStatus = 'failed';
            executionDetails = `Task execution error: ${err.message || 'Unknown error'}`;
            console.error(`[TaskPlugin] Task [${task.id}] failed:`, err);
            const failIso = new Date().toISOString();
            const isOnceTask = task.schedule_type === 'once' || ((task.cron_interval_minutes || 0) <= 0 && (!task.interval_preset || task.interval_preset === 'custom'));
            if (isMalformedPayload || isOnceTask) {
                // Permanently mark malformed-payload and one-shot tasks as failed so they do not loop indefinitely.
                await buildMarkTaskFailedStatement(db, task.id, executionDetails, failIso).run();
            } else {
                const intervalMins = resolveIntervalMinutes(task.interval_preset, task.cron_interval_minutes || resolveDefaultIntervalForTaskType(task.task_type));
                const baseRetryMins = intervalMins > 0 ? intervalMins : 15;
                const prevFailStreak = Math.max(0, Number(payloadObj._failStreak || 0));
                const nextFailStreak = prevFailStreak + 1;
                const backoffRetryMins = Math.min(1440, baseRetryMins * (2 ** Math.min(nextFailStreak - 1, 4)));
                const nextRetryFloorMs = Math.floor(Date.now() / 60_000) * 60_000 + backoffRetryMins * 60_000;
                const nextFailPayload = JSON.stringify({ ...payloadObj, _failStreak: nextFailStreak });
                await buildRescheduleTaskStatement(
                    db,
                    task.id,
                    new Date(nextRetryFloorMs).toISOString(),
                    executionDetails,
                    failIso,
                    nextFailPayload
                ).run();
            }
        }

        if (pluginEngine && (isManualRun || taskStatus === 'failed' || didWork)) {
            const engineAny = pluginEngine as any;
            const hasAlreadyLoadedOrHooked = Boolean(engineAny.hasPluginsRegistered?.() || engineAny.hasHooksFor?.('TASK_EXECUTED'));
            let shouldEmitTaskExecuted = isManualRun || hasAlreadyLoadedOrHooked;
            if (!shouldEmitTaskExecuted) {
                const isCommunity = typeof (globalThis as any).__BUILD_EDITION__ === 'string' && (globalThis as any).__BUILD_EDITION__ === 'community';
                if (!isCommunity) {
                    const instMeta = await loadInstanceCommercialMeta(db).catch(() => null);
                    shouldEmitTaskExecuted = Boolean(instMeta?.licenseKey || bindings.WALNUT_LICENSE_KEY || bindings.LICENSE_KEY);
                }
            }
            if (shouldEmitTaskExecuted) {
                try {
                    const txCtx = buildSystemHookContext(
                        'TASK_EXECUTED',
                        targetSiteId,
                        {
                            taskId: task.id,
                            taskType: task.task_type,
                            durationMs: Date.now() - startTime,
                            emit_activity: payloadObj.emit_activity ?? true,
                            message: executionDetails,
                            status: taskStatus
                        }
                    );
                    txCtx.meta.auditAction = `CRON_${task.task_type.toUpperCase()}`;
                    await pluginEngine.runPipeline(txCtx);
                } catch (logErr) {
                    console.error('[TaskPlugin] Failed to emit TASK_EXECUTED pipeline:', logErr);
                }
            }
        }

        return { status: taskStatus, details: executionDetails, didWork };
    }

    public async handleScheduled(
        _event: ScheduledEvent,
        bindings: EngineStorageBindings & Record<string, any>,
        ctx: ExecutionContext,
        pluginEngine?: IPluginEngine,
        probeHint?: { hasTaskDue?: boolean; hasContentScheduleDue?: boolean }
    ): Promise<void> {
        const db = bindings.DB || (bindings as any).db;
        if (!db) return;

        try {
            const nowIso = new Date().toISOString();
            const shouldCheckTasks = !probeHint || probeHint.hasTaskDue !== false;
            const shouldCheckContent = !probeHint || probeHint.hasContentScheduleDue !== false;
            const dueTasks = shouldCheckTasks ? await findDueTasks(db, nowIso, 10) : [];
            const cronStart = Date.now();

            for (const task of dueTasks) {
                if (Date.now() - cronStart > 2000) {
                    console.warn('[TaskPlugin] Cron execution budget (2000ms) reached, deferring remaining tasks to next tick.');
                    break;
                }
                try {
                    await this.executeTaskItem(task, bindings, ctx, pluginEngine, { isManualRun: false });
                } catch (taskErr) {
                    console.error(`[TaskPlugin] Isolated task [${task.id}] exception:`, taskErr);
                }
            }

            // Directly advance due scheduled publish/unpublish nodes only when content schedules/unindexed rows exist.
            if (shouldCheckContent && Date.now() - cronStart <= 2000) {
                const { executePublishDueArticles, executeUnpublishDueContent } = await import('../core/dal/tasks-schedule-exec.dal');
                const activeSites = await findActiveSites(db);
                for (const site of activeSites) {
                    if (Date.now() - cronStart > 2200) break;
                    try {
                        const [pubChanges, unpubChanges] = await Promise.all([
                            executePublishDueArticles(db, site.id, nowIso),
                            executeUnpublishDueContent(db, site.id, nowIso, bindings)
                        ]);
                        if (pubChanges > 0 || unpubChanges > 0 || await hasUnindexedDuePublishedNodes(db, site.id, nowIso)) {
                            const [{ invalidateSiteCache }, { recompileDirtySiteRoutes }, { rebuildSiteSitemapRoute }] = await Promise.all([
                                import('../core/dal/cache-purge.dal'),
                                import('../core/dal/cache-index.dal'),
                                import('../core/dal/sitemap.dal')
                            ]);
                            await invalidateSiteCache(db, {
                                siteId: site.id,
                                invalidateQuery: true,
                                dependencies: ['article:*', 'page:*', 'micro:*', 'dataset:*'],
                                includeSystemFeeds: true,
                                purgeEverything: true,
                                env: bindings,
                                siteOverride: site
                            });
                            await recompileDirtySiteRoutes(db, site.id, 8, bindings);
                            await rebuildSiteSitemapRoute(db, site, site.primary_domain);
                        }
                    } catch (siteCronErr) {
                        console.error(`[TaskPlugin] Auto publish/unpublish sweep failed for site [${site.id}]:`, siteCronErr);
                    }
                }
            }
        } catch (e) {
            console.error('[TaskPlugin] Task scheduler exception:', e);
        }
    }
}

export interface SaveTaskParams {
    id?: string;
    siteId?: string;
    taskType?: TaskType;
    scheduleType?: 'once' | 'recurring';
    intervalPreset?: string;
    cronIntervalMinutes?: number;
    nextRunAt?: string;
    emit_activity?: boolean;
    emitActivity?: boolean;
    payload?: Record<string, any> | string;
}

export const taskPlugin: WalnutPlugin = {
    name: 'task:core',
    tier: 'community',
    setup(engine: IPluginEngine): void {
        engine.registerService<SaveTaskParams, { taskId: string; success: boolean }>(
            'TASK_CREATE',
            async (ctx) => {
                    const params = ctx.data;
                    const taskId = params.id || nanoId('task');
                    const existingForSite = params.id ? await findTaskById(ctx.dal.db, taskId) : null;
                    const isEdit = !!existingForSite;
                    const requestedSiteId = params.siteId === null
                        ? ctx.siteId
                        : (params.siteId || (existingForSite ? existingForSite.site_id : undefined) || ctx.siteId);
                    const siteId = await resolveActiveSiteId(ctx.dal, requestedSiteId || undefined);
                    await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                    if (existingForSite) {
                        assertPresent(existingForSite.site_id === siteId ? existingForSite : null);
                    }

                    const taskType = normalizeTaskType(params.taskType || 'recompile_dirty_routes') as TaskType;
                    const rec = RECOMMENDED_TASK_SCHEDULES[taskType];
                    const scheduleType = params.scheduleType || 'recurring';
                    const intervalPreset = params.intervalPreset || (scheduleType === 'once' ? 'custom' : (rec?.intervalPreset || 'custom'));
                    const rawCandidate = Number(params.cronIntervalMinutes);
                    const rawMins = (Number.isFinite(rawCandidate) && rawCandidate > 0)
                        ? Math.trunc(rawCandidate)
                        : resolveDefaultIntervalForTaskType(taskType);
                    const cronIntervalMinutes = scheduleType === 'once'
                        ? 0
                        : resolveIntervalMinutes(intervalPreset, rawMins);
                    const nextRun = params.nextRunAt || new Date(Math.floor(Date.now() / 60_000) * 60_000 + Math.max(1, cronIntervalMinutes) * 60 * 1000).toISOString();

                    const payloadObj: Record<string, any> = {
                        ...(typeof params.payload === 'object' ? params.payload : {}),
                        emit_activity: params.emit_activity ?? params.emitActivity ?? true
                    };
                    delete payloadObj._backoff;
                    delete payloadObj._failStreak;
                    const payloadStr = typeof params.payload === 'string' ? params.payload : JSON.stringify(payloadObj);

                    const taskPayload = {
                        id: taskId,
                        siteId,
                        taskType,
                        scheduleType,
                        intervalPreset,
                        payloadJson: payloadStr,
                        cronIntervalMinutes,
                        nextRunAt: nextRun
                    };
                    const stmt = isEdit
                        ? buildUpdateTaskStatement(ctx.dal.db, taskPayload, siteId)
                        : buildInsertTaskStatement(ctx.dal.db, taskPayload);
                    await ctx.dal.batch([stmt]);
                    await syncCronNextWakeAt(ctx.dal.db, isEdit ? { recompute: true } : { minCandidateIso: nextRun });

                    return { taskId, success: true };
                }
        );

        engine.registerService<{ id: string; siteId?: string }, { success: boolean }>('TASK_EXECUTE', async (ctx) => {
            const scopeSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, scopeSiteId, ctx.user);
            assertPresent(await findTaskById(ctx.dal.db, ctx.data.id, scopeSiteId));
            await ctx.dal.batch([buildTriggerTaskNowStatement(ctx.dal.db, ctx.data.id, scopeSiteId)]);
            await syncCronNextWakeAt(ctx.dal.db, { minCandidateIso: new Date().toISOString() });
            return { success: true };
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean; details: string }>('TASK_RUN_NOW', async (ctx) => {
            const scopeSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, scopeSiteId, ctx.user);
            const task = await findTaskById(ctx.dal.db, ctx.data.id, scopeSiteId);
            if (!task) {
                throw new Error(`Task not found or forbidden: ${ctx.data.id}`);
            }
            await buildResetFinishedTaskToPendingStatement(ctx.dal.db, ctx.data.id).run();
            const pluginInstance = new TaskPlugin();
            const res = await pluginInstance.executeTaskItem(
                task,
                ctx.env as unknown as EngineStorageBindings & Record<string, any>,
                ctx.executionCtx,
                engine,
                { isManualRun: true }
            );
            await syncCronNextWakeAt(ctx.dal.db, { recompute: true });
            return { success: res.status === 'success', details: res.details };
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean }>('TASK_DELETE', async (ctx) => {
            const scopeSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, scopeSiteId, ctx.user);
            assertPresent(await findTaskById(ctx.dal.db, ctx.data.id, scopeSiteId));
            await ctx.dal.batch([buildDeleteTaskStatement(ctx.dal.db, ctx.data.id, scopeSiteId)]);
            await syncCronNextWakeAt(ctx.dal.db, { recompute: true });
            return { success: true };
        });

        engine.registerService<Record<string, any>, { success: boolean }>('TASK_EXECUTED', async (ctx) => {
            return { success: ctx.data?.status !== 'failed' };
        });
    }
};
