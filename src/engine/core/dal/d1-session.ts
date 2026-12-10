import type {
    D1Database,
    D1DatabaseSession,
    D1PreparedStatement,
    D1SessionBookmark,
    D1SessionConstraint
} from '@cloudflare/workers-types';
import { getCookieValue } from '../utils';

const RAW_D1_DB_SYM = Symbol.for('walnut.d1.rawDb');
const D1_SESSION_FACADE_SYM = Symbol.for('walnut.d1.sessionFacade');
const D1_SESSION_META_SYM = Symbol.for('walnut.d1.sessionMeta');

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
    const sessionDb = {
        prepare(query: string) {
            return session.prepare(query);
        },
        batch<T = unknown>(statements: D1PreparedStatement[]) {
            return session.batch<T>(statements);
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
