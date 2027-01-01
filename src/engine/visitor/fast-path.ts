import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../types';
import {
    resolveSiteBasicWithMemoryCache,
    resolveSiteWithMemoryCache,
    attachInstanceMetaToSites,
    resolveSiteBrandInfo,
    resolveSitePublicName
} from '../core/dal/site-fast.dal';
import {
    findSiteRouteByPath,
    findSiteRouteCandidatesByPaths,
    findPublishedParameterizedPageSlugsCached,
    persistEdgeOriginIfNeeded,
    buildUpsertSiteRouteStatement,
    buildCompiledSiteRoutePersistStatement,
    type SiteRouteRow
} from '../core/dal/site-routes-fast.dal';
import { getRequestDb, getRequestEnv } from '../core/dal/d1-session';
import {
    DEFAULT_DEV_HOST,
    isLocalHost,
    buildForceHttpsRedirectUrl,
    applyPublicAssetDomainToHtml,
    encodeAsciiHeaderValue
} from '../core/url';
import {
    buildLocalizedRoutePath,
    normalizeLocaleCode,
    getSiteSupportedLocales
} from '../core/locale-utils';
import { normalizeRoutePath, normalizeContentVisibility, matchParameterizedPagePattern } from '../../shared/route-path-utils';
import { getEdgeCache } from '../core/platform';
import {
    parseJson,
    resolveMostRestrictiveRobots
} from '../core/utils-core';
import {
    VISITOR_CSP_TAIL,
    VISITOR_CSP_HEADER,
    EDGE_SWR_FRESH_MS,
    EDGE_SWR_GRACE_MS,
    DEFAULT_HTML_CACHE_CONTROL,
    DISCOVERY_SYSTEM_FILE_PATHS,
    isMachineProbePath,
    buildMachineProbe404Response,
    buildRobotsResponse,
    parseVisitorFastPathAuth,
    evaluateVisitorPathEnvelope,
    prepareVisitorSiteEnvelope,
    serveVisitorRobotsHit,
    buildVisitorCspHeader,
    isTrustedSiteOriginHost,
    trackTrustedEdgeOrigin as recordTrustedEdgeOriginInMemory,
    sanitizeHeaderBrand,
    makeVisitorHeaders,
    makeHtmlHeaders,
    buildHtmlCacheControl,
    extractMetaRobotsTag,
    buildEdgeCacheMeta,
    cloneForEdgeCache,
    decodeRoutePathname,
    resolveAggregateMeta,
    finishMethodResponse,
    classifyVisitorPath,
    buildVisitorRouteContext,
    matchEdgeCacheSwrHit,
    serveCompiledSiteRouteHit
} from './edge-helpers';

export async function trackTrustedEdgeOrigin(
    site: Site,
    protocol: string,
    cacheHost: string,
    db?: any,
    persistToDb = false
): Promise<void> {
    const isNewOrigin = recordTrustedEdgeOriginInMemory(site, protocol, cacheHost);
    if (persistToDb && db && isNewOrigin && !isLocalHost(cacheHost)) {
        await persistEdgeOriginIfNeeded(db, site.id, `${protocol}//${cacheHost}`).catch(() => {});
    }
}

// Abort async route persistence if a concurrent mutation deleted the route or marked it dirty mid-render.
export async function hasConcurrentRouteInvalidation(
    db: D1Database,
    siteId: string,
    path: string,
    snapshotRoute: SiteRouteRow | null | undefined
): Promise<boolean> {
    const latest = await findSiteRouteByPath(db, siteId, path).catch(() => null);
    if (!latest) return Boolean(snapshotRoute);
    if (!snapshotRoute) return latest.is_dirty === 1;
    return latest.is_dirty === 1 && (latest.version !== (snapshotRoute.version || 0) || snapshotRoute.is_dirty === 0);
}

export {
    VISITOR_CSP_TAIL,
    VISITOR_CSP_HEADER,
    EDGE_SWR_FRESH_MS,
    EDGE_SWR_GRACE_MS,
    DEFAULT_HTML_CACHE_CONTROL,
    DISCOVERY_SYSTEM_FILE_PATHS,
    buildRobotsResponse,
    buildVisitorCspHeader,
    isTrustedSiteOriginHost,
    sanitizeHeaderBrand,
    makeVisitorHeaders,
    makeHtmlHeaders,
    buildHtmlCacheControl,
    extractMetaRobotsTag,
    buildEdgeCacheMeta,
    cloneForEdgeCache,
    decodeRoutePathname,
    classifyVisitorPath,
    buildVisitorRouteContext,
    serveCompiledSiteRouteHit
};

