import type { ExecutionContext, D1Database } from '@cloudflare/workers-types';
import type { DAL } from '../dal';
import type { EngineStorageBindings, IPluginEngine } from '../types';

export interface TaskHandlerContext {
    db: D1Database;
    dal: DAL;
    task: any;
    payloadObj: Record<string, any>;
    targetSiteId: string;
    siteRow: any;
    bindings: EngineStorageBindings & Record<string, any>;
    executionCtx: ExecutionContext;
    pluginEngine?: IPluginEngine;
    buildSystemHookContext: <TData = any, TResult = any>(
        action: string,
        siteId: string,
        data: TData,
        licenseKey?: string | null
    ) => any;
}

export type TaskHandlerResult = string | { details: string; didWork?: boolean };
export type TaskHandlerFn = (ctx: TaskHandlerContext) => Promise<TaskHandlerResult>;

const taskHandlerRegistry = new Map<string, TaskHandlerFn>();

export function registerTaskHandler(taskType: string, handler: TaskHandlerFn): void {
    if (taskType && typeof handler === 'function') {
        taskHandlerRegistry.set(taskType, handler);
    }
}

export function hasRegisteredTaskHandler(taskType: string): boolean {
    return taskHandlerRegistry.has(taskType);
}

export function getRegisteredTaskHandler(taskType: string): TaskHandlerFn | undefined {
    return taskHandlerRegistry.get(taskType);
}
