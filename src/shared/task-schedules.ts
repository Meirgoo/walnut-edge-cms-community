export interface RecommendedTaskSchedule {
    scheduleType: 'once' | 'recurring';
    intervalPreset: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';
    cronIntervalMinutes: number;
}

const LEGACY_CACHE_TASK_ALIASES = new Set(['cache_warmup', 'update_sitemap']);

export function normalizeTaskType(taskType?: string | null): string {
    const raw = String(taskType || '').trim();
    if (!raw) return 'recompile_dirty_routes';
    return LEGACY_CACHE_TASK_ALIASES.has(raw) ? 'recompile_dirty_routes' : raw;
}

export const RECOMMENDED_TASK_SCHEDULES: Record<string, RecommendedTaskSchedule> = {
    publish_node: { scheduleType: 'once', intervalPreset: 'custom', cronIntervalMinutes: 15 },
    scheduled_unpublish: { scheduleType: 'once', intervalPreset: 'custom', cronIntervalMinutes: 15 },
    recompile_dirty_routes: { scheduleType: 'recurring', intervalPreset: 'custom', cronIntervalMinutes: 15 },
    purge_deleted: { scheduleType: 'recurring', intervalPreset: 'daily', cronIntervalMinutes: 1440 },
    calibrate_storage_usage: { scheduleType: 'recurring', intervalPreset: 'daily', cronIntervalMinutes: 1440 },
    traffic_metrics_sync: { scheduleType: 'recurring', intervalPreset: 'hourly', cronIntervalMinutes: 60 },
    r2_scheduled_backup: { scheduleType: 'recurring', intervalPreset: 'daily', cronIntervalMinutes: 1440 },
    webhook_retry_sweep: { scheduleType: 'recurring', intervalPreset: 'custom', cronIntervalMinutes: 15 },
    archive_analytics: { scheduleType: 'recurring', intervalPreset: 'weekly', cronIntervalMinutes: 10080 },
    external_worker_call: { scheduleType: 'recurring', intervalPreset: 'hourly', cronIntervalMinutes: 60 }
};

export function resolveRecommendedTaskSchedule(taskType?: string | null): RecommendedTaskSchedule {
    const normalized = normalizeTaskType(taskType);
    return RECOMMENDED_TASK_SCHEDULES[normalized]
        || { scheduleType: 'recurring', intervalPreset: 'hourly', cronIntervalMinutes: 60 };
}

export function resolveDefaultIntervalForTaskType(taskType?: string | null): number {
    return resolveRecommendedTaskSchedule(taskType).cronIntervalMinutes;
}
