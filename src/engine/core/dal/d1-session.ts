import type {
    D1Database,
    D1DatabaseSession,
    D1PreparedStatement,
    D1SessionBookmark,
    D1SessionConstraint
} from '@cloudflare/workers-types';
import { getCookieValue, getIsolateSingleton } from '../utils';

const RAW_D1_DB_SYM = Symbol.for('walnut.d1.rawDb');
const D1_SESSION_FACADE_SYM = Symbol.for('walnut.d1.sessionFacade');
const D1_SESSION_META_SYM = Symbol.for('walnut.d1.sessionMeta');
const RAW_D1_STMT_SYM = Symbol.for('walnut.d1.rawStmt');
const RAW_D1_SQL_META_SYM = Symbol.for('walnut.d1.sqlMeta');

const D1_SESSION_HANG_TIMEOUT_MS = 4000;
const READ_SQL_RE = /^\s*(?:SELECT|WITH|EXPLAIN|PRAGMA)\b/i;

interface SessionGuardState {
    probed: boolean;
    broken: boolean;
}

const sessionGuardByRawDb = getIsolateSingleton<WeakMap<object, SessionGuardState>>(
    'walnut.d1.sessionGuardByRawDb',
    () => new WeakMap<object, SessionGuardState>()
);

const requestScopedReads = new WeakMap<object, Map<string, Promise<unknown>>>();

function isReadOnlySql(sql: string): boolean {
    return READ_SQL_RE.test(String(sql || ''));
}

function getSessionGuardState(rawDb: object): SessionGuardState {
    let state = sessionGuardByRawDb.get(rawDb);
    if (!state) {
        state = { probed: false, broken: false };
        sessionGuardByRawDb.set(rawDb, state);
    }
    return state;
}

function raceSessionProbe<T>(promise: Promise<T>): Promise<T> {
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => reject(new Error('D1_SESSION_PROBE_TIMEOUT')), D1_SESSION_HANG_TIMEOUT_MS);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timerId !== undefined) clearTimeout(timerId);
    });
}

function wrapGuardedPreparedStatement(
    rawDb: D1Database,
    session: D1DatabaseSession,
    guard: SessionGuardState,
    query: string,
    rawStmt: D1PreparedStatement,
    params: unknown[] = [],
    sessionDbKey?: object
): D1PreparedStatement {
    const execWithFallback = async <T>(
        sessionOp: () => Promise<T>,
        rawOp: () => Promise<T>,
        allowFallback: boolean
    ): Promise<T> => {
        if (guard.broken && allowFallback) {
            return rawOp();
        }
        if (!guard.probed && allowFallback) {
            try {
                const res = await raceSessionProbe(sessionOp());
                guard.probed = true;
                return res;
            } catch (err: any) {
                if (err && err.message === 'D1_SESSION_PROBE_TIMEOUT') {
                    // Latch broken for isolate lifetime under global_fetch_strictly_public hangs; only retry read-only SQL.
                    guard.broken = true;
                    guard.probed = true;
                    return rawOp();
                }
                throw err;
            }
        }
        const res = await sessionOp();
        guard.probed = true;
        return res;
    };

    const makeRawStmt = () => {
        const s = rawDb.prepare(query);
        return params.length > 0 ? s.bind(...params) : s;
    };

    const canReadFallback = isReadOnlySql(query);
    const wrapped = {
        bind(...nextParams: unknown[]) {
            const boundSessionStmt = rawStmt.bind(...nextParams);
            return wrapGuardedPreparedStatement(rawDb, session, guard, query, boundSessionStmt, nextParams, sessionDbKey);
        },
        first<T = unknown>(colName?: string) {
            return execWithFallback(
                () => (colName !== undefined ? (rawStmt.first as any)(colName) : rawStmt.first<T>()),
                () => (colName !== undefined ? (makeRawStmt().first as any)(colName) : makeRawStmt().first<T>()),
                canReadFallback
            );
        },
        all<T = unknown>() {
            return execWithFallback(() => rawStmt.all<T>(), () => makeRawStmt().all<T>(), canReadFallback);
        },
        async run<T = Record<string, unknown>>() {
            if (sessionDbKey) clearRequestScopedReads(sessionDbKey);
            const res = await execWithFallback(() => rawStmt.run<T>(), () => makeRawStmt().run<T>(), false);
            if (sessionDbKey) clearRequestScopedReads(sessionDbKey);
            return res;
        },
        raw<T = unknown[]>(options?: any) {
            return execWithFallback(
                () => (options !== undefined ? (rawStmt.raw as any)(options) : rawStmt.raw<T>()),
                () => (options !== undefined ? (makeRawStmt().raw as any)(options) : makeRawStmt().raw<T>()),
                canReadFallback
            );
        }
    } as unknown as D1PreparedStatement;

    Object.defineProperty(wrapped, RAW_D1_STMT_SYM, { value: rawStmt, enumerable: false });
    Object.defineProperty(wrapped, RAW_D1_SQL_META_SYM, { value: { query, params }, enumerable: false });
    return wrapped;
}

