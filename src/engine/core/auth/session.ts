import type { Context } from 'hono';
import { getCookie, getSignedCookie, setSignedCookie, deleteCookie } from 'hono/cookie';
import type { AuthenticatedUser, SiteRole } from '../../types';
import type { AppHonoEnv } from '../../types';
import { findSessionUserWithRole, findAndBindCFAccessUser, findUserMetadataById, type SessionUserRow } from '../dal/auth.dal';
import { getRequestDb } from '../dal/d1-session';
import { isCFAccessBuildEnabled, isLocalDevCFAccessBypassEnabled } from './cf-access-flag';
import { isSecureContext } from '../url';
import { parseJson, isStrictLocalDevEnv } from '../utils';
import { bytesToHex } from './crypto';

export const NOCFA_SETUP_CONTEXT = 'walnut:nocfa:setup';

export function resolveSetupMasterSecret(c: Context<AppHonoEnv>): string | null {
    const env = c.env as any;
    const sessionSecret = typeof env?.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '';
    return sessionSecret || null;
}

// Domain-separated HMAC derivation ensures the initial setup password never exposes raw SESSION_SECRET bytes.
export async function deriveNoCfaSetupPassword(secret: string): Promise<string> {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        enc.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode('walnut:nocfa:setup'));
    return bytesToHex(new Uint8Array(sig)).slice(0, 16);
}

async function timingSafeSha256Equal(a: string, b: string): Promise<boolean> {
    const enc = new TextEncoder();
    const [ha, hb] = await Promise.all([
        crypto.subtle.digest('SHA-256', enc.encode(a)),
        crypto.subtle.digest('SHA-256', enc.encode(b))
    ]);
    const subtleAny = crypto.subtle as unknown as { timingSafeEqual?: (x: BufferSource, y: BufferSource) => boolean };
    if (typeof subtleAny.timingSafeEqual === 'function') {
        return subtleAny.timingSafeEqual(ha, hb);
    }
    const va = new Uint8Array(ha);
    const vb = new Uint8Array(hb);
    let diff = va.length ^ vb.length;
    for (let i = 0; i < va.length; i++) {
        diff |= va[i] ^ vb[i];
    }
    return diff === 0;
}

export async function verifyNoCfaSetupPassword(c: Context<AppHonoEnv>, submitted: string): Promise<boolean> {
    const masterSecret = resolveSetupMasterSecret(c);
    if (!masterSecret) return false;
    const trimmed = submitted.trim();
    if (!trimmed) return false;
    const expected = await deriveNoCfaSetupPassword(masterSecret);
    return timingSafeSha256Equal(trimmed, expected);
}

export function getSessionSecret(c: Context<AppHonoEnv>): string {
    const env = c.env as any;
    const configured = resolveSetupMasterSecret(c);
    if (configured) return configured;

    // Never fall back to public keys or static salts outside explicit local development/test.
    const host = c.get?.('host') || c.req?.header?.('host') || '';
    if (isStrictLocalDevEnv(env, host)) {
        return 'walnut-dev-local-session-secret-only';
    }
    throw new Error('SESSION_SECRET_NOT_CONFIGURED');
}

function parseSessionCookiePayload(raw: string): { userId: string; tokenVersion: number; isCfAccess: boolean } | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const match = trimmed.match(/^(.+):tv(\d+):exp(\d+)(?::(cfa))?$/);
    if (!match) return null;
    const userId = match[1].trim();
    const tokenVersion = Number(match[2]);
    const expSec = Number(match[3]);
    const isCfAccess = match[4] === 'cfa';
    if (!userId || !Number.isFinite(tokenVersion) || tokenVersion < 1) return null;
    if (!Number.isFinite(expSec) || expSec <= Math.floor(Date.now() / 1000)) {
        return null;
    }
    return { userId, tokenVersion, isCfAccess };
}

