import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../types';
import { findLatestActiveVersion, findPublishedEntityBySlug } from '../core/dal/content-read.dal';
import { buildCanonicalUrl, encodeAsciiHeaderValue } from '../core/url';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../core/locale-utils';
import { normalizeContentVisibility } from '../../shared/route-path-utils';
import { parseJson } from '../core/utils';
import {
    buildEdgeCacheMeta,
    cloneForEdgeCache,
    finishMethodResponse,
    isTrustedSiteOriginHost,
    makeVisitorHeaders,
    trackTrustedEdgeOrigin
} from './edge-helpers';

/**
 * RFC 9110 Accept negotiation for text/markdown.
 * Never yields 406 on unknown types (e.g. RSS readers sending application/rss+xml);
 * returns true only when text/markdown is explicitly requested with q > 0 and strictly higher quality than text/html.
 */
export function prefersMarkdownAccept(acceptHeader?: string | null): boolean {
    if (!acceptHeader || !acceptHeader.toLowerCase().includes('text/markdown')) {
        return false;
    }
    let mdQ = -1;
    let htmlQ = -1;
    let wildcardQ = -1;

    for (const rawPart of acceptHeader.split(',')) {
        const part = rawPart.trim();
        if (!part) continue;
        const segments = part.split(';');
        const mediaType = (segments[0] || '').trim().toLowerCase();
        if (!mediaType) continue;
        let q = 1;
        for (let i = 1; i < segments.length; i++) {
            const kv = segments[i].trim().split('=');
            if (kv[0]?.trim().toLowerCase() === 'q' && kv[1] !== undefined) {
                const parsed = Number.parseFloat(kv[1].trim());
                if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
                    q = parsed;
                }
            }
        }
        if (mediaType === 'text/markdown') {
            if (q > mdQ) mdQ = q;
        } else if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml') {
            if (q > htmlQ) htmlQ = q;
        } else if (mediaType === '*/*' || mediaType === 'text/*') {
            if (q > wildcardQ) wildcardQ = q;
        }
    }

    if (mdQ <= 0) return false;
    const effectiveHtmlQ = htmlQ >= 0 ? htmlQ : (wildcardQ >= 0 ? wildcardQ : 0);
    return mdQ > effectiveHtmlQ;
}

export async function tryRedirectAcceptMarkdown(params: {
    c: any;
    db: D1Database;
    site: Site;
    normPath: string;
    locale: string;
    siteDefaultLocale: string;
    isPreview: boolean;
}): Promise<Response | null> {
    const { c, db, site, normPath, locale, siteDefaultLocale, isPreview } = params;
    if (isPreview || normPath === '/' || normPath.toLowerCase().endsWith('.md')) return null;
    if (!prefersMarkdownAccept(c.req.header('accept'))) return null;

    const bareSlug = normPath.replace(/^\/+|\/+$/g, '');
    if (!bareSlug) return null;

    const entity = await findPublishedEntityBySlug(
        db,
        site.id,
        bareSlug,
        locale,
        false,
        false,
        false,
        siteDefaultLocale,
        true
    );
    if (!entity || entity.type !== 'article') return null;
    const vis = normalizeContentVisibility(entity.visibility);
    if (vis !== 'public') return null;

    const targetPath = `${buildLocalizedRoutePath(normPath, locale, siteDefaultLocale)}.md`;
    // Always 302 + private no-store + Vary: Accept so Cloudflare CDN/POP never poisons HTML URLs with Markdown redirects.
    c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    c.header('Vary', 'Accept');
    return c.redirect(encodeAsciiHeaderValue(targetPath), 302);
}

