import { isLocalHost } from './url';

export function isStrictLocalDevEnv(env?: Record<string, any> | null, host?: string | null): boolean {
    const mode = env?.ENVIRONMENT;
    if (mode !== 'development' && mode !== 'test') return false;
    return isLocalHost(host);
}

export function parseJson<T>(raw: unknown, fallback: T): T {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw !== 'string') return raw as T;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

// Pure string scan avoids per-request RegExp allocation on the worker hot path.
export function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
    if (!cookieHeader || !name) return null;
    const len = cookieHeader.length;
    const nameLen = name.length;
    let i = 0;
    while (i < len) {
        while (i < len && (cookieHeader.charCodeAt(i) === 32 || cookieHeader.charCodeAt(i) === 9 || cookieHeader.charCodeAt(i) === 59)) {
            i++;
        }
        if (i >= len) break;
        const eqIdx = cookieHeader.indexOf('=', i);
        let semiIdx = cookieHeader.indexOf(';', i);
        if (semiIdx === -1) semiIdx = len;
        if (eqIdx !== -1 && eqIdx < semiIdx && (eqIdx - i) === nameLen && cookieHeader.startsWith(name, i)) {
            let valStart = eqIdx + 1;
            let valEnd = semiIdx;
            while (valStart < valEnd && (cookieHeader.charCodeAt(valStart) === 32 || cookieHeader.charCodeAt(valStart) === 9)) valStart++;
            while (valEnd > valStart && (cookieHeader.charCodeAt(valEnd - 1) === 32 || cookieHeader.charCodeAt(valEnd - 1) === 9)) valEnd--;
            const val = cookieHeader.slice(valStart, valEnd);
            if (!val) return null;
            for (let j = 0; j < val.length; j++) {
                const ch = val.charCodeAt(j);
                if (ch === 32 || ch === 9 || ch === 10 || ch === 13) return val.slice(0, j) || null;
            }
            return val;
        }
        i = semiIdx + 1;
    }
    return null;
}

