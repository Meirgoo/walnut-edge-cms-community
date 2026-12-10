import type { Context } from 'hono';
import { isLocalHost } from '../url';
import { decodeBase64UrlText, decodeBase64UrlBytes } from '../crypto/vault';

declare const __BUILD_CFA_ENABLED__: boolean | undefined;

let testCFAccessOverride: boolean | null = null;

// Allows unit tests to exercise nocfa branches without modifying the compile-time build flag.
export function setCFAccessBuildEnabledForTest(val: boolean | null): void {
    testCFAccessOverride = val;
}

export function isCFAccessBuildEnabled(): boolean {
    if (typeof __BUILD_CFA_ENABLED__ !== 'undefined' && __BUILD_CFA_ENABLED__ === false) {
        return false;
    }
    if (testCFAccessOverride !== null) {
        return testCFAccessOverride;
    }
    return typeof __BUILD_CFA_ENABLED__ === 'undefined' ? true : Boolean(__BUILD_CFA_ENABLED__);
}

export interface CFAccessIdentity {
    email: string;
    sub?: string;
    name?: string;
    team?: string;
    rawJwt?: string;
}

function normalizeTeamName(raw?: string | null): string | undefined {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean) return undefined;
    return clean.replace(/^https?:\/\//, '').replace(/\.cloudflareaccess\.com(?:\/.*)?$/, '') || undefined;
}

interface JwksCacheEntry {
    keys: Map<string, CryptoKey>;
    expiresAt: number;
    fetchedAt: number;
}

// Cache CF Access JWKS in memory (1h TTL, 60s miss-fetch cooldown) to prevent remote JWKS storms on spoofed kids.
const certsCacheByDomain = new Map<string, JwksCacheEntry>();

const decodeBase64Url = decodeBase64UrlText;
const base64UrlToBytes = decodeBase64UrlBytes;

async function getOrCreateCryptoKey(certsUrl: string, kid: string): Promise<CryptoKey | null> {
    const now = Date.now();
    const cache = certsCacheByDomain.get(certsUrl);

    if (cache && cache.expiresAt > now) {
        if (cache.keys.has(kid)) {
            return cache.keys.get(kid)!;
        }
        if (now - cache.fetchedAt < 60_000) {
            return null;
        }
    }

    try {
        const resp = await fetch(certsUrl, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5000)
        });

        if (!resp.ok) {
            console.error(`[CF Access] Failed to fetch public key (${certsUrl}): HTTP ${resp.status}`);
            return null;
        }

        const data: any = await resp.json();
        if (!data || !Array.isArray(data.keys)) {
            console.error(`[CF Access] Invalid JWKS format (${certsUrl})`);
            return null;
        }

        const keysMap = new Map<string, CryptoKey>();
        for (const jwk of data.keys) {
            if (jwk.kid && jwk.kty === 'RSA') {
                try {
                    const cryptoKey = await crypto.subtle.importKey(
                        'jwk',
                        jwk,
                        {
                            name: 'RSASSA-PKCS1-v1_5',
                            hash: 'SHA-256'
                        },
                        false,
                        ['verify']
                    );
                    keysMap.set(jwk.kid, cryptoKey);
                } catch (importErr) {
                    console.warn(`[CF Access] Failed to import JWK (kid: ${jwk.kid}):`, importErr);
                }
            }
        }

        if (certsCacheByDomain.size >= 50) {
            const firstKey = certsCacheByDomain.keys().next().value;
            if (firstKey) certsCacheByDomain.delete(firstKey);
        }
        certsCacheByDomain.set(certsUrl, {
            keys: keysMap,
            expiresAt: now + 3600_000,
            fetchedAt: now
        });

        return keysMap.get(kid) || null;
    } catch (err) {
        console.error(`[CF Access] Network error requesting JWKS certificates (${certsUrl}):`, err);
        return null;
    }
}

