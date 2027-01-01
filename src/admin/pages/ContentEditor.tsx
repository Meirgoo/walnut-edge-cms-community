import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, Article, EntityVersion } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, getUserTimezone, getSiteSupportedLocales, getLocaleDisplayLabel, normalizeLocaleCode, buildLocalizedRoutePath, t } from '../../engine/core/i18n';
import { DEFAULT_DEV_HOST } from '../../engine/core/url';
import { parseJson, escapeHtmlAttr, escapeJsAttr, safeJsonStringify } from '../../engine/core/utils';
import { isFeatureEnabled, ENGINE_CORE_VERSION } from '../../engine/kernel';
import { getCommercialSnippet } from '../../engine/core/crypto/vault';
import { normalizeContentVisibility } from '../../engine/core/dal/content-common';
import { localizeThemeMdComponentsForAdmin, buildLocalizedMdComponentContractItems } from '../../engine/core/dal/themes.dal';
import { renderPastVersionsHtml, buildVcsVersionsPayload, renderSharePreviewBtnHtml, renderNewSchemaModalHtml, renderTranslationGroupOptionsHtml, resolveTranslationGroupDisplayValue, renderEditorAccessControlHtml, renderContentTransferModalHtml, renderSchemaFieldsHtml, formatDatetimeLocalInput, resolveNextMissingLocale, renderAddLocalePillHtml } from '../routes/common-ui';

export interface WikiRelationNode {
    id: string;
    title: string;
    slug: string;
    type: string;
    locale?: string;
    translation_group_id?: string | null;
    progress?: string;
}

