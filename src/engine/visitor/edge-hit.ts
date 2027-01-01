import type { Site } from '../types';
import {
    peekSiteEdgeLiteFromMemoryCache,
    peekParamPageSlugsFromMemoryCache,
    probeSiteEdgeScalar,
    resolveSiteEdgeLiteWithMemoryCache,
    resolveColdVisitorEdgeBatch,
    attachInstanceMetaToSites,
    resolveSiteBrandInfo
} from '../core/dal/site-fast.dal';
import {
    findSiteRouteForServe,
    hasAnySiteRouteCandidate,
    type SiteRouteRow
} from '../core/dal/site-routes-read.dal';
import { D1_BOOKMARK_COOKIE, getRequestDb, sanitizeD1Bookmark } from '../core/dal/d1-session';
import {
    DEFAULT_DEV_HOST,
    normalizeHostKey,
    isLocalHost,
    applyPublicAssetDomainToHtml,
    encodeAsciiHeaderValue,
    sanitizeRedirectTarget
} from '../core/url';
import {
    buildLocalizedRoutePath,
    normalizeLocaleCode,
    getSiteSupportedLocales
} from '../core/locale-utils';
import {
    normalizeRoutePath,
    normalizeContentVisibility,
    matchParameterizedPagePattern
} from '../../shared/route-path-utils';
import { getEdgeCache } from '../core/platform';
import { getCookieValue } from '../core/utils-core';
import {
    EDGE_404_CACHE_TTL_SECONDS,
    buildEdgeCacheMeta,
    buildVisitorCspHeader,
    isMachineProbePath,
    buildMachineProbe404Response,
    buildRobotsResponse,
    classifyVisitorPath,
    decodeRoutePathname,
    parseVisitorFastPathAuth,
    prepareVisitorSiteEnvelope,
    serveVisitorRobotsHit,
    matchEdgeCacheSwrHit,
    tryServeZeroD1EdgeHit,
    serveEdgeHitWithScalarProbe,
    makeVisitorHeaders,
    isTrustedSiteOriginHost,
    trackTrustedEdgeOrigin,
    cloneForEdgeCache,
    finishMethodResponse,
    serveCompiledSiteRouteHit
} from './edge-helpers';

