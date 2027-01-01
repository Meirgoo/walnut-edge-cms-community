import type { D1Database } from '@cloudflare/workers-types';
import { getSystemMetaValue, ensureSystemMetaValue } from '../dal/site-fast.dal';
import { getRawD1Database } from '../dal/d1-session';
import { createSingleFlightState, runSingleFlightValue, type SingleFlightState } from '../utils';
import { bytesToBase64, base64ToBytes, decodeBase64UrlBytes, decodeBase64UrlText } from './base64';

export { bytesToBase64, base64ToBytes, decodeBase64UrlBytes, decodeBase64UrlText };

const OBFUSCATION_FACTOR = 'walnut-cms-hkdf-core-salt-v2.2-fixed-factor';
const subKeyCache = new Map<string, CryptoKey>();
const systemSaltCacheByDb = new WeakMap<object, SingleFlightState<string>>();

export type SubKeyPurpose = 'session' | 'vault' | 'webhook' | 'preview';
export type VaultKeyMode = 'env_session_secret' | 'db_system_salt' | 'dev_fallback' | 'unavailable';

export interface VaultKeyStatus {
    mode: VaultKeyMode;
    hasEnvSessionSecret: boolean;
    hasDbSystemSalt: boolean;
}

export async function resolveVaultKeyStatus(
    env?: Record<string, any>,
    db?: D1Database
): Promise<VaultKeyStatus> {
    const hasEnvSessionSecret = Boolean(typeof env?.SESSION_SECRET === 'string' && env.SESSION_SECRET.trim());
    let hasDbSystemSalt = false;
    if (db) {
        try {
            hasDbSystemSalt = Boolean(await getSystemMetaValue(db, 'system_salt'));
        } catch {}
    }
    if (hasEnvSessionSecret) {
        return { mode: 'env_session_secret', hasEnvSessionSecret: true, hasDbSystemSalt };
    }
    if (hasDbSystemSalt) {
        return { mode: 'db_system_salt', hasEnvSessionSecret: false, hasDbSystemSalt: true };
    }
    if (env?.ENVIRONMENT === 'development' || env?.ENVIRONMENT === 'test') {
        return { mode: 'dev_fallback', hasEnvSessionSecret: false, hasDbSystemSalt: false };
    }
    return { mode: 'unavailable', hasEnvSessionSecret: false, hasDbSystemSalt: false };
}

// Auto-persist a generated salt in system_meta when SESSION_SECRET is unset so derived keys remain stable across restarts.
export async function getRootSecret(env?: Record<string, any>, db?: D1Database): Promise<string> {
    const envSecret = env?.SESSION_SECRET;
    if (typeof envSecret === 'string' && envSecret.trim()) {
        return envSecret.trim();
    }
    if (db) {
        try {
            const dbKey = (getRawD1Database(db) || db) as object;
            let state = systemSaltCacheByDb.get(dbKey);
            if (!state) {
                state = createSingleFlightState<string>();
                systemSaltCacheByDb.set(dbKey, state);
            }
            const salt = await runSingleFlightValue(
                state,
                async () => {
                    const existingSalt = await getSystemMetaValue(db, 'system_salt');
                    if (existingSalt) return existingSalt;
                    return await ensureSystemMetaValue(db, 'system_salt', crypto.randomUUID());
                },
                { ttlMs: 600_000 }
            );
            if (salt) return salt;
        } catch {}
    }
    if (env?.ENVIRONMENT === 'development' || env?.ENVIRONMENT === 'test') {
        return 'walnut-dev-vault-secret-local-only';
    }
    throw new Error('VAULT_SECRET_UNAVAILABLE');
}

