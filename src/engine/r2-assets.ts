import { resolveMediaVariantR2Key } from './core/url';
import { getEdgeCache } from './core/platform';

const MAX_KEY_DECODES = 3;
const SAFE_INLINE_MEDIA_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif',
    'image/avif',
    'image/bmp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
    'application/font-woff',
    'application/font-woff2'
]);

function isSafeInlineContentMedia(cleanKey: string, rawContentType: string): boolean {
    if (/\.(?:svgz?|html?|xhtml|xml|pdf|m?js|cjs|json)$/i.test(cleanKey)) return false;
    const mime = rawContentType.split(';')[0].trim().toLowerCase();
    if (!mime) return false;
    if (SAFE_INLINE_MEDIA_TYPES.has(mime)) return true;
    return mime.startsWith('audio/') || mime.startsWith('video/') || mime.startsWith('font/');
}

export async function serveR2MediaAsset(c: any, r2Key: string): Promise<Response> {
    if (r2Key.includes('\0') || r2Key.includes('%00')) {
        return c.text('Bad Request: Invalid path characters', 400);
    }

    let decoded = r2Key;
    try {
        // Iteratively decode up to 3 layers to defeat double/triple-encoded traversal probes (e.g. %252e%252e).
        for (let i = 0; i < MAX_KEY_DECODES; i++) {
            const next = decodeURIComponent(decoded);
            if (next === decoded) break;
            decoded = next;
        }
    } catch {
        return c.text('Bad Request: Malformed URI encoding', 400);
    }

    if (decoded.includes('\0')) {
        return c.text('Bad Request: Invalid path characters', 400);
    }

    const segments = decoded.split(/[/\\]+/).filter(Boolean);
    if (segments.some(seg => seg === '..' || seg === '.')) {
        return c.text('Forbidden: Directory traversal attempt detected', 403);
    }

    const cleanKey = segments.join('/');

    // Restrict R2 reads to content/ and theme/ prefixes to prevent leaking snapshots, backups, or root objects.
    if (!cleanKey.startsWith('content/') && !cleanKey.startsWith('theme/')) {
        return c.text('Forbidden: Access outside allowed asset root is prohibited', 403);
    }

    const reqMethod = (c.req.method || 'GET').toUpperCase();
    const edgeCache = (reqMethod === 'GET' || reqMethod === 'HEAD') ? getEdgeCache(c.env) : null;
    let edgeCacheKey: Request | null = null;
    if (edgeCache) {
        const rawReqUrl = new URL(c.req.url);
        const canonicalCacheUrl = new URL(`${rawReqUrl.origin}/${cleanKey}`);
        if (cleanKey.startsWith('content/')) {
            const qW = c.req.query('w');
            const qSize = c.req.query('size');
            if (qW) canonicalCacheUrl.searchParams.set('w', qW);
            if (qSize) canonicalCacheUrl.searchParams.set('size', qSize);
        }
        const qVer = c.req.query('v');
        if (qVer) canonicalCacheUrl.searchParams.set('v', qVer);
        edgeCacheKey = new Request(canonicalCacheUrl.toString(), { method: 'GET' });
    }
    const ifNoneMatch = c.req.header('if-none-match');

    if (edgeCache && edgeCacheKey) {
        try {
            const edgeHit = await edgeCache.match(edgeCacheKey);
            if (edgeHit) {
                const hitEtag = edgeHit.headers.get('etag');
                if (ifNoneMatch && hitEtag && ifNoneMatch === hitEtag) {
                    await (edgeHit.body as any)?.cancel?.().catch?.(() => {});
                    const headers304 = new Headers(edgeHit.headers);
                    headers304.set('X-Edge-Cache', 'HIT-304');
                    return new Response(null, { status: 304, headers: headers304 });
                }
                const hitHeaders = new Headers(edgeHit.headers);
                hitHeaders.set('X-Edge-Cache', 'HIT');
                if (reqMethod === 'HEAD') {
                    await (edgeHit.body as any)?.cancel?.().catch?.(() => {});
                    return new Response(null, {
                        status: edgeHit.status,
                        headers: hitHeaders
                    });
                }
                return new Response(edgeHit.body, {
                    status: edgeHit.status,
                    headers: hitHeaders
                });
            }
        } catch {}
    }

    const bucket = c.env?.BUCKET;
    if (!bucket) {
        return c.text('R2 Storage Not Configured', 500);
    }

    const variantReq = cleanKey.startsWith('content/')
        ? resolveMediaVariantR2Key(cleanKey, c.req.query('w'), c.req.query('size'))
        : null;
    let object = variantReq ? await bucket.get(variantReq.variantKey) : null;
    let servedVariant: string = object && variantReq ? variantReq.tier : 'original';
    if (!object) {
        object = await bucket.get(cleanKey);
        servedVariant = 'original';
    }
    if (!object) {
        return c.notFound();
    }

    const customMeta = (object.customMetadata || {}) as Record<string, string | undefined>;
    const isContentAsset = cleanKey.startsWith('content/');
    const isPrivateMedia = isContentAsset && customMeta.visibility === 'private';

    // Zero-D1 soft-delete & private-visibility gate driven by R2 customMetadata (D1 auth runs only when visibility=private).
    if (isContentAsset && customMeta.deleted === '1') {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response('Not Found', {
            status: 404,
            headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
        });
    }

    if (isPrivateMedia) {
        let authorized = false;
        try {
            if (customMeta.site_id && typeof c.set === 'function') {
                c.set('siteId', customMeta.site_id);
            }
            const { resolveCurrentUser } = await import('./core/auth/session');
            const user = await resolveCurrentUser(c);
            authorized = Boolean(
                user && (
                    user.global_role === 'superadmin'
                    || user.site_role === 'admin'
                )
            );
        } catch {
            authorized = false;
        }
        if (!authorized) {
            await (object.body as any)?.cancel?.().catch?.(() => {});
            return new Response('Forbidden', {
                status: 403,
                headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
            });
        }
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    if (isPrivateMedia) {
        headers.set('Cache-Control', 'private, no-store');
    } else if (isContentAsset) {
        // Balanced public TTL: prevents origin churn while allowing timely revocation on delete/private toggle.
        headers.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
    } else {
        const isVersionedThemeUrl = Boolean(c.req.query('v'));
        headers.set('Cache-Control', isVersionedThemeUrl ? 'public, max-age=31536000, immutable' : 'public, max-age=300, s-maxage=3600');
    }
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
    if (cleanKey.startsWith('content/')) {
        headers.set('Vary', 'Accept');
        headers.set('X-Media-Variant', servedVariant);
        const rawContentType = headers.get('content-type') || '';
        if (!isSafeInlineContentMedia(cleanKey, rawContentType) && !headers.has('content-disposition')) {
            const rawFileName = segments[segments.length - 1] || 'download';
            const asciiFallback = rawFileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
            // Escape parentheses/apostrophes/asterisks per RFC 5987 since encodeURIComponent leaves them unencoded.
            const rfc5987Name = encodeURIComponent(rawFileName).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
            headers.set('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Name}`);
        }
    } else if (cleanKey.startsWith('theme/')) {
        // Sandboxed srcdoc preview runs from an opaque null origin, requiring CORS for ESM scripts and @font-face.
        headers.set('Access-Control-Allow-Origin', '*');
    }

    if (ifNoneMatch && object.httpEtag && ifNoneMatch === object.httpEtag) {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response(null, { status: 304, headers });
    }

    if (reqMethod === 'HEAD') {
        await (object.body as any)?.cancel?.().catch?.(() => {});
        return new Response(null, { headers, status: 200 });
    }

    const r2Res = new Response(object.body, {
        headers,
        status: 200
    });
    let execCtx: any;
    try { execCtx = c.executionCtx; } catch { execCtx = undefined; }
    if (edgeCache && edgeCacheKey && reqMethod === 'GET' && !isPrivateMedia && execCtx?.waitUntil) {
        const cacheHeaders = new Headers(headers);
        // Strip Vary: Accept when putting into caches.default so CF Cache API accepts the entry cleanly.
        cacheHeaders.delete('Vary');
        const cacheableClone = r2Res.clone();
        execCtx.waitUntil(
            edgeCache.put(edgeCacheKey, new Response(cacheableClone.body, { status: 200, headers: cacheHeaders })).catch(() => {})
        );
    }
    return r2Res;
}