export async function verifyCFAccessJWT(
    jwt: string,
    teamDomain: string,
    expectedAud?: string
): Promise<any | null> {
    const parts = jwt.split('.');
    if (parts.length !== 3) {
        return null;
    }

    let header: any;
    let payload: any;
    try {
        header = JSON.parse(decodeBase64Url(parts[0]));
        payload = JSON.parse(decodeBase64Url(parts[1]));
    } catch {
        return null;
    }

    if (!header || header.alg !== 'RS256' || !header.kid) {
        console.warn('[CF Access] Invalid JWT Header or not RS256 algorithm');
        return null;
    }

    const domain = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const fullTeamDomain = domain.includes('.') ? domain : `${domain}.cloudflareaccess.com`;
    const certsUrl = `https://${fullTeamDomain}/cdn-cgi/access/certs`;

    const cryptoKey = await getOrCreateCryptoKey(certsUrl, header.kid);
    if (!cryptoKey) {
        console.warn(`[CF Access] No matching public key found at ${certsUrl} (kid: ${header.kid})`);
        return null;
    }

    try {
        const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
        const signature = base64UrlToBytes(parts[2]);

        const isValid = await crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            cryptoKey,
            signature,
            signedData
        );

        if (!isValid) {
            console.warn('[CF Access] JWT signature verification failed (Invalid Signature)');
            return null;
        }
    } catch (e) {
        console.warn('[CF Access] Signature verification exception:', e);
        return null;
    }

    // Require valid numeric exp claim and clock-skew bounds; verify nbf & iss whenever present.
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < nowSec - 60) {
        console.warn('[CF Access] JWT missing or expired exp claim');
        return null;
    }
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSec + 60)) {
        console.warn('[CF Access] JWT is not yet active');
        return null;
    }

    if (!expectedAud) {
        console.warn('[CF Access] Rejected: expectedAud (CF_ACCESS_AUD) is required');
        return null;
    }

    const allowedAuds = expectedAud.split(',').map((s) => s.trim()).filter(Boolean);
    const aud = payload.aud;
    const isAudValid = Array.isArray(aud)
        ? aud.some((a: any) => allowedAuds.includes(String(a)))
        : allowedAuds.includes(String(aud || ''));
    if (!isAudValid) {
        console.warn('[CF Access] JWT AUD claim mismatch');
        return null;
    }

    const expectedIss = `https://${fullTeamDomain}`;
    if (!payload.iss || String(payload.iss).replace(/\/+$/, '') !== expectedIss) {
        console.warn('[CF Access] JWT missing or mismatched issuer');
        return null;
    }

    return payload;
}

export function isLocalDevCFAccessBypassEnabled(c: Context<any>): boolean {
    if (!isCFAccessBuildEnabled()) {
        return false;
    }
    if (c.env?.ENVIRONMENT !== 'development' || c.env?.ALLOW_INSECURE_DEV_CF_ACCESS !== 'true') {
        return false;
    }
    const host = String(c.get?.('host') || c.req.header('host') || '');
    return isLocalHost(host);
}

/**
 * Verify CF Access RS256 JWT when CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD are set; local dev bypass requires ENVIRONMENT=development, ALLOW_INSECURE_DEV_CF_ACCESS=true, and localhost.
 */
export async function extractCFAccessIdentity(c: Context<any>): Promise<CFAccessIdentity | null> {
    if (!isCFAccessBuildEnabled()) {
        return null;
    }

    const jwtAssertion = c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion');
    const accessEmail = c.req.header('cf-access-authenticated-user-email') || c.req.header('Cf-Access-Authenticated-User-Email');

    if (isLocalDevCFAccessBypassEnabled(c)) {
        const devEmail = (accessEmail || String(c.env?.DEV_CF_ACCESS_EMAIL || 'admin@localhost')).trim();
        console.warn('[CF Access] Warning: ALLOW_INSECURE_DEV_CF_ACCESS is enabled for local debugging.');
        return {
            email: devEmail,
            sub: `dev-sub:${devEmail.toLowerCase()}`,
            name: 'Dev User',
            team: normalizeTeamName(c.env?.CF_ACCESS_TEAM_NAME) || 'local-dev',
            rawJwt: jwtAssertion || ''
        };
    }

    if (!jwtAssertion && !accessEmail) {
        return null;
    }

    const teamName = c.env?.CF_ACCESS_TEAM_NAME;
    const expectedAud = c.env?.CF_ACCESS_AUD;

    if (teamName) {
        if (!expectedAud) {
            console.warn('[CF Access] Rejected: CF_ACCESS_AUD is required when CF_ACCESS_TEAM_NAME is configured.');
            return null;
        }
        if (!jwtAssertion) {
            console.warn('[CF Access] Access denied: cf-access-authenticated-user-email present without valid JWT signature');
            return null;
        }

        const payload = await verifyCFAccessJWT(jwtAssertion, teamName, expectedAud);
        const email = String(payload?.email || '').trim();
        const sub = String(payload?.sub || '').trim();
        if (!payload || !email || !sub) {
            return null;
        }

        return {
            email,
            sub,
            name: payload.name || payload.common_name,
            team: normalizeTeamName(payload.iss) || normalizeTeamName(teamName),
            rawJwt: jwtAssertion
        };
    }

    if (jwtAssertion || accessEmail) {
        console.warn('[CF Access] Rejected unverified CF Access header: CF_ACCESS_TEAM_NAME is not configured.');
    }
    return null;
}
