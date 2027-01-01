import type { ExecutionContext } from '@cloudflare/workers-types';
import { DAL } from './dal';
import { getRequestDb, createD1Session, isD1SessionDatabase } from './core/dal/d1-session';
import { DEFAULT_DEV_HOST } from './core/url';
import { extractClientIp } from './core/utils-core';
import type {
    ActionType,
    BeforeHookHandler,
    ServiceHandler,
    AfterHookHandler,
    HookContext,
    CreateHookContextOptions,
    IPluginEngine,
    WalnutPlugin,
    LazyPluginDescriptor,
    WalnutEnvBindings,
    QuickActionItem
} from './types';

import { ENGINE_CORE_VERSION } from './version';
import { normalizeContentSlug, type SlugEntityKind } from '../shared/route-path-utils';
export { WALNUT_VERSION, WALNUT_SCHEMA_VERSION, ENGINE_CORE_VERSION } from './version';
export const nanoId = (prefix = '', len = 12) => `${prefix ? prefix + '_' : ''}${crypto.randomUUID().replace(/-/g, '').slice(0, len)}`;

export function normalizeEntitySlug(rawSlugInput: string | undefined, defaultPrefix: string): string {
    const kind: SlugEntityKind = defaultPrefix === 'page'
        ? 'page'
        : (defaultPrefix === 'micro' ? 'micro' : (defaultPrefix === 'dataset' ? 'dataset' : (defaultPrefix === 'theme' ? 'theme' : 'article')));
    const clean = normalizeContentSlug(rawSlugInput, kind);
    return clean || nanoId(defaultPrefix, 8);
}


const READ_GUARD_ONLY_ACTIONS = new Set([
    'LICENSE_READ',
    'API_TOKEN_VERIFY',
    'WORKER_BRIDGE_RESOLVE_PUBLIC',
    'WORKER_BRIDGE_PROXY'
]);

interface LazyPluginEntry {
    desc: LazyPluginDescriptor;
    order: number;
    materialized: boolean;
    loadPromise: Promise<WalnutPlugin> | null;
}

/**
 * Three-stage transaction pipeline: synchronous `before` guards, atomic `execute` service,
 * and non-blocking `after` side effects scheduled via `executionCtx.waitUntil`.
 */
export class PluginEngine implements IPluginEngine {
    private readonly beforeHooks: Map<ActionType, BeforeHookHandler[]> = new Map();
    private readonly services: Map<ActionType, ServiceHandler> = new Map();
    private readonly afterHooks: Map<ActionType, AfterHookHandler[]> = new Map();
    private readonly registeredPlugins: Map<string, WalnutPlugin> = new Map();
    private readonly lazyPlugins: Map<string, LazyPluginEntry> = new Map();
    private readonly declaredServices: Set<string> = new Set();
    private readonly quickActions: Map<string, QuickActionItem> = new Map();
    private lazyOrderSeq = 0;
    private hasDeclaredCommercial = false;
    private hasDeclaredFirewall = false;
    private guardPluginLoader: (() => Promise<void>) | null = null;
    private guardLoadPromise: Promise<void> | null = null;
    private guardPluginsLoaded = false;
    private pluginLoader: (() => Promise<void>) | null = null;
    private pluginLoadPromise: Promise<void> | null = null;
    private fullPluginsLoaded = false;
    private firewallHandler?: (ip: string, isWrite: boolean, reqUrl: URL, env: any, reqHeaders?: Headers, opts?: { isAdminSession?: boolean }) => Promise<{ allowed: boolean; status?: number; reason?: string }> | { allowed: boolean; status?: number; reason?: string };

    public tapBefore<TData = any>(
        action: ActionType,
        handler: BeforeHookHandler<TData>
    ): this {
        const list = this.beforeHooks.get(action) ?? [];
        list.push(handler as BeforeHookHandler);
        this.beforeHooks.set(action, list);
        return this;
    }

    public registerService<TData = any, TResult = any>(
        action: ActionType,
        handler: ServiceHandler<TData, TResult>
    ): this {
        if (action === '*') {
            throw new Error('[PluginEngine] Core service cannot be registered on wildcard action "*".');
        }
        this.services.set(action, handler as ServiceHandler);
        return this;
    }

