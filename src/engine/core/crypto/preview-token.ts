// Signs and verifies time-boxed draft preview tokens without server-side token state.
import { base64ToBytes, bytesToBase64, deriveSubKey } from './vault';

const TOKEN_PREFIX = 'pv1';
const DEFAULT_PREVIEW_TTL_SECONDS = 86_400;
const MIN_PREVIEW_TTL_SECONDS = 60;
const MAX_PREVIEW_TTL_SECONDS = 604_800;

export type PreviewEntityType = 'article' | 'page';

export interface PreviewTokenClaims {
    valid: boolean;
    siteId?: string;
    entityType?: PreviewEntityType;
    entityId?: string;
    expiresAt?: number;
}

function toBase64Url(bytes: Uint8Array): string {
    return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array | null {
    if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
    const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (base64.length % 4)) % 4;
    try {
        return base64ToBytes(base64 + '='.repeat(padLen));
    } catch {
        return null;
    }
}

export async function issueSignedPreviewToken(
    env: Record<string, any> | undefined,
    db: any,
    opts: {
        siteId: string;
        entityType: PreviewEntityType;
        entityId: string;
        ttlSeconds?: number;
        nowMs?: number;
    }
): Promise<{ token: string; expiresAt: string; ttlSeconds: number }> {
    const siteId = String(opts.siteId || '').trim();
    const entityId = String(opts.entityId || '').trim();
    if (!siteId || !entityId || (opts.entityType !== 'article' && opts.entityType !== 'page')) {
        throw new Error('PREVIEW_TOKEN_INVALID_TARGET');
    }

    const rawTtl = Number.isFinite(Number(opts.ttlSeconds))
        ? Math.floor(Number(opts.ttlSeconds))
        : DEFAULT_PREVIEW_TTL_SECONDS;
    const ttlSeconds = Math.max(MIN_PREVIEW_TTL_SECONDS, Math.min(MAX_PREVIEW_TTL_SECONDS, rawTtl));
    const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const expiresAtMs = nowMs + ttlSeconds * 1000;

    const payloadJson = JSON.stringify({
        s: siteId,
        t: opts.entityType,
        id: entityId,
        exp: expiresAtMs
    });
    const payloadB64u = toBase64Url(new TextEncoder().encode(payloadJson));
    const signingInput = `${TOKEN_PREFIX}.${payloadB64u}`;

    const key = await deriveSubKey('preview', env, db);
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
    const sigB64u = toBase64Url(new Uint8Array(sigBuf));

    return {
        token: `${signingInput}.${sigB64u}`,
        expiresAt: new Date(expiresAtMs).toISOString(),
        ttlSeconds
    };
}

export async function verifySignedPreviewToken(
    token: string | null | undefined,
    env: Record<string, any> | undefined,
    db: any,
    nowMs: number = Date.now()
): Promise<PreviewTokenClaims> {
    const raw = String(token || '').trim();
    if (!raw || raw.length > 512) return { valid: false };

    const parts = raw.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return { valid: false };
    const [, payloadB64u, sigB64u] = parts;

    const payloadBytes = fromBase64Url(payloadB64u);
    const sigBytes = fromBase64Url(sigB64u);
    if (!payloadBytes || !sigBytes) return { valid: false };

    try {
        const key = await deriveSubKey('preview', env, db);
        const sigCopy = new Uint8Array(sigBytes.length);
        sigCopy.set(sigBytes);
        const verified = await crypto.subtle.verify(
            'HMAC',
            key,
            sigCopy,
            new TextEncoder().encode(`${TOKEN_PREFIX}.${payloadB64u}`)
        );
        if (!verified) return { valid: false };

        const parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
        if (
            !parsed
            || typeof parsed.s !== 'string' || !parsed.s
            || (parsed.t !== 'article' && parsed.t !== 'page')
            || typeof parsed.id !== 'string' || !parsed.id
            || typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)
        ) {
            return { valid: false };
        }

        if (parsed.exp <= nowMs) {
            return { valid: false };
        }

        return {
            valid: true,
            siteId: parsed.s,
            entityType: parsed.t,
            entityId: parsed.id,
            expiresAt: parsed.exp
        };
    } catch {
        return { valid: false };
    }
}
