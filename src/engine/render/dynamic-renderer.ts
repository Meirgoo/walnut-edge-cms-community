import type { D1Database } from '@cloudflare/workers-types';
import type { Site, AuthenticatedUser, ThemeComponentManifest } from '../types';
import { SeoPlugin, resolveMostRestrictiveRobots } from '../services';
import { ENGINE_CORE_VERSION, getSharedPluginEngine, createHookContext } from '../kernel';
import { renderTemplate, fetchAsset } from './template';
import { renderFallbackErrorHtml, resolveSiteBrandInfo, resolveSitePublicName, normalizeRoutePath } from '../core/dal';
import { buildAbsoluteUrl, resolveEffectiveDomain } from '../core/url';
import { sanitizeRedirectTarget, sanitizeHexColor, isSiteAdminUser } from '../core/utils';
import { getInlineI18nScript, buildLocalizedRoutePath, normalizeLocaleCode } from '../core/i18n';
import {
    findPublishedNodeBySlug,
    findLatestActiveVersion,
    findPublishedThemeBundle,
    getPeerTranslationLinks,
    getNodeBacklinks,
    findNodeById,
    findSiteRouteByPath,
    findTranslatedTemplatePage,
    findPageLookupTargetBySlug,
    findPreferredArticleTemplatePage,
    findPublishedBreadcrumbAncestors,
    findSiteMemberRole,
    isRestrictedAccess,
    normalizeContentVisibility,
    resolveSiteThemeConfig
} from '../core/dal';
import {
    EXT_ISLAND_SLUG_RE,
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
    buildTemplateScope,
    applyBlockFieldMap,
    type BuiltinRenderContext
} from './field-mapping';

const seoPlugin = new SeoPlugin();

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
    translationGroupId?: string;
};

async function resolveVisitorNodeWithGates(
    db: D1Database,
    site: Site,
    rawPath: string,
    host: string,
    locale: string,
    user?: AuthenticatedUser,
    isPreview = false,
    verifyPasswordUnlock?: (nodeId: string, accessPassword: string) => Promise<boolean>,
    renderOptions?: { requestPath?: string; hasExplicitLocalePrefix?: boolean }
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
    }
