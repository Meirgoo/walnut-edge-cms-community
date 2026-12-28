import type { Site } from '../types';
import {
    resolveSiteBasicWithMemoryCache,
    attachInstanceMetaToSites,
    resolveSiteBrandInfo
} from '../core/dal/site-fast.dal';
import { findSiteRouteByPath } from '../core/dal/site-routes-fast.dal';
import { getRequestDb } from '../core/dal/d1-session';
import {
    DEFAULT_DEV_HOST,
    normalizeHostKey,
    isLocalHost,
    buildForceHttpsRedirectUrl,
    encodeAsciiHeaderValue
} from '../core/url';
import { normalizeRoutePath, normalizeContentVisibility } from '../../shared/route-path-utils';
import { getEdgeCache } from '../core/platform';
import { parseJson } from '../core/utils-core';
import {
    isMachineProbePath,
    buildMachineProbe404Response,
    buildRobotsResponse,
    decodeRoutePathname,
    parseVisitorFastPathAuth,
    evaluateVisitorPathEnvelope,
    matchEdgeCacheSwrHit,
    makeVisitorHeaders,
    trackTrustedEdgeOrigin,
    cloneForEdgeCache,
    finishMethodResponse,
    serveCompiledSiteRouteHit
} from './edge-helpers';

/**
 * Cold-start minimal visitor entry executed directly from root index.tsx.
 * Serves POP EDGE-HIT/EDGE-STALE, /robots.txt, machine-probe 404s, and clean D1 site_routes HIT
 * (HTML, fallback, aggregate feeds) without parsing fast-path.ts or visitor/index.ts.
 */