export async function revalidateEdgeCacheEntry(params: {
    c: any;
    db: D1Database;
    host: string;
    reqUrl: URL;
    cacheHost: string;
    edgeCache: any;
    edgeCacheKey: Request;
    isRobotsReq: boolean;
    isAgg?: boolean;
    hasExplicitLocalePrefix: boolean;
    locale: string;
    normPath: string;
    edgeKeyPath: string;
}): Promise<void> {
    const { c, db, host, reqUrl, cacheHost, edgeCache, edgeCacheKey, isRobotsReq, isAgg, hasExplicitLocalePrefix, locale, normPath, edgeKeyPath } = params;
    const evictEdgeEntry = () => edgeCache.delete(edgeCacheKey).catch(() => false);
    try {
        const bgSite = await resolveSiteWithMemoryCache(db, host);
        if (!bgSite) { await evictEdgeEntry(); return; }
        bgSite.settings = parseJson<Record<string, any>>(bgSite.settings, {});
        const bgRawMode = bgSite.settings?.site_mode as string | undefined;
        if (bgRawMode === 'internal' || bgRawMode === 'maintenance' || bgSite.settings?.routing?.maintenance_mode === 1) {
            await evictEdgeEntry();
            return;
        }
        const bgBrand = resolveSiteBrandInfo(bgSite);
        const bgIsWl = Boolean(bgBrand.hasStickyWhitelabel || bgBrand.hidePoweredBy);
        if (isRobotsReq) {
            if (!isTrustedSiteOriginHost(bgSite, cacheHost)) return;
            const bgRobotsRes = buildRobotsResponse(bgSite, host, bgBrand.providerName, bgBrand.copyrightText, bgIsWl, 'HIT-ROBOTS');
            await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
            await edgeCache.put(edgeCacheKey, cloneForEdgeCache(bgRobotsRes, false, bgSite.updated_at, buildEdgeCacheMeta(bgSite, cacheHost)));
            return;
        }
        if (normPath.toLowerCase().endsWith('.md') && normPath.length > 4) {
            await evictEdgeEntry();
            return;
        }
        const bgCsp = buildVisitorCspHeader(bgSite);
        const bgSiteDefaultLocale = bgSite.default_locale || 'zh-CN';
        const bgLocale = hasExplicitLocalePrefix ? locale : bgSiteDefaultLocale;
        const bgLocalizedPath = buildLocalizedRoutePath(normPath, bgLocale, bgSiteDefaultLocale);
        if (bgLocalizedPath !== edgeKeyPath) {
            await evictEdgeEntry();
            return;
        }
        const bgAllowPersist = !((bgSite.primary_domain === '*' || isLocalHost(bgSite.primary_domain)) && !isLocalHost(host));
        const bgDefaultRobots = bgSite.settings?.seo?.robots || 'index, follow';
        if (isAgg) {
            const bgCls = classifyVisitorPath(normPath);
            const bgAggMeta = resolveAggregateMeta(
                bgCls.isSitemapReq, bgCls.isSearchIndexReq, bgCls.isFeedXmlReq, bgCls.isRssXmlReq, bgCls.isFeedJsonReq, bgCls.isLlmTxtReq, bgDefaultRobots
            );
            const bgAggPath = (bgCls.isFeedXmlReq || bgCls.isRssXmlReq || bgCls.isFeedJsonReq) ? bgLocalizedPath : normPath;
            const bgAggRoute = bgAllowPersist ? await findSiteRouteByPath(db, bgSite.id, bgAggPath) : null;
            if (bgAggRoute && bgAggRoute.is_dirty === 0 && bgAggRoute.rendered_html) {
                const bgAggHeaders = makeVisitorHeaders(bgBrand.providerName, bgBrand.copyrightText, 'HIT', {
                    'Content-Type': bgAggMeta.contentType,
                    'Cache-Control': 'public, max-age=3600',
                    'X-Robots-Tag': bgAggMeta.robotsTag
                }, bgIsWl);
                if (isTrustedSiteOriginHost(bgSite, cacheHost)) {
                    await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
                    await edgeCache.put(edgeCacheKey, cloneForEdgeCache(new Response(bgAggRoute.rendered_html, { status: 200, headers: bgAggHeaders }), false, bgSite.updated_at, buildEdgeCacheMeta(bgSite, cacheHost)));
                }
            } else {
                await evictEdgeEntry();
            }
            return;
        }
        const bgRoute = await findSiteRouteByPath(db, bgSite.id, bgLocalizedPath);
        if (bgRoute && normalizeLocaleCode(bgRoute.locale || bgSiteDefaultLocale) === normalizeLocaleCode(bgLocale) && bgRoute.is_dirty === 0 && bgRoute.rendered_html) {
            const bgRouteVis = normalizeContentVisibility(bgRoute.visibility);
            if (bgRouteVis === 'password' || bgRouteVis === 'private' || bgRouteVis === 'api_only' || (bgRoute.status_code || 200) !== 200) {
                await evictEdgeEntry();
                return;
            }
            const bgIsFallback = bgRoute.entity_type === 'fallback';
            const bgVer = `v${bgRoute.version || 1}_${String(bgRoute.updated_at || bgSite.updated_at || '1').replace(/\s+/g, '_')}`;
            const bgEtag = encodeAsciiHeaderValue(`W/"${bgSite.id}-${bgLocalizedPath}-${bgVer}"`);
            let bgRobots = extractMetaRobotsTag(bgRoute.rendered_html, bgDefaultRobots);
            if (bgRouteVis === 'unlisted' || bgIsFallback) {
                bgRobots = resolveMostRestrictiveRobots(bgRobots, 'noindex, follow');
            }
            const bgHtml = applyPublicAssetDomainToHtml(bgRoute.rendered_html, c.env?.PUBLIC_ASSETS_DOMAIN);
            const bgRes = new Response(bgHtml, {
                status: 200,
                headers: makeHtmlHeaders(bgBrand.providerName, bgBrand.copyrightText, 'HIT', bgEtag, bgRoute.version || 1, false, bgIsWl, bgRobots, bgCsp, buildHtmlCacheControl(bgSite))
            });
            if (isTrustedSiteOriginHost(bgSite, cacheHost)) {
                await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
                await edgeCache.put(edgeCacheKey, cloneForEdgeCache(bgRes, bgIsFallback, bgSite.updated_at, buildEdgeCacheMeta(bgSite, cacheHost)));
            }
            return;
        }
        const { renderDynamicVisitorPage } = await import('../render/dynamic-renderer');
        const bgRendered = await renderDynamicVisitorPage(db, bgSite, normPath, host, bgLocale, undefined, false, undefined, {
            requestPath: edgeKeyPath,
            hasExplicitLocalePrefix,
            env: getRequestEnv(c)
        });
        const bgVis = normalizeContentVisibility(bgRendered.visibility);
        const isCacheableBg = Boolean(
            !bgRendered.redirectUrl &&
            !bgRendered.noCache &&
            !bgRendered.passwordRequired &&
            bgRendered.status === 200 &&
            bgRendered.html &&
            bgVis !== 'password' &&
            bgVis !== 'private' &&
            bgVis !== 'api_only'
        );
        if (!isCacheableBg) {
            await evictEdgeEntry();
            return;
        }
        const nextV = (bgRoute?.version || 0) + 1;
        const bgEtag = encodeAsciiHeaderValue(`W/"${bgSite.id}-${bgLocalizedPath}-v${nextV}_${new Date().toISOString()}"`);
        let bgRobots = extractMetaRobotsTag(bgRendered.html, bgDefaultRobots);
        if (bgVis === 'unlisted') {
            bgRobots = resolveMostRestrictiveRobots(bgRobots, 'noindex, follow');
        }
        const bgHtml = applyPublicAssetDomainToHtml(bgRendered.html, c.env?.PUBLIC_ASSETS_DOMAIN);
        const bgRes = new Response(bgHtml, {
            status: bgRendered.status,
            headers: makeHtmlHeaders(bgBrand.providerName, bgBrand.copyrightText, 'MISS', bgEtag, nextV, false, bgIsWl, bgRobots, bgCsp, buildHtmlCacheControl(bgSite))
        });
        if (await hasConcurrentRouteInvalidation(db, bgSite.id, bgLocalizedPath, bgRoute)) {
            await evictEdgeEntry();
            return;
        }
        const bgPersisted = buildCompiledSiteRoutePersistStatement(db, {
            siteId: bgSite.id,
            siteName: resolveSitePublicName(bgSite),
            path: bgLocalizedPath,
            existingRoute: bgRoute,
            fallbackLocale: bgLocale,
            allowPersist: bgAllowPersist,
            renderResult: bgRendered
        });
        if (bgPersisted.action === 'upsert' && bgPersisted.statement) {
            await bgPersisted.statement.run();
        }
        if (isTrustedSiteOriginHost(bgSite, cacheHost)) {
            await trackTrustedEdgeOrigin(bgSite, reqUrl.protocol, cacheHost);
            await edgeCache.put(edgeCacheKey, cloneForEdgeCache(bgRes, Boolean(bgRendered.isTranslationFallback), bgSite.updated_at, buildEdgeCacheMeta(bgSite, cacheHost)));
        }
    } catch {}
}