    public tapAfter<TData = any, TResult = any>(
        action: ActionType,
        handler: AfterHookHandler<TData, TResult>
    ): this {
        const list = this.afterHooks.get(action) ?? [];
        list.push(handler as AfterHookHandler);
        this.afterHooks.set(action, list);
        return this;
    }

    public registerPlugin(plugin: WalnutPlugin): this {
        if (plugin.lazy) {
            return this.registerLazyPlugin(plugin.lazy);
        }
        if (this.registeredPlugins.has(plugin.name)) {
            return this;
        }
        this.registeredPlugins.set(plugin.name, plugin);
        plugin.setup(this);
        return this;
    }

    public registerPlugins(plugins: WalnutPlugin[]): this {
        for (const plugin of plugins) {
            this.registerPlugin(plugin);
        }
        return this;
    }

    public registerLazyPlugin(desc: LazyPluginDescriptor): this {
        if (this.registeredPlugins.has(desc.name) || this.lazyPlugins.has(desc.name)) {
            return this;
        }
        this.lazyPlugins.set(desc.name, {
            desc,
            order: ++this.lazyOrderSeq,
            materialized: false,
            loadPromise: null
        });
        if (desc.tier && desc.tier !== 'community') {
            this.hasDeclaredCommercial = true;
        }
        if (desc.hasFirewall) {
            this.hasDeclaredFirewall = true;
        }
        if (desc.services) {
            for (const svc of desc.services) {
                this.declaredServices.add(svc);
            }
        }
        if (desc.quickActions) {
            for (const qa of desc.quickActions) {
                this.registerQuickAction(qa);
            }
        }
        return this;
    }

    private async materializeLazyEntries(entries: LazyPluginEntry[]): Promise<void> {
        const tierRank = (e: LazyPluginEntry) => (e.desc.tier && e.desc.tier !== 'community' ? 1 : 0);
        // Core (community) plugins must always materialize before commercial extensions so overrides remain deterministic.
        const pending = entries
            .filter((e) => !e.materialized)
            .sort((a, b) => (tierRank(a) - tierRank(b)) || (a.order - b.order));
        if (pending.length === 0) return;

        // Fetch all matching dynamic chunks concurrently, then register in deterministic declaration order.
        const loaded = await Promise.all(
            pending.map((entry) => {
                if (!entry.loadPromise) {
                    entry.loadPromise = entry.desc.load().catch((err) => {
                        entry.loadPromise = null;
                        throw err;
                    });
                }
                return entry.loadPromise;
            })
        );
        for (let i = 0; i < pending.length; i++) {
            const entry = pending[i];
            if (!entry.materialized) {
                entry.materialized = true;
                this.registerPlugin(loaded[i]);
            }
        }
    }

    public hasPlugin(name: string): boolean {
        return this.registeredPlugins.has(name) || this.lazyPlugins.has(name);
    }

    public hasCommercialPlugins(): boolean {
        if (this.hasDeclaredCommercial) return true;
        for (const plugin of this.registeredPlugins.values()) {
            if (plugin.tier && plugin.tier !== 'community') {
                return true;
            }
        }
        return false;
    }

    public registerQuickAction(action: QuickActionItem): this {
        this.quickActions.set(action.cmd, action);
        return this;
    }

    public getQuickActions(licenseTier?: string): QuickActionItem[] {
        const list = Array.from(this.quickActions.values());
        if (!licenseTier || licenseTier === 'agency') return list;
        if (licenseTier === 'personal') return list.filter((a) => a.tier !== 'agency');
        return list.filter((a) => !a.tier || a.tier === 'community');
    }

    public hasService(action: string): boolean {
        return this.services.has(action) || this.declaredServices.has(action);
    }

    public hasPluginsRegistered(): boolean {
        return this.registeredPlugins.size > 0 || this.lazyPlugins.size > 0;
    }

