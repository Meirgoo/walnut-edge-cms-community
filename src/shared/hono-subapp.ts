import { Hono, type Env } from 'hono';

const subAppVarsMap = new WeakMap<Request, { vars: Record<string, any>; parentC: any }>();

export function createSubAppDispatcher<E extends Env>(
    mountPath: string | string[],
    loadSubApp: () => Promise<Hono<E>>,
    resolveRequestEnv?: (c: any) => any
) {
    const mountPaths = Array.isArray(mountPath) ? mountPath : [mountPath];
    let cachedWrapper: Hono<E> | null = null;
    return async (c: any) => {
        if (!cachedWrapper) {
            const subApp = await loadSubApp();
            const wrapper = new Hono<E>();
            wrapper.use('*', async (subC, next) => {
                const inherited = subAppVarsMap.get(subC.req.raw);
                if (inherited) {
                    for (const [k, v] of Object.entries(inherited.vars)) {
                        subC.set(k as any, v);
                    }
                }
                await next();
                const upgradedSession = subC.get('d1Session' as any);
                if (inherited?.parentC && upgradedSession) {
                    inherited.parentC.set('d1Session', upgradedSession);
                    inherited.parentC.set('db', upgradedSession.sessionDb);
                    inherited.parentC.set('sessionEnv', undefined);
                }
            });
            for (const mp of mountPaths) {
                wrapper.route(mp, subApp);
            }
            if (mountPaths.some((mp) => mp === '/admin' || mp.startsWith('/admin/'))) {
                wrapper.onError((err, subC) => {
                    console.error('[Admin SubApp Error]', err);
                    return subC.text(`Admin Error (500): ${err.message || 'Internal Server Error'}`, 500);
                });
            } else if (mountPaths.some((mp) => mp === '/api' || mp.startsWith('/api/'))) {
                wrapper.onError((err, subC) => {
                    console.error('[API SubApp Error]', err);
                    return subC.json({ success: false, error: 'Internal Server Error' }, 500);
                });
            }
            cachedWrapper = wrapper;
        }
        subAppVarsMap.set(c.req.raw, { vars: { ...(c.var || {}) }, parentC: c });
        let execCtx: any;
        try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
        const envObj = resolveRequestEnv ? resolveRequestEnv(c) : c.env;
        return cachedWrapper.fetch(c.req.raw, envObj, execCtx);
    };
}
