// Read static assets via env.ASSETS (with local fs fallback) to keep them out of the Worker JS bundle.
interface AssetCacheEntry {
    value: string;
    expiresAt: number;
}

const UNVERSIONED_THEME_ASSET_TTL_MS = 60_000;
const LONG_LIVED_ASSET_TTL_MS = 3_600_000;
const assetCache = new Map<string, AssetCacheEntry>();

export function clearAssetCache(): void {
    assetCache.clear();
}

export async function fetchAsset(assetPath: string, env?: any, cacheVersion?: string | number): Promise<string> {
    if (!assetPath || assetPath.includes('\0') || assetPath.includes('\\')) {
        return '';
    }
    let decodedPath = assetPath;
    try {
        decodedPath = decodeURIComponent(assetPath);
    } catch {
        return '';
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\') || decodedPath.split('/').some((seg) => seg === '..')) {
        return '';
    }
    const cleanPath = decodedPath.startsWith('/') ? decodedPath : `/${decodedPath}`;
    const hasExplicitVersion = Boolean(cacheVersion !== undefined && cacheVersion !== null && String(cacheVersion).trim() !== '');
    const cacheKey = hasExplicitVersion ? `${cleanPath}?v=${String(cacheVersion)}` : cleanPath;
    const now = Date.now();
    const cached = assetCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
        return cached.value;
    }
    if (cached) {
        assetCache.delete(cacheKey);
    }

    let content = '';
    const isThemePath = cleanPath.startsWith('/theme/');

    if (isThemePath) {
        const bucket = env?.BUCKET || (typeof globalThis !== 'undefined' && (globalThis as any).__CF_ENV__?.BUCKET);
        if (bucket && typeof bucket.get === 'function') {
            try {
                const obj = await bucket.get(cleanPath.slice(1));
                if (obj) content = await obj.text();
            } catch (e) {
                console.warn(`[fetchAsset] R2 bucket read failed for ${cleanPath}:`, e);
            }
        }
    } else {
        const assets = env?.ASSETS || (typeof globalThis !== 'undefined' && (globalThis as any).__CF_ENV__?.ASSETS);
        if (assets && typeof assets.fetch === 'function') {
            try {
                const assetUrl = new URL(cleanPath, 'https://walnut-assets.local');
                const res = await assets.fetch(new Request(assetUrl.toString()));
                if (res.ok) {
                    content = await res.text();
                }
            } catch (e) {
                console.warn(`[fetchAsset] Worker env.ASSETS fetch failed for ${cleanPath}:`, e);
            }
        }
    }

    const proc = (globalThis as unknown as { process?: { cwd?: () => string } }).process;
    if (!content && typeof proc?.cwd === 'function') {
        try {
            // @ts-ignore
            const fs = await import('node:fs');
            // @ts-ignore
            const path = await import('node:path');
            const baseDir = path.resolve(proc.cwd(), isThemePath ? 'themes' : 'public');
            const relSubPath = isThemePath ? cleanPath.slice('/theme/'.length) : cleanPath.replace(/^\/+/, '');
            const localFile = path.resolve(baseDir, relSubPath);
            if ((localFile === baseDir || localFile.startsWith(baseDir + path.sep)) && fs.existsSync(localFile)) {
                content = fs.readFileSync(localFile, 'utf8');
            }
        } catch (_) {}
    }

    if (content) {
        if (assetCache.size >= 200) {
            for (const [k, entry] of assetCache.entries()) {
                if (now >= entry.expiresAt) assetCache.delete(k);
                if (assetCache.size < 180) break;
            }
            if (assetCache.size >= 200) {
                const oldestKey = assetCache.keys().next().value;
                if (oldestKey !== undefined) assetCache.delete(oldestKey);
            }
        }
        const ttlMs = (isThemePath && !hasExplicitVersion) ? UNVERSIONED_THEME_ASSET_TTL_MS : LONG_LIVED_ASSET_TTL_MS;
        assetCache.set(cacheKey, { value: content, expiresAt: now + ttlMs });
    }

    return content;
}