export async function tryServeVisitorEdgeHitOrFastPath(c: any): Promise<Response | null> {
    const reqMethod = (c.req.method || 'GET').toUpperCase();
    if (reqMethod !== 'GET' && reqMethod !== 'HEAD') return null;

    const rawDb = c.env?.DB;
    if (!rawDb) return null;

    const { hasSessionAuth, reqUrl, bypassEdgeCache, mustDeferToVisitor } = parseVisitorFastPathAuth(c);
    if (mustDeferToVisitor) return null;

    const host = c.get('host') || DEFAULT_DEV_HOST;
    const timing = c.get('serverTiming' as any) as any;
    const edgeCache = getEdgeCache(c.env);
    let site: Site | null = (c.get('site' as any) as Site | undefined) || null;
    let prefetchedEdgeHit: Response | null | undefined = undefined;
    if (!site) {
        const tSiteStart = performance.now();
        // Overlap POP cache lookup with D1 site lookup on cold isolates while keeping authoritative site_mode/locale validation.
        const preEdgeKeyPath = normalizeRoutePath(decodeRoutePathname(reqUrl.pathname || '/'));
        const preCacheHost = normalizeHostKey(host) || reqUrl.host;
        const preEdgeKey = (!bypassEdgeCache && edgeCache)
            ? new Request(`${reqUrl.protocol}//${preCacheHost}${encodeAsciiHeaderValue(preEdgeKeyPath)}`, { method: 'GET' })
            : null;
        if (preEdgeKey && edgeCache) {
            const [resolvedSite, edgeMatch] = await Promise.all([
                resolveSiteBasicWithMemoryCache(c.get('db' as any) || rawDb, host),
                edgeCache.match(preEdgeKey).catch(() => null)
            ]);
            site = resolvedSite;
            prefetchedEdgeHit = edgeMatch || null;
        } else {
            site = await resolveSiteBasicWithMemoryCache(c.get('db' as any) || rawDb, host);
        }
        if (timing?.add) timing.add('site', performance.now() - tSiteStart);
    }
    if (!site) return null;

    site.settings = parseJson<Record<string, any>>(site.settings, {});
    c.set('site', site);

    const FORCE_HTTPS_REDIRECT_STATUS = 301 as const;
    const forceHttpsTarget = buildForceHttpsRedirectUrl(c, site, normalizeRoutePath(reqUrl.pathname || '/'));
    if (forceHttpsTarget) {
        return c.redirect(forceHttpsTarget, FORCE_HTTPS_REDIRECT_STATUS);
    }

    const rawSiteMode = site.settings?.site_mode as string | undefined;
    if (rawSiteMode === 'internal' || rawSiteMode === 'maintenance' || site.settings?.routing?.maintenance_mode === 1) {
        return null;
    }

    const envCtx = evaluateVisitorPathEnvelope(c, site, reqUrl, host);
    if (!envCtx) return null;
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
    } = envCtx;

    let executionCtx: any;
    try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }

    if (!bypassEdgeCache && isPathCanonicalMatch && edgeCache) {
        const edgeRes = await matchEdgeCacheSwrHit({
            c,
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
                if (db) {
                    executionCtx.waitUntil(
                        import('./fast-path').then((m) => m.revalidateEdgeCacheEntry({
                            c,
                            db,
                            host,
                            reqUrl,
                            cacheHost,
                            edgeCache,
                            edgeCacheKey,
                            isRobotsReq,
                            isAgg: aggMeta.isAgg,
                            hasExplicitLocalePrefix,
                            locale,
                            normPath,
                            edgeKeyPath
                        })).catch(() => {})
                    );
                }
            } : undefined
        });
        if (edgeRes) return edgeRes;
    }

    // Serve /robots.txt directly in edge-hit.ts so cold POP misses never import fast-path.ts.
    if (isRobotsReq) {
        const db = getRequestDb(c);
        if (db) {
            await attachInstanceMetaToSites(db, [site]);
            c.set('_siteMetaAttached', true);
        }
        const brandInfo = resolveSiteBrandInfo(site);
        const robotsRes = buildRobotsResponse(
            site, host, brandInfo.providerName, brandInfo.copyrightText,
            Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy), 'HIT-ROBOTS'
        );
        if (!bypassEdgeCache && edgeCache && executionCtx?.waitUntil) {
            await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
            executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(robotsRes.clone())).catch(() => {}));
        }
        return finishMethodResponse(reqMethod, robotsRes);
    }

    // Short-circuit obvious scanner/machine-probe paths (.db/.sqlite/.php/.env/.well-known/openapi.json) with 0 site_routes/system_meta reads.
    if (!aggMeta.isAgg && !hasSessionAuth && isMachineProbePath(normPath)) {
        return buildMachineProbe404Response(c, normPath, reqMethod);
    }

    // Inline clean D1 site_routes HIT (HTML/fallback/aggregates) + parallel instance meta read without loading fast-path.ts.
    if (isPathCanonicalMatch) {
        const db = getRequestDb(c);
        if (db) {
            const allowSiteRoutePersistForHost = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));
            const lookupPath = aggMeta.isAgg
                ? ((isFeedXmlReq || isRssXmlReq || isFeedJsonReq) ? localizedReqPath : normPath)
                : localizedReqPath;
            const tDbStart = performance.now();
            const [, routeRow] = await Promise.all([
                attachInstanceMetaToSites(db, [site]),
                (aggMeta.isAgg && !allowSiteRoutePersistForHost)
                    ? Promise.resolve(null)
                    : findSiteRouteByPath(db, site.id, lookupPath)
            ]);
            if (timing?.add) timing.add('db', performance.now() - tDbStart);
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
                    if (!bypassEdgeCache && edgeCache && executionCtx?.waitUntil) {
                        await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                        executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(aggRes.clone())).catch(() => {}));
                    }
                    return finishMethodResponse(reqMethod, aggRes);
                }
                return null;
            }

            if (routeRow) {
                const routeVis = normalizeContentVisibility(routeRow.visibility);
                if (
                    routeVis !== 'api_only'
                    && routeVis !== 'private'
                    && routeVis !== 'password'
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
                // Route exists in site_routes (dirty/sensitive/redirect) -> hand off directly to visitorApp without loading fast-path.ts.
                return null;
            }
        }
    }

    const { tryServeVisitorFastPath } = await import('./fast-path');
    return tryServeVisitorFastPath(c);
}