export async function deriveSubKeyFromSecret(
    purpose: SubKeyPurpose,
    rootSecret: string
): Promise<CryptoKey> {
    const root = String(rootSecret || '').trim();
    if (!root) {
        throw new Error('VAULT_SECRET_UNAVAILABLE');
    }
    const cacheKey = `${purpose}:${root}`;
    const cached = subKeyCache.get(cacheKey);
    if (cached) return cached;
    if (subKeyCache.size >= 64) {
        subKeyCache.clear();
    }

    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
        'raw',
        enc.encode(root),
        'HKDF',
        false,
        ['deriveKey']
    );

    const isVault = purpose === 'vault';
    const derived = await crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: enc.encode(OBFUSCATION_FACTOR),
            info: enc.encode(`walnut:subkey:${purpose}`)
        },
        baseKey,
        isVault ? { name: 'AES-GCM', length: 256 } : { name: 'HMAC', hash: 'SHA-256', length: 256 },
        false,
        isVault ? ['encrypt', 'decrypt'] : ['sign', 'verify']
    );

    subKeyCache.set(cacheKey, derived);
    return derived;
}

// Derive purpose-isolated HKDF subkeys so session, vault, and webhook secrets never share key material.
export async function deriveSubKey(
    purpose: SubKeyPurpose,
    env?: Record<string, any>,
    db?: D1Database
): Promise<CryptoKey> {
    const root = await getRootSecret(env, db);
    return deriveSubKeyFromSecret(purpose, root);
}

// Bind ciphertext to siteId:fieldName via AEAD additionalData to prevent cross-tenant or cross-field tampering.
export interface ParsedLicenseEnvelope {
    format: 'v1';
    alg: 'ECDSA-P384-SHA384';
    kid: string;
    payloadB64: string;
    signatureB64: string;
    signingInput: string;
}

const LICENSE_KID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

/** Parses self-describing `lic.v1.{kid}.{payload_b64url}.{sig_b64url}` license tokens. */
export function parseLicenseEnvelope(licenseKey: string): ParsedLicenseEnvelope | null {
    if (!licenseKey || typeof licenseKey !== 'string') return null;
    const parts = licenseKey.trim().split('.');
    if (parts.length !== 5) return null;
    const [prefix, algVer, kid, payloadB64, signatureB64] = parts;
    if (prefix !== 'lic' || algVer !== 'v1' || !LICENSE_KID_RE.test(kid)) {
        return null;
    }
    if (!payloadB64 || !signatureB64) return null;
    return {
        format: 'v1',
        alg: 'ECDSA-P384-SHA384',
        kid,
        payloadB64,
        signatureB64,
        signingInput: `lic.v1.${kid}.${payloadB64}`
    };
}

function parseKeyRingValue(
    rawKeyOrMap?: string | Record<string, string> | null
): { singleKey: string; byKid: Record<string, string> } {
    if (!rawKeyOrMap) return { singleKey: '', byKid: {} };
    if (typeof rawKeyOrMap === 'object') {
        const byKid: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawKeyOrMap)) {
            if (typeof v === 'string' && v.trim()) byKid[k.trim()] = v.trim();
        }
        return { singleKey: '', byKid };
    }
    const trimmed = String(rawKeyOrMap).trim();
    if (!trimmed) return { singleKey: '', byKid: {} };
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parseKeyRingValue(parsed as Record<string, string>);
            }
        } catch {
            return { singleKey: '', byKid: {} };
        }
    }
    return { singleKey: trimmed, byKid: {} };
}

export function resolveLicensePublicKeyByKid(
    kid: string,
    explicitKeyOrRing?: string | Record<string, string> | null,
    builtinKeys?: Record<string, string> | null,
    builtinDefault?: string | null
): string {
    const explicit = parseKeyRingValue(explicitKeyOrRing);
    if (explicit.byKid[kid]) return explicit.byKid[kid];
    if (explicit.singleKey) return explicit.singleKey;
    const builtin = parseKeyRingValue(builtinKeys);
    if (builtin.byKid[kid]) return builtin.byKid[kid];
    if (Object.keys(builtin.byKid).length === 0 && builtinDefault && builtinDefault.trim()) {
        return builtinDefault.trim();
    }
    return '';
}

