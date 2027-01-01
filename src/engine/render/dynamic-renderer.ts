import type { D1Database } from '@cloudflare/workers-types';
import type { Site, AuthenticatedUser, ThemeComponentManifest } from '../types';
import { SeoPlugin, resolveMostRestrictiveRobots, buildAnalyticsHeadHtml } from './seo-head';
import { fetchAsset } from './template';
import { renderFallbackErrorHtml, normalizeRoutePath } from '../core/dal/route-fallback.dal';
import { resolveSitePublicName } from '../core/dal/site-fast.dal';
import { buildAbsoluteUrl, buildCanonicalUrl, resolveEffectiveDomain } from '../core/url';
import { escapeHtml, sanitizeRedirectTarget, isSiteAdminUser } from '../core/utils';
import { matchParameterizedPagePattern } from '../../shared/route-path-utils';
import { buildLocalizedRoutePath, normalizeLocaleCode, getSiteSupportedLocales, parseUtcDate } from '../core/locale-utils';
import { resolveThemeLocaleDict } from '../core/visitor-i18n';
import {
    findPublishedEntityBySlug,
    findLatestActiveVersion,
    findContentEntityById,
    findPublishedBreadcrumbAncestors
} from '../core/dal/content-read.dal';
import {
    findPublishedParameterizedPages,
    findTranslatedTemplatePage,
    findPageLookupTargetBySlug,
    findPreferredArticleTemplatePage
} from '../core/dal/pages-route.dal';
import { findPublishedThemeBundle } from '../core/dal/themes-read.dal';
import {
    getPeerTranslationLinks,
    getNodeBacklinks,
    getArticleNavigationAndRelated
} from '../core/dal/relations-read.dal';
import { findSiteRouteForServe } from '../core/dal/site-routes-read.dal';
import { isRestrictedAccess, normalizeContentVisibility } from '../core/dal/content-common';
import {
    isPageContentPlaceholder,
    isExtIslandPlaceholder,
    buildSafeExtIslandSrc,
    resolveThemeAssetUrl,
    resolveWikiTargetsForMarkdown,
    findComponentInMap,
    renderBlockItem,
    extractBlocksFromNode,
    type PrecomputedArticleData
} from './block-renderer';
export { resolveThemeAssetUrl, extractBlocksFromNode };
import {
    escapeHtmlAttr,
    safeJsonStringify,
    sanitizeUrlAttr,
    sanitizeSafeUrlRaw
} from '../../shared/safe-html';
import { resolveApiProtocolValue, inspectBlockApiRouteParams } from './api-protocol';

export {
    escapeHtmlAttr,
    safeJsonStringify,
    sanitizeUrlAttr,
    sanitizeSafeUrlRaw,
    resolveApiProtocolValue
};
import {
    resolveBuiltinSiteFields,
    resolveBuiltinPageFields,
    applyBlockFieldMap,
    type BuiltinRenderContext
} from './field-mapping';
import { resolveActivePublicExtensionsMap, finalizeDocumentHtml } from './dynamic-head';

let _seoPlugin: SeoPlugin | null = null;
function getSeoPlugin(): SeoPlugin {
    return _seoPlugin || (_seoPlugin = new SeoPlugin());
}

const DEFAULT_LAYOUT_SKELETON = `{{{edge_head}}}\n{{slot:header:1}}\n{{slot:subnav:2}}\n{{slot:main}}\n{{slot:sidebar:3}}\n{{slot:footer:1}}\n{{{edge_foot}}}`;

function parseMeta(val: unknown): Record<string, any> {
    if (!val) return {};
    if (typeof val === 'object') return val as Record<string, any>;
    try {
        return JSON.parse(val as string) || {};
    } catch {
        return {};
    }
}

function isTemplateNode(node: any): boolean {
    if (!node || node.type !== 'page') return false;
    return parseMeta(node.metadata).page_type === 'template';
}

type DynamicRenderResult = {
    html: string;
    status: number;
    redirectUrl?: string;
    entityId?: string;
    entityType?: string;
    visibility?: string;
    title?: string;
    locale?: string;
    dependencies?: string[];
    robots?: string;
    passwordRequired?: boolean;
    noCache?: boolean;
    skipSiteRoutesPersist?: boolean;
    preserveQuery?: boolean;
    translationGroupId?: string;
    isTranslationFallback?: boolean;
    isTokenPreview?: boolean;
};

interface RouteParamsState {
    tag?: string;
    category?: string;
    page: number;
}

async function renderCustom404OrFallback(
    db: D1Database,
    site: Site,
    host: string,
    locale: string,
    user: AuthenticatedUser | undefined,
    isPreview: boolean,
    verifyPasswordUnlock?: (nodeId: string, accessPassword: string) => Promise<boolean>,
    renderOptions?: {
        requestPath?: string;
        hasExplicitLocalePrefix?: boolean;
        env?: any;
        previewOverride?: { node: any; contentRaw: string };
    },
    skipCustomProbe = false
): Promise<DynamicRenderResult> {
    if (!skipCustomProbe) {
        try {
            const c404 = await findPublishedEntityBySlug(db, site.id, '404', locale, 'all', isPreview, false, site.default_locale || 'zh-CN', false);
            if (c404 && !isTemplateNode(c404)) {
                const c404Vis = normalizeContentVisibility(c404.visibility);
                if (c404Vis === 'public' || c404Vis === 'unlisted') {
                    const res = await renderDynamicVisitorPage(db, site, '/404', host, locale, user, isPreview, verifyPasswordUnlock, {
                        ...(renderOptions || {}),
                        requestPath: '/404'
                    });
                    if (res.html) return { html: res.html, status: 404, noCache: true, skipSiteRoutesPersist: true };
                }
            }
        } catch {}
    }
    return { html: renderFallbackErrorHtml(404, resolveSitePublicName(site), locale), status: 404, noCache: true, skipSiteRoutesPersist: true };
}

function replaceRouteParamPlaceholders(text: string, rp: RouteParamsState): string {
    if (!text) return '';
    let out = text;
    if (rp.tag !== undefined) out = out.replace(/\{tag\}/gi, rp.tag);
    if (rp.category !== undefined) out = out.replace(/\{category\}/gi, rp.category);
    return out;
}

async function resolveVisitorNodeWithGates(
    db: D1Database,
    site: Site,
    rawPath: string,
    host: string,
    locale: string,
    user?: AuthenticatedUser,
    isPreview = false,
    verifyPasswordUnlock?: (nodeId: string, accessPassword: string) => Promise<boolean>,
    renderOptions?: {
        requestPath?: string;
        hasExplicitLocalePrefix?: boolean;
        previewOverride?: { node: any; contentRaw: string };
        previewTarget?: { entityType: 'article' | 'page'; entityId: string };
    }
): Promise<
    | { earlyResult: DynamicRenderResult }
    | {
        matchedNode: any;
        matchedVersion: any;
        matchedNodeMeta: Record<string, any>;
        isPasswordProtected: boolean;
        isRestrictedNode: boolean;
        isUnlistedNode: boolean;
        isTokenPreview: boolean;
        effectiveNodeVisibility: string;
        canonicalLocalizedPath: string;
        cleanSlug: string;
        routePath: string;
        siteDefaultLocale: string;
        requestedLocale: string;
        isTranslationFallback: boolean;
        routeParams: RouteParamsState;
        isParameterizedPage: boolean;
        baseCanonicalPath: string;
        pendingCanonicalRedirect?: string;
    }
