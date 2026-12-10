import type { D1Database } from '@cloudflare/workers-types';
import type { Site, AuthenticatedUser, ThemeComponentManifest } from '../types';
import { SeoPlugin, resolveMostRestrictiveRobots, buildAnalyticsHeadHtml } from '../services/seo.plugin';
import { fetchAsset } from './template';
import { renderFallbackErrorHtml, resolveSitePublicName, normalizeRoutePath } from '../core/dal';
import { buildAbsoluteUrl, buildCanonicalUrl, resolveEffectiveDomain } from '../core/url';
import { sanitizeRedirectTarget, isSiteAdminUser } from '../core/utils';
import { normalizeTaxonomySlug } from '../../shared/content-rules';
import { buildLocalizedRoutePath, normalizeLocaleCode, resolveThemeLocaleDict, getSiteSupportedLocales, parseUtcDate } from '../core/i18n';
import {
    findPublishedNodeBySlug,
    findLatestActiveVersion,
    findPublishedThemeBundle,
    getPeerTranslationLinks,
    getNodeBacklinks,
    getArticleNavigationAndRelated,
    queryNodesWithFilters,
    findNodeById,
    findSiteRouteByPath,
    findTranslatedTemplatePage,
    findPageLookupTargetBySlug,
    findPreferredArticleTemplatePage,
    findPublishedBreadcrumbAncestors,
    findSiteMemberRole,
    isRestrictedAccess,
    normalizeContentVisibility
} from '../core/dal';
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
    renderMarkdownToHtml,
    processThemeMarkdownComponents
} from './markdown-parser';
import { resolveApiProtocolValue } from './api-protocol';

export {
    escapeHtmlAttr,
    safeJsonStringify,
    sanitizeUrlAttr,
    renderMarkdownToHtml,
    processThemeMarkdownComponents,
    resolveApiProtocolValue
};
import {
    resolveBuiltinSiteFields,
    resolveBuiltinPageFields,
    applyBlockFieldMap,
    type BuiltinRenderContext,
    type ArchivePaginationMeta
} from './field-mapping';
import { resolveActivePublicExtensionsMap, finalizeDocumentHtml } from './dynamic-head';

let _seoPlugin: SeoPlugin | null = null;
function getSeoPlugin(): SeoPlugin {
    return _seoPlugin || (_seoPlugin = new SeoPlugin());
}

const DEFAULT_LAYOUT_SKELETON = `{{edge_head}}\n{{slot:header:1}}\n{{slot:subnav:2}}\n{{slot:main}}\n{{slot:sidebar:3}}\n{{slot:footer:1}}\n{{edge_foot}}`;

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
};

interface VirtualArchiveState {
    archiveContext: {
        type: 'tag' | 'category' | 'paginated';
        term?: string;
        page: number;
        perPage: number;
    };
    pagination: ArchivePaginationMeta;
    items: any[];
    baseNode?: any;
    baseVersion?: any;
}