    public hasHooksFor(action: string): boolean {
        const before = this.beforeHooks.get(action);
        const after = this.afterHooks.get(action);
        if ((before && before.length > 0) || (after && after.length > 0)) return true;
        for (const entry of this.lazyPlugins.values()) {
            if (entry.materialized) continue;
            const acts = entry.desc.actions;
            if (acts && (acts.includes('*') || acts.includes(action))) return true;
        }
        return false;
    }

    public hasFirewallHandler(): boolean {
        return this.firewallHandler !== undefined || this.hasDeclaredFirewall;
    }

    public hasPluginLoader(): boolean {
        return this.pluginLoader !== null;
    }

    public setGuardPluginLoader(loader: () => Promise<void>): void {
        this.guardPluginLoader = loader;
        this.guardLoadPromise = null;
    }

    public async ensureGuardPluginsLoaded(): Promise<void> {
        if (this.fullPluginsLoaded || this.guardPluginsLoaded) return;
        if (!this.guardPluginLoader) {
            await this.ensurePluginsLoaded();
            return;
        }
        if (!this.guardLoadPromise) {
            this.guardLoadPromise = this.guardPluginLoader()
                .then(() => {
                    this.guardPluginsLoaded = true;
                })
                .catch((err) => {
                    this.guardLoadPromise = null;
                    throw err;
                });
        }
        await this.guardLoadPromise;
    }

    public setPluginLoader(loader: () => Promise<void>): void {
        this.pluginLoader = loader;
        this.pluginLoadPromise = null;
        this.fullPluginsLoaded = false;
    }

    public async ensurePluginsLoaded(): Promise<void> {
        if (this.pluginLoader && !this.fullPluginsLoaded) {
            if (!this.pluginLoadPromise) {
                this.pluginLoadPromise = this.pluginLoader()
                    .then(() => {
                        this.fullPluginsLoaded = true;
                        this.guardPluginsLoaded = true;
                    })
                    .catch((err) => {
                        this.pluginLoadPromise = null;
                        throw err;
                    });
            }
            await this.pluginLoadPromise;
        }
    }

    public async ensureTaskHandlerLoaded(taskType: string): Promise<void> {
        if (!this.fullPluginsLoaded) {
            await this.ensurePluginsLoaded();
        }
        const matching: LazyPluginEntry[] = [];
        for (const entry of this.lazyPlugins.values()) {
            if (!entry.materialized && entry.desc.taskTypes?.includes(taskType)) {
                matching.push(entry);
            }
        }
        await this.materializeLazyEntries(matching);
    }

    private async ensureActionPluginsMaterialized(ctx: HookContext<any, any>): Promise<void> {
        const action = ctx.action;
        const matching: LazyPluginEntry[] = [];
        for (const entry of this.lazyPlugins.values()) {
            if (entry.materialized) continue;
            const { actions, services, shouldLoadForContext } = entry.desc;
            const matches = Boolean(
                (services && services.includes(action))
                || (actions && (actions.includes('*') || actions.includes(action)))
            );
            if (!matches) continue;
            if (shouldLoadForContext && !shouldLoadForContext(ctx)) continue;
            matching.push(entry);
        }
        await this.materializeLazyEntries(matching);
    }

    public setFirewallHandler(handler: (ip: string, isWrite: boolean, reqUrl: URL, env: any, reqHeaders?: Headers, opts?: { isAdminSession?: boolean }) => Promise<{ allowed: boolean; status?: number; reason?: string }> | { allowed: boolean; status?: number; reason?: string }): void {
        this.firewallHandler = handler;
    }

    public async checkFirewall(ip: string, isWrite: boolean, reqUrl: URL, env: any, reqHeaders?: Headers, opts?: { isAdminSession?: boolean }): Promise<{ allowed: boolean; status?: number; reason?: string }> {
        if (!this.firewallHandler && this.hasDeclaredFirewall) {
            const fwEntries: LazyPluginEntry[] = [];
            for (const entry of this.lazyPlugins.values()) {
                if (!entry.materialized && entry.desc.hasFirewall) {
                    fwEntries.push(entry);
                }
            }
            await this.materializeLazyEntries(fwEntries);
        }
        if (this.firewallHandler) {
            return await this.firewallHandler(ip, isWrite, reqUrl, env, reqHeaders, opts);
        }
        return { allowed: true };
    }