/** Verifies an ECDSA P-384 + SHA-384 signature encoded in 96-byte IEEE P1363 raw (r || s) format. */
export async function verifyEcdsaP384Signature(
    publicKeySpkiB64: string,
    signatureB64Url: string,
    signingInput: string
): Promise<boolean> {
    const spki = String(publicKeySpkiB64 || '').trim();
    if (!spki || !signatureB64Url || !signingInput) return false;
    try {
        const spkiBytes = decodeBase64UrlBytes(spki);
        const verifyKey = await crypto.subtle.importKey(
            'spki',
            spkiBytes,
            { name: 'ECDSA', namedCurve: 'P-384' },
            false,
            ['verify']
        );
        const sigBytes = decodeBase64UrlBytes(signatureB64Url);
        if (sigBytes.byteLength !== 96) {
            return false;
        }
        return await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-384' },
            verifyKey,
            sigBytes,
            new TextEncoder().encode(signingInput)
        );
    } catch {
        return false;
    }
}

export async function vaultEncrypt(
    plaintext: string,
    siteId: string,
    fieldName: string,
    env?: Record<string, any>,
    db?: D1Database
): Promise<string> {
    if (!plaintext || plaintext.startsWith('enc:v1:')) return plaintext;
    const key = await deriveSubKey('vault', env, db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = new TextEncoder();
    const additionalData = enc.encode(`${siteId}:${fieldName}`);
    const cipherBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData },
        key,
        enc.encode(plaintext)
    );
    const ivBase64 = bytesToBase64(iv);
    const cipherBase64 = bytesToBase64(new Uint8Array(cipherBuf));
    return `enc:v1:${ivBase64}:${cipherBase64}`;
}

export interface VaultDecryptResult {
    plaintext: string;
    ok: boolean;
    source: 'primary' | 'legacy_system_salt' | 'legacy_extra_secret' | 'failed';
}

async function tryDecryptWithSubKey(
    key: CryptoKey,
    iv: Uint8Array,
    data: Uint8Array,
    additionalData: Uint8Array
): Promise<string | null> {
    try {
        const plainBuf = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv, additionalData },
            key,
            data
        );
        return new TextDecoder().decode(plainBuf);
    } catch {
        return null;
    }
}

export async function vaultDecryptDetailed(
    ciphertext: string,
    siteId: string,
    fieldName: string,
    env?: Record<string, any>,
    db?: D1Database,
    extraLegacySecret?: string
): Promise<VaultDecryptResult> {
    if (!ciphertext || !ciphertext.startsWith('enc:v1:')) {
        return { plaintext: '', ok: false, source: 'failed' };
    }
    const parts = ciphertext.split(':');
    if (parts.length !== 4) {
        return { plaintext: ciphertext, ok: false, source: 'failed' };
    }
    try {
        const iv = Uint8Array.from(atob(parts[2]), c => c.charCodeAt(0));
        const data = Uint8Array.from(atob(parts[3]), c => c.charCodeAt(0));
        const additionalData = new TextEncoder().encode(`${siteId}:${fieldName}`);

        const primaryKey = await deriveSubKey('vault', env, db);
        const primaryPlain = await tryDecryptWithSubKey(primaryKey, iv, data, additionalData);
        if (primaryPlain !== null) {
            return { plaintext: primaryPlain, ok: true, source: 'primary' };
        }

        // Preserve read compatibility for ciphertexts sealed under D1 system_salt before SESSION_SECRET was configured.
        const rawEnvSecret = env?.SESSION_SECRET;
        const envSecret = typeof rawEnvSecret === 'string' ? rawEnvSecret.trim() : '';
        if (envSecret && db) {
            const legacySalt = await getSystemMetaValue(db, 'system_salt').catch(() => null);
            if (legacySalt && legacySalt !== envSecret) {
                const saltKey = await deriveSubKeyFromSecret('vault', legacySalt);
                const saltPlain = await tryDecryptWithSubKey(saltKey, iv, data, additionalData);
                if (saltPlain !== null) {
                    return { plaintext: saltPlain, ok: true, source: 'legacy_system_salt' };
                }
            }
        }

        if (extraLegacySecret && extraLegacySecret.trim()) {
            const extraKey = await deriveSubKeyFromSecret('vault', extraLegacySecret.trim());
            const extraPlain = await tryDecryptWithSubKey(extraKey, iv, data, additionalData);
            if (extraPlain !== null) {
                return { plaintext: extraPlain, ok: true, source: 'legacy_extra_secret' };
            }
        }

        return { plaintext: '', ok: false, source: 'failed' };
    } catch {
        return { plaintext: '', ok: false, source: 'failed' };
    }
}

