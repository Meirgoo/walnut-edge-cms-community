import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, Page, EntityVersion } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, getUserTimezone, getSiteSupportedLocales, getLocaleDisplayLabel, normalizeLocaleCode, t } from '../../engine/core/i18n';
import { DEFAULT_DEV_HOST } from '../../engine/core/url';
import { ENGINE_CORE_VERSION } from '../../engine/kernel';
import { parseJson, escapeHtml, escapeHtmlAttr, escapeJsAttr, safeJsonStringify } from '../../engine/core/utils';
import { getCommercialSnippet } from '../../engine/core/crypto/vault';
import { buildExistingPageRoutesSummary } from '../../engine/core/dal/pages.dal';
import { normalizeContentVisibility } from '../../engine/core/dal/content-common';
import { localizeThemeComponentsForAdmin } from '../../engine/core/dal/themes.dal';
import { renderPastVersionsHtml, buildVcsVersionsPayload, renderSharePreviewBtnHtml, serializePageContractContext, renderTranslationGroupOptionsHtml, resolveTranslationGroupDisplayValue, renderEditorAccessControlHtml, renderContentTransferModalHtml, formatDatetimeLocalInput, resolveNextMissingLocale, renderAddLocalePillHtml } from '../routes/common-ui';

export const PageEditorPage = async (props: {
    node?: Page | Partial<Page> | any;
    page?: Page;
    latestVersion?: EntityVersion | null;
    versions?: any[];
    templates?: any[];
    existingPages: any[];
    templatePages: any[];
    templateSinglePages?: any[];
    themeComponents: any[];
    datasetCollections?: any[];
    datasetSchemas?: any[];
    siteTaxonomy?: any;
    recentMedia?: Array<{ url: string; filename: string; alt: string }>;
    externalExtensions?: Array<{ slug: string; name: string }>;
    slotQuotas?: Record<string, number | null>;
    mdComponents?: string[];
    activeThemeId?: string;
    activeThemeSlug?: string;
    themeLocales?: Record<string, any>;
    translationGroups?: Array<{ id: string; name: string; locales?: string[]; isCustomName?: boolean }>;
    peerTranslations?: Array<{ id: string; title: string; slug: string; locale: string }>;
    sites: Site[];
    currentSiteId: string;
    currentDomain?: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    commercialVfs?: any;
    isEdit?: boolean;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const canUseWorkerBridge = props.canUseFeature ? props.canUseFeature('cms:worker_bridge') : false;
    const hasPublicExtensions = canUseWorkerBridge && Array.isArray(props.externalExtensions) && props.externalExtensions.length > 0;
    const node = props.page || props.node || ({} as any);
    const existingPages = props.existingPages || [];
    const templatePages = props.templatePages || props.templateSinglePages || [];
    const themeComponents = localizeThemeComponentsForAdmin(props.themeComponents || [], props.themeLocales, locale);
    const i18n = getAdminI18nSlice(locale, ['pages', 'editor', 'common', 'nav']);
    const extIslandCardTpl = hasPublicExtensions ? getCommercialSnippet('page-editor-ext-island-card.html', props.commercialVfs) : '';
    const slotExtIslandCard = extIslandCardTpl
        ? renderTemplate(extIslandCardTpl, {
            ext_island_title: i18n.pages.ext_island_title,
            ext_island_desc: i18n.pages.ext_island_desc
        })
        : '';

    const [pageEditorTemplate, nestedCompPickerModalTemplate, versionItemTemplate, contentTransferModalHtml] = await Promise.all([
        fetchAsset('/admin/pages/page-editor.html'),
        fetchAsset('/admin/modals/nested-comp-picker-modal.html'),
        fetchAsset('/admin/snippets/editor-version-item.html'),
        renderContentTransferModalHtml({ module: 'page', context: 'editor', locale })
    ]);

    const sites = props.sites || [];
    const currentSite = sites.find(s => s.id === props.currentSiteId) || sites[0];
    const timezone = getUserTimezone(props.currentUser, currentSite);
    const domain = currentSite?.primary_domain || DEFAULT_DEV_HOST;
    const metaObj = parseJson<Record<string, any>>(node.metadata, {});

    const pageLocale = normalizeLocaleCode(node.locale || currentSite?.default_locale || 'zh-CN') || (currentSite?.default_locale || 'zh-CN');
    const siteSupportedLocales = getSiteSupportedLocales(currentSite);
    const pageStatus = node.status || 'draft';
    const pageType = metaObj.page_type || 'single';
    const redirectUrl = metaObj.redirect_url || '';
    const redirectCode = metaObj.redirect_code || '302';
    const canonicalUrl = metaObj.canonical_url || '';
    const metaRobots = metaObj.robots || 'index, follow';
    const coverImageUrl = String((node as any).cover_image_url || '').trim();
    const ogImage = metaObj.og_image || '';
    const nodeVisibility = normalizeContentVisibility((node as any).visibility);
    const templatePageId = metaObj.template_page_id || '';
    const translationGroupId = String((node as any).translation_group_id || '').trim();
    const translationGroups = props.translationGroups || [];
    const peerTranslations = props.peerTranslations || [];
    const currentTransGroup = translationGroups.find(g => g.id === translationGroupId);
    const transGroupDisplayValue = resolveTranslationGroupDisplayValue(translationGroupId, peerTranslations.length, currentTransGroup?.isCustomName);
    const transGroupsOptionsHtml = renderTranslationGroupOptionsHtml(translationGroups, {
        emptyLabel: i18n.editor.trans_group_not_joined,
        deleteTitle: i18n.editor.delete_trans_group,
        emptyHintId: 'page-tg-empty-hint',
        itemIdPrefix: 'page-tg-item-',
        onSelectFn: 'selectPageTransGroupOption',
        onDeleteFn: 'deletePageTransGroup'
    });
    const peerTranslationsHtml = peerTranslations.length === 0
        ? `<div class="text-[11px] text-stone-400 italic py-1">${escapeHtmlAttr(i18n.editor.trans_peers_empty || i18n.editor.trans_group_not_joined)}</div>`
        : peerTranslations.map(p =>
            `<a href="/admin/pages/edit/${encodeURIComponent(p.id)}" class="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-stone-50 dark:bg-stone-900 border border-stone-200/70 dark:border-stone-700 hover:border-amber-500 text-xs transition-colors duration-75"><span class="truncate font-semibold text-stone-800 dark:text-stone-200">${escapeHtmlAttr(p.title)}</span><span class="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300 font-mono text-[10px] font-bold shrink-0 ml-2">${escapeHtmlAttr(p.locale)}</span></a>`
        ).join('');
    const nextMissingPageLocale = (props.isEdit && node.id && pageType !== 'redirect')
        ? resolveNextMissingLocale(siteSupportedLocales, [pageLocale, ...peerTranslations.map(p => p.locale)])
        : '';
    const addTranslationUrl = `/admin/pages/new?${translationGroupId ? `translation_group_id=${encodeURIComponent(translationGroupId)}&` : ''}source_id=${encodeURIComponent(node.id || '')}${nextMissingPageLocale ? `&locale=${encodeURIComponent(nextMissingPageLocale)}` : ''}`;
    const addPageTranslationPillHtml = (props.isEdit && node.id && pageType !== 'redirect')
        ? renderAddLocalePillHtml({
            href: addTranslationUrl,
            label: i18n.editor.btn_add_translation,
            targetLocale: nextMissingPageLocale || undefined
        })
        : '';
    // Show all published template pages and visually flag ones missing @slot:page_content instead of hiding them silently.
    const hasPageContentSlot = (p: any): boolean => {
        const blks = parseJson<any[]>(p.content_raw, []);
        return Array.isArray(blks) && blks.some((b: any) => b && b.component === '@slot:page_content');
    };
    const eligibleTemplatePages = templatePages.filter(p => (!node?.id || p.id !== node.id) && (!p.status || p.status === 'published'));

    const noTemplateLabel = t(locale, 'pages.no_template_standalone');
    const missingSlotTag = t(locale, 'pages.template_missing_slot_tag');
    const currentTplPage = eligibleTemplatePages.find(p => p.id === templatePageId || p.slug === templatePageId);
    const templatePageLabel = currentTplPage ? `${currentTplPage.title} (/${currentTplPage.slug})` : noTemplateLabel;

    const mapTpl = (items: any[], isPage = false) => items.map((x: any) => {
        const m = parseJson<Record<string, any>>(x.metadata, {});
        let blks = (isPage && typeof x.content_raw === 'string' && x.content_raw.trim().startsWith('['))
            ? parseJson(x.content_raw, [])
            : [];
        return {
            id: x.id || x.slug,
            slug: x.slug,
            locale: x.locale || m.locale || '',
            translation_group_id: x.translation_group_id || m.translation_group_id || '',
            title: x.title || x.name || x.slug,
            layout: x.layout || m.layout || 'default',
            metadata: x.metadata,
            blocks: blks,
            hasSlot: hasPageContentSlot(x)
        };
    });
    const allEditorTemplates = mapTpl(eligibleTemplatePages, true);

    const pageTypeLabels: Record<string, string> = {
        single: i18n.pages.type_single_option || i18n.pages.type_single || '',
        template: i18n.pages.type_template_option || i18n.pages.type_template || '',
        redirect: i18n.pages.type_redirect_option || i18n.pages.type_redirect || ''
    };

    const pageLocaleOptionsHtml = siteSupportedLocales.map(code => {
        const label = getLocaleDisplayLabel(code, locale);
        const safeLabel = escapeHtmlAttr(label);
        return `<div data-value="${escapeHtmlAttr(code)}" data-label="${safeLabel}" onclick="selectPageLocaleOption('${escapeJsAttr(code)}', '${escapeJsAttr(label)}')" class="w-opt">${safeLabel}</div>`;
    }).join('');

    const tplSection = (title: string, list: any[], isTheme = false) => list.length === 0 ? '' :
        `<div class="px-3 pt-2 pb-1 text-[10px] font-black text-stone-400 uppercase tracking-wider border-t border-stone-100 dark:border-stone-700/60">${escapeHtmlAttr(title)}</div>` +
        list.map(t => {
            const missingSlot = !isTheme && !hasPageContentSlot(t);
            const subLabel = missingSlot ? `/${t.slug} · ${missingSlotTag}` : `/${t.slug}`;
            const rowCls = missingSlot ? 'text-stone-400 opacity-75' : (isTheme ? 'text-amber-600 dark:text-amber-400 font-bold' : 'text-stone-400');
            return `<div data-value="${escapeHtmlAttr(t.id)}" data-label="${escapeHtmlAttr(t.title)}" onclick="selectTemplatePageOption('${escapeJsAttr(t.id)}', '${escapeJsAttr(t.title)}')" class="w-opt flex items-center justify-between ${missingSlot ? 'opacity-75 text-stone-400 dark:text-stone-500' : ''}"><span class="truncate font-medium">${escapeHtmlAttr(t.title)}</span><span class="text-[10px] font-mono ${rowCls} shrink-0 ml-2">${escapeHtmlAttr(subLabel)}</span></div>`;
        }).join('');

    const templatePageOptionsHtml = `<div data-value="" data-label="${escapeHtmlAttr(noTemplateLabel)}" onclick="selectTemplatePageOption('', '${escapeJsAttr(noTemplateLabel)}')" class="w-opt font-bold text-amber-700 dark:text-amber-400">${escapeHtmlAttr(noTemplateLabel)}</div>`
        + (eligibleTemplatePages.length > 0
            ? tplSection(t(locale, 'pages.type_template_option'), eligibleTemplatePages, false)
            : `<div class="px-3 py-2 text-[11px] text-stone-400 dark:text-stone-500 italic border-t border-stone-100 dark:border-stone-700/60">${t(locale, 'pages.no_template_pages_hint')}</div>`);

    const rawSlug = node.slug || '';
    let nodeSlug: string;
    if (pageType === 'template') {
        nodeSlug = rawSlug || `tpl-${Date.now().toString(36)}`;
    } else if (rawSlug === '/' || rawSlug === 'index') {
        nodeSlug = '/';
    } else {
        nodeSlug = rawSlug.replace(/^\/+/, '');
    }

    const cleanSelf = (nodeSlug === '/' || !nodeSlug) ? '' : nodeSlug.replace(/^\/+|\/+$/g, '');
    const fullPreviewPath = pageType === 'template' ? `/${nodeSlug}` : (cleanSelf ? `/${cleanSelf}` : '/');

    const nestedCompPickerModalHtml = renderTemplate(nestedCompPickerModalTemplate, {}, i18n);

    let initialBlocksJson = '[]';
    const verRaw = props.latestVersion?.content_raw;
    if (typeof verRaw === 'string' && verRaw.trim().length > 0 && (verRaw.trim().startsWith('[') || verRaw.trim().startsWith('{'))) {
        initialBlocksJson = verRaw.trim();
    } else if (typeof (node as any).content_raw === 'string' && (node as any).content_raw.trim().startsWith('[')) {
        initialBlocksJson = (node as any).content_raw.trim();
    }

    const cleanSeoSummary = (node.summary || '').trim().startsWith('[') ? '' : (node.summary || '').trim();
    const publishedAtInput = formatDatetimeLocalInput((node as any).published_at, timezone);
    const metaAliasesText = Array.isArray(metaObj.aliases) ? metaObj.aliases.join('\n') : '';

    const {
        componentsPayload: enrichedThemeComponents,
        templatesPayload: serializedTemplates,
        datasetsPayload: serializedDatasets
    } = serializePageContractContext({
        themeComponents,
        templatePages: allEditorTemplates,
        datasetCollections: props.datasetCollections || [],
        datasetSchemas: props.datasetSchemas || [],
        siteTaxonomy: props.siteTaxonomy,
        recentMedia: props.recentMedia || [],
        externalExtensions: hasPublicExtensions ? (props.externalExtensions || []) : [],
        extIslandEnabled: hasPublicExtensions,
        slotQuotas: props.slotQuotas || {},
        mdComponents: props.mdComponents || [],
        existingRoutes: buildExistingPageRoutesSummary(existingPages, currentSite?.default_locale || 'zh-CN'),
        supportedLocales: siteSupportedLocales,
        currentPageType: pageType,
        includeTemplateHtmlAndPreview: true
    });

    const currentVerId = node.current_version_id || props.latestVersion?.id;
    const currentVerNum = props.latestVersion?.version_number;
    const pastVersions = (props.versions || []).filter((v: any) =>
        v.id !== currentVerId &&
        v.id !== props.latestVersion?.id &&
        (currentVerNum === undefined || v.version_number !== currentVerNum)
    );
    const { vcsVersionsMap, vcsVersionsMetaMap } = buildVcsVersionsPayload(pastVersions, locale, timezone, '[]');
    const sharePreviewLabel = i18n.editor?.btn_share_preview || i18n.common?.preview || '';
    const sharePreviewTopBtnHtml = pageType === 'template'
        ? ''
        : renderSharePreviewBtnHtml('page', node.id, props.isEdit, sharePreviewLabel, sharePreviewLabel);
    const pastVersionsHtml = renderPastVersionsHtml(pastVersions, versionItemTemplate, locale, timezone, i18n.editor, i18n.common.delete);

    const accessControlHtml = await renderEditorAccessControlHtml({
        status: pageStatus,
        visibility: nodeVisibility,
        accessPassword: String(metaObj.access_password || ''),
        scheduledAt: formatDatetimeLocalInput(publishedAtInput, timezone),
        timezone,
        canUseApiOnly: false,
        locale
    });

    const pageHtml = renderTemplate(pageEditorTemplate, {
        id: node.id || '',
        expected_version_id: node.current_version_id || props.latestVersion?.id || '',
        site_id: props.currentSiteId,
        is_edit: props.isEdit ? 'true' : 'false',
        page_type: pageType,
        template_page_id: templatePageId,
        page_locale: pageLocale,
        page_status: pageStatus,
        meta_robots: metaRobots,
        node_visibility: nodeVisibility,
        access_control_html: accessControlHtml,
        node_title: node.title || '',
        btn_save_page: props.isEdit ? i18n.pages.btn_save_page : i18n.pages.btn_create_page,
        page_blocks_json: String(initialBlocksJson || '[]').replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'),
        page_type_label: pageTypeLabels[pageType] || pageType,
        template_box_class: pageType === 'single' ? '' : 'hidden',
        template_page_label: templatePageLabel,
        template_page_options_html: templatePageOptionsHtml,
        locale_box_class: pageType === 'redirect' ? 'hidden' : '',
        page_locale_label: getLocaleDisplayLabel(pageLocale, locale),
        page_locale_options_html: pageLocaleOptionsHtml,
        slug_box_class: pageType === 'template' ? 'hidden' : '',
        node_slug: nodeSlug,
        domain: domain,
        full_preview_path: fullPreviewPath,
        published_at_input: publishedAtInput,
        meta_aliases_text: metaAliasesText,
        redirect_box_class: pageType === 'redirect' ? '' : 'hidden',
        redirect_url: redirectUrl,
        redirect_code: redirectCode,
        redirect_code_label: redirectCode === '301' ? i18n.pages.redirect_301 : i18n.pages.redirect_302,
        redirect_301_warning_class: redirectCode === '301' ? '' : 'hidden',
        seo_section_class: (pageType === 'template' || pageType === 'redirect') ? 'hidden' : '',
        node_summary: cleanSeoSummary,
        canonical_url: canonicalUrl,
        cover_image_url: coverImageUrl,
        cover_image_preview_src: coverImageUrl || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
        cover_image_preview_class: coverImageUrl ? '' : 'hidden',
        og_image: ogImage,
        og_image_preview_src: ogImage || coverImageUrl || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
        og_image_preview_class: (ogImage || coverImageUrl) ? '' : 'hidden',
        nested_comp_picker_modal: nestedCompPickerModalHtml,
        translation_group_id: translationGroupId,
        trans_group_display_value: transGroupDisplayValue,
        current_trans_group_name: currentTransGroup ? currentTransGroup.name : i18n.editor.trans_group_not_joined,
        leave_trans_group_class: transGroupDisplayValue ? '' : 'hidden',
        trans_groups_options_html: transGroupsOptionsHtml,
        peer_translations_html: peerTranslationsHtml,
        add_translation_pill_html: addPageTranslationPillHtml,
        add_translation_url: addTranslationUrl,
        add_translation_btn_class: (props.isEdit && node.id) ? '' : 'hidden',
        theme_components_json: safeJsonStringify(enrichedThemeComponents),
        theme_templates_json: safeJsonStringify(serializedTemplates),
        content_transfer_modal: contentTransferModalHtml,
        slot_ext_island_card: slotExtIslandCard,
        versions_count: i18n.t('editor.versions_count', { count: pastVersions.length }),
        past_versions_html: pastVersionsHtml,
        vcs_versions_json: safeJsonStringify(vcsVersionsMap),
        vcs_versions_meta_json: safeJsonStringify(vcsVersionsMetaMap),
        share_preview_top_btn_html: sharePreviewTopBtnHtml,
        soft_delete_btn_class: (props.isEdit && node.id) ? '' : 'hidden',
        page_datasets_json: safeJsonStringify(serializedDatasets),
        engine_version: ENGINE_CORE_VERSION
    }, i18n);

    return (
        <AdminLayout
            title={props.isEdit ? `${i18n.pages.edit_title}: ${node.title || ''}` : `${i18n.pages.new_title}`}
            {...props}
            hideMobileTopbar={true}
            clientI18nSections={['pages', 'editor', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