async function resolveVirtualArchiveRoute(
    db: D1Database,
    site: Site,
    cleanSlug: string,
    locale: string,
    siteDefaultLocale: string,
    isPreview: boolean
): Promise<{ earlyRedirect?: DynamicRenderResult; node?: any; version?: any; archiveState?: VirtualArchiveState } | null> {
    if (!cleanSlug) return null;
    const pgMatch = cleanSlug.match(/^(?:(.+)\/)?page\/(\d+)$/i);
    const pageNum = pgMatch ? parseInt(pgMatch[2], 10) : 1;
    if (pgMatch && (!Number.isFinite(pageNum) || pageNum < 1)) return null;
    const basePart = (pgMatch ? (pgMatch[1] || '') : cleanSlug).replace(/^\/+|\/+$/g, '');

    const tagMatch = basePart.match(/^(?:tags|tag)\/([^/]+)$/i);
    const catMatch = basePart.match(/^(?:category|categories)\/([^/]+)$/i);
    if (!pgMatch && !tagMatch && !catMatch) return null;

    const siteSettings = parseMeta(site.settings);
    const pageLoc = locale || siteDefaultLocale;
    const supportedSet = new Set(getSiteSupportedLocales(site).map(l => normalizeLocaleCode(l).toLowerCase()));
    if (!supportedSet.has(normalizeLocaleCode(pageLoc).toLowerCase())) return null;
    const archiveType: 'tag' | 'category' | 'paginated' = tagMatch ? 'tag' : (catMatch ? 'category' : 'paginated');
    let term: string | undefined;
    let rawTerm = '';
    let canonicalBasePart = basePart;
    let baseNode: any = null;
    let baseVersion: any = null;
    let perPage = Math.max(1, Math.min(50, Number(siteSettings?.routing?.archive_per_page) || 12));

    if (tagMatch || catMatch) {
        try {
            rawTerm = decodeURIComponent((tagMatch || catMatch)![1]).trim();
        } catch {
            return null;
        }
        const canonicalTerm = normalizeTaxonomySlug(rawTerm);
        if (!rawTerm || rawTerm.length > 80 || !canonicalTerm) return null;
        term = canonicalTerm;
        canonicalBasePart = `${tagMatch ? 'tags' : 'category'}/${canonicalTerm}`;
        const tplRef = siteSettings?.routing?.archive_template_page_id || 'archive';
        const byId = siteSettings?.routing?.archive_template_page_id
            ? await findNodeById(db, tplRef, undefined, site.id)
            : null;
        const cand = (byId && byId.type === 'page' ? byId : null)
            || await findPageLookupTargetBySlug(db, site.id, tplRef, 'template', pageLoc)
            || await findPublishedNodeBySlug(db, site.id, tplRef, pageLoc, 'all', false, false, siteDefaultLocale, true);
        const candPubMs = cand?.published_at ? (parseUtcDate(cand.published_at)?.getTime() ?? NaN) : NaN;
        const candMeta = cand ? parseMeta(cand.metadata) : {};
        if (
            cand
            && cand.site_id === site.id
            && !cand.deleted_at
            && (isPreview || cand.status === 'published')
            && (isPreview || Number.isNaN(candPubMs) || candPubMs <= Date.now())
            && (isPreview || !isRestrictedAccess(cand.visibility, candMeta))
        ) {
            baseNode = cand;
            baseVersion = await findLatestActiveVersion(db, cand.id);
        }
    } else {
        baseNode = await findPublishedNodeBySlug(db, site.id, basePart || '/', pageLoc, 'all', isPreview, false, siteDefaultLocale, true);
        if (!baseNode || isTemplateNode(baseNode)) return null;
        const baseMeta = parseMeta(baseNode.metadata);
        if (baseMeta.page_type === 'redirect' || isRestrictedAccess(baseNode.visibility, baseMeta)) return null;
        baseVersion = await findLatestActiveVersion(db, baseNode.id);
        const rawVerText = String(baseVersion?.content_raw || '') + JSON.stringify(baseMeta);
        const supportsPag = Boolean(baseMeta.paginated === true || Number(baseMeta.per_page) > 0 || /@api:(?:articles?|feed)/i.test(rawVerText));
        if (!supportsPag) return null;
        const limitMatch = rawVerText.match(/@api:(?:articles?|feed)[^"'\s]*[?&]limit=(\d+)/i);
        perPage = Math.max(1, Math.min(50, Number(baseMeta.per_page) || (limitMatch ? Number(limitMatch[1]) : 12)));
        if (pageNum === 1) {
            return {
                earlyRedirect: {
                    html: '',
                    status: 302,
                    redirectUrl: buildLocalizedRoutePath(basePart ? `/${basePart}` : '/', baseNode.locale || pageLoc, siteDefaultLocale),
                    noCache: true,
                    preserveQuery: true
                }
            };
        }
    }

    const filterLoc = archiveType === 'paginated' ? (baseNode?.locale || pageLoc) : pageLoc;
    const baseMetaObj = parseMeta(baseNode?.metadata);
    const listRes = await queryNodesWithFilters(db, {
        siteId: site.id,
        type: 'article',
        status: 'published',
        excludeApiOnly: true,
        locale: filterLoc,
        tag: archiveType === 'tag' ? term : (archiveType === 'paginated' ? (baseMetaObj.filter_tag || baseMetaObj.tag) : undefined),
        folder: archiveType === 'category' ? term : (archiveType === 'paginated' ? (baseMetaObj.filter_folder || baseMetaObj.category) : undefined),
        page: pageNum,
        limit: perPage
    }, false);

    const total = Number(listRes.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    if (total === 0 || pageNum > totalPages) return null;

    if ((tagMatch || catMatch) && ((pgMatch && pageNum === 1) || basePart !== canonicalBasePart)) {
        const canonRel = pageNum > 1 ? `/${canonicalBasePart}/page/${pageNum}` : `/${canonicalBasePart}`;
        return {
            earlyRedirect: {
                html: '',
                status: 302,
                redirectUrl: buildLocalizedRoutePath(canonRel, pageLoc, siteDefaultLocale),
                noCache: true,
                preserveQuery: true
            }
        };
    }

    const baseRoutePrefix = canonicalBasePart ? `/${canonicalBasePart}` : '/';
    const pageUrl = (n: number) => buildLocalizedRoutePath(
        n === 1 ? baseRoutePrefix : `${baseRoutePrefix === '/' ? '' : baseRoutePrefix}/page/${n}`,
        filterLoc,
        siteDefaultLocale
    );
    const pages = Array.from({ length: Math.min(totalPages, 20) }, (_, idx) => ({
        number: idx + 1,
        url: pageUrl(idx + 1),
        is_current: idx + 1 === pageNum
    }));
    const pagination: ArchivePaginationMeta = {
        current_page: pageNum,
        total_pages: totalPages,
        per_page: perPage,
        total_items: total,
        has_prev: pageNum > 1,
        has_next: pageNum < totalPages,
        prev_url: pageNum > 1 ? pageUrl(pageNum - 1) : '',
        next_url: pageNum < totalPages ? pageUrl(pageNum + 1) : '',
        pages
    };
    const items = (listRes.nodes || []).map((r: any) => {
        const cleanItemSlug = String(r.slug || '').replace(/^\/+/, '');
        return {
            ...r,
            url: buildLocalizedRoutePath(cleanItemSlug ? `/${cleanItemSlug}` : '/', r.locale || filterLoc, siteDefaultLocale)
        };
    });

    const baseTitle = baseNode?.title || (term ? `${archiveType === 'tag' ? '#' : ''}${term}` : 'Archive');
    const pageTitle = pageNum > 1 ? `${baseTitle} (${pageNum}/${totalPages})` : baseTitle;
    const virtualNode = {
        ...(baseNode || {}),
        id: baseNode?.id || `arc_${archiveType}_${term || basePart || 'root'}`,
        site_id: site.id,
        type: 'archive',
        slug: cleanSlug,
        locale: filterLoc,
        title: pageTitle,
        summary: baseNode?.summary || `${baseTitle} - ${total}`,
        status: 'published',
        visibility: 'public',
        metadata: JSON.stringify({
            ...(baseMetaObj || {}),
            page_type: 'archive',
            archive_type: archiveType,
            archive_term: term || ''
        })
    };

    return {
        node: virtualNode,
        version: baseVersion,
        archiveState: {
            archiveContext: { type: archiveType, term, page: pageNum, perPage },
            pagination,
            items,
            baseNode,
            baseVersion
        }
    };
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
        effectiveNodeVisibility: string;
        canonicalLocalizedPath: string;
        cleanSlug: string;
        routePath: string;
        siteDefaultLocale: string;
        requestedLocale: string;
        isTranslationFallback: boolean;
        archiveState?: VirtualArchiveState;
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
        const vis = normalizeContentVisibility(pNode.visibility, pMeta.access_permission);
        return {
            matchedNode: pNode,
            matchedVersion: pVer,
            matchedNodeMeta: pMeta,
            isPasswordProtected: false,
            isRestrictedNode: isRestrictedAccess(vis, pMeta),
            isUnlistedNode: vis === 'unlisted',
            effectiveNodeVisibility: vis,
            canonicalLocalizedPath: buildLocalizedRoutePath(barePath, pLoc, siteDefaultLocale),
            cleanSlug: barePath === '/' ? '' : barePath.replace(/^\/+/, ''),
            routePath: barePath,
            siteDefaultLocale,
            requestedLocale: pLoc,
            isTranslationFallback: false,
            archiveState: undefined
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
    let archiveState: VirtualArchiveState | undefined = undefined;

    try {
        const routeRow = await findSiteRouteByPath(db, site.id, localizedLookupPath);
        if (routeRow && routeRow.entity_id && routeRow.entity_id !== 'home' && normalizeLocaleCode(routeRow.locale || siteDefaultLocale) === normalizeLocaleCode(locale || siteDefaultLocale)) {
            matchedNode = await findNodeById(db, routeRow.entity_id, routeRow.entity_type as any);
            const pubTs = matchedNode?.published_at ? (parseUtcDate(matchedNode.published_at)?.getTime() ?? NaN) : NaN;
            if (matchedNode && (matchedNode.deleted_at || (!isPreview && (matchedNode.status !== 'published' || isTemplateNode(matchedNode) || (!Number.isNaN(pubTs) && pubTs > Date.now()))))) {
                matchedNode = null;
            }
            if (matchedNode && normalizeLocaleCode(matchedNode.locale || siteDefaultLocale) !== normalizeLocaleCode(locale || siteDefaultLocale)) {
                matchedNode = null;
            }
            if (matchedNode) {
                matchedVersion = await findLatestActiveVersion(db, matchedNode.id);
            }
        }
    } catch {}

    if (!matchedNode) {
        if (!isHomePage) {
            matchedNode = await findPublishedNodeBySlug(db, site.id, cleanSlug, locale, 'all', isPreview, false, siteDefaultLocale, true);
            if (!matchedNode && isPreview) {
                matchedNode = await findPublishedNodeBySlug(db, site.id, cleanSlug, locale, 'all', true, false, siteDefaultLocale, false);
            }
            if (isTemplateNode(matchedNode) && !isPreview) matchedNode = null;
        } else {
            // Root path MUST prioritize exact normalized locale match so an earlier-published non-default homepage cannot hijack '/'.
            const targetLoc = locale || siteDefaultLocale;
            const exactHome = await findPublishedNodeBySlug(db, site.id, '/', targetLoc, 'all', isPreview, true);
            if (exactHome && (!isTemplateNode(exactHome) || isPreview)) {
                matchedNode = exactHome;
            } else if (renderOptions?.hasExplicitLocalePrefix && normalizeLocaleCode(targetLoc) !== normalizeLocaleCode(siteDefaultLocale)) {
                const defaultHome = await findPublishedNodeBySlug(db, site.id, '/', siteDefaultLocale, 'all', isPreview, true);
                if (defaultHome && (!isTemplateNode(defaultHome) || isPreview)) {
                    matchedNode = defaultHome;
                }
            } else if (!renderOptions?.hasExplicitLocalePrefix && !isPreview) {
                // Only when the default-locale homepage is unpublished, issue a temporary 302 (never 301) to avoid SEO cache poisoning.
                const fallbackHome = await findPublishedNodeBySlug(db, site.id, '/', targetLoc, 'all', false, false);
                if (fallbackHome && !isTemplateNode(fallbackHome)) {
                    const fbLocale = fallbackHome.locale || siteDefaultLocale;
                    if (normalizeLocaleCode(fbLocale) !== normalizeLocaleCode(siteDefaultLocale)) {
                        return {
                            earlyResult: {
                                html: '',
                                status: 302,
                                redirectUrl: buildLocalizedRoutePath('/', fbLocale, siteDefaultLocale),
                                noCache: true,
                                preserveQuery: true
                            }
                        };
                    }
                }
            }
        }
    }

    let isPasswordProtected = false;
    let isRestrictedNode = false;
    let isUnlistedNode = false;
    let effectiveNodeVisibility = 'public';
    if (matchedNode) {
        const nodeMeta = parseMeta(matchedNode.metadata);
        const vis = normalizeContentVisibility(matchedNode.visibility, nodeMeta.access_permission);
        effectiveNodeVisibility = vis;
        isRestrictedNode = isRestrictedAccess(vis, nodeMeta);
        isUnlistedNode = vis === 'unlisted';

        if (vis === 'api_only' && !isPreview) {
            matchedNode = null;
        } else if (vis === 'private' && !isPreview) {
            const isAdmin = Boolean(
                user && isSiteAdminUser(user)
                && (user.global_role === 'superadmin' || (await findSiteMemberRole(db, site.id, user.id)) === 'admin')
            );
            if (!isAdmin) {
                return { earlyResult: { html: renderFallbackErrorHtml(403 as any, resolveSitePublicName(site), locale), status: 403, noCache: true, visibility: 'private', skipSiteRoutesPersist: true } };
            }
        } else if (vis === 'password') {
            isPasswordProtected = true;
            const expectedPw = String(nodeMeta.access_password || '').trim();
            const unlocked = (isPreview && Boolean(user))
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
        const virtualArchive = await resolveVirtualArchiveRoute(db, site, cleanSlug, locale, siteDefaultLocale, isPreview);
        if (virtualArchive?.earlyRedirect) {
            return { earlyResult: virtualArchive.earlyRedirect };
        }
        if (virtualArchive?.node) {
            matchedNode = virtualArchive.node;
            matchedVersion = virtualArchive.version || null;
            archiveState = virtualArchive.archiveState;
        }
    }

    if (!matchedNode) {
        const errCode = cleanSlug === '500' ? 500 : (cleanSlug === '503' || cleanSlug === 'maintenance') ? 503 : 404;
        if (errCode === 404 && cleanSlug !== '404') {
            try {
                const c404 = await findPublishedNodeBySlug(db, site.id, '404', locale, 'all', isPreview, false, siteDefaultLocale, false);
                if (c404 && !isTemplateNode(c404) && !isRestrictedAccess(c404.visibility, parseMeta(c404.metadata))) {
                    const res = await renderDynamicVisitorPage(db, site, '/404', host, locale, user, isPreview, verifyPasswordUnlock, {
                        ...(renderOptions || {}),
                        requestPath: '/404'
                    });
                    if (res.html) return { earlyResult: { html: res.html, status: 404, noCache: true } };
                }
            } catch {}
        }
        return { earlyResult: { html: renderFallbackErrorHtml(errCode as any, resolveSitePublicName(site), locale), status: errCode, noCache: true } };
    }

    const nodeBarePath = normalizeRoutePath(matchedNode.slug);
    const requestedLocale = locale || siteDefaultLocale;
    const nodeLocale = matchedNode.locale || requestedLocale;
    const canonicalLocalizedPath = buildLocalizedRoutePath(nodeBarePath, nodeLocale, siteDefaultLocale);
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
        effectiveNodeVisibility,
        canonicalLocalizedPath,
        cleanSlug,
        routePath,
        siteDefaultLocale,
        requestedLocale,
        isTranslationFallback,
        archiveState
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
        const dbNode = await findNodeById(db, id);
        if (dbNode) {
            return (dbNode.site_id === site.id && !dbNode.deleted_at && isTemplateNode(dbNode) && (isPreview || dbNode.status === 'published')) ? dbNode : null;
        }
        const byTplSlug = await findPageLookupTargetBySlug(db, site.id, id, 'template', requestLocale);
        if (byTplSlug && byTplSlug.site_id === site.id && !byTplSlug.deleted_at && (isPreview || byTplSlug.status === 'published')) {
            return byTplSlug;
        }
        const bySlug = await findPublishedNodeBySlug(db, site.id, id, requestLocale, isPreview ? 'all' : false, isPreview, false, undefined, false);
        if (bySlug && bySlug.site_id === site.id && !bySlug.deleted_at && isTemplateNode(bySlug) && (isPreview || bySlug.status === 'published')) {
            return bySlug;
        }
        return themeTemplates.find(t => t.id === id || t.slug === id) || null;
    };

    const ownBlocks = extractBlocksFromNode(matchedNode, matchedVersion);
    const tplId = matchedNodeMeta.template_page_id || matchedNodeMeta.template_id || matchedNodeMeta.template_slug || '';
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
        const tplTransGroupId = targetTemplateNode.translation_group_id || tplMeta.translation_group_id || '';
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
    }
): Promise<DynamicRenderResult> {
    const resolved = await resolveVisitorNodeWithGates(db, site, rawPath, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions);
    if ('earlyResult' in resolved) return resolved.earlyResult;

    const {
        matchedNode, matchedVersion, matchedNodeMeta, isPasswordProtected,
        isRestrictedNode, isUnlistedNode, effectiveNodeVisibility, canonicalLocalizedPath, cleanSlug, routePath, siteDefaultLocale,
        requestedLocale, isTranslationFallback, archiveState
    } = resolved;

    const collectedDeps = new Set<string>();
    const nodeBarePath = matchedNode ? normalizeRoutePath(matchedNode.slug) : '/';
    const requestLocale = isTranslationFallback
        ? requestedLocale
        : (matchedNode ? (matchedNode.locale || locale || siteDefaultLocale) : (locale || siteDefaultLocale));
    const nodeType = matchedNode?.type || 'page';
    const isArticleLike = nodeType === 'article' || nodeType === 'micro';
    const rawArticleMarkdown = isArticleLike ? (matchedVersion?.content_raw || '') : '';
    const transGroupId = matchedNode?.translation_group_id || matchedNodeMeta.translation_group_id;
    const effectiveHost = resolveEffectiveDomain(site.primary_domain, host);

    // Parallelize independent cold-path D1 lookups (theme, translations, wiki targets, breadcrumb ancestors) into one Promise.all batch.
    const [
        themeBundle,
        wikiTargetPathMap,
        peerLinks,
        rawBreadcrumbs,
        rawBacklinks,
        articleNavAndRelated
    ] = await Promise.all([
        findPublishedThemeBundle(db, site.id),
        isArticleLike
            ? resolveWikiTargetsForMarkdown(db, site.id, rawArticleMarkdown, requestLocale, siteDefaultLocale)
            : Promise.resolve(undefined),
        transGroupId
            ? getPeerTranslationLinks(db, site.id, matchedNode.id, effectiveHost, siteDefaultLocale, isTranslationFallback ? '__fallback__' : requestedLocale)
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
            : Promise.resolve([]),
        (isArticleLike && matchedNode)
            ? getNodeBacklinks(db, site.id, matchedNode.id, matchedNode.title, cleanSlug)
            : Promise.resolve([]),
        (nodeType === 'article' && matchedNode && !isRestrictedNode)
            ? getArticleNavigationAndRelated(db, site.id, matchedNode, requestLocale, siteDefaultLocale, 6)
            : Promise.resolve({ prevArticle: null, nextArticle: null, relatedArticles: [] })
    ]);

    const { themeNode, templates: themeTemplates, components: componentNodeList } = themeBundle;
    const themeMeta = parseMeta(themeNode?.metadata);
    const componentMap = buildComponentLookupMap(componentNodeList || []);

    const { targetTemplateNode, templateBlocks, ownBlocks } = await resolveBoundTemplateAndBlocks(
        db, site, matchedNode, matchedVersion, matchedNodeMeta, themeTemplates, requestLocale, siteDefaultLocale, isPreview
    );

    const mdThemeMeta = { ...(themeMeta || {}), ...(site.settings || {}) };
    const renderedArticleHtml = isArticleLike
        ? processThemeMarkdownComponents(rawArticleMarkdown, mdThemeMeta, {
            currentLocale: requestLocale,
            defaultLocale: siteDefaultLocale,
            targetPathMap: wikiTargetPathMap
        })
        : '';

    let peerTranslationList: Array<{ locale: string; url: string; isCurrent: boolean }> = [];
    let translationsJson = '[]';
    const hreflangLinks: Array<{ locale: string; url: string }> = [];
    if (transGroupId && peerLinks.length > 1) {
        peerTranslationList = peerLinks.map((p: { url: string; isCurrent: boolean; locale: string }) => ({
            locale: escapeHtmlAttr(p.locale),
            url: sanitizeUrlAttr(p.url),
            isCurrent: Boolean(p.isCurrent)
        }));
        translationsJson = safeJsonStringify(peerLinks);
        const seenHreflang = new Set<string>();
        for (const p of peerLinks as Array<{ locale: string; url: string }>) {
            if (p.locale && !seenHreflang.has(p.locale)) {
                seenHreflang.add(p.locale);
                hreflangLinks.push({ locale: p.locale, url: buildCanonicalUrl(p.url, effectiveHost) });
            }
        }
        const defaultPeer = peerLinks.find((p: { locale: string }) => normalizeLocaleCode(p.locale) === normalizeLocaleCode(siteDefaultLocale)) || peerLinks[0];
        if (defaultPeer) hreflangLinks.push({ locale: 'x-default', url: buildCanonicalUrl(defaultPeer.url, effectiveHost) });
    }

    const targetNodeData = matchedNode ? { node: matchedNode, version: matchedVersion || undefined } : null;
    const themeSlug = themeNode?.slug || (site as any).theme_id || '';
    const builtinSite = resolveBuiltinSiteFields(site, host, themeSlug, locale);
    const localizedBuiltinPath = buildLocalizedRoutePath(routePath, locale, siteDefaultLocale);
    const builtinPage = resolveBuiltinPageFields(targetNodeData, localizedBuiltinPath, host, locale, site, renderedArticleHtml, {
        requestedLocale,
        translationFallback: isTranslationFallback,
        hasTranslations: peerTranslationList.length > 1,
        breadcrumbs: rawBreadcrumbs,
        prevArticle: articleNavAndRelated.prevArticle,
        nextArticle: articleNavAndRelated.nextArticle,
        relatedArticles: articleNavAndRelated.relatedArticles,
        pagination: archiveState?.pagination || null,
        archiveType: archiveState?.archiveContext.type,
        archiveTerm: archiveState?.archiveContext.term,
        archiveItems: archiveState?.items
    });
    const builtinContext: BuiltinRenderContext = { site: builtinSite, page: builtinPage };
    const seenBacklinkKeys = new Set<string>();
    const precomputedBacklinks = (Array.isArray(rawBacklinks) ? rawBacklinks : [])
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
                url: sanitizeUrlAttr(localizedUrl),
                type: b.type,
                maturity: b.maturity
            };
        });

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
        prevArticle: articleNavAndRelated.prevArticle,
        nextArticle: articleNavAndRelated.nextArticle,
        relatedArticles: articleNavAndRelated.relatedArticles,
        archiveContext: archiveState?.archiveContext,
        apiCache: new Map()
    };

    let layoutHtml: string = themeMeta.layout_html || DEFAULT_LAYOUT_SKELETON;
    if (!themeMeta.layout_html && themeMeta.layout_file) {
        const themeAssetVer = themeNode?.updated_at || themeNode?.current_version_id || themeMeta.version || themeNode?.version || '';
        const fileContent = await fetchAsset(`/theme/${themeSlug}/${themeMeta.layout_file.replace(/^\/+/, '')}`, renderOptions?.env, themeAssetVer);
        if (fileContent) layoutHtml = fileContent;
    }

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

        // Render all blocks within a slot concurrently so multiple @api: queries don't stack sequentially.
        const renderedItems = await Promise.all(
            preparedBlocks.map(async ({ block, blockId, compSlug, rawBlockProps }) => {
                if (isExtIslandPlaceholder(block)) {
                    const extSlug = String(rawBlockProps.slug || '').trim().toLowerCase();
                    const safeSrc = activeExtMap.has(extSlug) ? buildSafeExtIslandSrc(extSlug, rawBlockProps.path, rawBlockProps.params) : null;
                    if (!safeSrc) return null;
                    return {
                        meta: { id: blockId, component: '@ext:island', slot: slotName, props: { slug: extSlug, path: safeSrc } },
                        html: `<div class="edge-ext-island" data-edge-ext-src="${escapeHtmlAttr(safeSrc)}" data-edge-ext-slug="${escapeHtmlAttr(extSlug)}"></div>`,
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

    const mainSlotHtml = (renderedSlots.get('main') || '').trim();
    if (archiveState && (totalRenderedBlocks === 0 || !mainSlotHtml)) {
        const itemsHtml = archiveState.items.map((item: any) => (
            `<div data-archive-item class="py-4 border-b border-current/10"><h2><a href="${sanitizeUrlAttr(item.url || '/')}">${escapeHtmlAttr(item.title || '')}</a></h2>${item.summary ? `<p>${escapeHtmlAttr(item.summary)}</p>` : ''}</div>`
        )).join('\n');
        const pag = archiveState.pagination;
        const navHtml = pag.total_pages > 1
            ? `<nav aria-label="Pagination" class="flex items-center justify-between py-6">${pag.has_prev ? `<a rel="prev" href="${sanitizeUrlAttr(pag.prev_url)}">&larr; Prev (${pag.current_page - 1})</a>` : '<span></span>'}<span>${pag.current_page} / ${pag.total_pages}</span>${pag.has_next ? `<a rel="next" href="${sanitizeUrlAttr(pag.next_url)}">Next (${pag.current_page + 1}) &rarr;</a>` : '<span></span>'}</nav>`
            : '';
        renderedSlots.set('main', `<div data-walnut-archive="${escapeHtmlAttr(archiveState.archiveContext.type)}"><h1>${builtinPage.title}</h1>${itemsHtml}${navHtml}</div>`);
    } else if ((totalRenderedBlocks === 0 || !mainSlotHtml) && (renderedArticleHtml || builtinPage.title)) {
        renderedSlots.set('main', (isArticleLike && renderedArticleHtml)
            ? `<div data-edge-fallback><h1>${builtinPage.title}</h1><div>${renderedArticleHtml}</div></div>`
            : `<div data-edge-fallback><h1>${builtinPage.title}</h1>${builtinPage.summary ? `<p>${builtinPage.summary}</p>` : ''}</div>`);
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
    const isTaxonomyArchive = Boolean(
        archiveState && (archiveState.archiveContext.type === 'tag' || archiveState.archiveContext.type === 'category')
    );
    if (isTranslationFallback) {
        seoMetadata.robots = 'noindex, follow';
        // Keep canonical pointed at the resolved source-language URL rather than the untranslated fallback path or a template override.
        if (!matchedNodeMeta.canonical_url && !matchedNodeMeta.meta_canonical_url) {
            seoMetadata.canonicalUrl = resolvedCanonicalAbs;
            if (seoMetadata.structuredData) seoMetadata.structuredData.url = resolvedCanonicalAbs;
        }
    } else if (isUnlistedNode || isTaxonomyArchive) {
        seoMetadata.robots = resolveMostRestrictiveRobots(seoMetadata.robots, 'noindex, follow');
    }
    const paginationSeoLinks = archiveState ? {
        prevUrl: archiveState.pagination.has_prev ? buildAbsoluteUrl(archiveState.pagination.prev_url, effectiveHost) : undefined,
        nextUrl: archiveState.pagination.has_next ? buildAbsoluteUrl(archiveState.pagination.next_url, effectiveHost) : undefined
    } : undefined;
    const baseSeoHeaders = getSeoPlugin().serializeSeoHeaders(site, seoMetadata, hreflangLinks, builtinPage.locale || locale, paginationSeoLinks);
    const analyticsSnippet = buildAnalyticsHeadHtml(site.settings);
    const seoHeaders = analyticsSnippet ? `${baseSeoHeaders}\n${analyticsSnippet}` : baseSeoHeaders;

    if (archiveState || (nodeType === 'article' && !isRestrictedNode && /prev_article|next_article|related_articles/.test(layoutHtml + Array.from(componentMap.values()).map(c => c.template_html || '').join('')))) {
        collectedDeps.add('article:*');
    }

    const isTplPreview = isPreview && isTemplateNode(matchedNode);
    const fullHtml = finalizeDocumentHtml({
        layoutHtml, site, themeNode, themeMeta, themeSlug, siteSettingsObj,
        matchedNode, builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders,
        routePath, locale, isPreview, isTplPreview, activeExtMap
    });
    const isSensitiveVisibility = effectiveNodeVisibility === 'password'
        || effectiveNodeVisibility === 'private'
        || effectiveNodeVisibility === 'api_only';
    const finalStatus = cleanSlug === '404' ? 404 : (cleanSlug === '500' ? 500 : (cleanSlug === '503' || cleanSlug === 'maintenance' ? 503 : 200));

    return {
        html: fullHtml,
        status: finalStatus,
        entityId: archiveState ? (archiveState.baseNode?.id || undefined) : matchedNode.id,
        entityType: matchedNode.type || 'page',
        visibility: effectiveNodeVisibility,
        title: matchedNode.title,
        locale: builtinPage.locale || locale,
        dependencies: Array.from(collectedDeps),
        robots: (isPasswordProtected || isTplPreview || effectiveNodeVisibility === 'private' || effectiveNodeVisibility === 'api_only')
            ? 'noindex, nofollow'
            : seoMetadata.robots,
        noCache: isPasswordProtected || isSensitiveVisibility || isTplPreview,
        skipSiteRoutesPersist: isTranslationFallback || isSensitiveVisibility || isTplPreview,
        translationGroupId: transGroupId || undefined
    };
}