async function revalidateEdgeEntryInlineOrFastPath(params: {
    c: any;
    db: any;
    site: Site;
    metaAttached: boolean;
    host: string;
    reqUrl: URL;
    cacheHost: string;
    edgeCache: any;
    edgeCacheKey: Request;
    isRobotsReq: boolean;
    isAgg: boolean;
    aggMeta?: { contentType: string; robotsTag: string };
    isFeedLike: boolean;
    hasExplicitLocalePrefix: boolean;
    locale: string;
    siteDefaultLocale: string;
    normPath: string;
    localizedReqPath: string;
    edgeKeyPath: string;
}): Promise<void> {
    const {
        c, db, site, metaAttached, host, reqUrl, cacheHost, edgeCache, edgeCacheKey,
        isRobotsReq, isAgg, aggMeta, isFeedLike, hasExplicitLocalePrefix, locale,
        siteDefaultLocale, normPath, localizedReqPath, edgeKeyPath
    } = params;
    if (!metaAttached) {
        await attachInstanceMetaToSites(db, [site]).catch(() => {});
    }
    const bgBrand = resolveSiteBrandInfo(site);
    const bgIsWl = Boolean(bgBrand.hasStickyWhitelabel || bgBrand.hidePoweredBy);
    const bgMeta = buildEdgeCacheMeta(site, cacheHost);

    if (isRobotsReq) {
        if (!isTrustedSiteOriginHost(site, cacheHost)) return;
        const bgRobotsRes = buildRobotsResponse(site, host, bgBrand.providerName, bgBrand.copyrightText, bgIsWl, 'HIT-ROBOTS');
        trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
        await edgeCache.put(edgeCacheKey, cloneForEdgeCache(bgRobotsRes, false, site.updated_at, bgMeta)).catch(() => {});
        return;
    }

    // Evict stale /:slug.md POP entries cleanly so the next request re-renders fresh Markdown through visibility/internal gates.
    if (edgeKeyPath.toLowerCase().endsWith('.md')) {
        await edgeCache.delete(edgeCacheKey).catch(() => false);
        return;
    }

    const allowPersist = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));
    const lookupPath = isAgg
        ? (isFeedLike ? localizedReqPath : normPath)
        : localizedReqPath;
    const bgRoute = (isAgg && !allowPersist)
        ? null
        : await findSiteRouteForServe(db, site.id, lookupPath).catch(() => null);

    if (isAgg) {
        if (bgRoute && bgRoute.is_dirty === 0 && bgRoute.rendered_html && aggMeta) {
            if (isTrustedSiteOriginHost(site, cacheHost)) {
                const aggHeaders = makeVisitorHeaders(bgBrand.providerName, bgBrand.copyrightText, 'HIT', {
                    'Content-Type': aggMeta.contentType,
                    'Cache-Control': 'public, max-age=3600',
                    'X-Robots-Tag': aggMeta.robotsTag
                }, bgIsWl);
                trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                await edgeCache.put(edgeCacheKey, cloneForEdgeCache(new Response(bgRoute.rendered_html, { status: 200, headers: aggHeaders }), false, site.updated_at, bgMeta)).catch(() => {});
            }
        } else {
            await edgeCache.delete(edgeCacheKey).catch(() => false);
        }
        return;
    }

    if (bgRoute && bgRoute.is_dirty === 0 && bgRoute.rendered_html) {
        const bgVis = normalizeContentVisibility(bgRoute.visibility);
        if (bgVis === 'password' || bgVis === 'private' || bgVis === 'api_only' || (bgRoute.status_code || 200) !== 200) {
            await edgeCache.delete(edgeCacheKey).catch(() => false);
            return;
        }
        const refreshed = await serveCompiledSiteRouteHit({
            c: { req: { header: () => undefined }, env: c.env },
            site,
            routeRow: bgRoute,
            routeVis: bgVis,
            normPath,
            locale,
            siteDefaultLocale,
            localizedReqPath,
            reqUrl,
            cacheHost,
            edgeCache,
            edgeCacheKey,
            executionCtx: undefined,
            bypassEdgeCache: false,
            hasUser: false,
            providerName: bgBrand.providerName,
            copyrightText: bgBrand.copyrightText,
            isWhitelabel: bgIsWl,
            reqMethod: 'GET',
            redirectTrailingSlashIfAllowed: () => null
        });
        if (refreshed && refreshed.status === 200 && isTrustedSiteOriginHost(site, cacheHost)) {
            trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
            await edgeCache.put(edgeCacheKey, cloneForEdgeCache(refreshed, bgRoute.entity_type === 'fallback', site.updated_at, bgMeta)).catch(() => {});
            return;
        }
    }

    const { revalidateEdgeCacheEntry } = await import('./fast-path');
    await revalidateEdgeCacheEntry({
        c,
        db,
        host,
        reqUrl,
        cacheHost,
        edgeCache,
        edgeCacheKey,
        isRobotsReq,
        isAgg,
        hasExplicitLocalePrefix,
        locale,
        normPath,
        edgeKeyPath
    });
}

function clearEdgeLiteSiteOnContext(c: any, site: Site | null | undefined): void {
    if ((site as any)?.__edge_lite) {
        c.set('site', undefined);
    }
}

/**
 * Cold-start minimal visitor entry executed directly from root index.tsx.
 * 1) Cold POP EDGE-HIT within the 0-D1 trust window (60s HTML/404, 300s robots/aggregates) returns with 0 D1 queries.
 * 2) Beyond the trust window on a cold isolate, immediately serves EDGE-STALE and checks site watermark in waitUntil.
 * 3) Cold EDGE-MISS collapses narrow sites + prioritized site_routes (/path | alt-locale | /404) + param slugs + system_meta
 *    into a single unconstrained read-replica batch(), inlining HTML HIT, 301/302 redirects, and precompiled 404.
 */