export async function vaultDecrypt(
    ciphertext: string,
    siteId: string,
    fieldName: string,
    env?: Record<string, any>,
    db?: D1Database
): Promise<string> {
    const res = await vaultDecryptDetailed(ciphertext, siteId, fieldName, env, db);
    return res.plaintext;
}

export interface CommercialVfsBundle {
    ui: {
        js: Record<string, string>;
        modals: Record<string, string>;
        pages: Record<string, string>;
        snippets: Record<string, string>;
    };
    manifests: Record<string, any>;
}

const MAX_VFS_CACHE_ENTRIES = 16;
const vfsCacheByFingerprint = new Map<string, SingleFlightState<CommercialVfsBundle | null>>();
let testVfsOverride: CommercialVfsBundle | null = null;

export function getTestCommercialVfs(): CommercialVfsBundle | null {
    return testVfsOverride;
}

function resolveActiveCommercialVfs(): CommercialVfsBundle | null {
    return testVfsOverride;
}

function normalizeVfsKey(name: string, defaultExt: string): string {
    const clean = String(name || '').replace(/^\/+/, '').trim();
    if (!clean) return '';
    return clean.includes('.') ? clean : `${clean}${defaultExt}`;
}

// Verify ECDSA P-384 signature (or reuse pre-verified CEK), decrypt VFS bundle, and cache in memory by token fingerprint.
export async function unlockCommercialVfs(
    licenseToken?: string | null,
    publicKeySpkiB64?: string | null,
    encryptedBundle?: string | null,
    verifiedCek?: string | null
): Promise<CommercialVfsBundle | null> {
    const token = typeof licenseToken === 'string' ? licenseToken.trim() : '';
    const envelope = parseLicenseEnvelope(token);
    if (!envelope) {
        return null;
    }
    const { kid, payloadB64, signatureB64, signingInput } = envelope;

    let bundleEnc = typeof encryptedBundle === 'string' && encryptedBundle.trim()
        ? encryptedBundle.trim()
        : '';
    if (!bundleEnc) {
        bundleEnc = (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
            ? ''
            : (await import('./commercial-bundle.enc')).COMMERCIAL_BUNDLE_ENC;
    }

    if (!bundleEnc || !bundleEnc.includes('.')) {
        return testVfsOverride;
    }

    const fingerprint = `${token}:${publicKeySpkiB64 || ''}:${bundleEnc.slice(0, 32)}`;
    let state = vfsCacheByFingerprint.get(fingerprint);
    if (!state) {
        if (vfsCacheByFingerprint.size >= MAX_VFS_CACHE_ENTRIES) {
            const oldestKey = vfsCacheByFingerprint.keys().next().value;
            if (oldestKey) vfsCacheByFingerprint.delete(oldestKey);
        }
        state = createSingleFlightState<CommercialVfsBundle | null>();
        vfsCacheByFingerprint.set(fingerprint, state);
    }
    if (state.hasValue && state.value) {
        return state.value;
    }

    try {
        const unlocked = await runSingleFlightValue(state, async () => {
            let cekStr = typeof verifiedCek === 'string' && verifiedCek.trim() ? verifiedCek.trim() : '';
            if (!cekStr) {
                const spkiB64 = (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
                    ? null
                    : await import('./license-keys').then((keyMod) => resolveLicensePublicKeyByKid(
                        kid,
                        publicKeySpkiB64,
                        keyMod.LICENSE_PUBLIC_KEYS,
                        keyMod.LICENSE_PUBLIC_KEY_SPKI
                    ));
                if (!spkiB64) return null;

                const isValid = await verifyEcdsaP384Signature(spkiB64, signatureB64, signingInput);
                if (!isValid) return null;

                const payloadRaw = decodeBase64UrlText(payloadB64);
                const payload = JSON.parse(payloadRaw) as { cek?: string };
                if (!payload?.cek || typeof payload.cek !== 'string') {
                    return testVfsOverride;
                }
                cekStr = payload.cek;
            }

            const [ivB64, cipherTagB64] = bundleEnc.split('.');
            if (!ivB64 || !cipherTagB64) return testVfsOverride;

            const cekBytes = decodeBase64UrlBytes(cekStr);
            const ivBytes = decodeBase64UrlBytes(ivB64);
            const cipherTagBytes = decodeBase64UrlBytes(cipherTagB64);

            const aesKey = await crypto.subtle.importKey(
                'raw',
                cekBytes,
                { name: 'AES-GCM' },
                false,
                ['decrypt']
            );
            const plainBuf = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: ivBytes },
                aesKey,
                cipherTagBytes
            );

            const plainBytes = new Uint8Array(plainBuf);
            let decodedJson: string;
            if (plainBytes.length >= 2 && plainBytes[0] === 0x1f && plainBytes[1] === 0x8b) {
                const ds = new DecompressionStream('gzip');
                const decompressedStream = new Blob([plainBytes]).stream().pipeThrough(ds);
                decodedJson = await new Response(decompressedStream).text();
            } else {
                decodedJson = new TextDecoder().decode(plainBytes);
            }

            const parsedVfs = JSON.parse(decodedJson) as CommercialVfsBundle;
            if (!parsedVfs || typeof parsedVfs !== 'object' || !parsedVfs.ui) {
                return null;
            }
            return parsedVfs;
        }, { reclaimMs: 15_000, ttlMs: 3_600_000, bypassCache: state.hasValue && !state.value });
        if (!unlocked) {
            vfsCacheByFingerprint.delete(fingerprint);
        }
        return unlocked;
    } catch {
        vfsCacheByFingerprint.delete(fingerprint);
        return testVfsOverride;
    }
}

