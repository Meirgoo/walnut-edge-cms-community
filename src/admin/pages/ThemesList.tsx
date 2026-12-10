import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, Theme, BrokenComponentsDiagnostic } from '../../engine';
import { renderTemplate, fetchAsset, getAdminI18nSlice, t, parseJson, escapeHtmlAttr, escapeJsAttr, ENGINE_CORE_VERSION } from '../../engine';
import { processThemeMarkdownComponents } from '../../engine/render';

export function buildThemePreviewIframeSrcdoc(contentHtml: string, themeAssetPrefix = '', isComp = false, rawMode = false, themeVersion = ''): string {
    const coreVer = encodeURIComponent(ENGINE_CORE_VERSION);
    const cssVer = encodeURIComponent(themeVersion || ENGINE_CORE_VERSION);
    const safePrefix = escapeHtmlAttr(themeAssetPrefix);
    const themeCssLink = safePrefix ? `<link rel="stylesheet" href="${safePrefix}/assets/css/style.css?v=${cssVer}">` : '';
    const html = `<!DOCTYPE html><html class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=${isComp ? 1080 : 1280}"><link rel="stylesheet" href="/shared/app.css?v=${coreVer}"><link rel="stylesheet" href="/shared/material-symbols.css?v=${coreVer}">${themeCssLink}<style>*{box-sizing:border-box}html,body{margin:0;padding:0;overflow-x:hidden;font-family:ui-sans-serif,system-ui,sans-serif}.fixed,.sticky{position:relative!important}[id*="mobile"],[class*="mobile"],[class*="drawer"],[class*="backdrop"],.fixed.inset-0,[x-cloak]{display:none!important}${isComp ? 'body{min-height:auto;padding:12px 16px!important}body>*{width:100%}.h-screen,.min-h-screen{height:480px!important;min-height:480px!important}' : ''}</style><script>function __applyDocTheme(isDark){if(isDark){document.documentElement.classList.add('dark');if(document.body){document.body.classList.remove('bg-white','text-stone-900');document.body.classList.add('bg-[#0b1120]','text-stone-100');}}else{document.documentElement.classList.remove('dark');if(document.body){document.body.classList.remove('bg-[#0b1120]','text-stone-100');document.body.classList.add('bg-white','text-stone-900');}}}window.addEventListener('message',function(e){if(e.data&&e.data.type==='walnut:theme_mode'&&typeof e.data.isDark==='boolean'){__applyDocTheme(e.data.isDark);}});${isComp ? "window.addEventListener('load',function(){try{var b=document.body;var ch=b&&b.firstElementChild?(b.firstElementChild.offsetHeight||b.firstElementChild.scrollHeight||0):0;var h=Math.max(b?(b.offsetHeight||b.scrollHeight||0):0,ch);if(h>0&&window.parent)window.parent.postMessage({type:'walnut:preview_height',height:h},'*');}catch(_){}});" : ''}</script></head><body class="bg-[#0b1120] text-stone-100 p-6 antialiased">${contentHtml}</body></html>`;
    return rawMode ? html : escapeHtmlAttr(html);
}