> {
    const siteDefaultLocale = site.default_locale || 'zh-CN';
    if (isPreview && renderOptions?.previewOverride?.node) {
        const pNode = renderOptions.previewOverride.node;
        const pVer = {
            id: pNode.current_version_id || 'preview_mem_ver',
            content_raw: renderOptions.previewOverride.contentRaw ?? ''
        };
        const pMeta = parseMeta(pNode.metadata);
        const pLoc = pNode.locale || locale || siteDefaultLocale;
        const barePath = normalizeRoutePath(pNode.slug || '/');
        const vis = normalizeContentVisibility(pNode.visibility);
        const localizedBase = buildLocalizedRoutePath(barePath, pLoc, siteDefaultLocale);
        return {
            matchedNode: pNode,
            matchedVersion: pVer,
            matchedNodeMeta: pMeta,
            isPasswordProtected: false,
            isRestrictedNode: isRestrictedAccess(vis),
            isUnlistedNode: vis === 'unlisted',
            isTokenPreview: false,
            effectiveNodeVisibility: vis,
            canonicalLocalizedPath: localizedBase,
            cleanSlug: barePath === '/' ? '' : barePath.replace(/^\/+/, ''),
            routePath: barePath,
            siteDefaultLocale,
            requestedLocale: pLoc,
            isTranslationFallback: false,
            routeParams: { page: 1 },
            isParameterizedPage: false,
            baseCanonicalPath: localizedBase
        };
    }

    const isHomePage = rawPath === '/' || rawPath === '';
    const strippedSlashes = rawPath.replace(/^\/+|\/+$/g, '');
    const cleanSlug = /^page\/\d+$/i.test(strippedSlashes)
        ? strippedSlashes
        : strippedSlashes.replace(/^(article|page)\//, '');
    const routePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const localizedLookupPath = buildLocalizedRoutePath(routePath, locale || siteDefaultLocale, siteDefaultLocale);

    let matchedNode: any = null;
    let matchedVersion: any = null;
    const routeParams: RouteParamsState = { page: 1 };
    let isParameterizedPage = false;
    let concreteBarePath = '';
    let pendingCanonicalRedirect = '';

    const probeStaticTarget = async (targetSlug: string, targetBarePath: string) => {
        const isRootTarget = !targetSlug || targetSlug === '/';
        const locLookup = buildLocalizedRoutePath(targetBarePath, locale || siteDefaultLocale, siteDefaultLocale);
        let hit: any = null;
        let hitVer: any = null;
        try {
            const routeRow = await findSiteRouteForServe(db, site.id, locLookup);
            if (routeRow && routeRow.entity_id && routeRow.entity_id !== 'home' && routeRow.entity_type !== 'fallback' && normalizeLocaleCode(routeRow.locale || siteDefaultLocale) === normalizeLocaleCode(locale || siteDefaultLocale)) {
                hit = await findContentEntityById(db, routeRow.entity_id, routeRow.entity_type as any);
                const pubTs = hit?.published_at ? (parseUtcDate(hit.published_at)?.getTime() ?? NaN) : NaN;
                if (hit && (hit.deleted_at || (!isPreview && (hit.status !== 'published' || isTemplateNode(hit) || (!Number.isNaN(pubTs) && pubTs > Date.now()))))) {
                    hit = null;
                }
                if (hit && normalizeLocaleCode(hit.locale || siteDefaultLocale) !== normalizeLocaleCode(locale || siteDefaultLocale)) {
                    hit = null;
                }
                if (hit) {
                    hitVer = await findLatestActiveVersion(db, hit.id);
                }
            }
        } catch {}

        if (!hit) {
            if (!isRootTarget) {
                hit = await findPublishedEntityBySlug(db, site.id, targetSlug, locale, 'all', isPreview, false, siteDefaultLocale, true);
                if (!hit && isPreview) {
                    hit = await findPublishedEntityBySlug(db, site.id, targetSlug, locale, 'all', true, false, siteDefaultLocale, false);
                }
                if (isTemplateNode(hit) && !isPreview) hit = null;
            } else {
                const targetLoc = locale || siteDefaultLocale;
                const exactHome = await findPublishedEntityBySlug(db, site.id, '/', targetLoc, 'all', isPreview, true);
                if (exactHome && (!isTemplateNode(exactHome) || isPreview)) {
                    hit = exactHome;
                } else if (renderOptions?.hasExplicitLocalePrefix && normalizeLocaleCode(targetLoc) !== normalizeLocaleCode(siteDefaultLocale)) {
                    const defaultHome = await findPublishedEntityBySlug(db, site.id, '/', siteDefaultLocale, 'all', isPreview, true);
                    if (defaultHome && (!isTemplateNode(defaultHome) || isPreview)) {
                        hit = defaultHome;
                    }
                } else if (!renderOptions?.hasExplicitLocalePrefix && !isPreview) {
                    const fallbackHome = await findPublishedEntityBySlug(db, site.id, '/', targetLoc, 'all', false, false);
                    if (fallbackHome && !isTemplateNode(fallbackHome)) {
                        const fbLocale = fallbackHome.locale || siteDefaultLocale;
                        if (normalizeLocaleCode(fbLocale) !== normalizeLocaleCode(siteDefaultLocale)) {
                            return {
                                redirectResult: {
                                    html: '',
                                    status: 302,
                                    redirectUrl: buildLocalizedRoutePath('/', fbLocale, siteDefaultLocale),
                                    noCache: true,
                                    preserveQuery: true
                                } as DynamicRenderResult
                            };
                        }
                    }
                }
            }
        }
        return { hit, hitVer };
    };

    let isTokenPreview = false;
    const previewTarget = !isPreview ? renderOptions?.previewTarget : undefined;
    if (previewTarget) {
        try {
            const targetHit = await findContentEntityById(db, previewTarget.entityId, previewTarget.entityType, site.id);
            if (targetHit && !targetHit.deleted_at && !isTemplateNode(targetHit)) {
                const targetBare = normalizeRoutePath(targetHit.slug || '/');
                const targetLoc = normalizeLocaleCode(targetHit.locale || siteDefaultLocale);
                const reqLoc = normalizeLocaleCode(locale || siteDefaultLocale);
                if (targetBare === normalizeRoutePath(routePath) && targetLoc === reqLoc) {
                    matchedNode = targetHit;
                    matchedVersion = await findLatestActiveVersion(db, targetHit.id);
                    isTokenPreview = true;
                }
            }
        } catch {}
    }

    if (!matchedNode) {
        const initialStatic = await probeStaticTarget(isHomePage ? '/' : cleanSlug, routePath);
        if (initialStatic.redirectResult) {
            return { earlyResult: initialStatic.redirectResult };
        }
        matchedNode = initialStatic.hit || null;
        matchedVersion = initialStatic.hitVer || null;
    }

    if (!matchedNode) {
        const pgMatch = strippedSlashes.match(/^(?:(.+)\/)?page\/(\d+)$/i);
        const pageNum = pgMatch ? parseInt(pgMatch[2], 10) : 1;
        const baseCleanSlug = pgMatch ? (pgMatch[1] || '').replace(/^\/+|\/+$/g, '') : cleanSlug;
        const baseLookupBarePath = baseCleanSlug ? `/${baseCleanSlug}` : '/';

        if (pgMatch) {
            if (!Number.isFinite(pageNum) || pageNum < 1) {
                return { earlyResult: await renderCustom404OrFallback(db, site, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions, cleanSlug === '404') };
            }
            if (pageNum === 1) {
                let targetNormBase = baseLookupBarePath;
                if (baseCleanSlug) {
                    const paramPages = await findPublishedParameterizedPages(db, site.id, isPreview);
                    for (const cand of paramPages) {
                        const m = matchParameterizedPagePattern(cand.slug, baseLookupBarePath);
                        if (m.matched && m.canonicalPath) {
                            targetNormBase = m.canonicalPath;
                            break;
                        }
                    }
                }
                const redirectUrl = buildLocalizedRoutePath(targetNormBase, locale || siteDefaultLocale, siteDefaultLocale);
                return {
                    earlyResult: {
                        html: '',
                        status: 302,
                        redirectUrl,
                        noCache: true,
                        preserveQuery: true
                    }
                };
            }
            routeParams.page = pageNum;
            const pagedStatic = await probeStaticTarget(baseCleanSlug || '/', baseLookupBarePath);
            if (pagedStatic.redirectResult) {
                return { earlyResult: pagedStatic.redirectResult };
            }
            if (pagedStatic.hit && !isTemplateNode(pagedStatic.hit) && parseMeta(pagedStatic.hit.metadata).page_type !== 'redirect') {
                matchedNode = pagedStatic.hit;
                matchedVersion = pagedStatic.hitVer || null;
                concreteBarePath = baseLookupBarePath;
            }
        }

        if (!matchedNode && (!pgMatch || pageNum > 1) && baseCleanSlug) {
            const paramPages = await findPublishedParameterizedPages(db, site.id, isPreview);
            const normReqLoc = normalizeLocaleCode(locale || siteDefaultLocale).toLowerCase();
            const normDefLoc = normalizeLocaleCode(siteDefaultLocale).toLowerCase();
            const candidates = paramPages
                .map((p) => ({ page: p, match: matchParameterizedPagePattern(p.slug, baseLookupBarePath) }))
                .filter((x) => x.match.matched);
            candidates.sort((a, b) => {
                const aLoc = normalizeLocaleCode(a.page.locale || siteDefaultLocale).toLowerCase();
                const bLoc = normalizeLocaleCode(b.page.locale || siteDefaultLocale).toLowerCase();
                const rank = (loc: string) => (loc === normReqLoc ? 0 : (loc === normDefLoc ? 1 : 2));
                const rDiff = rank(aLoc) - rank(bLoc);
                if (rDiff !== 0) return rDiff;
                return String(b.page.slug || '').length - String(a.page.slug || '').length;
            });
            const best = candidates[0];
            if (best && best.match.matched && best.match.canonicalPath && best.match.paramName && best.match.normalizedValue) {
                const decodedRawBare = '/' + baseCleanSlug.split('/').map((seg) => {
                    try { return decodeURIComponent(seg); } catch { return seg; }
                }).filter(Boolean).join('/');
                if (decodedRawBare !== best.match.canonicalPath && !isPreview) {
                    const bareWithPage = routeParams.page > 1
                        ? `${best.match.canonicalPath}/page/${routeParams.page}`
                        : best.match.canonicalPath;
                    // Defer 302 redirect until target term is verified non-empty so non-canonical ghost tags return direct 404.
                    pendingCanonicalRedirect = buildLocalizedRoutePath(bareWithPage, best.page.locale || siteDefaultLocale, siteDefaultLocale);
                }
                matchedNode = best.page;
                isParameterizedPage = true;
                concreteBarePath = best.match.canonicalPath;
                routeParams[best.match.paramName] = best.match.normalizedValue;
            }
        }
    }

    if (matchedNode && routeParams.page > 1) {
        if (!matchedVersion) {
            matchedVersion = await findLatestActiveVersion(db, matchedNode.id);
        }
        const candidateBlocks = extractBlocksFromNode(matchedNode, matchedVersion);
        if (inspectBlockApiRouteParams(candidateBlocks).pageBindBlockCount < 1) {
            matchedNode = null;
            matchedVersion = null;
        }
    }
    void localizedLookupPath;

    let isPasswordProtected = false;
    let isRestrictedNode = false;
    let isUnlistedNode = false;
    let effectiveNodeVisibility = 'public';
    if (matchedNode) {
        const nodeMeta = parseMeta(matchedNode.metadata);
        const vis = normalizeContentVisibility(matchedNode.visibility);
        effectiveNodeVisibility = vis;
        isRestrictedNode = isRestrictedAccess(vis);
        isUnlistedNode = vis === 'unlisted';

        if (vis === 'api_only' && !isPreview && !isTokenPreview) {
            matchedNode = null;
        } else if (vis === 'private' && !isPreview && !isTokenPreview) {
            const isAdmin = Boolean(
                user && isSiteAdminUser(user)
                && (user.global_role === 'superadmin' || (await (await import('../core/dal/auth.dal')).findSiteMemberRole(db, site.id, user.id)) === 'admin')
            );
            if (!isAdmin) {
                return { earlyResult: { html: renderFallbackErrorHtml(403 as any, resolveSitePublicName(site), locale), status: 403, noCache: true, visibility: 'private', skipSiteRoutesPersist: true } };
            }
        } else if (vis === 'password') {
            isPasswordProtected = true;
            const expectedPw = String(nodeMeta.access_password || '').trim();
            const unlocked = isTokenPreview
                || (isPreview && Boolean(user))
                || (verifyPasswordUnlock ? await verifyPasswordUnlock(matchedNode.id, expectedPw) : false);
            if (!unlocked) {
                return {
                    earlyResult: {
                        html: '',
                        status: 200,
                        passwordRequired: true,
                        noCache: true,
                        visibility: effectiveNodeVisibility,
                        entityId: matchedNode.id,
                        entityType: matchedNode.type || 'article',
                        title: matchedNode.title || ''
                    }
                };
            }
        }
    }

    if (matchedNode && !matchedVersion) {
        matchedVersion = await findLatestActiveVersion(db, matchedNode.id);
    }

    if (matchedNode && matchedNode.type === 'page') {
        const pageMeta = parseMeta(matchedNode.metadata);
        if (pageMeta.page_type === 'redirect') {
            const safeRedirectTarget = sanitizeRedirectTarget(pageMeta.redirect_url);
            const normTarget = safeRedirectTarget.startsWith('/') ? normalizeRoutePath(safeRedirectTarget) : safeRedirectTarget;
            const currentNodePath = buildLocalizedRoutePath(normalizeRoutePath(matchedNode.slug), matchedNode.locale || locale || siteDefaultLocale, siteDefaultLocale);
            const incomingPath = renderOptions?.requestPath ? normalizeRoutePath(renderOptions.requestPath) : routePath;
            if (normTarget !== currentNodePath && normTarget !== incomingPath) {
                const isCrossLocaleFallbackRedirect = normalizeLocaleCode(matchedNode.locale || siteDefaultLocale) !== normalizeLocaleCode(locale || siteDefaultLocale);
                return {
                    earlyResult: {
                        html: '',
                        status: parseInt(pageMeta.redirect_code) === 301 ? 301 : 302,
                        redirectUrl: safeRedirectTarget,
                        noCache: isCrossLocaleFallbackRedirect,
                        entityId: matchedNode.id,
                        entityType: 'redirect',
                        title: matchedNode.title
                    }
                };
            }
        }
    }

    if (!matchedNode) {
        const errCode = cleanSlug === '500' ? 500 : (cleanSlug === '503' || cleanSlug === 'maintenance') ? 503 : 404;
        if (errCode === 404) {
            return { earlyResult: await renderCustom404OrFallback(db, site, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions, cleanSlug === '404') };
        }
        return { earlyResult: { html: renderFallbackErrorHtml(errCode as any, resolveSitePublicName(site), locale), status: errCode, noCache: true } };
    }

    const nodeBarePath = concreteBarePath || normalizeRoutePath(matchedNode.slug);
    const requestedLocale = locale || siteDefaultLocale;
    const nodeLocale = matchedNode.locale || requestedLocale;
    const baseCanonicalPath = buildLocalizedRoutePath(nodeBarePath, nodeLocale, siteDefaultLocale);
    const canonicalLocalizedPath = routeParams.page > 1
        ? (baseCanonicalPath === '/' ? `/page/${routeParams.page}` : `${baseCanonicalPath}/page/${routeParams.page}`)
        : baseCanonicalPath;
    const incomingRequestPath = renderOptions?.requestPath ? normalizeRoutePath(renderOptions.requestPath) : routePath;
    const isSpecialErrorSlug = ['404', '500', '503', 'maintenance'].includes(cleanSlug);

    // Render in-place fallback whenever a published peer locale satisfies another requested locale, prefixed or unprefixed.
    const normReqLocale = normalizeLocaleCode(requestedLocale);
    const normNodeLocale = normalizeLocaleCode(nodeLocale);
    const normDefaultLocale = normalizeLocaleCode(siteDefaultLocale);
    const isTranslationFallback = Boolean(
        !isSpecialErrorSlug
        && !isTemplateNode(matchedNode)
        && normReqLocale
        && normNodeLocale
        && normReqLocale !== normNodeLocale
    );

    // Redirect redundant default-locale prefixes (e.g. /en/foo when en-US exists on an en-US site) so canonical URLs stay normalized.
    const isLocaleMismatch = normNodeLocale !== normDefaultLocale;
    const hasRedundantDefaultPrefix = Boolean(renderOptions?.hasExplicitLocalePrefix) && !isLocaleMismatch;
    if (
        !isPreview
        && !pendingCanonicalRedirect
        && !isSpecialErrorSlug
        && !isTemplateNode(matchedNode)
        && !isTranslationFallback
        && (isLocaleMismatch || hasRedundantDefaultPrefix)
        && incomingRequestPath !== canonicalLocalizedPath
    ) {
        // Root homepage prefix redirects (/zh or /en -> /) always use temporary 302; non-homepage subpaths honor site.settings.routing.canonical_redirect_status (default 302).
        const isRootHomepageNode = nodeBarePath === '/';
        const siteSettingsObj = parseMeta(site.settings);
        const canonicalRedirectStatus: 302 | 301 = Number(siteSettingsObj?.routing?.canonical_redirect_status) === 301 ? 301 : 302;
        return {
            earlyResult: {
                html: '',
                status: isRootHomepageNode ? 302 : canonicalRedirectStatus,
                redirectUrl: canonicalLocalizedPath,
                noCache: true,
                preserveQuery: true
            }
        };
    }

    return {
        matchedNode,
        matchedVersion,
        matchedNodeMeta: parseMeta(matchedNode.metadata),
        isPasswordProtected,
        isRestrictedNode,
        isUnlistedNode,
        isTokenPreview,
        effectiveNodeVisibility,
        canonicalLocalizedPath,
        cleanSlug,
        routePath,
        siteDefaultLocale,
        requestedLocale,
        isTranslationFallback,
        routeParams,
        isParameterizedPage,
        baseCanonicalPath,
        pendingCanonicalRedirect
    };
}

function buildComponentLookupMap(componentNodeList: any[]): Map<string, ThemeComponentManifest> {
    const componentMap = new Map<string, ThemeComponentManifest>();
    for (const comp of componentNodeList || []) {
        const cMeta = parseMeta(comp.metadata);
        const slug = comp.slug || comp.type || cMeta.slug || cMeta.type;
        const name = comp.title || comp.name || cMeta.title || cMeta.name || slug;
        const templateHtml = comp.template_html || cMeta.template_html || comp.templateHtml || cMeta.templateHtml || comp.template || cMeta.template || '';
        const rawSlots = comp.slots || cMeta.slots || (comp.slot ? [comp.slot] : (cMeta.slot ? [cMeta.slot] : ['main']));
        const slots = Array.isArray(rawSlots) && rawSlots.length > 0 ? rawSlots : ['main'];
        const merged: ThemeComponentManifest = {
            ...cMeta,
            ...comp,
            slug,
            type: slug,
            name,
            slots,
            template_html: templateHtml,
            templateHtml
        };
        if (slug) {
            componentMap.set(slug, merged);
            componentMap.set(slug.toLowerCase(), merged);
            componentMap.set(slug.replace(/[-_]/g, '').toLowerCase(), merged);
        }
        if (name) componentMap.set(name, merged);
    }
    return componentMap;
}

async function resolveBoundTemplateAndBlocks(
    db: D1Database,
    site: Site,
    matchedNode: any,
    matchedVersion: any,
    matchedNodeMeta: Record<string, any>,
    themeTemplates: any[],
    requestLocale: string,
    siteDefaultLocale: string,
    isPreview = false
): Promise<{ targetTemplateNode: any | null; templateBlocks: any[]; ownBlocks: any[] }> {
    const findTemplateByIdOrSlug = async (id: string): Promise<any | null> => {
        if (!id) return null;
        const dbNode = await findContentEntityById(db, id);
        if (dbNode) {
            return (dbNode.site_id === site.id && !dbNode.deleted_at && isTemplateNode(dbNode) && (isPreview || dbNode.status === 'published')) ? dbNode : null;
        }
        const byTplSlug = await findPageLookupTargetBySlug(db, site.id, id, 'template', requestLocale);
        if (byTplSlug && byTplSlug.site_id === site.id && !byTplSlug.deleted_at && (isPreview || byTplSlug.status === 'published')) {
            return byTplSlug;
        }
        const bySlug = await findPublishedEntityBySlug(db, site.id, id, requestLocale, isPreview ? 'all' : false, isPreview, false, undefined, false);
        if (bySlug && bySlug.site_id === site.id && !bySlug.deleted_at && isTemplateNode(bySlug) && (isPreview || bySlug.status === 'published')) {
            return bySlug;
        }
        return themeTemplates.find(t => t.id === id || t.slug === id) || null;
    };

    const ownBlocks = extractBlocksFromNode(matchedNode, matchedVersion);
    const tplId = matchedNodeMeta.template_page_id || '';
    const siteSettingsObj = parseMeta(site.settings);
    let targetTemplateNode: any = tplId ? await findTemplateByIdOrSlug(tplId) : null;
    if (!targetTemplateNode && siteSettingsObj?.default_template_page_id) {
        targetTemplateNode = await findTemplateByIdOrSlug(siteSettingsObj.default_template_page_id);
    }
    if (!targetTemplateNode && matchedNode.type === 'article') {
        targetTemplateNode = await findPreferredArticleTemplatePage(db, site.id, requestLocale, siteDefaultLocale, isPreview);
    }
    if (!targetTemplateNode && matchedNode.type === 'article') {
        targetTemplateNode = themeTemplates.find(t => t.slug?.includes('article')) || null;
    }

    // Automatically switch bound template pages to the matching translation-group or same-slug peer for requestLocale, falling back cleanly if absent.
    if (targetTemplateNode && targetTemplateNode.type === 'page') {
        const tplMeta = parseMeta(targetTemplateNode.metadata);
        const tplLocaleNorm = normalizeLocaleCode(targetTemplateNode.locale || tplMeta.locale || siteDefaultLocale).toLowerCase();
        const reqLocaleNorm = normalizeLocaleCode(requestLocale).toLowerCase();
        const tplTransGroupId = targetTemplateNode.translation_group_id || '';
        if (tplLocaleNorm !== reqLocaleNorm) {
            let translatedTpl = tplTransGroupId
                ? await findTranslatedTemplatePage(db, site.id, tplTransGroupId, requestLocale, isPreview)
                : null;
            if (!translatedTpl && targetTemplateNode.slug) {
                const slugPeer = await findPageLookupTargetBySlug(db, site.id, targetTemplateNode.slug, 'template', requestLocale);
                if (slugPeer && (isPreview || slugPeer.status === 'published')) {
                    const slugPeerLoc = normalizeLocaleCode(slugPeer.locale || '').toLowerCase();
                    if (slugPeerLoc === reqLocaleNorm) translatedTpl = slugPeer;
                }
            }
            if (translatedTpl) targetTemplateNode = translatedTpl;
        }
    }

    if (targetTemplateNode && targetTemplateNode.id === matchedNode.id) {
        targetTemplateNode = null;
    }

    let templateBlocks: any[] = [];
    if (targetTemplateNode) {
        const tplVer = targetTemplateNode.id ? await findLatestActiveVersion(db, targetTemplateNode.id) : null;
        templateBlocks = extractBlocksFromNode(targetTemplateNode, tplVer);
    }

    return { targetTemplateNode, templateBlocks, ownBlocks };
}

export async function renderDynamicVisitorPage(
    db: D1Database,
    site: Site,
    rawPath: string,
    host: string,
    locale: string,
    user?: AuthenticatedUser,
    isPreview = false,
    verifyPasswordUnlock?: (nodeId: string, accessPassword: string) => Promise<boolean>,
    renderOptions?: {
        requestPath?: string;
        hasExplicitLocalePrefix?: boolean;
        env?: any;
        previewOverride?: { node: any; contentRaw: string };
        previewTarget?: { entityType: 'article' | 'page'; entityId: string };
    }
): Promise<DynamicRenderResult> {
    const resolved = await resolveVisitorNodeWithGates(db, site, rawPath, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions);
    if ('earlyResult' in resolved) return resolved.earlyResult;

    const {
        matchedNode: rawMatchedNode, matchedVersion, matchedNodeMeta: rawMatchedNodeMeta, isPasswordProtected,
        isRestrictedNode, isUnlistedNode, isTokenPreview, effectiveNodeVisibility, canonicalLocalizedPath, cleanSlug, routePath, siteDefaultLocale,
        requestedLocale, isTranslationFallback, routeParams, isParameterizedPage, baseCanonicalPath, pendingCanonicalRedirect
    } = resolved;

    const matchedNodeMeta = { ...rawMatchedNodeMeta };
    if (isParameterizedPage) {
        if (typeof matchedNodeMeta.seo_title === 'string') {
            matchedNodeMeta.seo_title = replaceRouteParamPlaceholders(matchedNodeMeta.seo_title, routeParams);
        }
        if (typeof matchedNodeMeta.seo_description === 'string') {
            matchedNodeMeta.seo_description = replaceRouteParamPlaceholders(matchedNodeMeta.seo_description, routeParams);
        }
    }
    const matchedNode = rawMatchedNode
        ? {
            ...rawMatchedNode,
            title: isParameterizedPage ? replaceRouteParamPlaceholders(String(rawMatchedNode.title || ''), routeParams) : rawMatchedNode.title,
            summary: isParameterizedPage ? replaceRouteParamPlaceholders(String(rawMatchedNode.summary || ''), routeParams) : rawMatchedNode.summary,
            metadata: matchedNodeMeta
        }
        : rawMatchedNode;

    const collectedDeps = new Set<string>();
    const nodeBarePath = matchedNode ? normalizeRoutePath(matchedNode.slug) : '/';
    const requestLocale = isTranslationFallback
        ? requestedLocale
        : (matchedNode ? (matchedNode.locale || locale || siteDefaultLocale) : (locale || siteDefaultLocale));
    const nodeType = matchedNode?.type || 'page';
    const isArticleLike = nodeType === 'article' || nodeType === 'micro';
    const rawArticleMarkdown = isArticleLike ? (matchedVersion?.content_raw || '') : '';
    const transGroupId = matchedNode?.translation_group_id;
    const effectiveHost = resolveEffectiveDomain(site.primary_domain, host);

    // Parallelize independent cold-path D1 lookups (theme, translations, wiki targets, breadcrumb ancestors) into one Promise.all batch.
    const [
        themeBundle,
        wikiTargetPathMap,
        peerLinks,
        rawBreadcrumbs
    ] = await Promise.all([
        findPublishedThemeBundle(db, site.id),
        isArticleLike
            ? resolveWikiTargetsForMarkdown(db, site.id, rawArticleMarkdown, requestLocale, siteDefaultLocale)
            : Promise.resolve(undefined),
        (transGroupId && (isTranslationFallback || getSiteSupportedLocales(site).length > 1) && (nodeType === 'article' || nodeType === 'page'))
            ? getPeerTranslationLinks(db, site.id, matchedNode.id, effectiveHost, siteDefaultLocale, isTranslationFallback ? '__fallback__' : requestedLocale, nodeType, transGroupId)
            : Promise.resolve([]),
        (!isTranslationFallback && matchedNode && (nodeType === 'page' || nodeType === 'article') && !isTemplateNode(matchedNode))
            ? findPublishedBreadcrumbAncestors(
                db,
                site.id,
                nodeBarePath,
                matchedNode.locale || locale || siteDefaultLocale,
                siteDefaultLocale,
                matchedNode.title || '',
                canonicalLocalizedPath
            )
            : Promise.resolve([])
    ]);

    const { themeNode, templates: themeTemplates, components: componentNodeList } = themeBundle;
    const themeMeta = parseMeta(themeNode?.metadata);
    const componentMap = buildComponentLookupMap(componentNodeList || []);
    const themeSlug = themeNode?.slug || (site as any).theme_id || '';

    let layoutHtml: string = themeMeta.layout_html || DEFAULT_LAYOUT_SKELETON;
    const [boundResult, resolvedLayoutFile] = await Promise.all([
        resolveBoundTemplateAndBlocks(
            db, site, matchedNode, matchedVersion, matchedNodeMeta, themeTemplates, requestLocale, siteDefaultLocale, isPreview
        ),
        (!themeMeta.layout_html && themeMeta.layout_file)
            ? fetchAsset(
                `/theme/${themeSlug}/${themeMeta.layout_file.replace(/^\/+/, '')}`,
                renderOptions?.env,
                themeNode?.updated_at || themeNode?.current_version_id || themeMeta.version || themeNode?.version || ''
            )
            : Promise.resolve('')
    ]);
    if (resolvedLayoutFile) layoutHtml = resolvedLayoutFile;
    const { targetTemplateNode, templateBlocks, ownBlocks } = boundResult;

    // Gate expensive backlinks (3-table UNION) and article navigation/related (3-query batch + scoring) on actual layout/block references.
    let needsBacklinks = false;
    let needsArticleNav = false;
    if ((isArticleLike && matchedNode) || (nodeType === 'article' && matchedNode && !isRestrictedNode)) {
        const checkText = (str: string) => {
            if (!needsBacklinks && isArticleLike && /@api:backlinks\b|\bbacklinks\b/i.test(str)) needsBacklinks = true;
            if (!needsArticleNav && nodeType === 'article' && !isRestrictedNode && /@api:(?:prev|next|prev_next|related)\b|\b(?:prev_article|next_article|related_articles)\b/i.test(str)) {
                needsArticleNav = true;
            }
        };
        checkText(layoutHtml);
        for (const blk of [...templateBlocks, ...ownBlocks]) {
            if (!blk || typeof blk !== 'object') continue;
            if (needsBacklinks && needsArticleNav) break;
            checkText(JSON.stringify(blk.props || blk.data || ''));
            const cSlug = String(blk.component || blk.componentSlug || blk.componentType || blk.type || '');
            const cMeta = findComponentInMap(cSlug, componentMap);
            if (cMeta) {
                checkText(String(cMeta.template_html || cMeta.metadata?.template_html || ''));
                checkText(JSON.stringify(cMeta.default_props || cMeta.metadata?.default_props || ''));
            }
        }
    }

    const [rawBacklinks, articleNavAndRelated] = await Promise.all([
        needsBacklinks
            ? getNodeBacklinks(db, site.id, matchedNode.id, matchedNode.title, cleanSlug)
            : Promise.resolve(undefined),
        needsArticleNav
            ? getArticleNavigationAndRelated(db, site.id, matchedNode, requestLocale, siteDefaultLocale, 6)
            : Promise.resolve(undefined)
    ]);

    const mdThemeMeta = { ...(themeMeta || {}), ...(site.settings || {}) };
    const renderedArticleHtml = isArticleLike
        ? (await import('./markdown-parser')).processThemeMarkdownComponents(rawArticleMarkdown, mdThemeMeta, {
            currentLocale: requestLocale,
            defaultLocale: siteDefaultLocale,
            targetPathMap: wikiTargetPathMap
        })
        : '';

    let peerTranslationList: Array<{ locale: string; url: string; isCurrent: boolean }> = [];
    let translationsJson = '[]';
    const hreflangLinks: Array<{ locale: string; url: string }> = [];
    if (transGroupId && peerLinks.length > 1) {
        const resolvePeerUrl = (u: string) => {
            let out = u;
            if (routeParams.tag) out = out.replace(':tag', encodeURIComponent(routeParams.tag));
            if (routeParams.category) out = out.replace(':category', encodeURIComponent(routeParams.category));
            if (routeParams.page > 1) {
                out = out === '/' ? `/page/${routeParams.page}` : `${out.replace(/\/+$/, '')}/page/${routeParams.page}`;
            }
            return out;
        };
        const resolvedPeerLinks = peerLinks.map((p: { url: string; isCurrent: boolean; locale: string }) => ({
            ...p,
            url: resolvePeerUrl(p.url)
        }));
        peerTranslationList = resolvedPeerLinks.map((p) => ({
            locale: String(p.locale || ''),
            url: sanitizeSafeUrlRaw(p.url),
            isCurrent: Boolean(p.isCurrent)
        }));
        translationsJson = safeJsonStringify(resolvedPeerLinks);
        const seenHreflang = new Set<string>();
        for (const p of resolvedPeerLinks) {
            if (p.locale && !seenHreflang.has(p.locale)) {
                seenHreflang.add(p.locale);
                hreflangLinks.push({ locale: p.locale, url: buildCanonicalUrl(p.url, effectiveHost) });
            }
        }
        const defaultPeer = resolvedPeerLinks.find((p) => normalizeLocaleCode(p.locale) === normalizeLocaleCode(siteDefaultLocale)) || resolvedPeerLinks[0];
        if (defaultPeer) hreflangLinks.push({ locale: 'x-default', url: buildCanonicalUrl(defaultPeer.url, effectiveHost) });
    }

    const targetNodeData = matchedNode ? { node: matchedNode, version: matchedVersion || undefined } : null;
    const builtinSite = resolveBuiltinSiteFields(site, host, themeSlug, locale);
    const localizedBuiltinPath = canonicalLocalizedPath || buildLocalizedRoutePath(routePath, locale, siteDefaultLocale);
    const builtinPage = resolveBuiltinPageFields(targetNodeData, localizedBuiltinPath, host, locale, site, renderedArticleHtml, {
        requestedLocale,
        translationFallback: isTranslationFallback,
        hasTranslations: peerTranslationList.length > 1,
        breadcrumbs: rawBreadcrumbs,
        prevArticle: articleNavAndRelated?.prevArticle ?? null,
        nextArticle: articleNavAndRelated?.nextArticle ?? null,
        relatedArticles: articleNavAndRelated?.relatedArticles ?? [],
        pagination: null,
        params: routeParams
    });
    const builtinContext: BuiltinRenderContext = { site: builtinSite, page: builtinPage };
    const precomputedBacklinks = Array.isArray(rawBacklinks)
        ? (() => {
            const seenBacklinkKeys = new Set<string>();
            return rawBacklinks
                .filter((b: any) => {
                    if (!b || b.type === 'micro') return false;
                    if (b.locale && requestLocale && normalizeLocaleCode(b.locale) !== normalizeLocaleCode(requestLocale)) return false;
                    const dedupeKey = String(b.id || b.slug || '');
                    if (!dedupeKey || seenBacklinkKeys.has(dedupeKey)) return false;
                    seenBacklinkKeys.add(dedupeKey);
                    return true;
                })
                .map((b: any) => {
                    const cleanBSlug = String(b.slug || '').replace(/^\/+/, '');
                    const localizedUrl = buildLocalizedRoutePath(cleanBSlug ? `/${cleanBSlug}` : '/', b.locale || requestLocale, siteDefaultLocale);
                    return {
                        id: b.id,
                        title: String(b.title || b.slug || ''),
                        slug: cleanBSlug,
                        url: sanitizeSafeUrlRaw(localizedUrl),
                        type: b.type,
                        progress: b.progress
                    };
                });
        })()
        : undefined;

    const themeLocalesObj = (themeMeta?.locales && typeof themeMeta.locales === 'object') ? themeMeta.locales : {};
    const precomputedArticleData: PrecomputedArticleData = {
        renderedArticleHtml,
        rawArticleMarkdown,
        translations: peerTranslationList,
        translationsJson,
        themeLocaleDict: resolveThemeLocaleDict(themeLocalesObj, requestLocale, builtinPage.locale, locale, 'zh-CN'),
        markdownThemeMeta: mdThemeMeta,
        requestLocale,
        siteDefaultLocale,
        publicAssetsDomain: renderOptions?.env?.PUBLIC_ASSETS_DOMAIN,
        nodeId: matchedNode?.id,
        nodeSlug: cleanSlug,
        nodeTitle: matchedNode?.title,
        nodeType,
        isArticleLike,
        backlinks: precomputedBacklinks,
        hasPrecomputedArticleNav: Boolean(articleNavAndRelated),
        prevArticle: articleNavAndRelated ? articleNavAndRelated.prevArticle : undefined,
        nextArticle: articleNavAndRelated ? articleNavAndRelated.nextArticle : undefined,
        relatedArticles: articleNavAndRelated ? articleNavAndRelated.relatedArticles : undefined,
        routeParams,
        baseCanonicalPath,
        apiCache: new Map()
    };

    const slotQuotas = new Map<string, number>([['header', 1], ['footer', 1], ['sidebar', 3], ['main', Infinity]]);
    const slotTagRegex = /\{\{slot:([a-zA-Z0-9_-]+)(?::(\d+))?\}\}/g;
    let slotMatch: RegExpExecArray | null;
    while ((slotMatch = slotTagRegex.exec(layoutHtml)) !== null) {
        slotQuotas.set(slotMatch[1], slotMatch[2] !== undefined ? Math.max(0, parseInt(slotMatch[2], 10)) : Infinity);
    }

    const resolveBlockSlot = (blk: any): string => {
        if (isPageContentPlaceholder(blk)) return 'main';
        if (blk?.target_slot && typeof blk.target_slot === 'string') return blk.target_slot;
        if (blk?.slot && typeof blk.slot === 'string') return blk.slot;
        const cSlug = String(blk?.component || blk?.componentSlug || blk?.componentType || blk?.type || '');
        const cMeta = findComponentInMap(cSlug, componentMap);
        return (cMeta && Array.isArray(cMeta.slots) && cMeta.slots.length > 0) ? cMeta.slots[0] : 'main';
    };

    const tplBySlot = new Map<string, any[]>();
    for (const b of templateBlocks) {
        const s = resolveBlockSlot(b);
        tplBySlot.set(s, [...(tplBySlot.get(s) || []), b]);
    }
    const ownBySlot = new Map<string, any[]>();
    for (const b of ownBlocks) {
        if (isPageContentPlaceholder(b)) continue;
        const s = resolveBlockSlot(b);
        ownBySlot.set(s, [...(ownBySlot.get(s) || []), b]);
    }

    const siteSettingsObj = parseMeta(site.settings);
    const activeExtMap = await resolveActivePublicExtensionsMap(db, site.id, siteSettingsObj, renderOptions?.env);
    const allSlotNames = new Set<string>([...slotQuotas.keys(), ...tplBySlot.keys(), ...ownBySlot.keys()]);
    const renderedSlots = new Map<string, string>();
    const blocksMeta: Array<{ id: string; component: string; slot: string; props: Record<string, any> }> = [];
    let totalRenderedBlocks = 0;
    let hasScopedBlockJs = false;
    let globalIdx = 0;

    // Prepare slot queues synchronously first so globalIdx and block ordering remain deterministic,
    // then render all slots and blocks in a single parallel wave so sidebar/main @api: queries overlap.
    const slotTaskSpecs: Array<{
        slotName: string;
        preparedBlocks: Array<{ block: any; blockId: string; compSlug: string; rawBlockProps: Record<string, any> }>;
    }> = [];
    for (const slotName of allSlotNames) {
        const maxQuota = slotQuotas.get(slotName) ?? Infinity;
        const tplList = tplBySlot.get(slotName) || [];
        const ownList = ownBySlot.get(slotName) || [];
        // Enqueue template blocks before page blocks so fixed-quota slots preserve template chrome; main requires @slot:page_content when bound to a template.
        const mergedQueue = (slotName === 'main' && targetTemplateNode && templateBlocks.length > 0)
            ? (tplList.some(b => isPageContentPlaceholder(b))
                ? tplList.flatMap(b => isPageContentPlaceholder(b) ? ownList : [b]).slice(0, maxQuota)
                : tplList.slice(0, maxQuota))
            : [...tplList, ...ownList].slice(0, maxQuota);

        const preparedBlocks: Array<{ block: any; blockId: string; compSlug: string; rawBlockProps: Record<string, any> }> = [];
        for (const block of mergedQueue) {
            if (isPageContentPlaceholder(block)) continue;
            const compSlug = String(block.component || block.componentSlug || block.componentType || block.type || '').toLowerCase();
            const blockId = String(block.id || `blk_${globalIdx++}_${compSlug.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
            const rawBlockProps = (block.props && typeof block.props === 'object')
                ? block.props
                : (block.data && typeof block.data === 'object' ? block.data : {});
            preparedBlocks.push({ block, blockId, compSlug, rawBlockProps });
        }
        slotTaskSpecs.push({ slotName, preparedBlocks });
    }

    const slotRenderResults = await Promise.all(
        slotTaskSpecs.map(async ({ slotName, preparedBlocks }) => {
            const renderedItems = await Promise.all(
                preparedBlocks.map(async ({ block, blockId, compSlug, rawBlockProps }) => {
                    if (isExtIslandPlaceholder(block)) {
                        const extSlug = String(rawBlockProps.slug || '').trim().toLowerCase();
                        const safeSrc = activeExtMap.has(extSlug) ? buildSafeExtIslandSrc(extSlug, rawBlockProps.path, rawBlockProps.params) : null;
                        if (!safeSrc) return null;
                        const extMode = String(rawBlockProps.mode || '').trim().toLowerCase() === 'mount' ? 'mount' : 'html';
                        if (extMode === 'mount') {
                            const parsedSrc = new URL(`https://ext.local${safeSrc}`);
                            const mountPath = parsedSrc.pathname.slice(`/ext/${extSlug}`.length) || '/';
                            const mountParams = parsedSrc.search ? parsedSrc.search.slice(1) : '';
                            return {
                                meta: { id: blockId, component: '@ext:island', slot: slotName, props: { slug: extSlug, mode: 'mount', path: mountPath, params: mountParams } },
                                html: `<div class="edge-ext-island" data-edge-ext-slug="${escapeHtmlAttr(extSlug)}" data-edge-ext-path="${escapeHtmlAttr(mountPath)}" data-edge-ext-params="${escapeHtmlAttr(mountParams)}" data-edge-ext-mode="mount"></div>`,
                                hasCustomJs: false
                            };
                        }
                        return {
                            meta: { id: blockId, component: '@ext:island', slot: slotName, props: { slug: extSlug, mode: 'html', path: safeSrc } },
                            html: `<div class="edge-ext-island" data-edge-ext-src="${escapeHtmlAttr(safeSrc)}" data-edge-ext-slug="${escapeHtmlAttr(extSlug)}" data-edge-ext-mode="html"></div>`,
                            hasCustomJs: false
                        };
                    }
                    const { html: renderedHtml, hasCustomJs } = await renderBlockItem(block, blockId, componentMap, db, site.id, cleanSlug, precomputedArticleData, builtinContext, collectedDeps);
                    if (!renderedHtml) return null;
                    const { custom_js: _omitCustomJs, powered_by: _omitPb, translations: _omitTr, translations_json: _omitTrJson, ...publicBlockProps } = rawBlockProps;
                    return {
                        meta: { id: blockId, component: compSlug, slot: slotName, props: publicBlockProps },
                        html: renderedHtml,
                        hasCustomJs
                    };
                })
            );
            return { slotName, renderedItems };
        })
    );

    for (const { slotName, renderedItems } of slotRenderResults) {
        const slotHtmlParts: string[] = [];
        for (const item of renderedItems) {
            if (!item) continue;
            if (item.hasCustomJs) hasScopedBlockJs = true;
            blocksMeta.push(item.meta);
            slotHtmlParts.push(item.html);
            totalRenderedBlocks++;
        }
        renderedSlots.set(slotName, slotHtmlParts.join('\n'));
    }

    const mainPag = precomputedArticleData.resolvedPagination || null;
    const boundResults = precomputedArticleData.boundRouteParamResults || [];
    if ((isParameterizedPage || routeParams.page > 1) && !isPreview) {
        const primaryStreams = boundResults.some((r) => r.hasPage) ? boundResults.filter((r) => r.hasPage) : boundResults;
        if (boundResults.length === 0 || primaryStreams.every((r) => r.count === 0) || (mainPag && routeParams.page > mainPag.total_pages)) {
            return await renderCustom404OrFallback(db, site, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions, false);
        }
    }
    if (pendingCanonicalRedirect) {
        return {
            html: '',
            status: 302,
            redirectUrl: pendingCanonicalRedirect,
            noCache: true,
            preserveQuery: true
        };
    }
    builtinPage.pagination = mainPag;
    builtinContext.page.pagination = mainPag;

    const mainSlotHtml = (renderedSlots.get('main') || '').trim();
    if ((totalRenderedBlocks === 0 || !mainSlotHtml) && (renderedArticleHtml || builtinPage.title)) {
        const safeFallbackTitle = escapeHtml(String(builtinPage.title || ''));
        const safeFallbackSummary = builtinPage.summary ? `<p>${escapeHtml(String(builtinPage.summary))}</p>` : '';
        renderedSlots.set('main', (isArticleLike && renderedArticleHtml)
            ? `<div data-edge-fallback><h1>${safeFallbackTitle}</h1><div>${renderedArticleHtml}</div></div>`
            : `<div data-edge-fallback><h1>${safeFallbackTitle}</h1>${safeFallbackSummary}</div>`);
    }

    // Protect user/content braces inside pre-rendered slots from post-slot template re-evaluation.
    layoutHtml = layoutHtml.replace(/\{\{slot:([a-zA-Z0-9_-]+)(?::\d+)?\}\}/g, (_m, sName) =>
        (renderedSlots.get(sName) || '').replace(/\{\{/g, '\x00WALNUT_LBRACES\x00').replace(/\}\}/g, '\x00WALNUT_RBRACES\x00')
    );
    const selfPeer = peerTranslationList.find(p => p.isCurrent);
    const resolvedCanonicalAbs = buildCanonicalUrl(selfPeer?.url || canonicalLocalizedPath, effectiveHost);
    const defaultSeoAuthor = resolveSitePublicName(site);
    const seoMetadata = getSeoPlugin().assembleSeoMetadata(site, targetNodeData?.node, {
        currentUrl: resolvedCanonicalAbs,
        rawContent: isArticleLike ? (targetNodeData?.version?.content_raw || '') : undefined,
        pageNode: targetTemplateNode || undefined,
        authorName: matchedNodeMeta.author || (matchedNode as any)?.author || defaultSeoAuthor,
        breadcrumbs: rawBreadcrumbs
    });
    if (isTokenPreview) {
        seoMetadata.robots = 'noindex, nofollow';
    } else if (isTranslationFallback) {
        seoMetadata.robots = 'noindex, follow';
        // Keep canonical pointed at the resolved source-language URL rather than the untranslated fallback path or a template override.
        if (!matchedNodeMeta.canonical_url && !matchedNodeMeta.meta_canonical_url) {
            seoMetadata.canonicalUrl = resolvedCanonicalAbs;
            if (seoMetadata.structuredData) seoMetadata.structuredData.url = resolvedCanonicalAbs;
        }
    } else if (isUnlistedNode) {
        seoMetadata.robots = resolveMostRestrictiveRobots(seoMetadata.robots, 'noindex, follow');
    }
    const paginationSeoLinks = mainPag ? {
        prevUrl: mainPag.has_prev && mainPag.prev_url ? buildAbsoluteUrl(mainPag.prev_url, effectiveHost) : undefined,
        nextUrl: mainPag.has_next && mainPag.next_url ? buildAbsoluteUrl(mainPag.next_url, effectiveHost) : undefined
    } : undefined;
    const baseSeoHeaders = getSeoPlugin().serializeSeoHeaders(site, seoMetadata, hreflangLinks, builtinPage.locale || locale, paginationSeoLinks);
    const analyticsSnippet = buildAnalyticsHeadHtml(site.settings);
    const seoHeaders = analyticsSnippet ? `${baseSeoHeaders}\n${analyticsSnippet}` : baseSeoHeaders;

    if (isParameterizedPage || routeParams.page > 1 || (nodeType === 'article' && !isRestrictedNode && /prev_article|next_article|related_articles/.test(layoutHtml + Array.from(componentMap.values()).map(c => c.template_html || '').join('')))) {
        collectedDeps.add('article:*');
    }

    const isTplPreview = isPreview && isTemplateNode(matchedNode);
    const fullHtml = finalizeDocumentHtml({
        layoutHtml, site, themeNode, themeMeta, themeSlug, siteSettingsObj,
        matchedNode, builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders,
        routePath, bareRoutePath: nodeBarePath, isParameterizedPage, routeParams,
        locale, isPreview, isTplPreview, activeExtMap
    });
    const isSensitiveVisibility = effectiveNodeVisibility === 'password'
        || effectiveNodeVisibility === 'private'
        || effectiveNodeVisibility === 'api_only';
    const finalStatus = cleanSlug === '404' ? 404 : (cleanSlug === '500' ? 500 : (cleanSlug === '503' || cleanSlug === 'maintenance' ? 503 : 200));

    return {
        html: fullHtml,
        status: finalStatus,
        entityId: matchedNode.id,
        entityType: matchedNode.type || 'page',
        visibility: effectiveNodeVisibility,
        title: matchedNode.title,
        locale: builtinPage.locale || locale,
        dependencies: Array.from(collectedDeps),
        robots: (isPasswordProtected || isTplPreview || isTokenPreview || effectiveNodeVisibility === 'private' || effectiveNodeVisibility === 'api_only')
            ? 'noindex, nofollow'
            : seoMetadata.robots,
        noCache: isPasswordProtected || isSensitiveVisibility || isTplPreview || isTokenPreview,
        skipSiteRoutesPersist: isSensitiveVisibility || isTplPreview || isTokenPreview || isParameterizedPage || routeParams.page > 1,
        translationGroupId: transGroupId || undefined,
        isTranslationFallback,
        isTokenPreview
    };
}