/** Deduplicate identical read queries on a per-request D1 session facade without leaking across requests. */
export async function runRequestScopedRead<T>(
    dbOrKey: unknown,
    cacheKey: string,
    loader: () => Promise<T>
): Promise<T> {
    if (!dbOrKey || (typeof dbOrKey !== 'object' && typeof dbOrKey !== 'function')) {
        return loader();
    }
    const keyObj = dbOrKey as object;
    if (!isD1SessionDatabase(dbOrKey)) {
        return loader();
    }
    let map = requestScopedReads.get(keyObj);
    if (!map) {
        map = new Map();
        requestScopedReads.set(keyObj, map);
    }
    const existing = map.get(cacheKey);
    if (existing) {
        return existing as Promise<T>;
    }
    const promise = loader().catch((err) => {
        if (map?.get(cacheKey) === promise) {
            map.delete(cacheKey);
        }
        throw err;
    });
    map.set(cacheKey, promise);
    return promise;
}

export function clearRequestScopedReads(dbOrKey: unknown): void {
    if (dbOrKey && typeof dbOrKey === 'object') {
        requestScopedReads.delete(dbOrKey as object);
    }
}

export function resetD1SessionGuardForTests(): void {
    // Expose symbol-backed WeakMap replacement only when tests intentionally reset isolate probes.
}

export const D1_BOOKMARK_COOKIE = 'edge_d1_bookmark';
export const D1_BOOKMARK_HEADER = 'x-d1-bookmark';

export interface D1SessionHandle {
    sessionDb: D1Database;
    session: D1DatabaseSession | null;
    isSessionActive: boolean;
    constraintOrBookmark: D1SessionConstraint | D1SessionBookmark;
    isPrimaryWritePath?: boolean;
    getBookmark: () => string | null;
}

export function isD1SessionDatabase(db: unknown): db is D1Database {
    return Boolean(db && (db as any)[D1_SESSION_FACADE_SYM] === true);
}

export function getRawD1Database(db: D1Database | null | undefined): D1Database | null | undefined {
    if (!db) return db;
    return ((db as any)[RAW_D1_DB_SYM] as D1Database | undefined) || db;
}

export function sanitizeD1Bookmark(raw?: string | null): string {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed === 'first-primary' || trimmed === 'first-unconstrained') {
        return '';
    }
    if (!/^[a-zA-Z0-9._:/+=-]{1,256}$/.test(trimmed)) {
        return '';
    }
    return trimmed;
}

export function resolveRequestD1Constraint(
    method: string,
    pathname: string,
    headers?: { get(name: string): string | null | undefined } | null,
    cookieHeader = ''
): { constraintOrBookmark: D1SessionConstraint | D1SessionBookmark; isPrimaryWritePath: boolean } {
    const upperMethod = String(method || 'GET').toUpperCase();
    const isWriteMethod = upperMethod !== 'GET' && upperMethod !== 'HEAD' && upperMethod !== 'OPTIONS';
    const cleanPath = String(pathname || '/');
    const isPrimaryPath = cleanPath.startsWith('/admin/setup')
        || cleanPath === '/admin/auth/cf-access'
        || cleanPath === '/admin/logout'
        || cleanPath === '/_unlock';

    if (isWriteMethod || isPrimaryPath) {
        return { constraintOrBookmark: 'first-primary', isPrimaryWritePath: true };
    }

    const headerBookmark = sanitizeD1Bookmark(headers?.get(D1_BOOKMARK_HEADER));
    const rawCookieBookmark = getCookieValue(cookieHeader, D1_BOOKMARK_COOKIE);
    let decodedCookieBookmark = rawCookieBookmark;
    if (rawCookieBookmark) {
        try {
            decodedCookieBookmark = decodeURIComponent(rawCookieBookmark);
        } catch {
            decodedCookieBookmark = '';
        }
    }
    const cookieBookmark = headerBookmark ? '' : sanitizeD1Bookmark(decodedCookieBookmark);
    return {
        constraintOrBookmark: headerBookmark || cookieBookmark || 'first-unconstrained',
        isPrimaryWritePath: false
    };
}

/**
 * Wrap `env.DB` with a Cloudflare D1 Session so queries route via `session.prepare(...)`
 * and `session.batch(...)`, enabling regional read replication when enabled while
 * remaining 100% compatible with non-replicated D1 and test SQLite drivers.
 */