    public async runPipeline<TData = any, TResult = any>(
        ctx: HookContext<TData, TResult>
    ): Promise<TResult> {
        const isGuardOnlyAction = READ_GUARD_ONLY_ACTIONS.has(ctx.action);
        if (isGuardOnlyAction) {
            await this.ensureGuardPluginsLoaded();
            if (!this.hasService(ctx.action) && !this.fullPluginsLoaded) {
                await this.ensurePluginsLoaded();
            }
        } else if (!this.fullPluginsLoaded) {
            await this.ensurePluginsLoaded();
        }
        if (this.lazyPlugins.size > 0) {
            await this.ensureActionPluginsMaterialized(ctx);
        }
        if (!ctx.engine) {
            ctx.engine = this;
        }
        const { action } = ctx;

        const globalBefore = this.beforeHooks.get('*') ?? [];
        const actionBefore = action !== '*' ? (this.beforeHooks.get(action) ?? []) : [];
        const beforeQueue = [...globalBefore, ...actionBefore];

        for (const beforeHook of beforeQueue) {
            await beforeHook(ctx);
        }

        const serviceHandler = this.services.get(action);
        if (!serviceHandler) {
            throw new Error(`ACTION_NOT_REGISTERED: [PluginEngine] Action handler for [${action}] is not registered.`);
        }

        const result = await serviceHandler(ctx);
        ctx.result = result as TResult;

        const globalAfter = this.afterHooks.get('*') ?? [];
        const actionAfter = action !== '*' ? (this.afterHooks.get(action) ?? []) : [];
        const afterQueue = [...globalAfter, ...actionAfter];

        if (afterQueue.length > 0) {
            const sideEffectsTask = Promise.allSettled(
                afterQueue.map((afterHook) =>
                    Promise.resolve().then(() => afterHook(ctx))
                )
            ).then((results) => {
                for (const res of results) {
                    if (res.status === 'rejected') {
                        console.error('[PluginEngine AfterHook Rejected]:', res.reason);
                    }
                }
            });

            if (ctx.executionCtx && typeof ctx.executionCtx.waitUntil === 'function') {
                ctx.executionCtx.waitUntil(sideEffectsTask);
            } else {
                await sideEffectsTask;
            }
        }

        return ctx.result as TResult;
    }
}

export function extractTrustedEventLoopMeta(c?: { req?: { header?: (name: string) => string | undefined } } | null): Record<string, any> {
    const headerFn = typeof c?.req?.header === 'function' ? (name: string) => c.req!.header!(name) : null;
    if (!headerFn) return {};
    const rawOrigin = String(headerFn('X-Edge-Event-Origin') || '').trim().toLowerCase();
    const safeOrigin = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawOrigin) ? rawOrigin : '';
    const rawDepth = headerFn('X-Edge-Event-Depth');
    const parsedDepth = rawDepth !== undefined && rawDepth !== '' ? Number(rawDepth) : NaN;
    const out: Record<string, any> = {};
    if (safeOrigin) out.eventOrigin = safeOrigin;
    if (Number.isFinite(parsedDepth) && parsedDepth >= 0) {
        out.eventDepth = Math.min(10, Math.trunc(parsedDepth));
    } else if (safeOrigin) {
        out.eventDepth = 1;
    }
    return out;
}

