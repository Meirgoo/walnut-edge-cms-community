import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../types';
import { ENGINE_CORE_VERSION } from '../version';
import { withStaticAssetVersion } from '../../shared/asset-versions';
import { renderTemplate } from './template';
import { resolveSiteBrandInfo, resolveSitePublicName, resolveSiteThemeConfig } from '../core/dal/site-fast.dal';
import { sanitizeHexColor } from '../core/utils';
import { getInlineI18nScript } from '../core/visitor-i18n';
import { EXT_ISLAND_SLUG_RE, resolveThemeAssetUrl } from './block-renderer';
import { sanitizeExtScriptPath } from '../../shared/content-rules';
import { escapeHtmlAttr, safeJsonStringify } from '../../shared/safe-html';
import { buildTemplateScope, type BuiltinRenderContext } from './field-mapping';

export async function resolveActivePublicExtensionsMap(
    db: D1Database,
    siteId: string,
    siteSettingsObj: Record<string, any>,
    env?: any
): Promise<Map<string, any>> {
    const activeExtMap = new Map<string, any>();
    if (siteSettingsObj?.ext_degrade_mode === true) {
        return activeExtMap;
    }
    if (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community') {
        return activeExtMap;
    }
    if (!Array.isArray(siteSettingsObj?.external_workers) || siteSettingsObj.external_workers.length === 0) {
        return activeExtMap;
    }
    const { getRuntimePluginEngineAndContext } = await import('../app-gateway');
    const { pluginEngine, createHookContext } = await getRuntimePluginEngineAndContext();
    await pluginEngine.ensureGuardPluginsLoaded();
    if (pluginEngine.hasService('WORKER_BRIDGE_RESOLVE_PUBLIC')) {
        try {
            const extRes = await pluginEngine.runPipeline<{ siteId?: string }, { workers?: any[] }>(createHookContext({
                action: 'WORKER_BRIDGE_RESOLVE_PUBLIC',
                data: { siteId },
                env: db ? { ...(env || {}), DB: db } : env,
                siteId,
                dbConstraint: 'first-unconstrained'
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

function matchRoutePrefix(pathVal: string, prefixVal: string): boolean {
    const cleanPath = String(pathVal || '/').trim().replace(/\/+$/, '') || '/';
    const cleanPrefix = String(prefixVal || '').trim().replace(/\/+$/, '') || '/';
    if (cleanPrefix === '/') return cleanPath === '/';
    return cleanPath === cleanPrefix || cleanPath.startsWith(`${cleanPrefix}/`);
}

function shouldInjectExtensionScript(
    w: any,
    ctx: {
        entityType: string;
        routePath: string;
        bareRoutePath: string;
        localeStrippedPath: string;
        renderedExtIslandSlugs: Set<string>;
    }
): boolean {
    if (!w || w.inject_frontend_script !== true) return false;
    const slug = String(w.slug || '').trim().toLowerCase();
    if (!slug) return false;
    // Apply configured dimensions as a strict logical AND; empty/unset dimensions remain unrestricted.
    const entityTypes = Array.isArray(w.entity_types) ? w.entity_types.map((t: any) => String(t).trim().toLowerCase()).filter(Boolean) : [];
    if (entityTypes.length > 0 && !entityTypes.includes(String(ctx.entityType || '').toLowerCase())) {
        return false;
    }
    const routePrefixes = Array.isArray(w.route_prefixes) ? w.route_prefixes.map((p: any) => String(p || '').trim()).filter(Boolean) : [];
    if (routePrefixes.length > 0) {
        const matched = routePrefixes.some((p: string) =>
            matchRoutePrefix(ctx.routePath, p)
            || (ctx.bareRoutePath ? matchRoutePrefix(ctx.bareRoutePath, p) : false)
            || (ctx.localeStrippedPath ? matchRoutePrefix(ctx.localeStrippedPath, p) : false)
        );
        if (!matched) return false;
    }
    if (w.require_island === true && !ctx.renderedExtIslandSlugs.has(slug)) {
        return false;
    }
    return true;
}

const RTL_LANG_BASES = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'prs', 'ug', 'syc', 'dv', 'yi']);

function resolveLocaleDir(loc?: string): 'rtl' | 'ltr' {
    const base = String(loc || '').trim().toLowerCase().split(/[-_]/)[0] || '';
    return RTL_LANG_BASES.has(base) ? 'rtl' : 'ltr';
}

function resolveContrastOnHex(hexColor: string): '#111827' | '#ffffff' {
    const clean = hexColor.replace(/^#/, '');
    const full = clean.length === 3
        ? clean.split('').map((ch) => ch + ch).join('')
        : clean;
    if (full.length !== 6) return '#ffffff';
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return '#ffffff';
    const yiq = (r * 299 + g * 587 + b * 114) / 1000;
    return yiq >= 150 ? '#111827' : '#ffffff';
}

export function finalizeDocumentHtml(opts: {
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
    bareRoutePath?: string;
    isParameterizedPage?: boolean;
    routeParams?: { tag?: string; category?: string; page: number };
    locale: string;
    isPreview: boolean;
    isTplPreview?: boolean;
    activeExtMap: Map<string, any>;
}): string {
    const {
        site, themeNode, themeMeta, themeSlug, siteSettingsObj, matchedNode,
        builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders, routePath,
        bareRoutePath = '', isParameterizedPage = false, routeParams = { page: 1 },
        locale, isPreview, isTplPreview = false, activeExtMap
    } = opts;
    const builtinSite = builtinContext.site;
    const builtinPage = builtinContext.page;
    const themeRoot = `/theme/${themeSlug}`;
    const toThemeUrl = (p: string) => resolveThemeAssetUrl(p, themeRoot);
    // Core /shared/* assets track per-file SHA-256 short hashes so immutable browser caches bust per changed file independently of theme or engine version.
    const coreAssetVer = encodeURIComponent(ENGINE_CORE_VERSION);
    const cleanThemeUpdated = themeNode?.updated_at ? String(themeNode.updated_at).trim().replace(/[^a-zA-Z0-9._-]/g, '') : '';
    const themeAssetVer = encodeURIComponent([themeMeta.version || themeNode?.version || ENGINE_CORE_VERSION, cleanThemeUpdated].filter(Boolean).join('_'));
    const withAssetVer = (u: string) => {
        if (u.startsWith('/shared/') || u.startsWith('/admin/')) {
            return withStaticAssetVersion(u, coreAssetVer);
        }
        return u.includes('?') ? `${u}&v=${themeAssetVer}` : `${u}?v=${themeAssetVer}`;
    };
    const styleSet = new Set<string>([...(themeMeta.global_assets?.styles || []), themeMeta.assets?.css].filter(Boolean).map(toThemeUrl));
    const printStyleSet = new Set<string>([...(themeMeta.global_assets?.print_styles || [])].filter(Boolean).map(toThemeUrl));
    const scriptSet = new Set<string>([...(themeMeta.global_assets?.scripts || []), themeMeta.assets?.js].filter(Boolean).map(toThemeUrl));

    // Emit <link rel="stylesheet"> so browsers cache declared theme CSS across navigations instead of re-downloading inline blobs.
    const styleTags = [
        ...Array.from(styleSet).map(href => `<link rel="stylesheet" href="${escapeHtmlAttr(withAssetVer(href))}" />`),
        ...Array.from(printStyleSet).map(href => `<link rel="stylesheet" href="${escapeHtmlAttr(withAssetVer(href))}" media="print" />`)
    ].join('\n    ');
    const scriptTags = Array.from(scriptSet).map(src => `<script src="${escapeHtmlAttr(withAssetVer(src))}" defer></script>`).join('\n    ');
    const customCss = themeMeta.custom_css ? `<style>${String(themeMeta.custom_css).replace(/<\/style\b[^>]*>/gi, '<\\/style>')}</style>` : '';
    const customJs = themeMeta.custom_js ? `<script>${String(themeMeta.custom_js).replace(/<\/script\b[^>]*>/gi, '<\\/script>')}</script>` : '';

    // Omit verbose block props and duplicate blocksMap on live visitor pages to keep inline SSR payloads lean.
    const clientBlocks = isPreview
        ? blocksMeta
        : blocksMeta.map((b: any) => ({ id: b.id, component: b.component, slot: b.slot }));

    const rawColorSchemes = Array.isArray(themeMeta.color_schemes)
        ? themeMeta.color_schemes.filter((s: unknown): s is 'light' | 'dark' => s === 'light' || s === 'dark')
        : [];
    const colorSchemes = Array.from(new Set(rawColorSchemes.length > 0 ? rawColorSchemes : ['light', 'dark']));

    const resolvedThemeCfg = resolveSiteThemeConfig(site);
    const lightPrimary = sanitizeHexColor(resolvedThemeCfg.primary_color ?? siteSettingsObj.appearance?.primary_color);
    const darkPrimaryRaw = sanitizeHexColor(resolvedThemeCfg.primary_color_dark ?? siteSettingsObj.appearance?.primary_color_dark);
    const effectiveDarkPrimary = darkPrimaryRaw || lightPrimary;
    // Compute YIQ contrast foregrounds at SSR time for both light and dark primary colors (zero client JS, zero dark-toggle drift).
    const siteVarsStyleTag = [
        lightPrimary
            ? `<style id="edge-site-vars">:root{--edge-primary:${lightPrimary};}html.dark{--edge-primary:${effectiveDarkPrimary};}</style>`
            : (effectiveDarkPrimary ? `<style id="edge-site-vars">html.dark{--edge-primary:${effectiveDarkPrimary};}</style>` : ''),
        (lightPrimary || effectiveDarkPrimary)
            ? `<style id="edge-site-contrast">${lightPrimary ? `:root{--edge-on-primary:${resolveContrastOnHex(lightPrimary)};}` : ''}${effectiveDarkPrimary ? `html.dark{--edge-on-primary:${resolveContrastOnHex(effectiveDarkPrimary)};}` : ''}</style>`
            : ''
    ].filter(Boolean).join('\n    ');

    const isPublicArticleForMarkdown = !isPreview
        && !isParameterizedPage
        && matchedNode?.type === 'article'
        && (!matchedNode?.visibility || matchedNode.visibility === 'public')
        && routePath !== '/'
        && !routePath.toLowerCase().endsWith('.md');
    const alternateMarkdownLink = isPublicArticleForMarkdown
        ? `<link rel="alternate" type="text/markdown" href="${escapeHtmlAttr(`${routePath.replace(/\/+$/, '')}.md`)}" />`
        : '';

    const resolvedEntityLocale = builtinPage.resolved_locale || builtinPage.locale || locale || site.default_locale || 'zh-CN';
    const routeStatePayload = {
        site: {
            id: site.id,
            locale: locale || site.default_locale || 'zh-CN'
        },
        route: {
            path: routePath,
            locale: locale || site.default_locale || 'zh-CN',
            type: isParameterizedPage ? 'param' : (matchedNode?.type || 'page'),
            params: routeParams,
            targetId: matchedNode?.id || null,
            requested_locale: builtinPage.requested_locale,
            resolved_locale: builtinPage.resolved_locale,
            translation_fallback: builtinPage.translation_fallback,
            has_translations: builtinPage.has_translations
        },
        entity: matchedNode?.id ? {
            id: matchedNode.id,
            type: matchedNode.type || 'page',
            locale: resolvedEntityLocale
        } : null,
        theme: themeSlug || null,
        blocks: clientBlocks
    };

    const frontendContextScript = `<script>window.__EDGE__ = ${safeJsonStringify({
        site: { id: site.id, name: resolveSitePublicName(site), locale },
        route: routeStatePayload.route,
        color_schemes: colorSchemes,
        powered_by: builtinSite.powered_by,
        blocks: routeStatePayload.blocks
    })};</script>`;

    const inlineI18nTag = `__WALNUT_I18N_${crypto.randomUUID().replace(/-/g, '')}__`;

    // Emit __edgeMount inline only when active blocks enable custom_js on this page (zero-overhead on static pages; visitor.js covers hx-boost transitions).
    const edgeMountScript = hasScopedBlockJs
        ? `\n    <script>(function(){if(window.__edgeMount)return;var c=new WeakMap();function clean(el){if(!el)return;var s=c.get(el);if(s){s.forEach(function(fn){try{fn();}catch(e){}});c.delete(el);}if(el.querySelectorAll){el.querySelectorAll('[data-block-id],[data-edge-comp]').forEach(function(n){var cs=c.get(n);if(cs){cs.forEach(function(fn){try{fn();}catch(e){}});c.delete(n);}});}}document.addEventListener('htmx:beforeCleanupElement',function(e){clean(e&&e.detail?e.detail.elt:null);});window.__edgeMount=function(scriptEl,fn){if(typeof fn!=='function')return;var el=scriptEl||document.currentScript;var root=el&&el.closest?(el.closest('[data-block-id],[data-edge-comp]')||el.parentElement):null;if(!root)return;var $=function(q){return root.querySelector(q);};var $$=function(q){return Array.from(root.querySelectorAll(q));};var onCleanup=function(cb){if(typeof cb!=='function')return;var s=c.get(root);if(!s){s=new Set();c.set(root,s);}s.add(cb);};try{fn(root,$,$$,onCleanup);}catch(err){console.error('[edgeMount]',err);}};})();</script>`
        : '';

    const needsHtmx = isPreview || themeMeta?.uses_htmx === true || /\bhx-[a-z-]+=/i.test(opts.layoutHtml);
    // Run theme-init before CSS links (after #edge-i18n-dict and window.__EDGE__) so anti-FOUC JS never stalls on CSSOM.
    const buildHeadAssetsBlock = (seoBlock: string) => [
        seoBlock,
        alternateMarkdownLink,
        inlineI18nTag,
        `${frontendContextScript}${edgeMountScript}`,
        `<script src="/shared/theme-init.js?v=${coreAssetVer}"></script>`,
        needsHtmx ? `<script src="/shared/htmx.min.js?v=${coreAssetVer}" defer></script>` : '',
        siteVarsStyleTag,
        styleTags,
        customCss
    ].filter(Boolean).join('\n    ');

    const walnutHeadHtml = `<meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="icon" href="${escapeHtmlAttr(builtinSite.favicon || '/favicon.ico')}" />
    ${buildHeadAssetsBlock(seoHeaders)}`;

    const renderedExtIslandSlugs = new Set(
        blocksMeta
            .filter((b) => b.component === '@ext:island' && b.props?.slug)
            .map((b) => String(b.props.slug).trim().toLowerCase())
    );
    const shortLoc = String(locale || '').split('-')[0].toLowerCase();
    const localeStrippedPath = (shortLoc && (routePath === `/${shortLoc}` || routePath.startsWith(`/${shortLoc}/`)))
        ? (routePath.slice(shortLoc.length + 1) || '/')
        : routePath;
    const extFooterScripts = Array.from(activeExtMap.values())
        .filter((w: any) => shouldInjectExtensionScript(w, {
            entityType: String(matchedNode?.type || 'page'),
            routePath,
            bareRoutePath,
            localeStrippedPath,
            renderedExtIslandSlugs
        }))
        .map((w: any) => {
            const wSlug = String(w.slug || '').trim().toLowerCase();
            const scriptPath = sanitizeExtScriptPath(w.script_path);
            if (!wSlug || !scriptPath) return '';
            return `<script src="/ext/${escapeHtmlAttr(wSlug)}/${escapeHtmlAttr(scriptPath)}" defer></script>`;
        })
        .filter(Boolean)
        .join('\n    ');

    const routeStateTag = `<script type="application/json" id="edge-route-state">${safeJsonStringify(routeStatePayload)}</script>`;
    const walnutFootHtml = `${routeStateTag}\n    <script src="/shared/visitor.js?v=${coreAssetVer}" defer></script>
    ${scriptTags}
    ${customJs}${extFooterScripts ? `\n    ${extFooterScripts}` : ''}`;

    const protectBraces = (s: string) => s
        .replace(/\{\{/g, '\x00WALNUT_LBRACES\x00')
        .replace(/\}\}/g, '\x00WALNUT_RBRACES\x00');

    const safeHeadHtml = protectBraces(walnutHeadHtml);
    const safeFootHtml = protectBraces(walnutFootHtml);
    let layoutHtml = opts.layoutHtml;
    const edgeHeadTokenRe = /\{\{\{?edge_head\}?\}\}/;
    const edgeFootTokenRe = /\{\{\{?edge_foot\}?\}\}/;
    if (edgeHeadTokenRe.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(edgeHeadTokenRe, () => safeHeadHtml);
    } else if (/<head[^>]*>([\s\S]*?)<\/head>/i.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(/<head([^>]*)>([\s\S]*?)<\/head>/i, (_full, attrs, inner) => {
            if (/<\s*(title|meta)\b/i.test(inner)) {
                const dedupedSeo = /<\s*title\b/i.test(inner) ? seoHeaders.replace(/<title>[\s\S]*?<\/title>\s*/i, '') : seoHeaders;
                return `<head${attrs}>${inner}\n    ${protectBraces(buildHeadAssetsBlock(dedupedSeo))}\n</head>`;
            }
            return `<head${attrs}>${inner}\n${safeHeadHtml}</head>`;
        });
    }

    if (edgeFootTokenRe.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(edgeFootTokenRe, () => safeFootHtml);
    } else if (/<\/body>/i.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(/<\/body>/i, () => `${safeFootHtml}\n</body>`);
    }

    let fullHtml = renderTemplate(layoutHtml, buildTemplateScope(builtinContext), !isTplPreview).trim();
    fullHtml = fullHtml
        .replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key) =>
            isTplPreview ? `<code data-edge-unresolved>{{${key}}}</code>` : ''
        )
        .replace(/\x00WALNUT_LBRACES\x00/g, '{{')
        .replace(/\x00WALNUT_RBRACES\x00/g, '}}');
    const hasMainTag = /<main\b/i.test(fullHtml);
    const contentLang = escapeHtmlAttr(builtinPage.resolved_locale || builtinPage.locale || locale || site.default_locale || 'zh-CN');
    const docLang = escapeHtmlAttr(
        (builtinPage.translation_fallback && hasMainTag)
            ? (builtinPage.requested_locale || locale || site.default_locale || 'zh-CN')
            : contentLang
    );
    const docDir = resolveLocaleDir(docLang);
    const contentDir = resolveLocaleDir(contentLang);
    const missingHtmlLangRe = new RegExp('<' + 'html(?![^>]*\\blang=)', 'i');
    const emptyHtmlLangRe = new RegExp('(<' + 'html[^>]*\\blang=)(["\'])\\s*\\2', 'i');
    if (missingHtmlLangRe.test(fullHtml)) {
        fullHtml = fullHtml.replace(new RegExp('<' + 'html\\b', 'i'), (m) => `${m} lang="${docLang}"`);
    } else if (emptyHtmlLangRe.test(fullHtml)) {
        fullHtml = fullHtml.replace(emptyHtmlLangRe, `$1"${docLang}"`);
    } else if (builtinPage.translation_fallback && hasMainTag) {
        fullHtml = fullHtml.replace(new RegExp('(<' + 'html[^>]*\\blang=)(["\'])[^"\']*\\2', 'i'), `$1"${docLang}"`);
    }
    // Emit dir="rtl" on <html> for RTL locales, and emit explicit dir on <main> whenever either shell or content is RTL.
    if (docDir === 'rtl' && new RegExp('<' + 'html(?![^>]*\\bdir=)', 'i').test(fullHtml)) {
        fullHtml = fullHtml.replace(new RegExp('(<' + 'html\\b[^>]*\\blang=(?:"[^"]*"|\'[^\']*\'))', 'i'), `$1 dir="rtl"`);
    }
    if (hasMainTag) {
        const missingMainLangRe = /<main(?![^>]*\blang=)/i;
        const emptyMainLangRe = /(<main[^>]*\blang=)(["'])\s*\2/i;
        if (missingMainLangRe.test(fullHtml)) {
            fullHtml = fullHtml.replace(/<main\b/i, (m) => `${m} lang="${contentLang}"`);
        } else if (emptyMainLangRe.test(fullHtml)) {
            fullHtml = fullHtml.replace(emptyMainLangRe, `$1"${contentLang}"`);
        }
        if ((contentDir === 'rtl' || docDir !== contentDir) && /<main(?![^>]*\bdir=)/i.test(fullHtml)) {
            fullHtml = fullHtml.replace(/(<main\b[^>]*\blang=(?:"[^"]*"|'[^']*'))/i, `$1 dir="${contentDir}"`);
        }
    }
    const siteBrand = resolveSiteBrandInfo(site);
    const brandReplacement = siteBrand.hasStickyWhitelabel
        ? (siteBrand.systemTitle || siteBrand.effectiveWhitelabel?.brand_name)
        : undefined;
    const actualInlineScript = getInlineI18nScript(
        locale,
        undefined,
        brandReplacement,
        { visitorOnly: true }
    );
    const i18nPlaceholderIdx = fullHtml.indexOf(inlineI18nTag);
    if (i18nPlaceholderIdx !== -1) {
        fullHtml = fullHtml.slice(0, i18nPlaceholderIdx)
            + actualInlineScript
            + fullHtml.slice(i18nPlaceholderIdx + inlineI18nTag.length);
    }

    // Server-side omission guard: append minimal attribution only when enabled and no rendered <a> targets powered_by.url.
    if (builtinSite.powered_by.enabled) {
        const escapedPbUrl = builtinSite.powered_by.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const htmlNoScripts = fullHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
        if (!new RegExp(`href=["']${escapedPbUrl}\\/?["']`, 'i').test(htmlNoScripts)) {
            const fallbackAttr = `<div data-edge-powered-by style="text-align:center;padding:12px 16px;font-size:12px;opacity:.75"><a href="${escapeHtmlAttr(builtinSite.powered_by.url)}" target="_blank" rel="noopener noreferrer">${escapeHtmlAttr(builtinSite.powered_by.label)}</a></div>`;
            fullHtml = /<\/body>/i.test(fullHtml)
                ? fullHtml.replace(/<\/body>/i, (m) => `${fallbackAttr}\n${m}`)
                : `${fullHtml}\n${fallbackAttr}`;
        }
    }
    return fullHtml;
}