function isValidIpString(raw: string | undefined | null): string | null {
    const val = String(raw || '').trim();
    if (!val || val.length > 45 || /[\s"'<>;\\]/.test(val)) return null;
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(val)) {
        const octets = val.split('.').map(Number);
        return octets.every((o) => o >= 0 && o <= 255) ? val : null;
    }
    if (val.includes(':') && /^[0-9a-fA-F:]+$/.test(val)) {
        return val;
    }
    return null;
}

export function extractClientIp(
    c: { req: { header: (k: string) => string | undefined }; env?: Record<string, any> },
    envOverride?: Record<string, any>
): string {
    const cfIp = isValidIpString(c.req.header('cf-connecting-ip'));
    if (cfIp) return cfIp;
    const targetEnv = envOverride ?? c.env ?? (globalThis as any).__CF_ENV__;
    const trustFlag = targetEnv?.TRUST_PROXY;
    const trustProxy = trustFlag === true || trustFlag === 'true' || trustFlag === '1';
    if (trustProxy) {
        const customHeader = typeof targetEnv?.CLIENT_IP_HEADER === 'string' ? targetEnv.CLIENT_IP_HEADER.trim().toLowerCase() : '';
        if (customHeader) {
            const customVal = isValidIpString(c.req.header(customHeader)?.split(',')[0]);
            if (customVal) return customVal;
        }
        const xRealIp = isValidIpString(c.req.header('x-real-ip'));
        if (xRealIp) return xRealIp;
        const xffParts = (c.req.header('x-forwarded-for') || '').split(',').map(s => isValidIpString(s)).filter(Boolean) as string[];
        // Multi-proxy chains append on the right, so rightmost valid IP resists client spoofing.
        if (xffParts.length > 0) return xffParts[xffParts.length - 1];
    }
    const isProd = String(targetEnv?.ENVIRONMENT || '').toLowerCase() === 'production';
    const host = (c.req.header('host') || '').toLowerCase();
    // Only allow localhost synthetic loopback outside production; spoofed Host headers in prod must fail to unverified.
    if (!isProd && !c.req.header('x-forwarded-for') && isLocalHost(host)) {
        return '127.0.0.1';
    }
    return 'unverified';
}

export function isSiteAdminUser(user: any): boolean {
    return Boolean(user && (user.global_role === 'superadmin' || user.site_role === 'admin'));
}

export function isPreviewRequest(c: { req: { query: (k: string) => string | undefined; header: (k: string) => string | undefined } }): boolean {
    const q = c.req.query('edge_preview');
    return Boolean(
        q === '1' ||
        q === 'true' ||
        c.req.query('preview') === '1' ||
        c.req.header('x-edge-preview') === '1' ||
        c.req.header('sec-fetch-dest') === 'iframe' ||
        (c.req.header('referer') || '').includes('edge_preview=1')
    );
}

export class ServerTimingRecorder {
    private readonly entries: string[] = [];

    public add(name: string, durationMs: number): void {
        const clean = name.replace(/[^a-zA-Z0-9_-]/g, '');
        if (!clean) return;
        this.entries.push(`${clean};dur=${Math.max(0, durationMs).toFixed(2)}`);
    }

    public header(): string {
        return this.entries.join(', ');
    }
}

/** Merge robots directives conservatively so noindex/nofollow/noarchive/nosnippet at any layer always wins. */
export function resolveMostRestrictiveRobots(...robotsList: Array<string | undefined>): string {
    let noindex = false;
    let nofollow = false;
    const additionalFlags = new Set<string>();

    for (const r of robotsList) {
        if (!r || typeof r !== 'string') continue;
        const lower = r.toLowerCase();
        if (lower.includes('noindex')) noindex = true;
        if (lower.includes('nofollow')) nofollow = true;
        if (lower.includes('noarchive')) additionalFlags.add('noarchive');
        if (lower.includes('nosnippet')) additionalFlags.add('nosnippet');
    }

    const indexPart = noindex ? 'noindex' : 'index';
    const followPart = nofollow ? 'nofollow' : 'follow';
    return [indexPart, followPart, ...Array.from(additionalFlags)].join(', ');
}

const SAFE_GA_ID_RE = /^(?:G|GT|AW|DC)-[A-Z0-9]{4,24}$|^UA-\d{4,12}-\d{1,4}$|^GTM-[A-Z0-9]{4,16}$/;

/** Extracts and strictly validates the site's configured Google Analytics / Tag Manager measurement ID. */
export function resolveValidAnalyticsId(settingsInput: unknown): string {
    const settings = typeof settingsInput === 'string'
        ? parseJson<Record<string, any>>(settingsInput, {})
        : ((settingsInput && typeof settingsInput === 'object') ? settingsInput as Record<string, any> : {});
    const raw = String(settings?.seo?.ga_id || '').trim().toUpperCase();
    return SAFE_GA_ID_RE.test(raw) ? raw : '';
}

export interface SingleFlightState<T> {
    hasValue: boolean;
    value?: T;
    expiresAt: number;
    inFlight?: { promise: Promise<T>; deadlineAt: number };
}

export function createSingleFlightState<T>(): SingleFlightState<T> {
    return { hasValue: false, expiresAt: 0 };
}

/**
 * Deduplicate concurrent async initialization while caching only resolved values.
 * Because workerd drops continuations when a client aborts mid-await, in-flight locks
 * carry a reclaimable deadline so cancelled requests cannot permanently poison the isolate.
 */
export async function runSingleFlightValue<T>(
    state: SingleFlightState<T>,
    factory: () => Promise<T>,
    opts?: { ttlMs?: number; reclaimMs?: number; waitUntil?: (p: Promise<unknown>) => void; bypassCache?: boolean }
): Promise<T> {
    const now = Date.now();
    if (!opts?.bypassCache && state.hasValue && (state.expiresAt === 0 || now < state.expiresAt)) {
        return state.value as T;
    }

    if (!opts?.bypassCache && state.inFlight && now < state.inFlight.deadlineAt) {
        return state.inFlight.promise;
    }

    const reclaimMs = Math.max(500, opts?.reclaimMs ?? 15_000);
    let attempt!: Promise<T>;
    attempt = (async () => {
        try {
            const val = await factory();
            const ttlMs = opts?.ttlMs ?? 0;
            state.value = val;
            state.hasValue = true;
            state.expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0;
            return val;
        } finally {
            if (state.inFlight && state.inFlight.promise === attempt) {
                state.inFlight = undefined;
            }
        }
    })();

    state.inFlight = { promise: attempt, deadlineAt: now + reclaimMs };
    if (opts?.waitUntil) {
        try {
            opts.waitUntil(attempt.then(() => undefined, () => undefined));
        } catch {}
    }
    return attempt;
}

/** Resolve or initialize a cross-chunk isolate singleton keyed via `Symbol.for`. */
export function getIsolateSingleton<T>(symbolName: string, create: () => T): T {
    const sym = Symbol.for(symbolName);
    const g = globalThis as Record<symbol, unknown>;
    if (!(sym in g)) {
        g[sym] = create();
    }
    return g[sym] as T;
}
