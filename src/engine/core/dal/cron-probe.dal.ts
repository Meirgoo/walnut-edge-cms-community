import type { D1Database } from '@cloudflare/workers-types';
import { parseUtcDate } from '../locale-utils';

export const SCHEDULER_HEARTBEAT_KEY = 'cron_last_completed_at';
export const SCHEDULER_HEARTBEAT_MIN_INTERVAL_MS = 15 * 60_000;
export const SCHEDULER_STALE_AFTER_MS = 30 * 60_000;
export const CRON_NEXT_WAKE_KEY = 'cron_next_wake_at';
export const CRON_WAKE_IDLE_SENTINEL = '9999-12-31T23:59:59.000Z';

export type SchedulerHealthStatus = 'healthy' | 'stale' | 'unknown';

export interface SchedulerHealthSummary {
    status: SchedulerHealthStatus;
    lastCompletedAt: string | null;
}

export interface ScheduledCronProbeResult {
    hasZombie: boolean;
    hasTaskDue: boolean;
    hasContentScheduleDue: boolean;
    hasWork: boolean;
    heartbeatNeeded: boolean;
    needsWakeSync: boolean;
}

const NON_TEMPLATE_PAGE_SQL = `(metadata IS NULL OR json_valid(metadata) = 0 OR COALESCE(LOWER(TRIM(json_extract(metadata, '$.page_type'))), 'single') NOT IN ('template'))`;

function buildScheduledWorkProbeStatements(
    db: D1Database,
    nowIso: string,
    zombieCutoffIso: string
) {
    return [
        db.prepare(`SELECT 1 FROM scheduled_tasks WHERE status = 'running' AND REPLACE(COALESCE(last_run_at, created_at), ' ', 'T') <= ? LIMIT 1`).bind(zombieCutoffIso),
        db.prepare(`SELECT 1 FROM scheduled_tasks WHERE status IN ('pending', 'active', 'scheduled') AND (next_run_at IS NULL OR REPLACE(next_run_at, ' ', 'T') <= ?) LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM articles WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM pages WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM micros WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM articles WHERE status = 'published' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'api_only') AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = articles.site_id AND sr.entity_id = articles.id) LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM pages WHERE status = 'published' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'api_only') AND ${NON_TEMPLATE_PAGE_SQL} AND (slug IS NULL OR slug NOT LIKE '%:%') AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = pages.site_id AND sr.entity_id = pages.id) LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM articles WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL AND REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T') <= ? LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM pages WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL AND REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T') <= ? LIMIT 1`).bind(nowIso),
        db.prepare(`SELECT 1 FROM micros WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL AND REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T') <= ? LIMIT 1`).bind(nowIso)
    ];
}

function summarizeWorkProbeResults(rows: any[]): {
    hasZombie: boolean;
    hasTaskDue: boolean;
    hasContentScheduleDue: boolean;
    hasWork: boolean;
} {
    const hasResults = (res: any) => Boolean(res?.results && res.results.length > 0);
    const hasZombie = hasResults(rows[0]);
    const hasTaskDue = hasResults(rows[1]);
    const hasContentScheduleDue = rows.slice(2, 10).some(hasResults);
    return {
        hasZombie,
        hasTaskDue,
        hasContentScheduleDue,
        hasWork: hasTaskDue || hasContentScheduleDue
    };
}

// Single read-only batch probe for Worker scheduled(): avoids unconditional D1 writes and TaskPlugin loading on idle ticks.
export async function probeScheduledCronWork(
    db: D1Database,
    nowIso: string,
    zombieCutoffIso: string
): Promise<{ hasZombie: boolean; hasWork: boolean }> {
    try {
        const results = await db.batch(buildScheduledWorkProbeStatements(db, nowIso, zombieCutoffIso));
        const base = summarizeWorkProbeResults(results);
        return { hasZombie: base.hasZombie, hasWork: base.hasWork };
    } catch {
        return { hasZombie: false, hasWork: false };
    }
}

