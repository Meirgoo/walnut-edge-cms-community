import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { ScheduledTask, TaskType } from '../../types';
import { invalidateSiteCache, markTranslationGroupPeersDirty, buildMarkHomeAndSitemapRoutesDirtyStatement } from './cache-index.dal';
import { findInboundRelationSourcePaths } from './relations.dal';
import { findSiteById } from './sites.dal';
import { buildPageTypeNotInSqlPredicate } from './content-common';
import { buildLocalizedRoutePath, parseUtcDate } from '../locale-utils';
import {
    SCHEDULER_HEARTBEAT_KEY,
    SCHEDULER_HEARTBEAT_MIN_INTERVAL_MS,
    SCHEDULER_STALE_AFTER_MS,
    CRON_NEXT_WAKE_KEY,
    CRON_WAKE_IDLE_SENTINEL,
    type SchedulerHealthStatus,
    type SchedulerHealthSummary,
    type ScheduledCronProbeResult,
    probeScheduledCronWork,
    probeScheduledCronState,
    syncCronNextWakeAt,
    recordSchedulerHeartbeatIfDue,
    getSchedulerHealth,
    recoverZombieRunningTasks,
    countFailedTasks,
    findQuickActionStateBatch
} from './cron-probe.dal';

export {
    SCHEDULER_HEARTBEAT_KEY,
    SCHEDULER_HEARTBEAT_MIN_INTERVAL_MS,
    SCHEDULER_STALE_AFTER_MS,
    CRON_NEXT_WAKE_KEY,
    CRON_WAKE_IDLE_SENTINEL,
    type SchedulerHealthStatus,
    type SchedulerHealthSummary,
    type ScheduledCronProbeResult,
    probeScheduledCronWork,
    probeScheduledCronState,
    syncCronNextWakeAt,
    recordSchedulerHeartbeatIfDue,
    getSchedulerHealth,
    recoverZombieRunningTasks,
    countFailedTasks,
    findQuickActionStateBatch
};

export async function findTasksBySite(
    db: D1Database,
    siteId: string,
    includeGlobal = false
): Promise<ScheduledTask[]> {
    const whereClause = includeGlobal ? '(site_id = ? OR site_id IS NULL)' : 'site_id = ?';
    const { results } = await db.prepare(`
        SELECT * FROM scheduled_tasks 
        WHERE ${whereClause}
        ORDER BY created_at DESC
    `).bind(siteId).all<ScheduledTask>();
    return results || [];
}

export interface DueTaskItem {
    id: string;
    site_id?: string;
    task_type: string;
    schedule_type?: string;
    interval_preset?: string;
    payload?: string;
    cron_interval_minutes: number;
    next_run_at?: string | null;
}

export async function findTaskById(
    db: D1Database,
    taskId: string,
    siteId?: string
): Promise<DueTaskItem | null> {
    const row = siteId
        ? await db.prepare(`
            SELECT id, site_id, task_type, schedule_type, interval_preset, payload, cron_interval_minutes, next_run_at
            FROM scheduled_tasks
            WHERE id = ? AND site_id = ?
        `).bind(taskId, siteId).first<DueTaskItem>()
        : await db.prepare(`
            SELECT id, site_id, task_type, schedule_type, interval_preset, payload, cron_interval_minutes, next_run_at
            FROM scheduled_tasks
            WHERE id = ?
        `).bind(taskId).first<DueTaskItem>();
    return row || null;
}

export async function findDueTasks(
    db: D1Database,
    nowIso: string,
    limit = 10
): Promise<DueTaskItem[]> {
    const { results } = await db.prepare(`
        SELECT id, site_id, task_type, schedule_type, interval_preset, payload, cron_interval_minutes, next_run_at 
        FROM scheduled_tasks 
        WHERE status IN ('pending', 'active', 'scheduled')
          AND (next_run_at IS NULL OR REPLACE(next_run_at, ' ', 'T') <= ?)
        ORDER BY next_run_at ASC
        LIMIT ?
    `).bind(nowIso, limit).all<DueTaskItem>();
    return results || [];
}

export function buildUpdateTaskRunningStatement(
    db: D1Database,
    taskId: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    // Compare last_run_at using ISO8601 consistently and allow any due queued status for optimistic locking.
    return db.prepare(`
        UPDATE scheduled_tasks 
        SET status = 'running', last_run_at = ? 
        WHERE id = ? AND status IN ('pending', 'active', 'scheduled')
    `).bind(nowIso, taskId);
}

