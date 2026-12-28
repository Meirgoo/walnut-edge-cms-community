import { resolveMediaVariantR2Key } from './core/url';
import { getEdgeCache } from './core/platform';

export async function serveR2MediaAsset(c: any, r2Key: string): Promise<Response> {
    if (r2Key.includes('\0') || r2Key.includes('%00')) {
        return c.text('Bad Request: Invalid path characters', 400);
    }

    let decoded = r2Key;
    try {
        decoded = decodeURIComponent(r2Key);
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
                    const headers304 = new Headers(edgeHit.headers);
                    headers304.set('X-Edge-Cache', 'HIT-304');
                    return new Response(null, { status: 304, headers: headers304 });
                }
                const hitHeaders = new Headers(edgeHit.headers);
                hitHeaders.set('X-Edge-Cache', 'HIT');
                return new Response(reqMethod === 'HEAD' ? null : edgeHit.body, {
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

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    // Only content/* (immutable unique keys) or explicitly versioned ?v= assets qualify for 1-year immutable caching across POPs.
    const isImmutableR2Url = cleanKey.startsWith('content/') || Boolean(c.req.query('v'));
    headers.set('Cache-Control', isImmutableR2Url ? 'public, max-age=31536000, immutable' : 'public, max-age=300, s-maxage=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (cleanKey.startsWith('content/')) {
        headers.set('Vary', 'Accept');
        headers.set('X-Media-Variant', servedVariant);
        const contentTypeLower = (headers.get('content-type') || '').toLowerCase();
        const isActiveNonRaster = /\.(?:svg|html?|xhtml|xml|pdf)$/i.test(cleanKey)
            || contentTypeLower.includes('svg')
            || contentTypeLower.includes('html')
            || contentTypeLower.includes('xml')
            || contentTypeLower.includes('pdf');
        if (isActiveNonRaster && !headers.has('content-disposition')) {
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
    if (edgeCache && edgeCacheKey && reqMethod === 'GET' && execCtx?.waitUntil) {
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
