import type { Context } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { createHookContext, getSharedPluginEngine } from '../../engine/kernel';

export async function runAdminPipeline<TData = any, TResult = any>(
    c: Context<AppHonoEnv>,
    action: string,
    data: TData,
    siteId?: string
): Promise<TResult> {
    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    const txContext = createHookContext<TData, TResult>({ action, data, c, siteId });
    return pluginEngine.runPipeline(txContext);
}

export function resolveAdminErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 500 {
    const msg = String((err as any)?.message || err || '');
    if (/FORBIDDEN|UNAUTHORIZED|LICENSE_/i.test(msg)) return 403;
    if (/NOT_FOUND/i.test(msg)) return 404;
    if (/CONFLICT|occupied|exists|VERSION_CONFLICT/i.test(msg)) return 409;
    if (/INVALID|REQUIRED|EXCEEDED|EMPTY|CANNOT_|VALIDATION|CONTRACT_VIOLATION|JSON|SyntaxError|BAD_REQUEST|UNSUPPORTED_LOCALE|REDIRECT_LOOP/i.test(msg) || (err instanceof SyntaxError)) return 400;
    return 500;
}