export async function tryServeVisitorEdgeHitOrFastPath(c: any): Promise<Response | null> {
    const reqMethod = (c.req.method || 'GET').toUpperCase();
    if (reqMethod !== 'GET' && reqMethod !== 'HEAD') return null;

    const rawDb = c.env?.DB;
    if (!rawDb) return null;

    const { cookieHeader, hasSessionAuth, reqUrl, bypassEdgeCache, mustDeferToVisitor } = parseVisitorFastPathAuth(c);
    if (mustDeferToVisitor) return null;

    const host = c.get('host') || DEFAULT_DEV_HOST;
    const timing = c.get('serverTiming' as any) as any;
    const edgeCache = getEdgeCache(c.env);
    const preRawPathname = decodeRoutePathname(c.get('actualPath') || reqUrl.pathname || '/');
    const preCls = classifyVisitorPath(preRawPathname);
    const preIsAgg = preCls.isSitemapReq || preCls.isSearchIndexReq || preCls.isFeedXmlReq || preCls.isRssXmlReq || preCls.isFeedJsonReq || preCls.isLlmTxtReq;
    const preIsMarkdownReq = preCls.normPath.toLowerCase().endsWith('.md') && preCls.normPath.length > 4;

    // Defer explicit Accept: text/markdown negotiations on HTML URLs to visitorApp (302 no-store -> /:slug.md) without touching POP cache.
    if (!preIsMarkdownReq && !preCls.isRobotsReq && !preIsAgg && (c.req.header('accept') || '').toLowerCase().includes('text/markdown')) {
        return null;
    }

    // Short-circuit obvious scanner/machine-probe paths (.env/.git/.php/sitemap_index.xml/.well-known/*) with 0 D1 & 0 POP lookups.
    if (!preCls.isRobotsReq && !preIsAgg && !hasSessionAuth && isMachineProbePath(preCls.normPath)) {
        return buildMachineProbe404Response(c, preCls.normPath, reqMethod);
    }

    const preEdgeKeyPath = normalizeRoutePath(decodeRoutePathname(reqUrl.pathname || '/'));
    const preCacheHost = normalizeHostKey(host) || reqUrl.host;
    const preEdgeKey = (!bypassEdgeCache && edgeCache)
        ? new Request(`${reqUrl.protocol}//${preCacheHost}${encodeAsciiHeaderValue(preEdgeKeyPath)}`, { method: 'GET' })
        : null;

    let executionCtx: any;
    try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }

    let prefetchedEdgeHit: Response | null | undefined = undefined;
    if (preEdgeKey && edgeCache) {
        prefetchedEdgeHit = (await edgeCache.match(preEdgeKey).catch(() => null)) || null;
    }

    const hasExplicitBookmark = Boolean(
        sanitizeD1Bookmark(c.req.header('x-d1-bookmark'))
        || getCookieValue(cookieHeader, D1_BOOKMARK_COOKIE)
    );
    const directUnconstrainedRawDb = (!hasExplicitBookmark && !c.get('d1Session')) ? rawDb : null;

    const existingCtxSite = (c.get('site' as any) as Site | undefined) || null;
    const memSite = existingCtxSite || peekSiteEdgeLiteFromMemoryCache(c.get('db' as any) || rawDb, host, preCls.isRobotsReq);

    // Path A + Path B for cold POP cache hits:
    // 1) Within configurable 0-D1 trust window (default 60s HTML/404, >=300s aggregates, 6h /robots.txt; 0 disables) -> 0 D1 queries.
    // 2) Beyond the window -> synchronous 6-scalar zero-JSON.parse probe (Path B) returning EDGE-HIT (200/304) with 0 waitUntil/clone/put when unchanged,
    //    or immediately blocking maintenance/internal mode on the very first request.
    if (prefetchedEdgeHit && !memSite && !bypassEdgeCache && edgeCache && preEdgeKey) {
        const zeroD1Res = tryServeZeroD1EdgeHit({
            c,
            host,
            reqUrl,
            reqMethod,
            prefetchedEdgeHit,
            preRawPathname,
            timing
        });
        if (zeroD1Res) return zeroD1Res;

        const tProbeStart = performance.now();
        const probeDb = directUnconstrainedRawDb ? rawDb : (getRequestDb(c) || rawDb);
        const scalarProbe = await probeSiteEdgeScalar(probeDb, host, { directUnconstrainedRawDb });
        if (timing?.add) timing.add('site', performance.now() - tProbeStart);
        if (scalarProbe) {
            const probeOutcome = serveEdgeHitWithScalarProbe({
                c,
                probe: scalarProbe,
                host,
                reqUrl,
                reqMethod,
                edgeCacheKey: preEdgeKey,
                prefetchedEdgeHit,
                preRawPathname,
                timing,
                onStale: executionCtx?.waitUntil ? (staleMeta) => {
                    executionCtx.waitUntil((async () => {
                        const bgDb = getRequestDb(c) || rawDb;
                        const bgSite = await resolveSiteEdgeLiteWithMemoryCache(bgDb, host, {
                            includeRobotsTxt: staleMeta.isRobotsReq,
                            directUnconstrainedRawDb
                        });
                        if (!bgSite) {
                            await edgeCache.delete(preEdgeKey).catch(() => false);
                            return;
                        }
                        const bgDefaultRobots = bgSite.settings?.seo?.robots || 'index, follow';
                        const bgAggMeta = staleMeta.isAgg ? {
                            contentType: preCls.isLlmTxtReq
                                ? 'text/plain; charset=utf-8'
                                : preCls.isSearchIndexReq
                                    ? 'application/json; charset=utf-8'
                                    : preCls.isFeedJsonReq
                                        ? 'application/feed+json; charset=utf-8'
                                        : (preCls.isFeedXmlReq || preCls.isRssXmlReq)
                                            ? 'application/rss+xml; charset=utf-8'
                                            : 'application/xml; charset=utf-8',
                            robotsTag: preCls.isSearchIndexReq ? 'noindex, follow' : bgDefaultRobots
                        } : undefined;
                        await revalidateEdgeEntryInlineOrFastPath({
                            c,
                            db: bgDb,
                            site: bgSite,
                            metaAttached: Boolean((bgSite as any).__instance_meta_attached),
                            host,
                            reqUrl,
                            cacheHost: preCacheHost,
                            edgeCache,
                            edgeCacheKey: preEdgeKey,
                            isRobotsReq: staleMeta.isRobotsReq,
                            isAgg: staleMeta.isAgg,
                            aggMeta: bgAggMeta,
                            isFeedLike: preCls.isFeedXmlReq || preCls.isRssXmlReq || preCls.isFeedJsonReq,
                            hasExplicitLocalePrefix: staleMeta.hasExplicitLocalePrefix,
                            locale: staleMeta.locale,
                            siteDefaultLocale: staleMeta.defaultLocale,
                            normPath: staleMeta.normPath,
                            localizedReqPath: staleMeta.localizedReqPath,
                            edgeKeyPath: staleMeta.edgeKeyPath
                        });
                    })().catch(() => {}));
                } : undefined
            });
            if (probeOutcome.response) return probeOutcome.response;
            if (probeOutcome.evictAndDefer) {
                if (executionCtx?.waitUntil) {
                    executionCtx.waitUntil(edgeCache.delete(preEdgeKey).catch(() => false));
                } else {
                    await edgeCache.delete(preEdgeKey).catch(() => false);
                }
                return null;
            }
        }
    }

    let site: Site | null = memSite;
    let batchRouteRow: SiteRouteRow | null | undefined = undefined;
    let batchFallback404Row: SiteRouteRow | null = null;
    let batchHasAltLocaleMatch = false;
    let batchParamSlugs: string[] | undefined = undefined;
    let batchRouteQueried = false;
    let batchMetaAttached = Boolean((site as any)?.__instance_meta_attached);

    if (!site) {
        const tSiteStart = performance.now();
        const db = directUnconstrainedRawDb ? rawDb : (getRequestDb(c) || rawDb);
        if (prefetchedEdgeHit) {
            site = await resolveSiteEdgeLiteWithMemoryCache(db, host, {
                includeRobotsTxt: preCls.isRobotsReq,
                directUnconstrainedRawDb
            });
        } else {
            const firstSeg = (reqUrl.pathname || '/').split('/')[1]?.toLowerCase() || '';
            const hasLocaleSeg = Boolean(c.get('locale') && firstSeg);
            const fallback404Paths = !preCls.isRobotsReq && !preIsAgg
                ? (hasLocaleSeg ? [`/${firstSeg}/404`, '/404'] : ['/404'])
                : [];
            const altLocalePath = (!preCls.isRobotsReq && !preIsAgg && hasLocaleSeg && preCls.normPath !== preEdgeKeyPath)
                ? preCls.normPath
                : null;
            const coldBatch = await resolveColdVisitorEdgeBatch(db, host, preEdgeKeyPath, {
                includeRoute: !preCls.isRobotsReq,
                includeInstanceMeta: true,
                includeRobotsTxt: preCls.isRobotsReq,
                fallback404Paths,
                altLocalePath,
                includeParamSlugs: !preCls.isRobotsReq && !preIsAgg && !hasSessionAuth,
                directUnconstrainedRawDb
            });
            site = coldBatch.site;
            batchRouteRow = coldBatch.routeRow;
            batchFallback404Row = coldBatch.fallback404Row || null;
            batchHasAltLocaleMatch = Boolean(coldBatch.hasAltLocaleMatch);
            batchParamSlugs = coldBatch.paramSlugs;
            batchRouteQueried = coldBatch.routeQueried;
            batchMetaAttached = coldBatch.metaAttached;
        }
        if (timing?.add) timing.add('site', performance.now() - tSiteStart);
    }
    if (!site) return null;
    if (batchMetaAttached) {
        c.set('_siteMetaAttached', true);
    }

    const prep = prepareVisitorSiteEnvelope(c, site, reqUrl, host);
    if (prep.redirect) return prep.redirect;
    if (!prep.envCtx) {
        clearEdgeLiteSiteOnContext(c, site);
        return null;
    }
    const {
        siteDefaultLocale,
        hasExplicitLocalePrefix,
        locale,
        isFeedXmlReq,
        isRssXmlReq,
        isFeedJsonReq,
        isRobotsReq,
        normPath,
        aggMeta,
        localizedReqPath,
        edgeKeyPath,
        isPathCanonicalMatch,
        redirectTrailingSlashIfAllowed,
        cacheHost,
        edgeCacheKey
    } = prep.envCtx;

    if (!bypassEdgeCache && isPathCanonicalMatch && edgeCache) {
        const edgeRes = await matchEdgeCacheSwrHit({
            c,
            site,
            reqMethod,
            edgeCache,
            edgeCacheKey,
            prefetchedEdgeHit,
            isRobotsReq,
            isAgg: aggMeta.isAgg,
            redirectTrailingSlashIfAllowed,
            timing,
            onStale: executionCtx?.waitUntil ? () => {
                const db = getRequestDb(c);
                if (!db) return;
                executionCtx.waitUntil(revalidateEdgeEntryInlineOrFastPath({
                    c,
                    db,
                    site: site!,
                    metaAttached: batchMetaAttached,
                    host,
                    reqUrl,
                    cacheHost,
                    edgeCache,
                    edgeCacheKey,
                    isRobotsReq,
                    isAgg: aggMeta.isAgg,
                    aggMeta,
                    isFeedLike: isFeedXmlReq || isRssXmlReq || isFeedJsonReq,
                    hasExplicitLocalePrefix,
                    locale,
                    siteDefaultLocale,
                    normPath,
                    localizedReqPath,
                    edgeKeyPath
                }).catch(() => {}));
            } : undefined
        });
        if (edgeRes) return edgeRes;
    }

    // Serve /robots.txt directly in edge-hit.ts so cold POP misses never import fast-path.ts.
    if (isRobotsReq) {
        if (!batchMetaAttached) {
            const db = getRequestDb(c);
            if (db) {
                await attachInstanceMetaToSites(db, [site]);
                c.set('_siteMetaAttached', true);
            }
        }
        const brandInfo = resolveSiteBrandInfo(site);
        return serveVisitorRobotsHit({
            site,
            host,
            reqUrl,
            cacheHost,
            edgeCache,
            edgeCacheKey,
            executionCtx,
            bypassEdgeCache,
            reqMethod,
            providerName: brandInfo.providerName,
            copyrightText: brandInfo.copyrightText,
            isWhitelabel: Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy)
        });
    }

    // Serve IndexNow root key verification file (/{key}.txt) directly in edge-hit.ts with POP caching.
    if (!hasExplicitLocalePrefix && normPath.length >= 13 && normPath.endsWith('.txt')) {
        const idxKey = String(site.settings?.seo?.indexnow_key || '').trim();
        if (idxKey && /^[a-zA-Z0-9-]{8,128}$/.test(idxKey) && normPath === `/${idxKey}.txt`) {
            const idxHeaders = new Headers({
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'public, max-age=3600',
                'X-Content-Type-Options': 'nosniff',
                'X-Robots-Tag': 'noindex',
                'X-Edge-Cache': 'MISS'
            });
            const idxRes = new Response(idxKey, { status: 200, headers: idxHeaders });
            if (edgeCache && !bypassEdgeCache && reqMethod === 'GET' && executionCtx?.waitUntil) {
                trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                const cacheClone = cloneForEdgeCache(idxRes.clone(), false, site.updated_at, {
                    forceHttps: site.settings?.routing?.force_https !== false,
                    swrTtlSeconds: site.settings?.routing?.edge_swr_ttl_seconds,
                    zeroD1TtlSeconds: site.settings?.routing?.edge_zero_d1_ttl_seconds,
                    defaultLocale: siteDefaultLocale
                });
                executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cacheClone).catch(() => {}));
            }
            return finishMethodResponse(reqMethod, idxRes);
        }
    }

    // Inline clean D1 site_routes HIT (HTML/fallback/aggregates/redirects/precompiled 404) without loading fast-path.ts.
    if (isPathCanonicalMatch) {
        const db = getRequestDb(c);
        if (db) {
            const allowSiteRoutePersistForHost = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));
            const lookupPath = aggMeta.isAgg
                ? ((isFeedXmlReq || isRssXmlReq || isFeedJsonReq) ? localizedReqPath : normPath)
                : localizedReqPath;
            const canReuseBatchRoute = batchRouteQueried && lookupPath === preEdgeKeyPath;
            let routeRow: SiteRouteRow | null;
            if (canReuseBatchRoute && batchMetaAttached) {
                routeRow = (aggMeta.isAgg && !allowSiteRoutePersistForHost) ? null : (batchRouteRow ?? null);
            } else {
                const tDbStart = performance.now();
                const [, fetchedRoute] = await Promise.all([
                    batchMetaAttached ? Promise.resolve() : attachInstanceMetaToSites(db, [site]),
                    canReuseBatchRoute
                        ? Promise.resolve((aggMeta.isAgg && !allowSiteRoutePersistForHost) ? null : (batchRouteRow ?? null))
                        : ((aggMeta.isAgg && !allowSiteRoutePersistForHost)
                            ? Promise.resolve(null)
                            : findSiteRouteForServe(db, site.id, lookupPath))
                ]);
                if (timing?.add) timing.add('db', performance.now() - tDbStart);
                routeRow = fetchedRoute;
            }
            c.set('_siteMetaAttached', true);
            if (!aggMeta.isAgg) {
                c.set('_fastRouteRow', routeRow);
            }

            const brandInfo = resolveSiteBrandInfo(site);
            const providerName = brandInfo.providerName;
            const copyrightText = brandInfo.copyrightText;
            const isWhitelabel = Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy);

            if (aggMeta.isAgg) {
                if (routeRow && routeRow.is_dirty === 0 && routeRow.rendered_html) {
                    const aggHeaders = makeVisitorHeaders(providerName, copyrightText, 'HIT', {
                        'Content-Type': aggMeta.contentType,
                        'Cache-Control': 'public, max-age=3600',
                        'X-Robots-Tag': aggMeta.robotsTag
                    }, isWhitelabel);
                    const aggRes = new Response(routeRow.rendered_html, { status: 200, headers: aggHeaders });
                    if (!bypassEdgeCache && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
                        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                        executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(aggRes.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost))).catch(() => {}));
                    }
                    return finishMethodResponse(reqMethod, aggRes);
                }
                clearEdgeLiteSiteOnContext(c, site);
                return null;
            }

            if (routeRow) {
                const routeVis = normalizeContentVisibility(routeRow.visibility);
                const isSensitiveVis = routeVis === 'api_only' || routeVis === 'private' || routeVis === 'password';
                if (!isSensitiveVis && (routeRow.entity_type === 'redirect' || routeRow.status_code === 301 || routeRow.status_code === 302)) {
                    const code = (routeRow.status_code === 301 ? 301 : 302) as 301 | 302;
                    const slashRedirect = redirectTrailingSlashIfAllowed(code !== 301);
                    if (slashRedirect) return slashRedirect;
                    const safeTarget = sanitizeRedirectTarget(routeRow.redirect_target || '/', '/');
                    if (normalizeRoutePath(safeTarget) !== localizedReqPath) {
                        if (code !== 301) {
                            c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
                        }
                        return c.redirect(encodeAsciiHeaderValue(safeTarget), code);
                    }
                }
                if (
                    !isSensitiveVis
                    && routeRow.entity_type !== 'redirect'
                    && routeRow.status_code !== 301
                    && routeRow.status_code !== 302
                ) {
                    const hitRes = await serveCompiledSiteRouteHit({
                        c, site, routeRow, routeVis, normPath, locale, siteDefaultLocale,
                        localizedReqPath, reqUrl, cacheHost, edgeCache, edgeCacheKey, executionCtx,
                        bypassEdgeCache, hasUser: false, providerName, copyrightText, isWhitelabel,
                        reqMethod, redirectTrailingSlashIfAllowed
                    });
                    if (hitRes) return hitRes;
                }
                // Route exists in site_routes (dirty/sensitive/self-redirect) -> hand off to visitorApp with full Site.
                clearEdgeLiteSiteOnContext(c, site);
                return null;
            }

            // Inline confirmed precompiled 404 under route_source_of_truth without loading 55KB fast-path.ts.
            if (!preIsMarkdownReq && !hasSessionAuth && site.settings?.routing?.route_source_of_truth !== false) {
                const isPagedSuffixPath = /^\/(?:.+\/)?page\/\d+$/i.test(normPath);
                const knownParamSlugs = batchParamSlugs ?? peekParamPageSlugsFromMemoryCache(site.id);
                const matchesParamPage = knownParamSlugs
                    ? knownParamSlugs.some((slug) => matchParameterizedPagePattern(slug, normPath).matched)
                    : true;
                if (!isPagedSuffixPath && !batchHasAltLocaleMatch && !matchesParamPage) {
                    const supportedLocales = getSiteSupportedLocales(site);
                    let hasAlternateLocaleRoute = false;
                    if ((supportedLocales.length > 1 || hasExplicitLocalePrefix) && normPath !== '/404') {
                        const checkedPaths = new Set<string>([lookupPath]);
                        if (hasExplicitLocalePrefix && normPath !== preEdgeKeyPath && canReuseBatchRoute) {
                            checkedPaths.add(normPath);
                        }
                        const remainingAltPaths = Array.from(new Set([
                            normPath,
                            ...supportedLocales.map((loc) => buildLocalizedRoutePath(normPath, loc, siteDefaultLocale))
                        ])).filter((p) => !checkedPaths.has(p));
                        if (remainingAltPaths.length > 0) {
                            hasAlternateLocaleRoute = await hasAnySiteRouteCandidate(db, site.id, remainingAltPaths);
                        }
                    }
                    if (!hasAlternateLocaleRoute) {
                        const localized404Path = buildLocalizedRoutePath('/404', locale, siteDefaultLocale);
                        let row404 = batchFallback404Row;
                        if (!row404 && !canReuseBatchRoute) {
                            row404 = (localized404Path !== '/404'
                                ? await findSiteRouteForServe(db, site.id, localized404Path)
                                : null) || await findSiteRouteForServe(db, site.id, '/404');
                        }
                        const routeMatchesLocale = !row404?.locale
                            || normalizeLocaleCode(row404.locale).toLowerCase() === normalizeLocaleCode(locale).toLowerCase();
                        if (row404 && routeMatchesLocale && row404.rendered_html && row404.is_dirty === 0) {
                            const hasTrailingSlash = (reqUrl.pathname || '/').length > 1 && (reqUrl.pathname || '/').endsWith('/');
                            const errHeaders = makeVisitorHeaders(providerName, copyrightText, 'HIT', {
                                'Content-Type': 'text/html; charset=utf-8',
                                'X-Content-Type-Options': 'nosniff',
                                'X-Robots-Tag': 'noindex, nofollow',
                                'Cache-Control': 'public, max-age=60',
                                'Content-Security-Policy': buildVisitorCspHeader(site)
                            }, isWhitelabel);
                            const res404 = new Response(
                                applyPublicAssetDomainToHtml(row404.rendered_html, c.env?.PUBLIC_ASSETS_DOMAIN),
                                { status: 404, headers: errHeaders }
                            );
                            // Cache precompiled 404 for 60s only on clean queryless, non-trailing-slash URLs to block random-query scan poisoning.
                            if (!bypassEdgeCache && !reqUrl.search && !hasTrailingSlash && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
                                await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                                executionCtx.waitUntil(edgeCache.put(
                                    edgeCacheKey,
                                    cloneForEdgeCache(res404.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost, { storageMaxAgeSeconds: EDGE_404_CACHE_TTL_SECONDS }))
                                ).catch(() => {}));
                            }
                            return finishMethodResponse(reqMethod, res404);
                        }
                    }
                }
            }
        }
    }

    clearEdgeLiteSiteOnContext(c, site);
    if (preIsMarkdownReq) return null;
    const { tryServeVisitorFastPath } = await import('./fast-path');
    return tryServeVisitorFastPath(c);
}
