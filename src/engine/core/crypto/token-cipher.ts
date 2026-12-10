// Encrypts third-party repo PATs with AES-256-GCM before D1 persistence so raw tokens are never stored in plaintext.
import { bytesToBase64, base64ToBytes } from './vault';

async function deriveTokenHkdfKey(sessionSecret: string): Promise<CryptoKey> {
    const enc = new TextEncoder();
    const normalizedSecret = String(sessionSecret || '').trim();
    if (!normalizedSecret) {
        throw new Error('SESSION_SECRET_MISSING');
    }
    const baseKey = await crypto.subtle.importKey(
        'raw',
        enc.encode(normalizedSecret),
        { name: 'HKDF' },
        false,
        ['deriveKey']
    );
    return await crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: enc.encode('walnut-repo-token-salt-v1'),
            info: enc.encode('walnut-repo-token-aes-gcm-v1')
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

export async function deriveTokenAesKey(sessionSecret: string): Promise<CryptoKey> {
    const enc = new TextEncoder();
    const normalizedSecret = String(sessionSecret || '').trim();
    if (!normalizedSecret) {
        throw new Error('SESSION_SECRET_MISSING');
    }
    const keyMaterial = await crypto.subtle.digest('SHA-256', enc.encode(normalizedSecret));
    return await crypto.subtle.importKey(
        'raw',
        keyMaterial,
        { name: 'AES-GCM' },
        false,
        ['encrypt', 'decrypt']
    );
}

export async function encryptRepoToken(
    token: string,
    sessionSecret: string
): Promise<{ encryptedToken: string; tokenIv: string }> {
    if (!token || !token.trim()) {
        throw new Error('TOKEN_EMPTY');
    }
    const key = await deriveTokenHkdfKey(sessionSecret);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = new TextEncoder();
    const encryptedBuffer = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        enc.encode(token.trim())
    );

    return {
        encryptedToken: `hkdf:v1:${bytesToBase64(new Uint8Array(encryptedBuffer))}`,
        tokenIv: bytesToBase64(iv)
    };
}

export async function decryptRepoToken(
    encryptedToken: string,
    tokenIv: string,
    sessionSecret: string
): Promise<string> {
    if (!encryptedToken || !tokenIv) {
        throw new Error('TOKEN_CIPHER_PARAM_MISSING');
    }
    const isHkdf = encryptedToken.startsWith('hkdf:v1:');
    const payload = isHkdf ? encryptedToken.slice('hkdf:v1:'.length) : encryptedToken;
    const key = isHkdf ? await deriveTokenHkdfKey(sessionSecret) : await deriveTokenAesKey(sessionSecret);
    const iv = base64ToBytes(tokenIv);
    const ciphertextBytes = base64ToBytes(payload);

    try {
        const decryptedBuffer = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv },
            key,
            ciphertextBytes
        );
        return new TextDecoder().decode(decryptedBuffer);
    } catch {
        throw new Error('TOKEN_DECRYPT_FAILED');
    }
}