export async function tryServeVisitorFastPath(c: any): Promise<Response | null> {
    if (c.get('_fastPathChecked')) return null;
    c.set('_fastPathChecked', true);

    const reqMethod = (c.req.method || 'GET').toUpperCase();
    if (reqMethod !== 'GET' && reqMethod !== 'HEAD') return null;

    const db = getRequestDb(c);
    if (!db) return null;

    const { hasSessionAuth, reqUrl, bypassEdgeCache, mustDeferToVisitor } = parseVisitorFastPathAuth(c);
    if (mustDeferToVisitor) return null;

    const host = c.get('host') || DEFAULT_DEV_HOST;
    const timing = c.get('serverTiming' as any) as any;
    const rawCtxSite = (c.get('site' as any) as Site | undefined) || null;
    let site: Site | null = (rawCtxSite && !(rawCtxSite as any).__edge_lite) ? rawCtxSite : null;
    if (!site) {
        const tSiteStart = performance.now();
        site = await resolveSiteBasicWithMemoryCache(db, host);
        if (timing?.add) timing.add('site', performance.now() - tSiteStart);
    }
    if (!site) return null;

    const prep = prepareVisitorSiteEnvelope(c, site, reqUrl, host);
    if (prep.redirect) return prep.redirect;
    if (!prep.envCtx) return null;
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

    // Defer /:slug.md and Accept: text/markdown requests to visitor/index.ts after edge-hit POP checks.
    const wantsMarkdownHeader = (c.req.header('accept') || '').toLowerCase().includes('text/markdown');
    if ((normPath.toLowerCase().endsWith('.md') && normPath.length > 4) || wantsMarkdownHeader) {
        return null;
    }

    let executionCtx: any;
    try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }

    const edgeCache = getEdgeCache(c.env);
    const allowSiteRoutePersistForHost = !((site.primary_domain === '*' || isLocalHost(site.primary_domain)) && !isLocalHost(host));

    if (!bypassEdgeCache && isPathCanonicalMatch && edgeCache && !c.get('_siteMetaAttached')) {
        const edgeRes = await matchEdgeCacheSwrHit({
            c,
            site,
            reqMethod,
            edgeCache,
            edgeCacheKey,
            isRobotsReq,
            isAgg: aggMeta.isAgg,
            redirectTrailingSlashIfAllowed,
            timing,
            onStale: (db && executionCtx?.waitUntil) ? () => {
                executionCtx.waitUntil(revalidateEdgeCacheEntry({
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
                }));
            } : undefined
        });
        if (edgeRes) return edgeRes;
    }

    const metaAlreadyAttached = Boolean(c.get('_siteMetaAttached'));
    const prefetchedRoute = c.get('_fastRouteRow') as SiteRouteRow | null | undefined;
    let routeRow: SiteRouteRow | null = prefetchedRoute ?? null;

    if (isRobotsReq) {
        if (!metaAlreadyAttached) {
            await attachInstanceMetaToSites(db, [site]);
            c.set('_siteMetaAttached', true);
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
            isWhitelabel: Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy),
            trackOrigin: (s, proto, h) => trackTrustedEdgeOrigin(s, proto, h, db)
        });
    }

    if (aggMeta.isAgg) {
        const aggCachePath = (isFeedXmlReq || isRssXmlReq || isFeedJsonReq)
            ? buildLocalizedRoutePath(normPath, locale, siteDefaultLocale)
            : normPath;
        const [, aggRoute] = await Promise.all([
            metaAlreadyAttached ? Promise.resolve() : attachInstanceMetaToSites(db, [site]),
            allowSiteRoutePersistForHost ? findSiteRouteByPath(db, site.id, aggCachePath) : Promise.resolve(null)
        ]);
        c.set('_siteMetaAttached', true);
        if (aggRoute && aggRoute.is_dirty === 0 && aggRoute.rendered_html) {
            const brandInfo = resolveSiteBrandInfo(site);
            const aggHeaders = makeVisitorHeaders(brandInfo.providerName, brandInfo.copyrightText, 'HIT', {
                'Content-Type': aggMeta.contentType,
                'Cache-Control': 'public, max-age=3600',
                'X-Robots-Tag': aggMeta.robotsTag
            }, Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy));
            const aggRes = new Response(aggRoute.rendered_html, { status: 200, headers: aggHeaders });
            if (!bypassEdgeCache && isPathCanonicalMatch && edgeCache && executionCtx?.waitUntil && isTrustedSiteOriginHost(site, cacheHost)) {
                await trackTrustedEdgeOrigin(site, reqUrl.protocol, cacheHost);
                executionCtx.waitUntil(edgeCache.put(edgeCacheKey, cloneForEdgeCache(aggRes.clone(), false, site.updated_at, buildEdgeCacheMeta(site, cacheHost))).catch(() => {}));
            }
            return finishMethodResponse(reqMethod, aggRes);
        }
        return null;
    }

    if (!isPathCanonicalMatch) return null;

    if (prefetchedRoute === undefined) {
        const tDbStart = performance.now();
        const [, fetched] = await Promise.all([
            metaAlreadyAttached ? Promise.resolve() : attachInstanceMetaToSites(db, [site]),
            findSiteRouteByPath(db, site.id, localizedReqPath)
        ]);
        if (timing?.add) timing.add('db', performance.now() - tDbStart);
        routeRow = fetched;
        c.set('_siteMetaAttached', true);
        c.set('_fastRouteRow', routeRow);
    } else if (!metaAlreadyAttached) {
        await attachInstanceMetaToSites(db, [site]);
        c.set('_siteMetaAttached', true);
    }

    const brandInfo = resolveSiteBrandInfo(site);
    const providerName = brandInfo.providerName;
    const copyrightText = brandInfo.copyrightText;
    const isWhitelabel = Boolean(brandInfo.hasStickyWhitelabel || brandInfo.hidePoweredBy);

    if (!routeRow) {
        if (!hasSessionAuth && isMachineProbePath(normPath)) {
            return buildMachineProbe404Response(c, normPath, reqMethod);
        }
        if (!hasSessionAuth && site.settings?.routing?.route_source_of_truth !== false) {
            const isPagedSuffixPath = /^\/(?:.+\/)?page\/\d+$/i.test(normPath);
            if (isPagedSuffixPath) return null;

            const supportedLocales = getSiteSupportedLocales(site);
            const needCandidates = supportedLocales.length > 1 || hasExplicitLocalePrefix;
            const candidatePaths = needCandidates ? Array.from(new Set([
                localizedReqPath,
                edgeKeyPath,
                normPath,
                ...supportedLocales.map(loc => buildLocalizedRoutePath(normPath, loc, siteDefaultLocale))
            ])) : [];
            const localized404Path = buildLocalizedRoutePath('/404', locale, siteDefaultLocale);
            const route404Paths = localized404Path !== '/404' ? [localized404Path, '/404'] : ['/404'];
            const combinedPaths = Array.from(new Set([...candidatePaths, ...route404Paths]));

            // Combine alternate-locale lookup, /404 lookup, parameterized slug check, and fallback module import into one round-trip.
            const [combinedRows, paramSlugs, fallbackMod] = await Promise.all([
                findSiteRouteCandidatesByPaths(db, site.id, combinedPaths),
                findPublishedParameterizedPageSlugsCached(db, site.id),
                import('../core/dal/route-fallback.dal')
            ]);
            if (needCandidates && normPath !== '/404') {
                const candidateSet = new Set(candidatePaths);
                if (combinedRows.some((r) => candidateSet.has(r.path))) return null;
            }
            if (paramSlugs.some((slug) => matchParameterizedPagePattern(slug, normPath).matched)) {
                return null;
            }

            // Confirmed 404 under route_source_of_truth: serve cached/fallback 404 directly without loading visitorApp.
            const {
                matchSpecialRouteFromEdgeCache,
                putSpecialRouteToEdgeCache,
                renderFallbackErrorHtml
            } = fallbackMod;
            const assetDomain = c.env?.PUBLIC_ASSETS_DOMAIN;
            const errHeaders = makeVisitorHeaders(providerName, copyrightText, 'MISS', {
                'Content-Type': 'text/html; charset=utf-8',
                'X-Content-Type-Options': 'nosniff',
                'X-Robots-Tag': 'noindex, nofollow',
                'Content-Security-Policy': buildVisitorCspHeader(site)
            }, isWhitelabel);

            try {
                const edge404 = await matchSpecialRouteFromEdgeCache(site.id, '404', c.env, locale);
                if (edge404) {
                    errHeaders.set('X-Edge-Cache', 'HIT');
                    return finishMethodResponse(reqMethod, new Response(applyPublicAssetDomainToHtml(edge404.html, assetDomain), { status: 404, headers: errHeaders }));
                }
            } catch {}

            const route404 = (localized404Path !== '/404' ? combinedRows.find((r) => r.path === localized404Path) : null)
                || combinedRows.find((r) => r.path === '/404')
                || null;
            const routeMatchesLocale = !route404?.locale || normalizeLocaleCode(route404.locale).toLowerCase() === normalizeLocaleCode(locale).toLowerCase();
            if (route404 && routeMatchesLocale && route404.rendered_html && route404.is_dirty === 0) {
                errHeaders.set('X-Edge-Cache', 'HIT');
                putSpecialRouteToEdgeCache(site.id, '404', route404.rendered_html, 404, executionCtx, c.env, locale).catch(() => {});
                return finishMethodResponse(reqMethod, new Response(applyPublicAssetDomainToHtml(route404.rendered_html, assetDomain), { status: 404, headers: errHeaders }));
            }
            if (route404 && routeMatchesLocale && route404.entity_id) {
                return null;
            }

            const fallbackHtml = applyPublicAssetDomainToHtml(
                renderFallbackErrorHtml(404, resolveSitePublicName(site), locale),
                assetDomain
            );
            if (executionCtx?.waitUntil) {
                executionCtx.waitUntil((async () => {
                    try {
                        await buildUpsertSiteRouteStatement(db, {
                            id: `sr_${site.id}_fallback_404`,
                            siteId: site.id,
                            path: '/404',
                            entityType: 'error',
                            entityId: null,
                            locale: site.default_locale || locale || 'zh-CN',
                            title: '404 Not Found',
                            renderedHtml: fallbackHtml,
                            statusCode: 404,
                            visibility: 'unlisted',
                            isDirty: 0,
                            priority: 0.1
                        }).run();
                        await putSpecialRouteToEdgeCache(site.id, '404', fallbackHtml, 404, executionCtx, c.env, locale);
                    } catch {}
                })());
            }
            return finishMethodResponse(reqMethod, new Response(fallbackHtml, { status: 404, headers: errHeaders }));
        }
        return null;
    }

    const routeVis = normalizeContentVisibility(routeRow.visibility);
    if (routeVis === 'api_only' || routeVis === 'private' || routeVis === 'password') return null;
    if (routeRow.entity_type === 'redirect' || routeRow.status_code === 301 || routeRow.status_code === 302) return null;

    return serveCompiledSiteRouteHit({
        c, site, routeRow, routeVis, normPath, locale, siteDefaultLocale,
        localizedReqPath, reqUrl, cacheHost, edgeCache, edgeCacheKey, executionCtx,
        bypassEdgeCache, hasUser: false, providerName, copyrightText, isWhitelabel,
        reqMethod, redirectTrailingSlashIfAllowed
    });
}