export function createHookContext<TData = any, TResult = any>(
    options: CreateHookContextOptions<TData>
): HookContext<TData, TResult> {
    const { action, data, c } = options;

    const env: WalnutEnvBindings = options.env ?? (c?.env as WalnutEnvBindings);
    if (!env || !env.DB) {
        throw new Error(`[createHookContext] Missing valid Cloudflare environment or D1 database binding for action "${action}".`);
    }

    // Accessing c.executionCtx throws outside a Worker request context (e.g. unit tests).
    let executionCtx: ExecutionContext | undefined = options.executionCtx;
    if (!executionCtx && c) {
        try {
            executionCtx = c.executionCtx;
        } catch {
            executionCtx = undefined;
        }
    }

    const rawOrSessionDb = c ? (getRequestDb(c, options.dbConstraint || 'first-primary') ?? env.DB) : env.DB;
    const sessionDb = isD1SessionDatabase(rawOrSessionDb)
        ? rawOrSessionDb
        : createD1Session(rawOrSessionDb, options.dbConstraint || 'first-primary').sessionDb;
    const reqEnv = sessionDb === env.DB ? env : { ...env, DB: sessionDb };
    const dal = options.dal ?? (typeof (c?.get as any) === 'function' ? (c?.get as any)('dal') : undefined) ?? new DAL({
        DB: sessionDb,
        BUCKET: env.BUCKET,
        BUCKET_BACKUP: env.BUCKET_BACKUP,
        KV: env.KV
    });

    const getProp = (prop: string) => (typeof (c as any)?.get === 'function' ? (c as any).get(prop) : (c as any)?.[prop]);

    const user = options.user !== undefined ? options.user : (getProp('user') ?? null);
    const siteId = options.siteId ?? getProp('siteId');
    const host = options.host ?? getProp('host') ?? (c?.req as any)?.header?.('host') ?? DEFAULT_DEV_HOST;
    const locale = options.locale ?? getProp('locale') ?? 'zh-CN';
    const clientIp =
        options.clientIp ??
        (typeof (c?.req as any)?.header === 'function'
            ? extractClientIp(c as any)
            : '127.0.0.1');

    return {
        action,
        data,
        env: reqEnv,
        executionCtx,
        dal,
        user,
        siteId,
        clientIp,
        host,
        locale,
        meta: options.meta ? { ...options.meta } : {},
        c
    };
}

let sharedPluginEngine: PluginEngine | null = null;

export function createPluginEngine(): PluginEngine {
    return new PluginEngine();
}

export function getSharedPluginEngine(): PluginEngine {
    if (!sharedPluginEngine) {
        sharedPluginEngine = ((globalThis as any).__walnutSharedPluginEngine as PluginEngine | undefined) || new PluginEngine();
    }
    (globalThis as any).__walnutSharedPluginEngine = sharedPluginEngine;
    return sharedPluginEngine;
}

export function resetSharedPluginEngine(): PluginEngine {
    sharedPluginEngine = new PluginEngine();
    (globalThis as any).__walnutSharedPluginEngine = sharedPluginEngine;
    return sharedPluginEngine;
}

export interface FeatureFlags {
    topology: boolean;
    bulkLanding: boolean;
    trafficAnalytics: boolean;
}

// Default-off rollout flags, overridable via FEATURE_<NAME>=true env vars.
export const FEATURE_FLAGS: FeatureFlags = {
    topology: false,
    bulkLanding: false,
    trafficAnalytics: false,
};

const FEATURE_ENV_KEY_MAP: Record<keyof FeatureFlags, string> = {
    topology: 'FEATURE_TOPOLOGY',
    bulkLanding: 'FEATURE_BULK_LANDING',
    trafficAnalytics: 'FEATURE_TRAFFIC_ANALYTICS',
};

export function isFeatureEnabled(flag: keyof FeatureFlags, env?: any): boolean {
    const targetEnv = env ?? (globalThis as any).__CF_ENV__;
    const envVal = targetEnv?.[FEATURE_ENV_KEY_MAP[flag]];
    if (envVal === 'true' || envVal === '1') return true;
    if (envVal === 'false' || envVal === '0') return false;
    if (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'pro') return true;
    return FEATURE_FLAGS[flag];
}

export function isLicenseFeatureGranted(grantedFeatures: string[] | undefined, requiredFeature: string): boolean {
    if (!Array.isArray(grantedFeatures) || grantedFeatures.length === 0) {
        return false;
    }
    if (grantedFeatures.includes('*')) {
        return true;
    }
    if (!requiredFeature || requiredFeature === 'cms:*') {
        return grantedFeatures.includes('cms:*') || grantedFeatures.some((f) => f.startsWith('cms:'));
    }
    const [domain] = requiredFeature.split(':');
    return grantedFeatures.includes(requiredFeature) || Boolean(domain && grantedFeatures.includes(`${domain}:*`));
}