export function createD1Session(
    rawOrFacade: D1Database | null | undefined,
    constraintOrBookmark: D1SessionConstraint | D1SessionBookmark = 'first-unconstrained'
): D1SessionHandle {
    if (!rawOrFacade) {
        return {
            sessionDb: rawOrFacade as unknown as D1Database,
            session: null,
            isSessionActive: false,
            constraintOrBookmark,
            getBookmark: () => null
        };
    }

    const rawDb = getRawD1Database(rawOrFacade) || rawOrFacade;
    if (typeof (rawDb as any).withSession !== 'function') {
        return {
            sessionDb: rawDb,
            session: null,
            isSessionActive: false,
            constraintOrBookmark,
            getBookmark: () => null
        };
    }

    let session: D1DatabaseSession;
    try {
        session = rawDb.withSession(constraintOrBookmark);
    } catch {
        session = rawDb.withSession(constraintOrBookmark === 'first-primary' ? 'first-primary' : 'first-unconstrained');
    }
    const guard = getSessionGuardState(rawDb as object);
    let sessionDb!: D1Database;
    sessionDb = {
        prepare(query: string) {
            const rawSessionStmt = session.prepare(query);
            return wrapGuardedPreparedStatement(rawDb, session, guard, query, rawSessionStmt, [], sessionDb);
        },
        async batch<T = unknown>(statements: D1PreparedStatement[]) {
            const isAllReadOnly = statements.every((s) => {
                const meta = (s as any)?.[RAW_D1_SQL_META_SYM] as { query?: string } | undefined;
                return meta?.query ? isReadOnlySql(meta.query) : false;
            });
            if (!isAllReadOnly) {
                clearRequestScopedReads(sessionDb);
            }
            const unwrapRawDbStmts = () => statements.map((s) => {
                const meta = (s as any)?.[RAW_D1_SQL_META_SYM] as { query?: string; params?: unknown[] } | undefined;
                if (meta?.query) {
                    const rawS = rawDb.prepare(meta.query);
                    return meta.params && meta.params.length > 0 ? rawS.bind(...meta.params) : rawS;
                }
                return s;
            });
            const unwrappedSessionStmts = statements.map((s) => ((s as any)?.[RAW_D1_STMT_SYM] as D1PreparedStatement | undefined) || s);
            if (guard.broken && isAllReadOnly) {
                return rawDb.batch<T>(unwrapRawDbStmts());
            }
            if (!guard.probed && isAllReadOnly) {
                try {
                    const res = await raceSessionProbe(session.batch<T>(unwrappedSessionStmts));
                    guard.probed = true;
                    return res;
                } catch (err: any) {
                    if (err && err.message === 'D1_SESSION_PROBE_TIMEOUT') {
                        guard.broken = true;
                        guard.probed = true;
                        return rawDb.batch<T>(unwrapRawDbStmts());
                    }
                    throw err;
                }
            }
            const res = await session.batch<T>(unwrappedSessionStmts);
            guard.probed = true;
            if (!isAllReadOnly) {
                clearRequestScopedReads(sessionDb);
            }
            return res;
        },
        exec(query: string) {
            return rawDb.exec(query);
        },
        dump() {
            return rawDb.dump();
        },
        withSession(nextConstraint?: D1SessionBookmark | D1SessionConstraint) {
            return rawDb.withSession(nextConstraint);
        },
        getBookmark() {
            return session.getBookmark();
        }
    } as unknown as D1Database;

    Object.defineProperty(sessionDb, D1_SESSION_FACADE_SYM, { value: true, enumerable: false });
    Object.defineProperty(sessionDb, RAW_D1_DB_SYM, { value: rawDb, enumerable: false });
    Object.defineProperty(sessionDb, D1_SESSION_META_SYM, {
        value: { constraintOrBookmark, isPrimaryWritePath: constraintOrBookmark === 'first-primary' },
        enumerable: false
    });

    return {
        sessionDb,
        session,
        isSessionActive: true,
        constraintOrBookmark,
        getBookmark: () => session.getBookmark()
    };
}