export async function probeScheduledCronState(
    db: D1Database,
    nowIso: string,
    zombieCutoffIso: string
): Promise<ScheduledCronProbeResult> {
    try {
        const runtimeRes = await db.prepare(
            `SELECT key, value FROM system_runtime WHERE key IN (?, ?)`
        ).bind(CRON_NEXT_WAKE_KEY, SCHEDULER_HEARTBEAT_KEY).all<{ key: string; value: string }>();

        let wakeVal = '';
        let hbVal = '';
        for (const row of runtimeRes.results || []) {
            if (row.key === CRON_NEXT_WAKE_KEY) wakeVal = String(row.value || '').trim();
            else if (row.key === SCHEDULER_HEARTBEAT_KEY) hbVal = String(row.value || '').trim();
        }

        const parsedNow = Date.parse(nowIso);
        const nowMs = Number.isNaN(parsedNow) ? Date.now() : parsedNow;
        const hbMs = hbVal ? Date.parse(hbVal) : NaN;
        const heartbeatNeeded = Number.isNaN(hbMs) || (nowMs - hbMs) >= SCHEDULER_HEARTBEAT_MIN_INTERVAL_MS;

        const wakeDate = wakeVal ? parseUtcDate(wakeVal) : null;
        const wakeMs = wakeDate ? wakeDate.getTime() : NaN;
        // 1-SQL idle fast path when next wake watermark lies strictly in the future and 15m calibration is not due.
        if (wakeVal && !Number.isNaN(wakeMs) && wakeMs > nowMs && !heartbeatNeeded) {
            return {
                hasZombie: false,
                hasTaskDue: false,
                hasContentScheduleDue: false,
                hasWork: false,
                heartbeatNeeded: false,
                needsWakeSync: false
            };
        }

        const results = await db.batch(buildScheduledWorkProbeStatements(db, nowIso, zombieCutoffIso));
        const base = summarizeWorkProbeResults(results);
        const needsWakeSync = !wakeVal || Number.isNaN(wakeMs) || base.hasWork || base.hasZombie || wakeMs <= nowMs;
        return { ...base, heartbeatNeeded, needsWakeSync };
    } catch {
        return {
            hasZombie: false,
            hasTaskDue: false,
            hasContentScheduleDue: false,
            hasWork: false,
            heartbeatNeeded: false,
            needsWakeSync: false
        };
    }
}

