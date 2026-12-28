import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, Theme } from '../../engine/types';
import type { BrokenComponentsDiagnostic } from '../../engine/core/dal/dashboard.dal';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, t } from '../../engine/core/i18n';
import { parseJson, escapeHtmlAttr, escapeJsAttr, sanitizeUrlAttr } from '../../engine/core/utils';
import { localizeThemeComponentsForAdmin, localizeThemeTemplatesForAdmin, localizeThemeMdComponentsForAdmin } from '../../engine/core/dal/themes.dal';

function sanitizeExternalHttpUrl(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        const parsed = new URL(trimmed);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.toString() : '';
    } catch {
        return '';
    }
}

function resolveThemePreviewImageUrl(rawPreview: unknown, themeSlug: string, version: string): string {
    if (typeof rawPreview !== 'string') return '';
    const trimmed = rawPreview.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) {
        const safe = sanitizeExternalHttpUrl(trimmed);
        return safe || '';
    }
    const verSuffix = version ? `?v=${encodeURIComponent(version)}` : '';
    if (trimmed.startsWith('/theme/') || trimmed.startsWith('/content/')) {
        const safe = sanitizeUrlAttr(trimmed);
        if (!safe || safe === '#blocked' || !safe.startsWith('/')) return '';
        return safe.includes('?') ? safe : `${safe}${verSuffix}`;
    }
    const cleanRel = trimmed.replace(/^\.?\//, '').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || !themeSlug) return '';
    const resolved = `/theme/${encodeURIComponent(themeSlug)}/${cleanRel}`;
    const safe = sanitizeUrlAttr(resolved);
    if (!safe || safe === '#blocked' || !safe.startsWith('/')) return '';
    return safe.includes('?') ? safe : `${safe}${verSuffix}`;
}