export function isCommercialVfsUnlocked(vfsOverride?: CommercialVfsBundle | null): boolean {
    if (vfsOverride !== undefined) return vfsOverride !== null;
    return resolveActiveCommercialVfs() !== null;
}

export function clearCommercialVfsCache(preserveTestOverride = false): void {
    if (preserveTestOverride) return;
    vfsCacheByFingerprint.clear();
    testVfsOverride = null;
}

export function setCommercialVfsForTest(bundle: CommercialVfsBundle | null, _fingerprint = 'test-vfs'): void {
    testVfsOverride = bundle;
}

export function getCommercialSnippet(name: string, vfsOverride?: CommercialVfsBundle | null): string {
    const vfs = vfsOverride !== undefined ? vfsOverride : resolveActiveCommercialVfs();
    if (!vfs?.ui?.snippets) return '';
    const key = normalizeVfsKey(name, '.html');
    return vfs.ui.snippets[key] || '';
}

export function getCommercialPage(name: string, vfsOverride?: CommercialVfsBundle | null): string {
    const vfs = vfsOverride !== undefined ? vfsOverride : resolveActiveCommercialVfs();
    if (!vfs?.ui?.pages) return '';
    const key = normalizeVfsKey(name, '.html');
    return vfs.ui.pages[key] || '';
}

export function getCommercialModal(name: string, vfsOverride?: CommercialVfsBundle | null): string {
    const vfs = vfsOverride !== undefined ? vfsOverride : resolveActiveCommercialVfs();
    if (!vfs?.ui?.modals) return '';
    const key = normalizeVfsKey(name, '.html');
    return vfs.ui.modals[key] || '';
}

export function getCommercialJs(name: string, vfsOverride?: CommercialVfsBundle | null): string {
    const vfs = vfsOverride !== undefined ? vfsOverride : resolveActiveCommercialVfs();
    if (!vfs?.ui?.js) return '';
    const key = normalizeVfsKey(name, '.js');
    return vfs.ui.js[key] || '';
}

export function getCommercialManifest<T = any>(key: string, vfsOverride?: CommercialVfsBundle | null): T | null {
    const vfs = vfsOverride !== undefined ? vfsOverride : resolveActiveCommercialVfs();
    if (!vfs?.manifests) return null;
    const val = vfs.manifests[key];
    return val !== undefined ? (val as T) : null;
}