export function buildResetFinishedTaskToPendingStatement(
    db: D1Database,
    taskId: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE scheduled_tasks 
        SET status = 'pending' 
        WHERE id = ? AND status IN ('completed', 'failed')
    `).bind(taskId);
}

function buildTaskStatusUpdateStatement(
    db: D1Database,
    status: 'completed' | 'failed',
    taskId: string,
    lastResult?: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    return db.prepare(`
        UPDATE scheduled_tasks 
        SET status = ?, last_run_at = ?, last_result = ?
        WHERE id = ? AND status = 'running'
    `).bind(status, nowIso, lastResult || null, taskId);
}

export function buildUpdateTaskCompletedStatement(
    db: D1Database,
    taskId: string,
    lastResult?: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    return buildTaskStatusUpdateStatement(db, 'completed', taskId, lastResult, nowIso);
}

export function buildMarkTaskFailedStatement(
    db: D1Database,
    taskId: string,
    lastResult?: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    return buildTaskStatusUpdateStatement(db, 'failed', taskId, lastResult, nowIso);
}

export function buildRescheduleTaskStatement(
    db: D1Database,
    taskId: string,
    nextRunAtIso: string,
    lastResult?: string,
    nowIso: string = new Date().toISOString(),
    payloadJson?: string
): D1PreparedStatement {
    if (payloadJson !== undefined) {
        return db.prepare(`
            UPDATE scheduled_tasks 
            SET status = 'pending', next_run_at = ?, last_run_at = ?, last_result = ?, payload = ?
            WHERE id = ? AND status = 'running'
        `).bind(nextRunAtIso, nowIso, lastResult || null, payloadJson, taskId);
    }
    return db.prepare(`
        UPDATE scheduled_tasks 
        SET status = 'pending', next_run_at = ?, last_run_at = ?, last_result = ?
        WHERE id = ? AND status = 'running'
    `).bind(nextRunAtIso, nowIso, lastResult || null, taskId);
}

export function buildTriggerTaskNowStatement(
    db: D1Database,
    taskId: string,
    siteId?: string,
    nowIso: string = new Date().toISOString()
): D1PreparedStatement {
    return siteId
        ? db.prepare(`
            UPDATE scheduled_tasks 
            SET next_run_at = ?, status = 'pending' 
            WHERE id = ? AND site_id = ? AND status != 'running'
        `).bind(nowIso, taskId, siteId)
        : db.prepare(`
            UPDATE scheduled_tasks 
            SET next_run_at = ?, status = 'pending' 
            WHERE id = ? AND status != 'running'
        `).bind(nowIso, taskId);
}

export function buildDeleteTaskStatement(
    db: D1Database,
    taskId: string,
    siteId?: string
): D1PreparedStatement {
    return siteId
        ? db.prepare(`DELETE FROM scheduled_tasks WHERE id = ? AND site_id = ?`).bind(taskId, siteId)
        : db.prepare(`DELETE FROM scheduled_tasks WHERE id = ?`).bind(taskId);
}

export interface SaveTaskDalParams {
    id: string;
    siteId?: string;
    taskType: TaskType | string;
    scheduleType?: 'once' | 'recurring';
    intervalPreset?: string;
    payloadJson: string;
    cronIntervalMinutes: number;
    nextRunAt: string;
}

export function buildInsertTaskStatement(
    db: D1Database,
    params: SaveTaskDalParams
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO scheduled_tasks (id, site_id, task_type, schedule_type, interval_preset, payload, cron_interval_minutes, next_run_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).bind(
        params.id,
        params.siteId || null,
        params.taskType,
        params.scheduleType || 'recurring',
        params.intervalPreset || 'custom',
        params.payloadJson,
        params.cronIntervalMinutes,
        params.nextRunAt
    );
}

export function buildUpdateTaskStatement(
    db: D1Database,
    params: SaveTaskDalParams,
    scopeSiteId?: string
): D1PreparedStatement {
    const sql = `
        UPDATE scheduled_tasks 
        SET site_id = ?, task_type = ?, schedule_type = ?, interval_preset = ?, payload = ?, cron_interval_minutes = ?, next_run_at = ?, status = 'pending'
        WHERE id = ?${scopeSiteId ? ' AND site_id = ?' : ''}
    `;
    const args: any[] = [
        params.siteId || null,
        params.taskType,
        params.scheduleType || 'recurring',
        params.intervalPreset || 'custom',
        params.payloadJson,
        params.cronIntervalMinutes,
        params.nextRunAt,
        params.id
    ];
    if (scopeSiteId) args.push(scopeSiteId);
    return db.prepare(sql).bind(...args);
}

export function buildPublishNodesByIdStatements(
    db: D1Database,
    entityId: string,
    siteId?: string
): D1PreparedStatement[] {
    const s = siteId ? ' AND site_id = ?' : '';
    const b: any[] = siteId ? [entityId, siteId] : [entityId];
    return (['articles', 'pages', 'micros'] as const).map((tbl) =>
        db.prepare(`UPDATE ${tbl} SET status = 'published', published_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?${s} AND deleted_at IS NULL`).bind(...b)
    );
}

export async function executePublishDueArticles(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString()
): Promise<number> {
    const results = await db.batch(
        (['articles', 'pages', 'micros'] as const).map((tbl) =>
            db.prepare(`
                UPDATE ${tbl}
                SET status = 'published',
                    published_at = COALESCE(NULLIF(published_at, ''), ?),
                    updated_at = ?
                WHERE site_id = ? AND status = 'scheduled' AND deleted_at IS NULL
                  AND NULLIF(published_at, '') IS NOT NULL
                  AND REPLACE(published_at, ' ', 'T') <= ?
            `).bind(nowIso, nowIso, siteId, nowIso)
        )
    );
    return results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0);
}

export async function hasUnindexedDuePublishedNodes(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString()
): Promise<boolean> {
    const [artGap, pageGap] = await Promise.all([
        db.prepare(`
            SELECT id FROM articles
            WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL
              AND (visibility IS NULL OR visibility != 'api_only')
              AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ?
              AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = articles.site_id AND sr.entity_id = articles.id)
            LIMIT 1
        `).bind(siteId, nowIso).first<{ id: string }>(),
        db.prepare(`
            SELECT id FROM pages
            WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL
              AND (visibility IS NULL OR visibility != 'api_only')
              AND ${buildPageTypeNotInSqlPredicate('', ['template'])}
              AND (slug IS NULL OR slug NOT LIKE '%:%')
              AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ?
              AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = pages.site_id AND sr.entity_id = pages.id)
            LIMIT 1
        `).bind(siteId, nowIso).first<{ id: string }>()
    ]);
    return Boolean(artGap || pageGap);
}

export function buildUnpublishNodesByIdStatements(
    db: D1Database,
    entityId: string,
    siteId?: string
): D1PreparedStatement[] {
    const s = siteId ? ' AND site_id = ?' : '';
    const b: any[] = siteId ? [entityId, siteId] : [entityId];
    return [
        ...(['articles', 'pages', 'micros'] as const).map((tbl) =>
            db.prepare(`UPDATE ${tbl} SET status = 'draft', updated_at = CURRENT_TIMESTAMP WHERE id = ?${s}`).bind(...b)
        ),
        db.prepare(`DELETE FROM site_routes WHERE entity_id = ?${s}`).bind(...b)
    ];
}

export async function executeUnpublishDueContent(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString(),
    explicitEnv?: Record<string, any>
): Promise<number> {
    const batchRes = await db.batch(
        (['articles', 'pages', 'micros'] as const).map((tbl) =>
            db.prepare(`
                SELECT id, slug, locale, ${tbl === 'micros' ? 'NULL as translation_group_id' : 'translation_group_id'} FROM ${tbl}
                WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL
                  AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL
                  AND REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T') <= ?
            `).bind(siteId, nowIso)
        )
    );
    const rows = batchRes.flatMap((res) => (res?.results || []) as Array<{ id: string; slug: string; locale?: string; translation_group_id?: string | null }>);
    if (rows.length === 0) return 0;

    const site = await findSiteById(db, siteId).catch(() => null);
    const defaultLocale = site?.default_locale || 'zh-CN';
    const stmts = [
        ...rows.flatMap(r => buildUnpublishNodesByIdStatements(db, r.id, siteId)),
        buildMarkHomeAndSitemapRoutesDirtyStatement(db, siteId, nowIso)
    ];
    for (let i = 0; i < stmts.length; i += 45) {
        await db.batch(stmts.slice(i, i + 45));
    }
    const affectedSet = new Set<string>(
        rows.map(r => buildLocalizedRoutePath(r.slug === '/' ? '/' : `/${String(r.slug || '').replace(/^\/+/, '')}`, r.locale || defaultLocale, defaultLocale))
    );
    const dirtySet = new Set<string>();
    for (const r of rows) {
        const peerPaths = await markTranslationGroupPeersDirty(db, siteId, r.id, r.translation_group_id);
        peerPaths.forEach(p => affectedSet.add(p));
        const inPaths = await findInboundRelationSourcePaths(db, siteId, r.id, r.slug ? [r.slug] : [], defaultLocale);
        inPaths.forEach(p => {
            dirtySet.add(p);
            affectedSet.add(p);
        });
    }
    await invalidateSiteCache(db, {
        siteId,
        invalidateSiteMemory: false,
        invalidateQuery: true,
        dependencies: ['article:*', 'page:*', 'micro:*'],
        dirtyPaths: Array.from(dirtySet),
        purgePaths: Array.from(affectedSet),
        includeSystemFeeds: true,
        siteOverride: site,
        env: explicitEnv
    });
    return rows.length;
}

export async function findExpiredDeletedMediaAssets(
    db: D1Database,
    cutoffIso: string,
    siteId?: string
): Promise<Array<{ id: string; site_id: string; r2_key: string | null }>> {
    const sql = siteId
        ? `SELECT id, site_id, r2_key FROM media_assets WHERE site_id = ? AND deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ?`
        : `SELECT id, site_id, r2_key FROM media_assets WHERE deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ?`;
    const res = siteId
        ? await db.prepare(sql).bind(siteId, cutoffIso).all<{ id: string; site_id: string; r2_key: string | null }>()
        : await db.prepare(sql).bind(cutoffIso).all<{ id: string; site_id: string; r2_key: string | null }>();
    return res.results || [];
}

export function buildCleanupSoftDeletedEntitiesStatements(
    db: D1Database,
    cutoffIso: string,
    siteId?: string
): D1PreparedStatement[] {
    const s = siteId ? 'site_id = ? AND ' : '';
    const b: any[] = siteId ? [siteId, cutoffIso] : [cutoffIso];
    const expiredIdsSql = (['articles', 'micros', 'pages'] as const)
        .map((tbl) => `SELECT id FROM ${tbl} WHERE ${s}deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ?`)
        .join(' UNION ALL ');
    const expiredBinds = [...b, ...b, ...b];
    const extraWhere = siteId ? 'site_id = ? AND ' : '';
    const extraLead = siteId ? [siteId] : [];
    return [
        db.prepare(`DELETE FROM content_relations WHERE ${extraWhere}(source_id IN (${expiredIdsSql}) OR target_id IN (${expiredIdsSql}))`)
            .bind(...extraLead, ...expiredBinds, ...expiredBinds),
        db.prepare(`DELETE FROM site_routes WHERE ${extraWhere}entity_id IN (${expiredIdsSql})`)
            .bind(...extraLead, ...expiredBinds),
        db.prepare(`DELETE FROM entity_versions WHERE ${s}entity_type IN ('article', 'micro', 'page', 'dataset', 'theme') AND deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ?`).bind(...b),
        ...(['articles', 'micros', 'pages', 'datasets', 'media_assets'] as const).map((tbl) =>
            db.prepare(`DELETE FROM ${tbl} WHERE ${s}deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ?`).bind(...b)
        ),
        db.prepare(`DELETE FROM dataset_collections WHERE ${s}deleted_at IS NOT NULL AND REPLACE(deleted_at, ' ', 'T') <= ? AND id NOT IN (SELECT collection_id FROM datasets WHERE ${s}collection_id IS NOT NULL AND collection_id != '')`).bind(...b, ...extraLead)
    ];
}

// Lightweight probe to skip loading heavy task modules when no work is due.
export async function hasDueOrScheduledWork(
    db: D1Database,
    nowIso: string
): Promise<boolean> {
    try {
        const res = await probeScheduledCronWork(db, nowIso, nowIso);
        return res.hasWork;
    } catch {
        return false;
    }
}