export const ThemesListPage = async (props: {
    themeNode?: Theme | any;
    allThemes?: Theme[] | any[];
    deletedThemes?: Theme[] | any[];
    templateNodes: any[];
    componentNodes: any[];
    schemaNodes?: any[];
    brokenDiagnostic?: BrokenComponentsDiagnostic;
    sites: Site[];
    currentSiteId: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const schemaNodes = props.schemaNodes || [];
    const i18n = getAdminI18nSlice(locale, ['themes', 'common']);

    const [
        themesListTemplate,
        importThemeModalTemplate,
        cloneTemplatePageModalTemplate,
        themeCardTemplate,
        trashThemeCardTemplate,
        templateCardTemplate,
        componentCardTemplate,
        schemaCardTemplate,
        emptyBlockTemplate,
        mdComponentCardTemplate
    ] = await Promise.all([
        fetchAsset('/admin/pages/themes-list.html'),
        fetchAsset('/admin/modals/import-theme-modal.html'),
        fetchAsset('/admin/modals/clone-template-page-modal.html'),
        fetchAsset('/admin/snippets/theme-card.html'),
        fetchAsset('/admin/snippets/theme-trash-card.html'),
        fetchAsset('/admin/snippets/theme-template-card.html'),
        fetchAsset('/admin/snippets/theme-component-card.html'),
        fetchAsset('/admin/snippets/theme-schema-card.html'),
        fetchAsset('/admin/snippets/empty-block.html'),
        fetchAsset('/admin/snippets/theme-md-component-card.html')
    ]);
    const activeTheme = props.themeNode;
    const rawAllThemes = props.allThemes && props.allThemes.length > 0 ? props.allThemes : (activeTheme ? [activeTheme] : []);
    const allThemes = [...rawAllThemes].sort((a, b) => {
        const isA = a.id === activeTheme?.id || a.slug === activeTheme?.slug;
        const isB = b.id === activeTheme?.id || b.slug === activeTheme?.slug;
        if (isA) return -1;
        if (isB) return 1;
        return 0;
    });
    const deletedThemes = props.deletedThemes || [];
    const themeMeta = parseJson<Record<string, any>>(activeTheme?.metadata, {});

    const mdComponents = themeMeta.md_components || {};
    const mdKeys = Object.keys(mdComponents);

    const allThemesGridHtml = allThemes.map(th => {
        const isCurrent = th.id === activeTheme?.id || th.slug === activeTheme?.slug;
        const meta = parseJson<Record<string, any>>(th.metadata, {});

        const hasComponents = (props.componentNodes && props.componentNodes.length > 0) || (Array.isArray(meta.components) && meta.components.length > 0);
        const isProblematic = !hasComponents || !meta.version;

        const borderClass = isProblematic
            ? 'border-red-500 ring-2 ring-red-500/20 bg-red-50/10'
            : isCurrent
                ? 'border-amber-500 ring-2 ring-amber-500/20'
                : 'border-stone-200/80 dark:border-stone-700 hover:border-stone-300';

        const statusBadge = isCurrent
            ? `<span class="list-pill list-pill-published">${i18n.active_status}</span>`
            : isProblematic
                ? `<span class="text-[10px] font-bold text-red-700 dark:text-red-400 bg-red-100 dark:bg-red-950 border border-red-200 dark:border-red-800 px-2 py-0.5 rounded flex items-center space-x-1"><span class="material-symbols-outlined text-[12px]">warning</span><span>${i18n.status_abnormal}</span></span>`
                : `<span class="list-pill list-pill-draft">${i18n.installed_status}</span>`;

        const isRepoTheme = !!meta.repo_config?.url;
        const rawTitle = th.title || th.name || '';
        const rawDesc = th.summary || th.description || '';
        const rawAuthor = th.author || meta.author || '';

        return renderTemplate(themeCardTemplate, {
            id: escapeHtmlAttr(th.id),
            border_class: borderClass,
            slug: escapeHtmlAttr(th.slug),
            status_badge_html: statusBadge,
            repo_badge_class: isRepoTheme ? '' : 'hidden',
            repo_url: escapeHtmlAttr(meta.repo_config?.url || ''),
            version: escapeHtmlAttr(th.version || meta.version || '1.0.0'),
            title: escapeHtmlAttr(rawTitle),
            summary: escapeHtmlAttr(rawDesc),
            author: escapeHtmlAttr(rawAuthor),
            update_btn_class: isRepoTheme ? '' : 'hidden',
            activate_btn_class: !isCurrent ? '' : 'hidden',
            active_indicator_class: isCurrent ? '' : 'hidden',
            delete_btn_class: (!isCurrent && allThemes.length > 1) ? '' : 'hidden'
        }, i18n);
    }).join('');

    const renderEmptyBlock = (icon: string, title: string, desc: string) =>
        renderTemplate(emptyBlockTemplate, { icon, title, desc });

    const gridWrap = (items: any[], empty: string, renderItem: (it: any) => string, cols = 'md:grid-cols-2') =>
        items.length === 0 ? empty : `<div class="grid grid-cols-1 ${cols} gap-6">${items.map(renderItem).join('')}</div>`;

    const themesTrashContentHtml = gridWrap(
        deletedThemes,
        renderEmptyBlock('delete_sweep', t(locale, 'themes.trash_empty_title'), t(locale, 'themes.trash_empty_desc')),
        th => renderTemplate(trashThemeCardTemplate, {
            id: escapeHtmlAttr(th.id),
            slug: escapeHtmlAttr(th.slug),
            status_label: escapeHtmlAttr(i18n.themes?.tab_trash || t(locale, 'themes.tab_trash')),
            title: escapeHtmlAttr(th.title || th.name || ''),
            summary: escapeHtmlAttr(th.summary || th.description || ''),
            confirm_purge: escapeHtmlAttr(`${i18n.themes?.btn_purge || i18n.common?.delete} 「${th.title || th.name || th.slug || ''}」?`)
        }, i18n),
        'md:grid-cols-3'
    );

    const compMap = new Map<string, any>();
    for (const comp of props.componentNodes) {
        const cMeta = parseJson<Record<string, any>>(comp.metadata, {});
        const cSlug = comp.slug || cMeta.slug;
        if (cSlug) compMap.set(cSlug, { ...comp, meta: cMeta });
        if (comp.type) compMap.set(comp.type, { ...comp, meta: cMeta });
        if (cMeta.type) compMap.set(cMeta.type, { ...comp, meta: cMeta });
    }

    const themeAssetPrefix = activeTheme?.slug ? `/theme/${activeTheme.slug}` : '';
    const activeThemeVer = String(themeMeta.version || activeTheme?.version || ENGINE_CORE_VERSION);
    const buildTemplateIframeSrcdoc = (h: string) => buildThemePreviewIframeSrcdoc(h, themeAssetPrefix, false, false, activeThemeVer);
    const buildComponentIframeSrcdoc = (h: string) => buildThemePreviewIframeSrcdoc(h, themeAssetPrefix, true, false, activeThemeVer);

    const templateNodesContentHtml = gridWrap(
        props.templateNodes,
        renderEmptyBlock('web', i18n.themes.empty_templates, i18n.themes.empty_templates_desc),
        tpl => {
            const meta = parseJson<Record<string, any>>(tpl.metadata, {});
            const blocksList = meta.blocks || [];
            const previewHtml = blocksList.map((b: any) => {
                const compKey = b.component || b.type || '';
                const comp = compMap.get(compKey);
                const tplHtml = comp?.meta?.template_html || comp?.meta?.templateHtml || comp?.template_html || '';
                const defaultProps = comp?.meta?.default_props || comp?.meta?.defaultProps || {};
                const propsObj = { ...defaultProps, ...(b.props || {}) };
                return tplHtml ? renderTemplate(tplHtml, propsObj) : '';
            }).filter(Boolean).join('\n') || `<div class="p-8 text-center text-xs text-stone-400">${i18n.themes?.no_preview_comps || 'No preview components'}</div>`;

            const safeTitle = escapeJsAttr(tpl.title || tpl.name || tpl.slug || '');
            const safeSummary = escapeJsAttr(tpl.summary || tpl.description || '');

            return renderTemplate(templateCardTemplate, {
                id: escapeHtmlAttr(tpl.id),
                title: escapeHtmlAttr(tpl.title),
                safe_title: safeTitle,
                slug: escapeHtmlAttr(tpl.slug),
                summary: escapeHtmlAttr(tpl.summary || i18n.themes.no_description),
                safe_summary: safeSummary,
                preview_html: previewHtml,
                safe_template_srcdoc: buildTemplateIframeSrcdoc(previewHtml)
            }, i18n);
        },
        'grid-cols-1 xl:grid-cols-2'
    );

    const renderFieldTableRows = (fields: any[]) => {
        if (!fields || fields.length === 0) {
            return `<tr><td colspan="3" class="py-3 px-3 text-center text-xs text-stone-400 italic">${i18n.themes?.no_schema_fields || ''}</td></tr>`;
        }
        return fields.map((f: any) => {
            const key = escapeHtmlAttr(f.key || f.name || '-');
            const label = escapeHtmlAttr(f.label || f.title || f.name || f.key || '-');
            const type = escapeHtmlAttr(f.type || f.widget || 'text');
            return `<tr class="hover:bg-stone-50/60 dark:hover:bg-stone-800/40 transition">
                <td class="py-2 px-3 font-mono font-medium text-amber-600 dark:text-amber-400 text-xs">${key}</td>
                <td class="py-2 px-3 font-medium text-stone-700 dark:text-stone-200 text-xs">${label}</td>
                <td class="py-2 px-3 text-stone-400 font-mono text-[11px]"><span class="bg-stone-100 dark:bg-stone-800 px-1.5 py-0.5 rounded border border-stone-200/60 dark:border-stone-700/60">${type}</span></td>
            </tr>`;
        }).join('');
    };

    const componentNodesContentHtml = gridWrap(
        props.componentNodes,
        renderEmptyBlock('widgets', i18n.themes.empty_components, i18n.themes.empty_components_desc),
        comp => {
            const cMeta = parseJson<Record<string, any>>(comp.metadata, {});
            const tplHtml = cMeta.template_html || cMeta.templateHtml || comp.template_html || '';
            const defaultProps = cMeta.default_props || cMeta.defaultProps || {};
            const previewHtml = tplHtml ? renderTemplate(tplHtml, defaultProps) : `<div class="text-xs text-stone-400 text-center py-4">${i18n.themes?.no_template_content || 'No template content'}</div>`;

            const rawSlots = cMeta.slots || cMeta.allowed_slots || ['main'];
            const slotsArr = Array.isArray(rawSlots) ? rawSlots : (typeof rawSlots === 'string' ? rawSlots.split(',').map((s: string) => s.trim()).filter(Boolean) : ['main']);
            const safeSlotsAttr = encodeURIComponent(JSON.stringify(slotsArr));
            const slotsBadgesHtml = slotsArr.length > 0
                ? slotsArr.map((s: string) => `<span class="list-pill list-pill-locale">${escapeHtmlAttr(s)}</span>`).join(' ')
                : `<span class="list-pill list-pill-locale">main</span>`;

            const safeTitle = escapeJsAttr(comp.title || comp.slug || '');
            const safeSummary = escapeJsAttr(comp.summary || i18n.themes.no_description || '');
            const safeTemplateHtml = encodeURIComponent(tplHtml);
            const safeDefaultPropsJson = encodeURIComponent(JSON.stringify(defaultProps, null, 2));
            const safePropsSchemaJson = encodeURIComponent(JSON.stringify(cMeta.schema || cMeta.props_schema || {}, null, 2));

            return renderTemplate(componentCardTemplate, {
                id: escapeHtmlAttr(comp.id),
                theme_id: escapeHtmlAttr(activeTheme?.id || ''),
                title: escapeHtmlAttr(comp.title),
                safe_title: safeTitle,
                slug: escapeHtmlAttr(comp.slug),
                version: escapeHtmlAttr(String(cMeta.version || 1)),
                icon: escapeHtmlAttr(cMeta.icon || 'widgets'),
                summary: escapeHtmlAttr(comp.summary || i18n.themes.no_description),
                safe_summary: safeSummary,
                slots_attr: safeSlotsAttr,
                slots_badges_html: slotsBadgesHtml,
                safe_template_html: safeTemplateHtml,
                safe_default_props_json: safeDefaultPropsJson,
                safe_props_schema_json: safePropsSchemaJson,
                preview_html: previewHtml,
                safe_component_srcdoc: buildComponentIframeSrcdoc(previewHtml)
            }, i18n);
        },
        'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
    );

    const mdSampleText = t(locale, 'themes.md_sample_text');
    const mdComponentsContentHtml = gridWrap(
        mdKeys,
        renderEmptyBlock('code_blocks', i18n.themes.empty_md_components, i18n.themes.empty_md_components_desc),
        key => {
            const rawSample = processThemeMarkdownComponents(`[[${key}: ${mdSampleText}]]`, themeMeta);
            return renderTemplate(mdComponentCardTemplate, {
                key: escapeHtmlAttr(key),
                theme_id: escapeHtmlAttr(activeTheme?.id || ''),
                syntax_prefix: t(locale, 'themes.syntax_prefix'),
                live_preview: t(locale, 'themes.live_preview'),
                safe_md_srcdoc: buildComponentIframeSrcdoc(rawSample)
            }, i18n);
        },
        'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
    );

    const datasetSchemasContentHtml = gridWrap(
        schemaNodes,
        renderEmptyBlock('data_object', i18n.themes.empty_schemas, i18n.themes.empty_schemas_desc),
        schema => {
            const sMeta = parseJson<Record<string, any>>(schema.metadata, {});
            const fields = sMeta.fields || (sMeta.schema?.fields) || [];
            return renderTemplate(schemaCardTemplate, {
                id: escapeHtmlAttr(schema.id), title: escapeHtmlAttr(schema.title), safe_title: escapeJsAttr(schema.title || ''), slug: escapeHtmlAttr(schema.slug),
                summary: escapeHtmlAttr(schema.summary || i18n.themes.schema_default_summary),
                safe_json_attr: encodeURIComponent(JSON.stringify(sMeta, null, 2)),
                export_title: escapeHtmlAttr(i18n.themes?.export_schema_title || t(locale, 'themes.export_schema_title')),
                btn_export: escapeHtmlAttr(t(locale, 'schemas.btn_export_short')),
                fields_count_label: t(locale, 'themes.schema_fields_count_def', { count: fields.length }),
                fields_table_rows: renderFieldTableRows(fields)
            }, i18n);
        }
    );

    const importThemeModalHtml = renderTemplate(importThemeModalTemplate, {}, i18n);
    const cloneTemplatePageModalHtml = renderTemplate(cloneTemplatePageModalTemplate, {}, i18n);

    const brokenDiag = props.brokenDiagnostic;
    const brokenBannerHtml = (brokenDiag && brokenDiag.broken_pages_count > 0)
        ? `<div id="themes-broken-blocks-banner" data-broken-pages="${brokenDiag.broken_pages_count}" data-broken-blocks="${brokenDiag.broken_blocks_count}" class="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/80 dark:bg-amber-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center space-x-2.5 min-w-0">
                <span class="material-symbols-outlined text-[18px] text-amber-600 dark:text-amber-400 shrink-0">warning</span>
                <span class="text-xs font-semibold text-amber-900 dark:text-amber-200">${escapeHtmlAttr(t(locale, 'themes.broken_blocks_banner_title', { pages: brokenDiag.broken_pages_count, blocks: brokenDiag.broken_blocks_count }))}</span>
            </div>
            <div class="flex items-center space-x-2 shrink-0">
                <a href="/admin" class="w-btn-chrome !h-7">${escapeHtmlAttr(t(locale, 'themes.btn_goto_dashboard'))}</a>
                <a href="/admin/pages" class="h-7 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center transition">${escapeHtmlAttr(t(locale, 'themes.btn_goto_pages'))}</a>
            </div>
        </div>`
        : '';

    const pageHtml = renderTemplate(themesListTemplate, {
        broken_blocks_banner_html: brokenBannerHtml,
        tab_themes_label: `${i18n.tab_themes} (${allThemes.length})`,
        tab_templates_label: `${i18n.tab_templates} (${props.templateNodes.length})`,
        tab_components_label: `${i18n.tab_components} (${props.componentNodes.length})`,
        tab_md_components_label: t(locale, 'themes.tab_md_components', { count: mdKeys.length }),
        tab_dataset_schemas_label: t(locale, 'themes.tab_dataset_schemas', { count: schemaNodes.length }),
        tab_themes_trash_label: `${t(locale, 'themes.tab_trash')} (${deletedThemes.length})`,
        all_themes_grid: allThemesGridHtml,
        template_nodes_content: templateNodesContentHtml,
        component_nodes_content: componentNodesContentHtml,
        md_components_content: mdComponentsContentHtml,
        dataset_schemas_content: datasetSchemasContentHtml,
        themes_trash_content: themesTrashContentHtml,
        modal_export_schema_header: i18n.export_schema_title,
        import_theme_modal: importThemeModalHtml,
        clone_template_page_modal: cloneTemplatePageModalHtml
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            clientI18nSections={['themes', 'editor']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