export async function getSessionCookiePayload(c: Context<AppHonoEnv>): Promise<{ userId: string; tokenVersion: number; isCfAccess: boolean } | null> {
    try {
        const secret = getSessionSecret(c);
        const signedVal = await getSignedCookie(c, secret, 'edge_session');
        if (typeof signedVal === 'string') {
            return parseSessionCookiePayload(signedVal);
        }
        return null;
    } catch {
        return null;
    }
}

export async function getSessionUserId(c: Context<AppHonoEnv>): Promise<string | null> {
    const parsed = await getSessionCookiePayload(c);
    return parsed?.userId || null;
}

export async function setSessionCookie(
    c: Context<AppHonoEnv>,
    userId: string,
    maxAgeDays = 7,
    tokenVersion?: number,
    provider: 'session' | 'cf_access' = 'session'
): Promise<void> {
    const secret = getSessionSecret(c);
    const db = getRequestDb(c);
    let tv = tokenVersion;
    if (tv === undefined && db) {
        try {
            const meta = await findUserMetadataById(db, userId);
            tv = Number(meta?.token_version) || 1;
        } catch {
            tv = 1;
        }
    }
    const suffix = provider === 'cf_access' ? ':cfa' : '';
    const maxAgeSec = Math.max(60, Math.round(60 * 60 * 24 * maxAgeDays));
    const expSec = Math.floor(Date.now() / 1000) + maxAgeSec;
    const isHttps = isSecureContext(c);
    await setSignedCookie(c, 'edge_session', `${userId}:tv${tv || 1}:exp${expSec}${suffix}`, secret, {
        path: '/',
        secure: isHttps,
        httpOnly: true,
        sameSite: 'Lax',
        maxAge: maxAgeSec,
    });
}

export function clearSessionCookie(c: Context<AppHonoEnv>): void {
    deleteCookie(c, 'edge_session', {
        path: '/',
        secure: isSecureContext(c),
        httpOnly: true,
        sameSite: 'Lax',
    });
}

function resolveAdminCsrfSubject(
    c: Context<AppHonoEnv>,
    user?: AuthenticatedUser | null,
    sessionPayload?: { userId: string; tokenVersion: number; isCfAccess: boolean } | null
): string | null {
    if (sessionPayload?.userId) {
        return `sess:${sessionPayload.userId}:tv${sessionPayload.tokenVersion}`;
    }
    const effectiveUser = user ?? c.get?.('user');
    if (effectiveUser?.id) {
        const tv = Number(effectiveUser.token_version ?? (effectiveUser.metadata as any)?.token_version) || 1;
        return `user:${effectiveUser.id}:tv${tv}`;
    }
    return null;
}

export async function deriveAdminCsrfToken(
    c: Context<AppHonoEnv>,
    user?: AuthenticatedUser | null
): Promise<string> {
    try {
        const sessionPayload = await getSessionCookiePayload(c);
        const subject = resolveAdminCsrfSubject(c, user, sessionPayload);
        if (!subject) return '';
        const secret = getSessionSecret(c);
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey(
            'raw',
            enc.encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
        );
        const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`walnut:admin-csrf:v1:${subject}`));
        return bytesToHex(new Uint8Array(sig)).slice(0, 32);
    } catch {
        return '';
    }
}

export async function verifyAdminCsrfToken(
    c: Context<AppHonoEnv>,
    token: string,
    user?: AuthenticatedUser | null
): Promise<boolean> {
    const trimmed = String(token || '').trim();
    if (!trimmed) return false;
    const expected = await deriveAdminCsrfToken(c, user);
    if (!expected) return false;
    return timingSafeSha256Equal(trimmed, expected);
}

