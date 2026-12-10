import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../types';
import { ENGINE_CORE_VERSION, getSharedPluginEngine, createHookContext } from '../kernel';
import { renderTemplate } from './template';
import { resolveSiteBrandInfo, resolveSitePublicName, resolveSiteThemeConfig } from '../core/dal';
import { sanitizeHexColor } from '../core/utils';
import { getInlineI18nScript, resolveThemeLocaleDict } from '../core/i18n';
import { EXT_ISLAND_SLUG_RE, resolveThemeAssetUrl } from './block-renderer';
import { escapeHtmlAttr, safeJsonStringify } from './markdown-parser';
import { buildTemplateScope, type BuiltinRenderContext } from './field-mapping';

export async function resolveActivePublicExtensionsMap(
    db: D1Database,
    siteId: string,
    siteSettingsObj: Record<string, any>,
    env?: any
): Promise<Map<string, any>> {
    const activeExtMap = new Map<string, any>();
    const pluginEngine = getSharedPluginEngine();
    if (siteSettingsObj?.ext_degrade_mode === true) {
        return activeExtMap;
    }
    if ((typeof __BUILD_EDITION__ === 'undefined' || __BUILD_EDITION__ !== 'community')
        && pluginEngine.hasService('WORKER_BRIDGE_RESOLVE_PUBLIC')
        && Array.isArray(siteSettingsObj.external_workers)
        && siteSettingsObj.external_workers.length > 0) {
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
    locale: string;
    isPreview: boolean;
    isTplPreview?: boolean;
    activeExtMap: Map<string, any>;
}): string {
    const {
        site, themeNode, themeMeta, themeSlug, siteSettingsObj, matchedNode,
        builtinContext, blocksMeta, hasScopedBlockJs, seoHeaders, routePath,
        locale, isPreview, isTplPreview = false, activeExtMap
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
    const styleTags = Array.from(styleSet).map(href => `<link rel="stylesheet" href="${escapeHtmlAttr(withAssetVer(href))}" />`).join('\n    ');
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
    const lightPrimary = sanitizeHexColor(resolvedThemeCfg.primary_color ?? siteSettingsObj.primary_color ?? siteSettingsObj.appearance?.primary_color);
    const darkPrimaryRaw = sanitizeHexColor(resolvedThemeCfg.primary_color_dark ?? siteSettingsObj.primary_color_dark ?? siteSettingsObj.appearance?.primary_color_dark);
    const siteVarsStyleTag = lightPrimary
        ? `<style id="edge-site-vars">:root{--edge-primary:${lightPrimary};}html.dark{--edge-primary:${darkPrimaryRaw || lightPrimary};}</style>`
        : (darkPrimaryRaw ? `<style id="edge-site-vars">html.dark{--edge-primary:${darkPrimaryRaw};}</style>` : '');

    const routeStatePayload = {
        route: {
            path: routePath,
            type: matchedNode?.type || 'page',
            targetId: matchedNode?.id || null,
            requested_locale: builtinPage.requested_locale,
            resolved_locale: builtinPage.resolved_locale,
            translation_fallback: builtinPage.translation_fallback,
            has_translations: builtinPage.has_translations
        },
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
    if (layoutHtml.includes('{{edge_head}}')) {
        layoutHtml = layoutHtml.replace('{{edge_head}}', () => safeHeadHtml);
    } else if (/<head[^>]*>([\s\S]*?)<\/head>/i.test(layoutHtml)) {
        layoutHtml = layoutHtml.replace(/<head([^>]*)>([\s\S]*?)<\/head>/i, (_full, attrs, inner) => {
            if (/<\s*(title|meta)\b/i.test(inner)) {
                const dedupedSeo = /<\s*title\b/i.test(inner) ? seoHeaders.replace(/<title>[\s\S]*?<\/title>\s*/i, '') : seoHeaders;
                return `<head${attrs}>${inner}\n    ${protectBraces(buildHeadAssetsBlock(dedupedSeo))}\n</head>`;
            }
            return `<head${attrs}>${inner}\n${safeHeadHtml}</head>`;
        });
    }

    if (layoutHtml.includes('{{edge_foot}}')) {
        layoutHtml = layoutHtml.replace('{{edge_foot}}', () => safeFootHtml);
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
        resolveThemeLocaleDict(themeMeta?.locales, locale),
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