export async function syncCronNextWakeAt(
    db: D1Database,
    opts?: { minCandidateIso?: string | null; recompute?: boolean; nowMs?: number }
): Promise<string | null> {
    try {
        const nowMs = Number.isFinite(opts?.nowMs) ? (opts!.nowMs as number) : Date.now();
        const nowIso = new Date(nowMs).toISOString();

        if (!opts?.recompute && opts?.minCandidateIso) {
            const parsed = parseUtcDate(opts.minCandidateIso);
            if (!parsed) return null;
            const candidateIso = parsed.toISOString();
            await db.prepare(
                `INSERT INTO system_runtime (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET
                     value = CASE
                         WHEN system_runtime.value IS NULL OR system_runtime.value = '' OR excluded.value < system_runtime.value
                         THEN excluded.value
                         ELSE system_runtime.value
                     END,
                     updated_at = excluded.updated_at`
            ).bind(CRON_NEXT_WAKE_KEY, candidateIso, nowIso).run();
            return candidateIso;
        }

        const results = await db.batch([
            db.prepare(`SELECT MIN(COALESCE(NULLIF(REPLACE(next_run_at, ' ', 'T'), ''), '1970-01-01T00:00:00.000Z')) AS ts FROM scheduled_tasks WHERE status IN ('pending', 'active', 'scheduled')`),
            db.prepare(`SELECT MIN(COALESCE(NULLIF(REPLACE(COALESCE(last_run_at, created_at), ' ', 'T'), ''), '1970-01-01T00:00:00.000Z')) AS ts FROM scheduled_tasks WHERE status = 'running'`),
            db.prepare(`SELECT MIN(REPLACE(published_at, ' ', 'T')) AS ts FROM articles WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL`),
            db.prepare(`SELECT MIN(REPLACE(published_at, ' ', 'T')) AS ts FROM pages WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL`),
            db.prepare(`SELECT MIN(REPLACE(published_at, ' ', 'T')) AS ts FROM micros WHERE status = 'scheduled' AND deleted_at IS NULL AND NULLIF(published_at, '') IS NOT NULL`),
            db.prepare(`SELECT MIN(REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T')) AS ts FROM articles WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL`),
            db.prepare(`SELECT MIN(REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T')) AS ts FROM pages WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL`),
            db.prepare(`SELECT MIN(REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T')) AS ts FROM micros WHERE status = 'published' AND deleted_at IS NULL AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL`),
            db.prepare(`SELECT 1 AS flag FROM articles WHERE status = 'published' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'api_only') AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = articles.site_id AND sr.entity_id = articles.id) LIMIT 1`).bind(nowIso),
            db.prepare(`SELECT 1 AS flag FROM pages WHERE status = 'published' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'api_only') AND ${NON_TEMPLATE_PAGE_SQL} AND (slug IS NULL OR slug NOT LIKE '%:%') AND published_at IS NOT NULL AND REPLACE(published_at, ' ', 'T') <= ? AND NOT EXISTS (SELECT 1 FROM site_routes sr WHERE sr.site_id = pages.site_id AND sr.entity_id = pages.id) LIMIT 1`).bind(nowIso)
        ]);

        let minMs = Number.POSITIVE_INFINITY;
        const considerTs = (rawTs: unknown, offsetMs = 0) => {
            if (!rawTs || typeof rawTs !== 'string') return;
            const parsed = parseUtcDate(rawTs);
            if (!parsed) return;
            const candidate = parsed.getTime() + offsetMs;
            if (candidate < minMs) minMs = candidate;
        };

        considerTs((results[0]?.results?.[0] as any)?.ts, 0);
        considerTs((results[1]?.results?.[0] as any)?.ts, 2 * 60_000);
        for (let i = 2; i <= 7; i++) {
            considerTs((results[i]?.results?.[0] as any)?.ts, 0);
        }
        if ((results[8]?.results?.length || 0) > 0 || (results[9]?.results?.length || 0) > 0) {
            minMs = Math.min(minMs, nowMs);
        }

        const nextWakeIso = Number.isFinite(minMs) ? new Date(minMs).toISOString() : CRON_WAKE_IDLE_SENTINEL;
        await db.prepare(
            `INSERT INTO system_runtime (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(CRON_NEXT_WAKE_KEY, nextWakeIso, nowIso).run();
        return nextWakeIso;
    } catch {
        return null;
    }
}

export async function recordSchedulerHeartbeatIfDue(
    db: D1Database,
    nowMs: number = Date.now(),
    force = false
): Promise<boolean> {
    try {
        const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        const nowIso = new Date(safeNowMs).toISOString();
        const minPrevIso = new Date(safeNowMs - SCHEDULER_HEARTBEAT_MIN_INTERVAL_MS).toISOString();
        const stmt = force
            ? db.prepare(
                `INSERT INTO system_runtime (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
            ).bind(SCHEDULER_HEARTBEAT_KEY, nowIso, nowIso)
            : db.prepare(
                `INSERT INTO system_runtime (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                 WHERE system_runtime.value <= ?`
            ).bind(SCHEDULER_HEARTBEAT_KEY, nowIso, nowIso, minPrevIso);
        const res = await stmt.run();
        return Number(res?.meta?.changes || 0) > 0;
    } catch {
        return false;
    }
}

export async function getSchedulerHealth(
    db: D1Database,
    nowMs: number = Date.now()
): Promise<SchedulerHealthSummary> {
    try {
        const row = await db.prepare(`SELECT value FROM system_runtime WHERE key = ? LIMIT 1`)
            .bind(SCHEDULER_HEARTBEAT_KEY)
            .first<{ value: string }>();
        const rawVal = String(row?.value || '').trim();
        if (!rawVal) return { status: 'unknown', lastCompletedAt: null };
        const ts = Date.parse(rawVal);
        if (Number.isNaN(ts)) return { status: 'unknown', lastCompletedAt: null };
        const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        const isHealthy = (safeNowMs - ts) <= SCHEDULER_STALE_AFTER_MS;
        return {
            status: isHealthy ? 'healthy' : 'stale',
            lastCompletedAt: new Date(ts).toISOString()
        };
    } catch {
        return { status: 'unknown', lastCompletedAt: null };
    }
}

// Mark timed-out one-off (or repeatedly timing-out) tasks as failed; re-queue recurring tasks once with a 5m backoff so transient CPU spikes do not permanently kill custom intervals.
export async function recoverZombieRunningTasks(
    db: D1Database,
    zombieCutoffIso: string,
    reason = 'Execution timeout (suspected edge CPU limit)'
): Promise<number> {
    try {
        const retryAtIso = new Date(Date.now() + 5 * 60_000).toISOString();
        const isRecurringExpr = `COALESCE(schedule_type, '') = 'recurring' AND (COALESCE(cron_interval_minutes, 0) > 0 OR COALESCE(interval_preset, '') IN ('hourly', 'daily', 'weekly', 'monthly'))`;
        const [failRes, retryRes] = await db.batch([
            db.prepare(`
                UPDATE scheduled_tasks
                SET status = 'failed', last_result = ?
                WHERE status = 'running' AND REPLACE(COALESCE(last_run_at, created_at), ' ', 'T') <= ?
                  AND (NOT (${isRecurringExpr}) OR COALESCE(last_result, '') = ?)
            `).bind(reason, zombieCutoffIso, reason),
            db.prepare(`
                UPDATE scheduled_tasks
                SET status = 'pending', next_run_at = ?, last_result = ?
                WHERE status = 'running' AND REPLACE(COALESCE(last_run_at, created_at), ' ', 'T') <= ?
                  AND (${isRecurringExpr}) AND COALESCE(last_result, '') != ?
            `).bind(retryAtIso, reason, zombieCutoffIso, reason)
        ]);
        return (failRes.meta?.changes || 0) + (retryRes.meta?.changes || 0);
    } catch {
        return 0;
    }
}

export async function countFailedTasks(
    db: D1Database,
    siteId: string,
    includeGlobal = false
): Promise<number> {
    try {
        const whereScope = includeGlobal ? '(site_id = ? OR site_id IS NULL)' : 'site_id = ?';
        const row = await db.prepare(
            `SELECT COUNT(*) as total FROM scheduled_tasks WHERE ${whereScope} AND status = 'failed'`
        ).bind(siteId).first<{ total: number }>();
        return Number(row?.total || 0);
    } catch {
        return 0;
    }
}

// Batch user, role, and failed-task queries into a single D1 round-trip.
export async function findQuickActionStateBatch(
    db: D1Database,
    userId: string,
    siteId: string
): Promise<{ user: any | null; siteRole: string | null; failedTasksCount: number }> {
    try {
        const [uRes, mRes, fRes] = await db.batch([
            db.prepare(
                `SELECT u.id, u.username, u.email, u.global_role, u.token_version, u.preferences AS metadata
                 FROM users u
                 WHERE u.id = ?
                 LIMIT 1`
            ).bind(userId),
            db.prepare(`SELECT role FROM site_members WHERE site_id = ? AND user_id = ? LIMIT 1`).bind(siteId, userId),
            db.prepare(`SELECT COUNT(*) as site_total FROM scheduled_tasks WHERE site_id = ? AND status = 'failed'`).bind(siteId)
        ]);
        const user = (uRes.results?.[0] as any) || null;
        const siteRole = (mRes.results?.[0] as any)?.role || null;
        const fRow = (fRes.results?.[0] as any) || {};
        const failedTasksCount = Number(fRow.site_total || 0);
        return { user, siteRole, failedTasksCount };
    } catch {
        return { user: null, siteRole: null, failedTasksCount: 0 };
    }
}