> {
    const isHomePage = rawPath === '/' || rawPath === '';
    const cleanSlug = rawPath.replace(/^\/+|\/+$/g, '').replace(/^(article|page)\//, '');
    const routePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const localizedLookupPath = buildLocalizedRoutePath(routePath, locale || siteDefaultLocale, siteDefaultLocale);

    let matchedNode: any = null;
    let matchedVersion: any = null;

    try {
        const routeRow = await findSiteRouteByPath(db, site.id, localizedLookupPath);
        if (routeRow && routeRow.entity_id && routeRow.entity_id !== 'home' && normalizeLocaleCode(routeRow.locale || siteDefaultLocale) === normalizeLocaleCode(locale || siteDefaultLocale)) {
            matchedNode = await findNodeById(db, routeRow.entity_id, routeRow.entity_type as any);
            if (matchedNode && (matchedNode.deleted_at || (!isPreview && (matchedNode.status !== 'published' || isTemplateNode(matchedNode))))) {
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
            matchedNode = await findPublishedNodeBySlug(db, site.id, cleanSlug, locale, 'all', isPreview, false, siteDefaultLocale);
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
                                noCache: true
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
                return { earlyResult: { html: renderFallbackErrorHtml(403 as any, resolveSitePublicName(site), locale), status: 403, noCache: true } };
            }
        } else if (vis === 'password') {
            isPasswordProtected = true;
            const expectedPw = String(nodeMeta.access_password || '');
            const unlocked = (isPreview && Boolean(user))
                || (verifyPasswordUnlock ? await verifyPasswordUnlock(matchedNode.id, expectedPw) : false);
            if (!unlocked) {
                return {
                    earlyResult: {
                        html: '',
                        status: 200,
                        passwordRequired: true,
                        noCache: true,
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
            return {
                earlyResult: {
                    html: '',
                    status: parseInt(pageMeta.redirect_code) || 302,
                    redirectUrl: sanitizeRedirectTarget(pageMeta.redirect_url),
                    entityId: matchedNode.id,
                    entityType: 'redirect',
                    title: matchedNode.title
                }
            };
        }
    }

    if (!matchedNode) {
        const errCode = cleanSlug === '500' ? 500 : (cleanSlug === '503' || cleanSlug === 'maintenance') ? 503 : 404;
        if (errCode === 404 && cleanSlug !== '404') {
            try {
                const c404 = await findPublishedNodeBySlug(db, site.id, '404');
                if (c404 && !isTemplateNode(c404)) {
                    const res = await renderDynamicVisitorPage(db, site, '/404', host, locale, user);
                    if (res.html) return { earlyResult: { html: res.html, status: 404 } };
                }
            } catch {}
        }
        return { earlyResult: { html: renderFallbackErrorHtml(errCode as any, resolveSitePublicName(site), locale), status: errCode } };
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
                noCache: true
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
        isTranslationFallback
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
            return (dbNode.site_id === site.id && !dbNode.deleted_at && (isPreview || dbNode.status === 'published')) ? dbNode : null;
        }
        const byTplSlug = await findPageLookupTargetBySlug(db, site.id, id, 'template', requestLocale);
        if (byTplSlug && byTplSlug.site_id === site.id && !byTplSlug.deleted_at && (isPreview || byTplSlug.status === 'published')) {
            return byTplSlug;
        }
        const bySlug = await findPublishedNodeBySlug(db, site.id, id, requestLocale, isPreview ? 'all' : false, isPreview);
        if (bySlug && bySlug.site_id === site.id && !bySlug.deleted_at && (isPreview || bySlug.status === 'published')) {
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

async function resolveActivePublicExtensionsMap(
    db: D1Database,
    siteId: string,
    siteSettingsObj: Record<string, any>,
    env?: any
): Promise<Map<string, any>> {
    const activeExtMap = new Map<string, any>();
    const pluginEngine = getSharedPluginEngine();
    if ((typeof __BUILD_EDITION__ === 'undefined' || __BUILD_EDITION__ !== 'community')
        && pluginEngine.hasService('WORKER_BRIDGE_RESOLVE_PUBLIC')
        && Array.isArray(siteSettingsObj.external_workers)
        && siteSettingsObj.external_workers.length > 0) {
        try {
            const extRes = await pluginEngine.runPipeline<{ siteId?: string }, { workers?: any[] }>(createHookContext({
                action: 'WORKER_BRIDGE_RESOLVE_PUBLIC',
                data: { siteId },
                env: env || { DB: db },
                siteId
            }));
            for (const w of (extRes?.workers || [])) {
                const wSlug = String(w?.slug || '').trim().toLowerCase();
                if (wSlug && EXT_ISLAND_SLUG_RE.test(wSlug)) activeExtMap.set(wSlug, w);
            }
        } catch {
            // Fail closed when license is missing or expired so unlicensed/community sites emit zero extension islands or scripts.
        }
    }
    return activeExtMap;
}

function finalizeDocumentHtml(opts: {
    layoutHtml: string;
    site: Site;
    themeNode: any;
    themeMeta: Record<string, any>;
    themeSlug: string;
    siteSettingsObj: Record<string, any>;
    matchedNode: any;
    builtinContext: BuiltinRenderContext;
    blocksMeta: Array<{ id: string; component: string; slot: string; props: Record<string, any> }>;
    hasScopedBlockJs: boolean;
    seoHeaders: string;
    routePath: string;
    locale: string;
    isPreview: boolean;
    activeExtMap: Map<string, any>;
}): string {
    const {
        site, themeNode, themeMeta, themeSlug, siteSettingsObj, matchedNode,
        builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders, routePath,
        locale, isPreview, activeExtMap
    } = opts;
    const builtinSite = builtinContext.site;
    const builtinPage = builtinContext.page;
    const themeRoot = `/theme/${themeSlug}`;
    const toThemeUrl = (p: string) => resolveThemeAssetUrl(p, themeRoot);
    // Core /shared/* assets track ENGINE_CORE_VERSION so immutable browser caches bust on Worker upgrades regardless of stored theme version.
    const coreAssetVer = encodeURIComponent(ENGINE_CORE_VERSION);
    const cleanThemeUpdated = themeNode?.updated_at ? String(themeNode.updated_at).trim().replace(/[^a-zA-Z0-9._-]/g, '') : '';
    const themeAssetVer = encodeURIComponent([themeMeta.version || themeNode?.version || ENGINE_CORE_VERSION, cleanThemeUpdated].filter(Boolean).join('_'));
    const withAssetVer = (u: string) => {
        const ver = (u.startsWith('/shared/') || u.startsWith('/admin/')) ? coreAssetVer : themeAssetVer;
        return u.includes('?') ? `${u}&v=${ver}` : `${u}?v=${ver}`;
    };
    const styleSet = new Set<string>([...(themeMeta.global_assets?.styles || []), themeMeta.assets?.css].filter(Boolean).map(toThemeUrl));
    const scriptSet = new Set<string>([...(themeMeta.global_assets?.scripts || []), themeMeta.assets?.js].filter(Boolean).map(toThemeUrl));

    // Emit <link rel="stylesheet"> so browsers cache declared theme CSS across navigations instead of re-downloading inline blobs.
    const styleTags = Array.from(styleSet).map(href => `<link rel="stylesheet" href="${withAssetVer(href)}" />`).join('\n    ');
    const scriptTags = Array.from(scriptSet).map(src => `<script src="${withAssetVer(src)}" defer></script>`).join('\n    ');
    const customCss = themeMeta.custom_css ? `<style>${String(themeMeta.custom_css).replace(/<\/style>/gi, '<\\/style>')}</style>` : '';
    const customJs = themeMeta.custom_js ? `<script>${String(themeMeta.custom_js).replace(/<\/script>/gi, '<\\/script>')}</script>` : '';

    // Omit verbose block props and duplicate blocksMap on live visitor pages to keep inline SSR payloads lean.
    const clientBlocks = isPreview
        ? blocksMeta
        : blocksMeta.map((b: any) => ({ id: b.id, component: b.component, slot: b.slot }));

    const rawColorSchemes = Array.isArray(themeMeta.color_schemes)
        ? themeMeta.color_schemes.filter((s: unknown): s is 'light' | 'dark' => s === 'light' || s === 'dark')
        : [];
    const colorSchemes = Array.from(new Set(rawColorSchemes.length > 0 ? rawColorSchemes : ['light', 'dark']));

    const resolvedThemeCfg = resolveSiteThemeConfig(site);
    const lightPrimary = sanitizeHexColor(resolvedThemeCfg.primary_color ?? siteSettingsObj.primary_color ?? siteSettingsObj.appearance?.primary_color);
    const darkPrimaryRaw = sanitizeHexColor(resolvedThemeCfg.primary_color_dark ?? siteSettingsObj.primary_color_dark ?? siteSettingsObj.appearance?.primary_color_dark);
    const siteVarsStyleTag = lightPrimary
        ? `<style id="edge-site-vars">:root{--edge-primary:${lightPrimary};}html.dark{--edge-primary:${darkPrimaryRaw || lightPrimary};}</style>`
        : (darkPrimaryRaw ? `<style id="edge-site-vars">html.dark{--edge-primary:${darkPrimaryRaw};}</style>` : '');

    const frontendContextScript = `<script>window.__EDGE__ = ${safeJsonStringify({
        site: { id: site.id, name: resolveSitePublicName(site), locale },
        route: {
            path: routePath,
            type: matchedNode?.type || 'page',
            targetId: matchedNode?.id || null,
            requested_locale: builtinPage.requested_locale,
            resolved_locale: builtinPage.resolved_locale,
            translation_fallback: builtinPage.translation_fallback,
            has_translations: builtinPage.has_translations
        },
        color_schemes: colorSchemes,
        powered_by: builtinSite.powered_by,
        blocks: clientBlocks
    })};</script>`;

    const inlineI18nTag = 'WALNUT_INLINE_I18N_PLACEHOLDER';

    // Inject synchronously in <head> only when at least one active block renders custom_js, avoiding defer timing races and adding 0 bytes to static pages.
    const edgeMountScript = hasScopedBlockJs
        ? `\n    <script>(function(){if(window.__edgeMount)return;var c=new WeakMap();function clean(el){if(!el)return;var s=c.get(el);if(s){s.forEach(function(fn){try{fn();}catch(e){}});c.delete(el);}if(el.querySelectorAll){el.querySelectorAll('[data-block-id],[data-edge-comp]').forEach(function(n){var cs=c.get(n);if(cs){cs.forEach(function(fn){try{fn();}catch(e){}});c.delete(n);}});}}document.addEventListener('htmx:beforeCleanupElement',function(e){clean(e&&e.detail?e.detail.elt:null);});window.__edgeMount=function(scriptEl,fn){if(typeof fn!=='function')return;var el=scriptEl||document.currentScript;var root=el&&el.closest?(el.closest('[data-block-id],[data-edge-comp]')||el.parentElement):null;if(!root)return;var $=function(q){return root.querySelector(q);};var $$=function(q){return Array.from(root.querySelectorAll(q));};var onCleanup=function(cb){if(typeof cb!=='function')return;var s=c.get(root);if(!s){s=new Set();c.set(root,s);}s.add(cb);};try{fn(root,$,$$,onCleanup);}catch(err){console.error('[edgeMount]',err);}};})();</script>`
        : '';

    const buildHeadAssetsBlock = (seoBlock: string) => [
        seoBlock,
        siteVarsStyleTag,
        styleTags,
        `<script src="/shared/htmx.min.js?v=${coreAssetVer}" defer></script>`,
        inlineI18nTag,
        `${frontendContextScript}${edgeMountScript}`,
        `<script src="/shared/theme-init.js?v=${coreAssetVer}"></script>`,
        customCss
    ].filter(Boolean).join('\n    ');

    const walnutHeadHtml = `<meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="icon" href="${escapeHtmlAttr(builtinSite.favicon || '/favicon.ico')}" />
    ${buildHeadAssetsBlock(seoHeaders)}`;

    const extFooterScripts = Array.from(activeExtMap.values())
        .filter((w: any) => w.inject_frontend_script === true)
        .map((w: any) => `<script src="/ext/${escapeHtmlAttr(String(w.slug).trim().toLowerCase())}/embed.js" defer></script>`)
        .join('\n    ');

    const walnutFootHtml = `<script src="/shared/visitor.js?v=${coreAssetVer}" defer></script>
    ${scriptTags}
    ${customJs}${extFooterScripts ? `\n    ${extFooterScripts}` : ''}`;

    let layoutHtml = opts.layoutHtml;
    if (layoutHtml.includes('{{edge_head}}')) {
        layoutHtml = layoutHtml.replace('{{edge_head}}', () => walnutHeadHtml);
    } else if (/<head[^>]*>([\s\S]*?)<\/head>/i.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(/<head([^>]*)>([\s\S]*?)<\/head>/i, (_full, attrs, inner) => {
            if (/<\s*(title|meta)\b/i.test(inner)) {
                const dedupedSeo = /<\s*title\b/i.test(inner) ? seoHeaders.replace(/<title>[\s\S]*?<\/title>\s*/i, '') : seoHeaders;
                return `<head${attrs}>${inner}\n    ${buildHeadAssetsBlock(dedupedSeo)}\n</head>`;
            }
            return `<head${attrs}>${inner}\n${walnutHeadHtml}</head>`;
        });
    }

    if (layoutHtml.includes('{{edge_foot}}')) {
        layoutHtml = layoutHtml.replace('{{edge_foot}}', () => walnutFootHtml);
    } else if (/<\/body>/i.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(/<\/body>/i, () => `${walnutFootHtml}\n</body>`);
    }

    let fullHtml = renderTemplate(layoutHtml, buildTemplateScope(builtinContext), true).trim();
    const isTplPreview = isPreview && isTemplateNode(matchedNode);
    fullHtml = fullHtml.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key) =>
        isTplPreview ? `<code data-edge-unresolved>{{${key}}}</code>` : ''
    );
    const hasMainTag = /<main\b/i.test(fullHtml);
    const contentLang = escapeHtmlAttr(builtinPage.resolved_locale || builtinPage.locale || locale || site.default_locale || 'zh-CN');
    const docLang = escapeHtmlAttr(
        (builtinPage.translation_fallback && hasMainTag)
            ? (builtinPage.requested_locale || locale || site.default_locale || 'zh-CN')
            : contentLang
    );
    const missingHtmlLangRe = new RegExp('<' + 'html(?![^>]*\\blang=)', 'i');
    const emptyHtmlLangRe = new RegExp('(<' + 'html[^>]*\\blang=)(["\'])\\s*\\2', 'i');
    if (missingHtmlLangRe.test(fullHtml)) {
        fullHtml = fullHtml.replace(new RegExp('<' + 'html\\b', 'i'), (m) => `${m} lang="${docLang}"`);
    } else if (emptyHtmlLangRe.test(fullHtml)) {
        fullHtml = fullHtml.replace(emptyHtmlLangRe, `$1"${docLang}"`);
    } else if (builtinPage.translation_fallback && hasMainTag) {
        fullHtml = fullHtml.replace(new RegExp('(<' + 'html[^>]*\\blang=)(["\'])[^"\']*\\2', 'i'), `$1"${docLang}"`);
    }
    if (hasMainTag) {
        const missingMainLangRe = /<main(?![^>]*\blang=)/i;
        const emptyMainLangRe = /(<main[^>]*\blang=)(["'])\s*\2/i;
        if (missingMainLangRe.test(fullHtml)) {
            fullHtml = fullHtml.replace(/<main\b/i, (m) => `${m} lang="${contentLang}"`);
        } else if (emptyMainLangRe.test(fullHtml)) {
            fullHtml = fullHtml.replace(emptyMainLangRe, `$1"${contentLang}"`);
        }
    }
    const siteBrand = resolveSiteBrandInfo(site);
    const brandReplacement = siteBrand.hasStickyWhitelabel
        ? (siteBrand.systemTitle || siteBrand.effectiveWhitelabel?.brand_name)
        : undefined;
    const actualInlineScript = getInlineI18nScript(
        locale,
        themeMeta?.locales?.[locale] || {},
        brandReplacement,
        { visitorOnly: true }
    );
    fullHtml = fullHtml.replace(/WALNUT_INLINE_I18N_PLACEHOLDER/g, () => actualInlineScript);

    // Server-side omission guard: append minimal attribution only when enabled and no rendered <a> targets powered_by.url.
    if (builtinSite.powered_by.enabled) {
        const escapedPbUrl = builtinSite.powered_by.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const htmlNoScripts = fullHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
        if (!new RegExp(`href=["']${escapedPbUrl}\\/?["']`, 'i').test(htmlNoScripts)) {
            const fallbackAttr = `<div data-edge-powered-by style="text-align:center;padding:12px 16px;font-size:12px;opacity:.75"><a href="${builtinSite.powered_by.url}" target="_blank" rel="noopener noreferrer">${builtinSite.powered_by.label}</a></div>`;
            fullHtml = /<\/body>/i.test(fullHtml)
                ? fullHtml.replace(/<\/body>/i, (m) => `${fallbackAttr}\n${m}`)
                : `${fullHtml}\n${fallbackAttr}`;
        }
    }
    return fullHtml;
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
    renderOptions?: { requestPath?: string; hasExplicitLocalePrefix?: boolean; env?: any }
): Promise<DynamicRenderResult> {
    const resolved = await resolveVisitorNodeWithGates(db, site, rawPath, host, locale, user, isPreview, verifyPasswordUnlock, renderOptions);
    if ('earlyResult' in resolved) return resolved.earlyResult;

    const {
        matchedNode, matchedVersion, matchedNodeMeta, isPasswordProtected,
        isRestrictedNode, isUnlistedNode, effectiveNodeVisibility, canonicalLocalizedPath, cleanSlug, routePath, siteDefaultLocale,
        requestedLocale, isTranslationFallback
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
        rawBacklinks
    ] = await Promise.all([
        findPublishedThemeBundle(db, site.id),
        isArticleLike
            ? resolveWikiTargetsForMarkdown(db, site.id, rawArticleMarkdown, requestLocale, siteDefaultLocale)
            : Promise.resolve(undefined),
        transGroupId
            ? getPeerTranslationLinks(db, site.id, matchedNode.id, effectiveHost, siteDefaultLocale)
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
            : Promise.resolve([])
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
        translationsJson = JSON.stringify(peerLinks);
        const seenHreflang = new Set<string>();
        for (const p of peerLinks as Array<{ locale: string; url: string }>) {
            if (p.locale && !seenHreflang.has(p.locale)) {
                seenHreflang.add(p.locale);
                hreflangLinks.push({ locale: p.locale, url: buildAbsoluteUrl(p.url, effectiveHost) });
            }
        }
        const defaultPeer = peerLinks.find((p: { locale: string }) => normalizeLocaleCode(p.locale) === normalizeLocaleCode(siteDefaultLocale)) || peerLinks[0];
        if (defaultPeer) hreflangLinks.push({ locale: 'x-default', url: buildAbsoluteUrl(defaultPeer.url, effectiveHost) });
    }

    const targetNodeData = matchedNode ? { node: matchedNode, version: matchedVersion || undefined } : null;
    const themeSlug = themeNode?.slug || (site as any).theme_id || '';
    const builtinSite = resolveBuiltinSiteFields(site, host, themeSlug, locale);
    const builtinPage = resolveBuiltinPageFields(targetNodeData, routePath, host, locale, site, renderedArticleHtml, {
        requestedLocale,
        translationFallback: isTranslationFallback,
        hasTranslations: peerTranslationList.length > 1,
        breadcrumbs: rawBreadcrumbs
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
                title: escapeHtmlAttr(b.title || b.slug || ''),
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
        themeLocaleDict: themeLocalesObj[requestLocale] || themeLocalesObj[builtinPage.locale] || themeLocalesObj[locale] || themeLocalesObj['zh-CN'] || {},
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
    if ((totalRenderedBlocks === 0 || !mainSlotHtml) && (renderedArticleHtml || builtinPage.title)) {
        renderedSlots.set('main', (isArticleLike && renderedArticleHtml)
            ? `<div data-edge-fallback><h1>${escapeHtmlAttr(builtinPage.title)}</h1><div>${renderedArticleHtml}</div></div>`
            : `<div data-edge-fallback><h1>${escapeHtmlAttr(builtinPage.title)}</h1>${builtinPage.summary ? `<p>${escapeHtmlAttr(builtinPage.summary)}</p>` : ''}</div>`);
    }

    layoutHtml = layoutHtml.replace(/\{\{slot:([a-zA-Z0-9_-]+)(?::\d+)?\}\}/g, (_m, sName) => renderedSlots.get(sName) || '');
    const selfPeer = peerTranslationList.find(p => p.isCurrent);
    const resolvedCanonicalAbs = buildAbsoluteUrl(selfPeer?.url || canonicalLocalizedPath, effectiveHost);
    const defaultSeoAuthor = resolveSitePublicName(site);
    const seoMetadata = seoPlugin.assembleSeoMetadata(site, targetNodeData?.node, {
        currentUrl: resolvedCanonicalAbs,
        rawContent: isArticleLike ? (targetNodeData?.version?.content_raw || '') : undefined,
        pageNode: targetTemplateNode || undefined,
        authorName: matchedNodeMeta.author || (matchedNode as any)?.author || defaultSeoAuthor,
        breadcrumbs: builtinPage.breadcrumbs
    });
    if (isTranslationFallback) {
        seoMetadata.robots = 'noindex, follow';
        // Keep canonical pointed at the resolved source-language URL rather than the untranslated fallback path or a template override.
        if (!matchedNodeMeta.canonical_url && !matchedNodeMeta.meta_canonical_url) {
            seoMetadata.canonicalUrl = resolvedCanonicalAbs;
            if (seoMetadata.structuredData) seoMetadata.structuredData.url = resolvedCanonicalAbs;
        }
    } else if (isUnlistedNode) {
        seoMetadata.robots = resolveMostRestrictiveRobots(seoMetadata.robots, 'noindex, follow');
    }
    const seoHeaders = seoPlugin.serializeSeoHeaders(site, seoMetadata, hreflangLinks, builtinPage.locale || locale);

    const fullHtml = finalizeDocumentHtml({
        layoutHtml, site, themeNode, themeMeta, themeSlug, siteSettingsObj,
        matchedNode, builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders,
        routePath, locale, isPreview, activeExtMap
    });

    const isTplPreview = isPreview && isTemplateNode(matchedNode);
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
        robots: (isPasswordProtected || isTplPreview || effectiveNodeVisibility === 'private' || effectiveNodeVisibility === 'api_only')
            ? 'noindex, nofollow'
            : seoMetadata.robots,
        noCache: isPasswordProtected || isSensitiveVisibility || isTplPreview,
        skipSiteRoutesPersist: isTranslationFallback || isSensitiveVisibility || isTplPreview,
        translationGroupId: transGroupId || undefined
    };
}