export const ThemesListPage = async (props: {
    themeNode?: Theme | any;
    allThemes?: Theme[] | any[];
    deletedThemes?: Theme[] | any[];
    templates: any[];
    components: any[];
    schemas?: any[];
    brokenDiagnostic?: BrokenComponentsDiagnostic;
    sites: Site[];
    currentSiteId: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const schemas = props.schemas || [];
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
    const themeLocales = (themeMeta.locales && typeof themeMeta.locales === 'object' && !Array.isArray(themeMeta.locales)) ? themeMeta.locales : undefined;
    const localizedTemplates = localizeThemeTemplatesForAdmin(props.templates || [], themeLocales, locale);
    const localizedComponents = localizeThemeComponentsForAdmin(props.components || [], themeLocales, locale);
    const mdComponents = themeMeta.md_components || {};
    const localizedMdComponents = localizeThemeMdComponentsForAdmin(mdComponents, themeLocales, locale);
    const mdKeys = localizedMdComponents.map((m) => m.key);

    const allThemesGridHtml = allThemes.map(th => {
        const isCurrent = th.id === activeTheme?.id || th.slug === activeTheme?.slug;
        const meta = parseJson<Record<string, any>>(th.metadata, {});

        const hasComponents = (props.components && props.components.length > 0) || (Array.isArray(meta.components) && meta.components.length > 0);
        const isProblematic = !hasComponents || !meta.version;

        const borderClass = isProblematic
            ? 'border-red-500 ring-2 ring-red-500/20 bg-red-50/10'
            : isCurrent
                ? 'border-[var(--admin-accent)] ring-2 ring-[var(--admin-accent-border)]'
                : 'border-[var(--admin-border)] hover:border-[var(--admin-accent-border)]';

        const statusBadge = isCurrent
            ? `<span class="list-pill list-pill-published">${i18n.active_status}</span>`
            : isProblematic
                ? `<span class="text-[10px] font-bold text-red-700 dark:text-red-400 bg-red-100 dark:bg-red-950 border border-red-200 dark:border-red-800 px-2 py-0.5 rounded flex items-center space-x-1"><span class="material-symbols-outlined text-[12px]">warning</span><span>${i18n.status_abnormal}</span></span>`
                : `<span class="list-pill list-pill-draft">${i18n.installed_status}</span>`;

        const isRepoTheme = !!meta.repo_config?.url;
        const themeVersion = String(th.version || meta.version || '1.0.0');
        const rawTitle = th.title || th.name || '';
        const rawDesc = th.summary || th.description || '';
        const rawAuthor = th.author || meta.author || '';
        const previewImgUrl = resolveThemePreviewImageUrl(th.preview_image || meta.preview_image || meta.previewImage, String(th.slug || ''), themeVersion);
        const previewImageHtml = previewImgUrl
            ? `<img src="${escapeHtmlAttr(previewImgUrl)}" alt="${escapeHtmlAttr(rawTitle || th.slug || '')}" class="w-full h-full object-cover object-top" loading="lazy" />`
            : `<div class="w-full h-full flex flex-col items-center justify-center gap-1 text-[var(--admin-text-muted)] opacity-60"><span class="material-symbols-outlined text-[28px]">palette</span><span class="text-[11px] font-mono">${escapeHtmlAttr(th.slug || '')}</span></div>`;
        const repoLinkUrl = sanitizeExternalHttpUrl(meta.repo_config?.url || meta.repo_url || meta.repository);
        const demoLinkUrl = sanitizeExternalHttpUrl(meta.demo_url || meta.demo || meta.homepage);

        return renderTemplate(themeCardTemplate, {
            id: th.id,
            border_class: borderClass,
            slug: th.slug,
            preview_image_html: previewImageHtml,
            status_badge_html: statusBadge,
            repo_badge_class: isRepoTheme ? '' : 'hidden',
            repo_url: meta.repo_config?.url || '',
            repo_link_url: repoLinkUrl || '#',
            repo_link_btn_class: repoLinkUrl ? '' : 'hidden',
            demo_link_url: demoLinkUrl || '#',
            demo_link_btn_class: demoLinkUrl ? '' : 'hidden',
            version: themeVersion,
            title: rawTitle,
            summary: rawDesc,
            author: rawAuthor,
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
            id: th.id,
            slug: th.slug,
            status_label: i18n.themes?.tab_trash || t(locale, 'themes.tab_trash'),
            title: th.title || th.name || '',
            summary: th.summary || th.description || '',
            confirm_purge: `${i18n.themes?.btn_purge || i18n.common?.delete} 「${th.title || th.name || th.slug || ''}」?`
        }, i18n),
        'md:grid-cols-3'
    );

    const templatesContentHtml = gridWrap(
        localizedTemplates,
        renderEmptyBlock('web', i18n.themes.empty_templates, i18n.themes.empty_templates_desc),
        tpl => {
            const summaryText = tpl.summary || tpl.description || '';
            const safeTitle = escapeJsAttr(tpl.title || tpl.name || tpl.slug || '');
            const safeSummary = escapeJsAttr(summaryText);

            return renderTemplate(templateCardTemplate, {
                id: tpl.id,
                title: tpl.title,
                safe_title: safeTitle,
                slug: tpl.slug,
                summary: summaryText || i18n.themes.no_description,
                safe_summary: safeSummary
            }, i18n);
        },
        'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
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

    const componentsContentHtml = gridWrap(
        localizedComponents,
        renderEmptyBlock('widgets', i18n.themes.empty_components, i18n.themes.empty_components_desc),
        comp => {
            const cMeta = parseJson<Record<string, any>>(comp.metadata, {});
            const tplHtml = cMeta.template_html || cMeta.templateHtml || comp.template_html || '';
            const defaultProps = cMeta.default_props || cMeta.defaultProps || {};

            const rawSlots = cMeta.slots || cMeta.allowed_slots || ['main'];
            const slotsArr = Array.isArray(rawSlots) ? rawSlots : (typeof rawSlots === 'string' ? rawSlots.split(',').map((s: string) => s.trim()).filter(Boolean) : ['main']);
            const safeSlotsAttr = encodeURIComponent(JSON.stringify(slotsArr));
            const slotsBadgesHtml = slotsArr.length > 0
                ? slotsArr.map((s: string) => `<span class="list-pill list-pill-locale">${escapeHtmlAttr(s)}</span>`).join(' ')
                : `<span class="list-pill list-pill-locale">main</span>`;

            const summaryText = comp.summary || comp.description || '';
            const safeTitle = escapeJsAttr(comp.title || comp.slug || '');
            const safeSummary = escapeJsAttr(summaryText || i18n.themes.no_description || '');
            const safeTemplateHtml = encodeURIComponent(tplHtml);
            const safeDefaultPropsJson = encodeURIComponent(JSON.stringify(defaultProps, null, 2));
            const schemaPayload = cMeta.ui_schema || cMeta.props_schema || cMeta.schema || {};
            const safePropsSchemaJson = encodeURIComponent(JSON.stringify(schemaPayload, null, 2));

            return renderTemplate(componentCardTemplate, {
                id: comp.id,
                theme_id: activeTheme?.id || '',
                title: comp.title,
                safe_title: safeTitle,
                slug: comp.slug,
                version: String(cMeta.version || 1),
                icon: cMeta.icon || 'widgets',
                summary: summaryText || i18n.themes.no_description,
                safe_summary: safeSummary,
                slots_attr: safeSlotsAttr,
                slots_badges_html: slotsBadgesHtml,
                safe_template_html: safeTemplateHtml,
                safe_default_props_json: safeDefaultPropsJson,
                safe_props_schema_json: safePropsSchemaJson
            }, i18n);
        },
        'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
    );

    const mdComponentsContentHtml = gridWrap(
        localizedMdComponents,
        renderEmptyBlock('code_blocks', i18n.themes.empty_md_components, i18n.themes.empty_md_components_desc),
        item => renderTemplate(mdComponentCardTemplate, {
            key: item.key,
            title: item.name && item.name !== item.key ? item.name : '',
            description: item.description || '',
            theme_id: activeTheme?.id || '',
            syntax_prefix: t(locale, 'themes.syntax_prefix')
        }, i18n),
        'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
    );

    const datasetSchemasContentHtml = gridWrap(
        schemas,
        renderEmptyBlock('data_object', i18n.themes.empty_schemas, i18n.themes.empty_schemas_desc),
        schema => {
            const sMeta = parseJson<Record<string, any>>(schema.metadata, {});
            const fields = sMeta.fields || (sMeta.schema?.fields) || [];
            return renderTemplate(schemaCardTemplate, {
                id: schema.id, title: schema.title, safe_title: escapeJsAttr(schema.title || ''), slug: schema.slug,
                summary: schema.summary || i18n.themes.schema_default_summary,
                safe_json_attr: encodeURIComponent(JSON.stringify(sMeta, null, 2)),
                export_title: i18n.themes?.export_schema_title || t(locale, 'themes.export_schema_title'),
                btn_export: t(locale, 'schemas.btn_export_short'),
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
        tab_templates_label: `${i18n.tab_templates} (${props.templates.length})`,
        tab_components_label: `${i18n.tab_components} (${props.components.length})`,
        tab_md_components_label: t(locale, 'themes.tab_md_components', { count: mdKeys.length }),
        tab_dataset_schemas_label: t(locale, 'themes.tab_dataset_schemas', { count: schemas.length }),
        tab_themes_trash_label: `${t(locale, 'themes.tab_trash')} (${deletedThemes.length})`,
        all_themes_grid: allThemesGridHtml,
        templates_content: templatesContentHtml,
        components_content: componentsContentHtml,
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