export async function resolveCurrentUser(c: Context<AppHonoEnv>): Promise<AuthenticatedUser | null> {
    const db = getRequestDb(c);
    if (!db) return null;

    const siteId = c.get('siteId');
    let userRecord: SessionUserRow | null = null;
    let authProvider: AuthenticatedUser['auth_provider'] = 'session';
    const cfaBuildEnabled = isCFAccessBuildEnabled();
    const allowCfa = cfaBuildEnabled && getCookie(c, 'edge_no_auto_cfa') !== '1';
    const cfAccessEmail = allowCfa ? c.get('cfAccessEmail') : undefined;
    const cfAccessSub = allowCfa ? c.get('cfAccessSub') : undefined;

    // Prioritize signed session cookie so password login and explicit logout always work even behind CF Access, while preserving cf_access origin.
    const sessionPayload = await getSessionCookiePayload(c);
    if (sessionPayload) {
        try {
            const candidate = await findSessionUserWithRole(db, { id: sessionPayload.userId }, siteId);
            if (candidate) {
                const pref = parseJson<Record<string, any>>(candidate.user_pref_json, {});
                const currentTv = Number((candidate as any).token_version ?? pref.token_version) || 1;
                if (sessionPayload.tokenVersion === currentTv) {
                    userRecord = candidate;
                    const hasBoundCfa = Boolean(candidate.cf_access_sub);
                    const subMatchesLiveCfa = Boolean(cfAccessSub && candidate.cf_access_sub && candidate.cf_access_sub === cfAccessSub);
                    authProvider = (cfaBuildEnabled && hasBoundCfa && (sessionPayload.isCfAccess || subMatchesLiveCfa))
                        ? 'cf_access'
                        : 'session';
                }
            }
        } catch {}
    }

    if (!userRecord && cfaBuildEnabled) {
        let resolvedSub = cfAccessSub;
        let resolvedEmail = cfAccessEmail;
        if (!resolvedSub && allowCfa) {
            const hasCfaSignal = Boolean(
                c.req.header('cf-access-jwt-assertion')
                || c.req.header('Cf-Access-Jwt-Assertion')
                || c.req.header('cf-access-authenticated-user-email')
                || c.req.header('Cf-Access-Authenticated-User-Email')
                || isLocalDevCFAccessBypassEnabled(c)
            );
            if (hasCfaSignal) {
                try {
                    const { extractCFAccessIdentity } = await import('./cf-access');
                    const cfIdentity = await extractCFAccessIdentity(c);
                    if (cfIdentity?.sub) {
                        resolvedSub = cfIdentity.sub;
                        resolvedEmail = cfIdentity.email;
                        if (typeof (c as any)?.set === 'function') {
                            c.set('cfAccessSub', resolvedSub);
                            if (resolvedEmail) c.set('cfAccessEmail', resolvedEmail);
                        }
                    }
                } catch {}
            }
        }
        if (resolvedSub) {
            try {
                userRecord = await findAndBindCFAccessUser(db, { sub: resolvedSub, email: resolvedEmail }, siteId);
                if (userRecord) authProvider = 'cf_access';
            } catch {}
        }
    }

    // Local-only dev probe auth bypass (header-only; never accept query params that leak into logs/referers).
    if (!userRecord) {
        const host = c.get('host') || c.req.header('host') || '';
        const devAuthToken = c.req.header('X-Edge-Dev-Auth');
        if (isStrictLocalDevEnv(c.env, host) && devAuthToken === 'admin') {
            try {
                userRecord = await findSessionUserWithRole(db, { identifier: 'admin' }, siteId);
                if (userRecord) authProvider = 'session';
            } catch {}
        }
    }

    if (!userRecord) return null;

    const siteRole: SiteRole | undefined =
        userRecord.global_role === 'superadmin'
            ? 'admin'
            : (userRecord.site_role || undefined);

    const parsedMeta = parseJson<Record<string, any>>(userRecord.user_pref_json, {});
    const resolvedTokenVersion = Number((userRecord as any).token_version ?? parsedMeta.token_version) || 1;

    return {
        id: userRecord.id,
        email: userRecord.email,
        username: userRecord.username,
        global_role: userRecord.global_role,
        site_role: siteRole,
        cf_access_sub: userRecord.cf_access_sub ?? null,
        token_version: resolvedTokenVersion,
        metadata: parsedMeta,
        auth_provider: authProvider,
    };
}