export function initRequestD1Session(
    c: any,
    overrideConstraint?: D1SessionConstraint | D1SessionBookmark
): D1SessionHandle | null {
    const existing = typeof c?.get === 'function' ? (c.get('d1Session') as D1SessionHandle | undefined) : undefined;
    const rawDb = c?.env?.DB as D1Database | undefined;
    const baseRawDb = rawDb ? (getRawD1Database(rawDb) || rawDb) : undefined;
    const applyUpgradedSession = (upgraded: D1SessionHandle) => {
        if (typeof c?.set === 'function') {
            c.set('d1Session', upgraded);
            c.set('db', upgraded.sessionDb);
            c.set('sessionEnv', undefined);
            const activeDal = typeof c?.get === 'function' ? c.get('dal') : undefined;
            if (activeDal && typeof activeDal === 'object') {
                activeDal.db = upgraded.sessionDb;
            }
        }
        return upgraded;
    };
    if (existing) {
        const needsPrimaryUpgrade = overrideConstraint === 'first-primary' && existing.constraintOrBookmark !== 'first-primary';
        const needsBookmarkUpgrade = typeof overrideConstraint === 'string'
            && overrideConstraint !== 'first-unconstrained'
            && existing.constraintOrBookmark === 'first-unconstrained';
        if (!needsPrimaryUpgrade && !needsBookmarkUpgrade) {
            return existing;
        }
        if (baseRawDb) {
            const upgraded = createD1Session(baseRawDb, overrideConstraint!);
            upgraded.isPrimaryWritePath = overrideConstraint === 'first-primary';
            return applyUpgradedSession(upgraded);
        }
        return existing;
    }

    if (!rawDb) return null;

    if (isD1SessionDatabase(rawDb)) {
        if (overrideConstraint && baseRawDb) {
            const upgraded = createD1Session(baseRawDb, overrideConstraint);
            upgraded.isPrimaryWritePath = overrideConstraint === 'first-primary';
            return applyUpgradedSession(upgraded);
        }
        const meta = ((rawDb as any)[D1_SESSION_META_SYM] || {}) as { constraintOrBookmark?: D1SessionConstraint | D1SessionBookmark; isPrimaryWritePath?: boolean };
        const inherited: D1SessionHandle = {
            sessionDb: rawDb,
            session: rawDb as unknown as D1DatabaseSession,
            isSessionActive: true,
            constraintOrBookmark: overrideConstraint || meta.constraintOrBookmark || 'first-unconstrained',
            isPrimaryWritePath: overrideConstraint ? overrideConstraint === 'first-primary' : Boolean(meta.isPrimaryWritePath),
            getBookmark: () => (typeof (rawDb as any).getBookmark === 'function' ? (rawDb as any).getBookmark() : null)
        };
        if (typeof c?.set === 'function') {
            c.set('d1Session', inherited);
            c.set('db', rawDb);
        }
        return inherited;
    }

    const method = c?.req?.method || 'GET';
    let pathname = '/';
    try {
        pathname = new URL(c.req.url).pathname;
    } catch {
        pathname = String(c?.req?.path || '/');
    }
    const headers = c?.req?.raw?.headers || { get: (name: string) => c?.req?.header?.(name) ?? null };
    const cookieHeader = (typeof c?.req?.header === 'function' ? c.req.header('cookie') : headers?.get?.('cookie')) || '';
    const resolved = overrideConstraint
        ? { constraintOrBookmark: overrideConstraint, isPrimaryWritePath: overrideConstraint === 'first-primary' }
        : resolveRequestD1Constraint(method, pathname, headers, cookieHeader);

    const handle = createD1Session(rawDb, resolved.constraintOrBookmark);
    handle.isPrimaryWritePath = resolved.isPrimaryWritePath;
    if (typeof c?.set === 'function') {
        c.set('d1Session', handle);
        c.set('db', handle.sessionDb);
    }
    return handle;
}

export function getRequestDb(
    c: any,
    defaultConstraint?: D1SessionConstraint | D1SessionBookmark
): D1Database | undefined {
    const existingSession = typeof c?.get === 'function' ? (c.get('d1Session') as D1SessionHandle | undefined) : undefined;
    const shouldUpgrade = existingSession && defaultConstraint && (
        (defaultConstraint === 'first-primary' && existingSession.constraintOrBookmark !== 'first-primary')
        || (defaultConstraint !== 'first-unconstrained' && existingSession.constraintOrBookmark === 'first-unconstrained')
    );
    if (shouldUpgrade) {
        const upgraded = initRequestD1Session(c, defaultConstraint);
        return upgraded?.sessionDb ?? c?.env?.DB;
    }
    const existingDb = typeof c?.get === 'function' ? (c.get('db') as D1Database | undefined) : undefined;
    if (existingDb) return existingDb;
    const handle = initRequestD1Session(c, defaultConstraint);
    return handle?.sessionDb ?? c?.env?.DB;
}

export function getRequestEnv<TEnv extends Record<string, any> = Record<string, any>>(c: any): TEnv {
    const cached = typeof c?.get === 'function' ? (c.get('sessionEnv') as TEnv | undefined) : undefined;
    if (cached) return cached;
    const sessionDb = getRequestDb(c);
    const baseEnv = (c?.env || {}) as TEnv;
    const nextEnv = sessionDb && sessionDb !== baseEnv.DB
        ? ({ ...baseEnv, DB: sessionDb } as TEnv)
        : baseEnv;
    if (typeof c?.set === 'function') {
        c.set('sessionEnv', nextEnv);
    }
    return nextEnv;
}