export async function handleMarkdownRouteRequest(params: {
    c: any;
    db: D1Database;
    site: Site;
    normPath: string;
    locale: string;
    siteDefaultLocale: string;
    host: string;
    reqUrl: URL;
    cacheHost: string;
    edgeCache: any;
    edgeCacheKey: Request;
    executionCtx: any;
    bypassEdgeCache: boolean;
    isPreview: boolean;
    providerName: string;
    copyrightText: string;
    isWhitelabel: boolean;
    reqMethod: string;
}): Promise<Response> {
    const {
        c, db, site, normPath, locale, siteDefaultLocale, host, reqUrl,
        cacheHost, edgeCache, edgeCacheKey, executionCtx, bypassEdgeCache,
        isPreview, providerName, copyrightText, isWhitelabel, reqMethod
    } = params;

    const noStoreHeaders = (extra?: Record<string, string>) => makeVisitorHeaders(
        providerName,
        copyrightText,
        'BYPASS',
        {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'private, no-store, no-cache, must-revalidate',
            'X-Robots-Tag': 'noindex, nofollow',
            'Vary': 'Accept',
            ...(extra || {})
        },
        isWhitelabel
    );

    const strippedPath = normPath.replace(/\.md$/i, '');
    const bareSlug = strippedPath.replace(/^\/+|\/+$/g, '');
    if (!bareSlug) {
        return finishMethodResponse(reqMethod, new Response('Not Found', { status: 404, headers: noStoreHeaders() }));
    }

    const entity = await findPublishedEntityBySlug(
        db,
        site.id,
        bareSlug,
        locale,
        isPreview ? 'all' : false,
        isPreview,
        false,
        siteDefaultLocale,
        true
    );

    if (!entity || entity.type !== 'article') {
        return finishMethodResponse(reqMethod, new Response('Not Found', { status: 404, headers: noStoreHeaders() }));
    }

    const vis = normalizeContentVisibility(entity.visibility);
    if (!isPreview && vis !== 'public') {
        return finishMethodResponse(reqMethod, new Response('Not Found', { status: 404, headers: noStoreHeaders() }));
    }

    const version = await findLatestActiveVersion(db, entity.id, site.id);
    const rawBody = String(version?.content_raw || '').trim();
    const meta = parseJson<Record<string, any>>(entity.metadata, {});
    const resolvedLoc = normalizeLocaleCode(entity.locale || locale || siteDefaultLocale);
    const canonicalPath = buildLocalizedRoutePath(`/${bareSlug}`, resolvedLoc, siteDefaultLocale);
    const canonicalHost = (site.primary_domain && site.primary_domain !== '*') ? site.primary_domain : host;
    const canonicalUrl = buildCanonicalUrl(canonicalPath, canonicalHost, c);
    const tags = Array.isArray(meta?.tags) ? meta.tags.map((x: unknown) => String(x).trim()).filter(Boolean) : [];
    const publishedDate = entity.published_at || entity.created_at || '';

    const headerLines: string[] = [
        `# ${String(entity.title || bareSlug).trim()}`
    ];
    if (entity.summary && String(entity.summary).trim()) {
        headerLines.push('', `> ${String(entity.summary).trim().replace(/\r?\n+/g, ' ')}`);
    }
    const metaLines: string[] = [
        `- Canonical: ${canonicalUrl}`,
        `- Locale: ${resolvedLoc}`
    ];
    if (publishedDate) metaLines.push(`- Published: ${publishedDate}`);
    if (meta?.category) metaLines.push(`- Category: ${String(meta.category).trim()}`);
    if (tags.length > 0) metaLines.push(`- Tags: ${tags.join(', ')}`);
    headerLines.push('', ...metaLines, '', '---', '', rawBody, '');

    const markdownPayload = headerLines.join('\n');
    const canCache = !bypassEdgeCache && !isPreview && vis === 'public';
    const cdnSMaxAge = Number(site.settings?.routing?.cdn_s_maxage_seconds ?? 60);
    const safeSMaxAge = Number.isFinite(cdnSMaxAge) && cdnSMaxAge >= 0 ? Math.min(Math.round(cdnSMaxAge), 3600) : 60;
    const cacheControl = canCache
        ? (safeSMaxAge > 0
            ? `public, max-age=0, s-maxage=${safeSMaxAge}, stale-while-revalidate=86400`
            : 'public, max-age=0, must-revalidate')
        : 'private, no-store, no-cache, must-revalidate';

    const headers = makeVisitorHeaders(
        providerName,
        copyrightText,
        canCache ? 'MISS' : 'BYPASS',
        {
            'Content-Type': 'text/markdown; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'X-Robots-Tag': 'noindex, follow',
            'Cache-Control': cacheControl,
            'Vary': 'Accept'
        },
        isWhitelabel
    );

    const res = new Response(markdownPayload, { status: 200, headers });
    if (canCache && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
        executionCtx.waitUntil(
            edgeCache.put(
                edgeCacheKey,
                cloneForEdgeCache(res.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost))
            ).catch(() => {})
        );
    }
    return finishMethodResponse(reqMethod, res);
}