export const ContentEditorPage = async (props: {
    type: string;
    node?: Partial<Article> | any;
    article?: Partial<Article>;
    latestVersion?: Partial<EntityVersion>;
    versions?: EntityVersion[];
    siteNodes?: WikiRelationNode[];
    existingRoutes?: Array<{ slug: string; path: string; title: string; locale: string; type?: string; translation_group?: string }>;
    templatePages?: Array<{ id: string; title: string; slug: string }>;
    schemas?: Array<{ id: string; title: string; slug: string; summary?: string; metadata?: any }>;
    translationGroups?: Array<{ id: string; name: string; locales?: string[]; isCustomName?: boolean }>;
    peerTranslations?: Array<{ id: string; title: string; slug: string; locale: string }>;
    existingCategories?: string[];
    existingProgress?: string[];
    backlinks?: WikiRelationNode[];
    isEdit?: boolean;
    mdComponents?: Record<string, string>;
    themeLocales?: Record<string, any>;
    sites: Site[];
    currentSiteId: string;
    currentDomain?: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    commercialVfs?: any;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const domain = props.currentDomain || DEFAULT_DEV_HOST;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const nodeType = props.node?.type === 'micro' ? 'micro' : 'articles';
    const i18n = getAdminI18nSlice(locale, ['editor', 'common', 'nav', nodeType]);

    const node = props.node || {};
    const initialType = node.type || props.type || 'article';
    const isMicro = initialType === 'micro';
    const [
        contentEditorTemplate,
        editorImageModalTemplate,
        editorMdCompModalTemplate,
        versionItemTemplate,
        schemaBuiltinTemplate,
        siteNodeItemTemplate,
        schemaCustomGroupTemplate,
        sidebarTemplate
    ] = await Promise.all([
        fetchAsset('/admin/pages/content-editor.html'),
        fetchAsset('/admin/modals/editor-image-modal.html'),
        fetchAsset('/admin/modals/editor-md-comp-modal.html'),
        fetchAsset('/admin/snippets/editor-version-item.html'),
        isMicro ? Promise.resolve('') : fetchAsset('/admin/snippets/editor-schema-builtin.html'),
        isMicro ? Promise.resolve('') : fetchAsset('/admin/snippets/editor-site-node-item.html'),
        isMicro ? Promise.resolve('') : fetchAsset('/admin/snippets/editor-schema-custom-group.html'),
        fetchAsset(isMicro ? '/admin/snippets/editor-sidebar-micro.html' : '/admin/snippets/editor-sidebar-article.html')
    ]);
    const latestVersion = props.latestVersion || {};
    const siteNodes = props.siteNodes || [];
    const templatePages = props.templatePages || [];
    const backlinks = props.backlinks || [];
    const currentVersionId = node.current_version_id || latestVersion.id;
    const currentVersionNumber = latestVersion.version_number;

    const pastVersions = (props.versions || []).filter(v => 
        v.id !== currentVersionId && 
        v.id !== latestVersion.id && 
        (currentVersionNumber === undefined || v.version_number !== currentVersionNumber)
    );

    const metaObj = parseJson<Record<string, any>>(node.metadata, {});

    const existingTags: string[] = Array.isArray(metaObj.tags)
        ? metaObj.tags.map((s: any) => String(s || '').trim()).filter(Boolean)
        : (typeof metaObj.tags === 'string' ? metaObj.tags.split(/[,，]+/).map((s: string) => s.trim()).filter(Boolean) : []);

    const keywords = Array.isArray(metaObj.keywords) ? metaObj.keywords.join(', ') : (metaObj.keywords || '');
    const metaSchemaType = metaObj.schema_type || 'default';
    const currentLocale = normalizeLocaleCode(node.locale || activeSite?.default_locale || 'zh-CN') || (activeSite?.default_locale || 'zh-CN');
    const siteSupportedLocales = getSiteSupportedLocales(activeSite);
    const currentProgress = (node.progress && node.progress !== 'none') ? node.progress : '';
    const nodeVisibility = normalizeContentVisibility(node.visibility);
    const isPublicVis = nodeVisibility !== 'private';
    const sourceUrl = metaObj.source_url || '';
    const selectedTemplatePageId = metaObj.template_page_id || '';
    const currentTemplateObj = templatePages.find(t => t.id === selectedTemplatePageId || t.slug === selectedTemplatePageId);
    const coverImageUrl = String(node.cover_image_url || '').trim();
    const ogImage = metaObj.og_image || '';
    const currentTemplateLabel = currentTemplateObj ? currentTemplateObj.title : i18n.editor.default_site_template;

    const translationGroups = props.translationGroups || [];
    const peerTranslations = props.peerTranslations || [];
    const translationGroupId = String(node.translation_group_id || '').trim();
    const currentTransGroup = translationGroups.find(g => g.id === translationGroupId);
    const transGroupDisplayValue = resolveTranslationGroupDisplayValue(translationGroupId, peerTranslations.length, currentTransGroup?.isCustomName);

    const { vcsVersionsMap, vcsVersionsMetaMap } = buildVcsVersionsPayload(pastVersions, locale, timezone, '');

    const articleLocaleOptionsHtml = siteSupportedLocales.map(code => {
        const label = getLocaleDisplayLabel(code, locale);
        const safeLabel = escapeHtmlAttr(label);
        return `<div data-value="${escapeHtmlAttr(code)}" data-label="${safeLabel}" onclick="selectLocaleOption('${escapeJsAttr(code)}', '${escapeJsAttr(label)}')" class="w-opt-sm">${safeLabel}</div>`;
    }).join('');
    const microLocaleOptionsHtml = siteSupportedLocales.map(code => {
        const label = getLocaleDisplayLabel(code, locale);
        return `<option value="${escapeHtmlAttr(code)}" ${code === currentLocale ? 'selected' : ''}>${escapeHtmlAttr(label)}</option>`;
    }).join('');

    const schemasList = props.schemas || [];
    const schemaLabelMap: Record<string, string> = {
        'default': i18n.editor.schema_standard
    };
    schemasList.forEach(s => {
        schemaLabelMap[s.slug] = `${s.title} (${s.slug})`;
    });

    const templateOptionsHtml = `<div data-value="" data-label="${escapeHtmlAttr(i18n.editor.default_site_template)}" onclick="selectTemplateOption('', '${escapeJsAttr(i18n.editor.default_site_template)}')" class="w-opt-sm font-bold text-amber-700 dark:text-amber-400">${escapeHtmlAttr(i18n.editor.default_site_template)}</div>`
        + templatePages.map(tpl => `<div data-value="${escapeHtmlAttr(tpl.id)}" data-label="${escapeHtmlAttr(tpl.title)}" onclick="selectTemplateOption('${escapeJsAttr(tpl.id)}', '${escapeJsAttr(tpl.title)}')" class="w-opt-sm flex items-center justify-between"><span class="truncate">${escapeHtmlAttr(tpl.title)}</span><span class="text-[10px] font-mono text-stone-400">(${escapeHtmlAttr(tpl.slug)})</span></div>`).join('');

    const tagChipsHtml = existingTags.map(tag =>
        `<span class="inline-flex items-center space-x-1 w-badge-accent px-2 py-0.5 rounded-md text-xs font-bold"><span>#${escapeHtmlAttr(tag)}</span><button type="button" onclick="removeTagChip('${escapeJsAttr(tag)}')" class="hover:text-red-600 ml-1">×</button></span>`
    ).join('');

    const schemaDropdownOptionsHtml = `<div data-value="default" data-label="${escapeHtmlAttr(schemaLabelMap['default'])}" onclick="selectSchemaOption('default', '${escapeJsAttr(schemaLabelMap['default'])}')" class="w-opt-sm">${escapeHtmlAttr(schemaLabelMap['default'])}</div>`
        + schemasList.map(s =>
            `<div id="schema-item-${escapeHtmlAttr(s.id)}" data-value="${escapeHtmlAttr(s.slug)}" data-label="${escapeHtmlAttr(s.title)}" onclick="selectSchemaOption('${escapeJsAttr(s.slug)}', '${escapeJsAttr(s.title)} (${escapeJsAttr(s.slug)})')" class="w-opt-sm flex items-center justify-between gap-2"><span class="truncate font-medium">${escapeHtmlAttr(s.title)}</span><span class="text-[10px] text-[var(--admin-accent-text)] font-mono shrink-0">${escapeHtmlAttr(s.slug)}</span></div>`
        ).join('');

    const builtinSchemaHtml = renderTemplate(schemaBuiltinTemplate, {
        class_default: metaSchemaType === 'default' || !schemaLabelMap[metaSchemaType] ? '' : 'hidden',
        desc_default: i18n.editor.schema_standard_desc
    });

    const customSchemasHtml = schemasList.map(s => {
        const sMeta = parseJson<Record<string, any>>(s.metadata, {});
        const fields = Array.isArray(sMeta.fields) ? sMeta.fields : [];
        const isSelected = metaSchemaType === s.slug;
        const safeSlug = s.slug.replace(/[^a-zA-Z0-9_-]/g, '_');
        const fieldsHtml = renderSchemaFieldsHtml(fields, metaObj, {
            namePrefix: 'meta_',
            idPrefix: `art_meta_${safeSlug}_`,
            variant: 'compact',
            emptyHtml: `<div class="text-[11px] text-stone-400 italic">${i18n.editor.no_schema_fields}</div>`
        });

        const isCustomSchema = Boolean(sMeta?.is_custom || sMeta?.source === 'custom');
        return renderTemplate(schemaCustomGroupTemplate, {
            safe_slug: safeSlug,
            id: s.id,
            title: s.title,
            slug: s.slug,
            selected_class: isSelected ? '' : 'hidden',
            delete_btn_class: isCustomSchema ? 'inline-flex' : 'hidden',
            btn_delete_schema: i18n.editor.btn_delete_schema,
            fields_html: fieldsHtml
        });
    }).join('');

    const schemaFieldsHtml = builtinSchemaHtml + customSchemasHtml;

    const transGroupsOptionsHtml = renderTranslationGroupOptionsHtml(translationGroups, {
        emptyLabel: i18n.editor.trans_group_not_joined,
        deleteTitle: i18n.editor.delete_trans_group,
        emptyHintId: 'trans-group-empty-hint',
        itemIdPrefix: 'trans-group-item-',
        onSelectFn: 'selectTransGroup',
        onDeleteFn: 'deleteTransGroup'
    });

    const peerTranslationsHtml = peerTranslations.length > 0 ? `<div class="space-y-1 pt-1"><div class="text-[10px] text-[var(--admin-text-muted)] font-bold uppercase tracking-wider">${i18n.editor.related_languages}</div><div class="space-y-1">${peerTranslations.map(p => `<a href="/admin/articles/edit/${encodeURIComponent(p.id)}" class="flex items-center justify-between p-1.5 rounded-lg bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] border border-[var(--admin-border)] text-[11px] text-[var(--admin-text)] transition"><span class="truncate">${escapeHtmlAttr(p.title)}</span><span class="font-mono text-[10px] bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] px-1 rounded ml-1 shrink-0">${escapeHtmlAttr(p.locale)}</span></a>`).join('')}</div></div>` : '';
    const nextMissingArticleLocale = (!isMicro && props.isEdit && node.id)
        ? resolveNextMissingLocale(siteSupportedLocales, [currentLocale, ...peerTranslations.map(p => p.locale)])
        : '';
    const addArticleTranslationPillHtml = (!isMicro && props.isEdit && node.id)
        ? renderAddLocalePillHtml({
            id: 'btn-add-article-translation',
            href: `/admin/articles/new/article?source_id=${encodeURIComponent(node.id)}${translationGroupId ? `&translation_group_id=${encodeURIComponent(translationGroupId)}` : ''}${nextMissingArticleLocale ? `&locale=${encodeURIComponent(nextMissingArticleLocale)}` : ''}`,
            label: i18n.editor.btn_add_translation,
            targetLocale: nextMissingArticleLocale || undefined
        })
        : '';

    const backlinksListHtml = backlinks.length === 0
        ? `<span class="text-stone-400 text-[11px]">${i18n.editor.no_backlinks}</span>`
        : backlinks.map(b => `<a href="/admin/articles/edit/${encodeURIComponent(b.id)}" class="block text-stone-700 dark:text-stone-300 hover:text-amber-600 hover:bg-stone-100 dark:hover:bg-stone-800 p-1.5 rounded-lg truncate" title="/${escapeHtmlAttr(b.slug)}">← ${escapeHtmlAttr(b.title)}</a>`).join('');

    const validSiteNodes = siteNodes.filter(sn => (sn.slug || '').trim() || (sn.title || '').trim());
    const siteNodesHtml = validSiteNodes.length === 0
        ? `<div class="text-stone-400 text-[11px] p-2 text-center">${i18n.editor.no_other_nodes}</div>`
        : validSiteNodes.map(sn => renderTemplate(siteNodeItemTemplate, {
            slug: sn.slug || sn.title,
            title: (sn.title || '').trim() || sn.slug,
            quick_insert: i18n.editor.quick_insert_wiki
        })).join('');

    const pastVersionsHtml = renderPastVersionsHtml(pastVersions, versionItemTemplate, locale, timezone, i18n.editor, i18n.common.delete);

    const backHref = isMicro ? '/admin/micros' : '/admin/articles';
    const rawNodeCat = metaObj.category !== undefined ? String(metaObj.category).trim() : '';
    const nodeCategory = (rawNodeCat && rawNodeCat !== '/') ? rawNodeCat : '';
    const catSet = new Set<string>(props.existingCategories || []);
    if (nodeCategory) catSet.add(nodeCategory);
    const categoryOptionsHtml = Array.from(catSet)
        .filter(c => c && c !== '/')
        .sort((a, b) => a.localeCompare(b))
        .map(c => {
            const isActive = nodeCategory === c;
            const safeVal = escapeHtmlAttr(c);
            return `<div data-value="${safeVal}" data-search="${escapeHtmlAttr(c.toLowerCase())}" onclick="window.selectArticleCategory && window.selectArticleCategory(this.getAttribute('data-value') || '')" class="px-3 py-1.5 hover:bg-[var(--admin-surface-hover)] cursor-pointer text-xs flex items-center justify-between gap-2 ${isActive ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-semibold' : 'text-[var(--admin-text)] font-medium'}"><span class="truncate">${safeVal}</span><span data-category-check class="material-symbols-outlined text-[14px] shrink-0 ${isActive ? '' : 'hidden'}">check</span></div>`;
        })
        .join('');
    const clearCategoryBtnClass = nodeCategory ? '' : 'hidden';

    const cleanArticleSummary = String(node.summary || '').trim();
    const metaRobots = String(metaObj.robots || metaObj.meta_robots || 'index, follow').trim() || 'index, follow';
    const publishedAtInput = formatDatetimeLocalInput((node as any).published_at, timezone);
    const scheduledAtInput = publishedAtInput;
    const sortOrderInput = (metaObj.sort_order !== undefined && metaObj.sort_order !== null && String(metaObj.sort_order).trim() !== '')
        ? String(metaObj.sort_order)
        : '';
    const metaAliasesText = Array.isArray(metaObj.aliases) ? metaObj.aliases.join('\n') : '';

    const canUseCommercialApi = props.canUseFeature ? props.canUseFeature('cms:api_token_bridge') : false;
    const visTemplateData = { vis_api_only_selected: nodeVisibility === 'api_only' ? 'selected' : '' };
    const slotMicroApiOnly = canUseCommercialApi
        ? (() => { const tpl = getCommercialSnippet('editor-micro-api-only.html', props.commercialVfs); return tpl ? renderTemplate(tpl, visTemplateData, i18n) : ''; })()
        : '';
    const [accessControlHtml, modalNewSchemaHtml, contentTransferModalHtml] = await Promise.all([
        isMicro
            ? Promise.resolve('')
            : renderEditorAccessControlHtml({
                status: node.status || 'draft',
                visibility: nodeVisibility,
                accessPassword: String(metaObj.access_password || ''),
                scheduledAt: scheduledAtInput,
                timezone,
                canUseApiOnly: canUseCommercialApi,
                commercialVfs: props.commercialVfs,
                locale
            }),
        isMicro
            ? Promise.resolve('')
            : renderNewSchemaModalHtml(locale, props.canUseFeature, i18n.common?.cancel || '', props.commercialVfs),
        renderContentTransferModalHtml({
            module: isMicro ? 'micro' : 'article',
            context: 'editor',
            locale
        })
    ]);

    const inspectorSidebarHtml = isMicro
        ? renderTemplate(sidebarTemplate, {
            id: node.id || '',
            convert_article_class: props.isEdit && node.id ? '' : 'hidden',
            node_status: node.status || 'draft',
            status_published_selected: node.status === 'published' ? 'selected' : '',
            status_draft_selected: (node.status || 'draft') === 'draft' ? 'selected' : '',
            status_scheduled_selected: node.status === 'scheduled' ? 'selected' : '',
            scheduled_box_class: node.status === 'scheduled' ? '' : 'hidden',
            scheduled_at: scheduledAtInput,
            node_visibility: nodeVisibility,
            vis_public_selected: nodeVisibility === 'public' ? 'selected' : '',
            slot_micro_api_only_option: slotMicroApiOnly,
            vis_private_selected: nodeVisibility === 'private' ? 'selected' : '',
            current_locale: currentLocale,
            locale_options_html: microLocaleOptionsHtml,
            published_at_input: publishedAtInput,
            sort_order_input: sortOrderInput,
            node_category: nodeCategory,
            category_options_html: categoryOptionsHtml,
            clear_category_btn_class: clearCategoryBtnClass,
            existing_tags_string: existingTags.join(','),
            current_progress: String(currentProgress ?? ''),
            field_progress: i18n.articles?.field_progress || i18n.field_progress || '',
            progress_badge: i18n.articles?.progress_badge || i18n.progress_badge || '',
            progress_placeholder: i18n.articles?.progress_placeholder || i18n.progress_placeholder || '',
            versions_count: i18n.t('editor.versions_count', { count: pastVersions.length }),
            past_versions_html: pastVersionsHtml,
            soft_delete_btn_class: (props.isEdit && node.id) ? '' : 'hidden',
            btn_trash_item: i18n.common?.btn_move_to_trash || i18n.editor.btn_trash_article
        }, i18n)
        : renderTemplate(sidebarTemplate, {
            access_control_html: accessControlHtml,
            source_url: sourceUrl,
            current_template_label: currentTemplateLabel,
            template_options_html: templateOptionsHtml,
            current_locale_label: getLocaleDisplayLabel(currentLocale, locale),
            article_locale_options_html: articleLocaleOptionsHtml,
            node_slug: node.slug || '',
            node_category: nodeCategory,
            category_options_html: categoryOptionsHtml,
            clear_category_btn_class: clearCategoryBtnClass,
            published_at_input: publishedAtInput,
            sort_order_input: sortOrderInput,
            meta_aliases_text: metaAliasesText,
            domain: domain,
            node_slug_preview: node.slug || 'slug',
            tag_chips_html: tagChipsHtml,
            node_summary: cleanArticleSummary,
            keywords: keywords,
            cover_image_url: coverImageUrl,
            cover_image_preview_src: coverImageUrl || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
            cover_image_preview_class: coverImageUrl ? '' : 'hidden',
            og_image: ogImage,
            og_image_preview_src: ogImage || coverImageUrl || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
            meta_robots: metaRobots,
            og_image_preview_class: (ogImage || coverImageUrl) ? '' : 'hidden',
            og_use_first_image_checked: (metaObj.og_use_first_image === true || metaObj.og_use_first_image === '1') ? 'checked' : '',
            current_schema_label: schemaLabelMap[metaSchemaType] || metaSchemaType,
            schema_dropdown_options_html: schemaDropdownOptionsHtml,
            schema_fields_html: schemaFieldsHtml,
            current_trans_group_name: currentTransGroup ? currentTransGroup.name : i18n.editor.trans_group_not_joined,
            trans_group_display_value: transGroupDisplayValue,
            leave_trans_group_class: transGroupDisplayValue ? '' : 'hidden',
            trans_groups_options_html: transGroupsOptionsHtml,
            add_translation_pill_html: addArticleTranslationPillHtml,
            peer_translations_html: peerTranslationsHtml,
            outgoing_count_tag: i18n.t('editor.outgoing_count_tag', { count: 0 }),
            backlinks_count_tag: i18n.t('editor.backlinks_count_tag', { count: backlinks.length }),
            backlinks_count: backlinks.length,
            backlinks_list_html: backlinksListHtml,
            site_nodes_html: siteNodesHtml,
            topology_link_class: isFeatureEnabled('topology') ? '' : 'hidden',
            soft_delete_btn_class: (props.isEdit && node.id) ? '' : 'hidden',
            versions_count: i18n.t('editor.versions_count', { count: pastVersions.length }),
            past_versions_html: pastVersionsHtml,
            current_locale: currentLocale,
            current_progress: currentProgress
        }, i18n);

    const editorImageModalHtml = renderTemplate(editorImageModalTemplate, {}, i18n);
    const editorMdCompModalHtml = renderTemplate(editorMdCompModalTemplate, {}, i18n);
    const hasThemeMdComponents = Object.keys(props.mdComponents || {}).length > 0;

    const siteDefaultLocale = activeSite?.default_locale || 'zh-CN';
    const fallbackArticleRoutes = (props.siteNodes || [])
        .filter(n => n.type === 'article')
        .slice(0, 40)
        .map(n => {
            const itemLocale = n.locale || siteDefaultLocale;
            const cleanSlug = String(n.slug || '').replace(/^\/+/, '');
            return {
                slug: n.slug,
                path: buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', itemLocale, siteDefaultLocale),
                title: n.title,
                locale: itemLocale,
                type: 'article',
                ...(n.translation_group_id ? { translation_group: n.translation_group_id } : {})
            };
        });
    const resolvedArticleRoutes = Array.isArray(props.existingRoutes) ? props.existingRoutes : fallbackArticleRoutes;

    const localizedMdMetaMap = Object.fromEntries(
        localizeThemeMdComponentsForAdmin(props.mdComponents, props.themeLocales, locale)
            .filter((item) => item.name || item.description)
            .map((item) => [item.key, { ...(item.name ? { name: item.name } : {}), ...(item.description ? { description: item.description } : {}) }])
    );
    const contractMdComponents = buildLocalizedMdComponentContractItems(props.mdComponents, props.themeLocales, locale);

    const articleContractDataObj: Record<string, any> = isMicro
        ? {}
        : {
            availableTemplates: templatePages,
            supportedLocales: siteSupportedLocales,
            existingRoutes: resolvedArticleRoutes,
            siteTaxonomy: {
                categories: props.existingCategories || [],
                tags: existingTags
            },
            mdComponents: contractMdComponents,
            recentMedia: []
        };

    const contentTransferDataObj = isMicro
        ? {
            supportedLocales: siteSupportedLocales,
            categories: props.existingCategories || [],
            tags: existingTags,
            existingProgress: Array.isArray(props.existingProgress) ? props.existingProgress : [],
            mdComponents: contractMdComponents,
            existingRoutes: (props.siteNodes || []).filter(n => n.type === 'article' || n.type === 'page').slice(0, 25).map(n => ({
                slug: n.slug,
                title: n.title,
                locale: n.locale || activeSite?.default_locale || 'zh-CN',
                type: n.type
            }))
        }
        : articleContractDataObj;

    const previewLabel = i18n.articles?.preview || i18n.common?.preview || '';
    const sharePreviewLabel = i18n.editor?.btn_share_preview || previewLabel;
    const sharePreviewTopBtnHtml = isMicro
        ? ''
        : renderSharePreviewBtnHtml('article', node.id, props.isEdit, sharePreviewLabel, sharePreviewLabel);
    const previewTopBtnHtml = isMicro
        ? ''
        : `<button type="button" id="article-preview-top-btn" onclick="window.previewArticleInMemory && window.previewArticleInMemory()" class="w-btn-ghost" title="${previewLabel}"><span class="material-symbols-outlined text-[15px]">visibility</span><span class="hidden sm:inline">${previewLabel}</span></button>`;

    const pageHtml = renderTemplate(contentEditorTemplate, {
        back_href: backHref,
        nav_module_label: initialType === 'micro' ? (i18n.nav?.micros || i18n.nav?.micro || '') : (i18n.nav?.articles || ''),
        share_preview_top_btn_html: sharePreviewTopBtnHtml,
        preview_top_btn_html: previewTopBtnHtml,
        inspector_sidebar_html: inspectorSidebarHtml,
        modal_new_schema: modalNewSchemaHtml,
        content_transfer_modal: contentTransferModalHtml,
        editor_image_modal: editorImageModalHtml,
        editor_md_comp_modal: editorMdCompModalHtml,
        md_comp_btn_class: hasThemeMdComponents ? '' : 'hidden',
        default_editor_view_mode: parseJson<Record<string, any>>((props.currentUser as any)?.metadata, {}).editor_split_mode === 'split' ? 'split' : 'edit',
        content_transfer_json: safeJsonStringify(contentTransferDataObj),
        article_contract_json: safeJsonStringify(articleContractDataObj),
        engine_version: ENGINE_CORE_VERSION,
        id: node.id || '',
        expected_version_id: node.current_version_id || latestVersion.id || '',
        site_id: props.currentSiteId,
        is_edit: props.isEdit ? 'true' : 'false',
        initial_type: initialType,
        current_locale: currentLocale,
        current_progress: String(currentProgress ?? ''),
        selected_template_page_id: selectedTemplatePageId,
        meta_schema_type: metaSchemaType,
        node_status: node.status || 'draft',
        status_published_selected: node.status === 'published' ? 'selected' : '',
        status_draft_selected: (node.status || 'draft') === 'draft' ? 'selected' : '',
        node_visibility: nodeVisibility,
        meta_robots: metaRobots,
        existing_tags_string: existingTags.join(','),
        translation_group_id: node.translation_group_id || '',
        node_title: node.title || '',
        latest_content_raw: latestVersion.content_raw || '',
        preview: i18n.articles?.preview || i18n.common?.preview || '',
        preview_label: i18n.t('editor.preview_label', { version: 1 }),
        vcs_versions_json: safeJsonStringify(vcsVersionsMap),
        vcs_versions_meta_json: safeJsonStringify(vcsVersionsMetaMap),
        article_tags_json: safeJsonStringify(existingTags)
    }, i18n)
        .replace('WALNUT_MD_COMPONENTS_JSON_PLACEHOLDER', () => safeJsonStringify(props.mdComponents || {}))
        .replace('WALNUT_MD_COMPONENTS_META_JSON_PLACEHOLDER', () => safeJsonStringify(localizedMdMetaMap));

    return (
        <AdminLayout
            title={props.isEdit ? `${isMicro ? (i18n.editor.title_edit_micro || '') : i18n.editor.title_edit}: ${node.title || ''}` : `${isMicro ? (i18n.editor.title_new_micro || '') : i18n.editor.title_new}`}
            {...props}
            hideMobileTopbar={true}
            clientI18nSections={isMicro
                ? ['editor', 'micro', 'themes', 'content_transfer']
                : ['editor', 'articles', 'schemas', 'media', 'themes', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
