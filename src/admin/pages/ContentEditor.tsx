import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, Article, ArticleVersion } from '../../engine';
import { renderTemplate, fetchAsset, getAdminI18nSlice, getUserTimezone, DEFAULT_DEV_HOST, getSiteSupportedLocales, getLocaleDisplayLabel, normalizeLocaleCode, t, parseJson, isFeatureEnabled, getCommercialSnippet, escapeHtmlAttr, escapeJsAttr, ENGINE_CORE_VERSION, normalizeContentVisibility } from '../../engine';
import { safeJsonStringify } from '../../engine/render/markdown-parser';
import { renderPastVersionsHtml, renderNewSchemaModalHtml, renderTranslationGroupOptionsHtml, resolveTranslationGroupDisplayValue, renderEditorAccessControlHtml, renderContentTransferModalHtml, renderSchemaFieldsHtml, formatDatetimeLocalInput } from '../routes/common';

export interface WikiRelationNode {
    id: string;
    title: string;
    slug: string;
    type: string;
    maturity?: string;
}

export const ContentEditorPage = async (props: {
    type: string;
    node?: Partial<Article> | any;
    article?: Partial<Article>;
    latestVersion?: Partial<ArticleVersion>;
    versions?: ArticleVersion[];
    siteNodes?: WikiRelationNode[];
    templatePages?: Array<{ id: string; title: string; slug: string }>;
    schemaNodes?: Array<{ id: string; title: string; slug: string; summary?: string; metadata?: any }>;
    translationGroups?: Array<{ id: string; name: string; locales?: string[]; isCustomName?: boolean }>;
    peerTranslations?: Array<{ id: string; title: string; slug: string; locale: string }>;
    existingFolders?: string[];
    backlinks?: WikiRelationNode[];
    isEdit?: boolean;
    mdComponents?: Record<string, string>;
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

    const [
        contentEditorTemplate,
        editorImageModalTemplate,
        editorMdCompModalTemplate,
        versionItemTemplate,
        schemaBuiltinTemplate,
        siteNodeItemTemplate,
        schemaCustomGroupTemplate
    ] = await Promise.all([
        fetchAsset('/admin/pages/content-editor.html'),
        fetchAsset('/admin/modals/editor-image-modal.html'),
        fetchAsset('/admin/modals/editor-md-comp-modal.html'),
        fetchAsset('/admin/snippets/editor-version-item.html'),
        fetchAsset('/admin/snippets/editor-schema-builtin.html'),
        fetchAsset('/admin/snippets/editor-site-node-item.html'),
        fetchAsset('/admin/snippets/editor-schema-custom-group.html')
    ]);
    const node = props.node || {};
    const latestVersion = props.latestVersion || {};
    const siteNodes = props.siteNodes || [];
    const templatePages = props.templatePages || [];
    const backlinks = props.backlinks || [];
    const currentVersionId = node.current_version_id || latestVersion.id;
    const currentVersionNumber = latestVersion.version_number;
    const initialType = node.type || props.type || 'article';

    const pastVersions = (props.versions || []).filter(v => 
        v.id !== currentVersionId && 
        v.id !== latestVersion.id && 
        (currentVersionNumber === undefined || v.version_number !== currentVersionNumber)
    );

    const metaObj = parseJson<Record<string, any>>(node.metadata, {});

    const existingTags: string[] = Array.isArray(metaObj.tags) 
        ? metaObj.tags 
        : (Array.isArray(metaObj.keywords) ? metaObj.keywords : (metaObj.tags || metaObj.keywords || '').split(',').map((s: string) => s.trim()).filter(Boolean));

    const keywords = Array.isArray(metaObj.keywords) ? metaObj.keywords.join(', ') : (metaObj.keywords || '');
    const metaSchemaType = metaObj.schema_type || 'default';
    const currentLocale = normalizeLocaleCode(node.locale || activeSite?.default_locale || 'zh-CN') || (activeSite?.default_locale || 'zh-CN');
    const siteSupportedLocales = getSiteSupportedLocales(activeSite);
    const currentProgress = (node.progress && node.progress !== 'none') ? node.progress : (node.maturity && node.maturity !== 'none' ? node.maturity : '');
    const currentMaturity = currentProgress;
    const nodeVisibility = normalizeContentVisibility(node.visibility, metaObj.access_permission);
    const isPublicVis = nodeVisibility !== 'private';
    const sourceUrl = metaObj.source_url || '';
    const selectedTemplateId = metaObj.template_id || '';
    const selectedTemplateSlug = metaObj.template_slug || '';
    const currentTemplateObj = templatePages.find(t => t.id === selectedTemplateId || t.slug === selectedTemplateSlug);
    const ogImage = metaObj.og_image || node.cover_image_url || '';
    const currentTemplateLabel = currentTemplateObj ? currentTemplateObj.title : i18n.editor.default_site_template;

    const translationGroups = props.translationGroups || [];
    const peerTranslations = props.peerTranslations || [];
    const translationGroupId = String(node.translation_group_id || metaObj.translation_group_id || '').trim();
    const currentTransGroup = translationGroups.find(g => g.id === translationGroupId);
    const transGroupDisplayValue = resolveTranslationGroupDisplayValue(translationGroupId, peerTranslations.length, currentTransGroup?.isCustomName);

    const vcsVersionsMap: Record<string, string> = {};
    pastVersions.forEach(v => {
        vcsVersionsMap[v.id] = v.content_raw || '';
    });

    const articleLocaleOptionsHtml = siteSupportedLocales.map(code => {
        const label = getLocaleDisplayLabel(code, locale);
        const safeLabel = escapeHtmlAttr(label);
        return `<div data-value="${escapeHtmlAttr(code)}" data-label="${safeLabel}" onclick="selectLocaleOption('${escapeJsAttr(code)}', '${escapeJsAttr(label)}')" class="w-opt-sm">${safeLabel}</div>`;
    }).join('');
    const microLocaleOptionsHtml = siteSupportedLocales.map(code => {
        const label = getLocaleDisplayLabel(code, locale);
        return `<option value="${escapeHtmlAttr(code)}" ${code === currentLocale ? 'selected' : ''}>${escapeHtmlAttr(label)}</option>`;
    }).join('');

    const schemaNodes = props.schemaNodes || [];
    const schemaLabelMap: Record<string, string> = {
        'default': i18n.editor.schema_standard
    };
    schemaNodes.forEach(s => {
        schemaLabelMap[s.slug] = `${s.title} (${s.slug})`;
    });

    const templateOptionsHtml = `<div data-value="" data-label="${escapeHtmlAttr(i18n.editor.default_site_template)}" onclick="selectTemplateOption('', '', '${escapeJsAttr(i18n.editor.default_site_template)}')" class="w-opt-sm font-bold text-amber-700 dark:text-amber-400">${escapeHtmlAttr(i18n.editor.default_site_template)}</div>`
        + templatePages.map(tpl => `<div data-value="${escapeHtmlAttr(tpl.id)}" data-label="${escapeHtmlAttr(tpl.title)}" onclick="selectTemplateOption('${escapeJsAttr(tpl.id)}', '${escapeJsAttr(tpl.slug)}', '${escapeJsAttr(tpl.title)}')" class="w-opt-sm flex items-center justify-between"><span class="truncate">${escapeHtmlAttr(tpl.title)}</span><span class="text-[10px] font-mono text-stone-400">(${escapeHtmlAttr(tpl.slug)})</span></div>`).join('');

    const tagChipsHtml = existingTags.map(tag =>
        `<span class="inline-flex items-center space-x-1 w-badge-accent px-2 py-0.5 rounded-md text-xs font-bold"><span>#${escapeHtmlAttr(tag)}</span><button type="button" onclick="removeTagChip('${escapeJsAttr(tag)}')" class="hover:text-red-600 ml-1">×</button></span>`
    ).join('');

    const schemaDropdownOptionsHtml = `<div data-value="default" data-label="${escapeHtmlAttr(schemaLabelMap['default'])}" onclick="selectSchemaOption('default', '${escapeJsAttr(schemaLabelMap['default'])}')" class="w-opt-sm">${escapeHtmlAttr(schemaLabelMap['default'])}</div>`
        + schemaNodes.map(s =>
            `<div id="schema-item-${escapeHtmlAttr(s.id)}" data-value="${escapeHtmlAttr(s.slug)}" data-label="${escapeHtmlAttr(s.title)}" onclick="selectSchemaOption('${escapeJsAttr(s.slug)}', '${escapeJsAttr(s.title)} (${escapeJsAttr(s.slug)})')" class="w-opt-sm flex items-center justify-between gap-2"><span class="truncate font-medium">${escapeHtmlAttr(s.title)}</span><span class="text-[10px] text-[var(--admin-accent-text)] font-mono shrink-0">${escapeHtmlAttr(s.slug)}</span></div>`
        ).join('');

    const builtinSchemaHtml = renderTemplate(schemaBuiltinTemplate, {
        class_default: metaSchemaType === 'default' || !schemaLabelMap[metaSchemaType] ? '' : 'hidden',
        desc_default: i18n.editor.schema_standard_desc
    });

    const customSchemasHtml = schemaNodes.map(s => {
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
            id: escapeHtmlAttr(s.id),
            title: escapeHtmlAttr(s.title),
            slug: escapeHtmlAttr(s.slug),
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

    const backlinksListHtml = backlinks.length === 0
        ? `<span class="text-stone-400 text-[11px]">${i18n.editor.no_backlinks}</span>`
        : backlinks.map(b => `<a href="/admin/articles/edit/${encodeURIComponent(b.id)}" class="block text-stone-700 dark:text-stone-300 hover:text-amber-600 hover:bg-stone-100 dark:hover:bg-stone-800 p-1.5 rounded-lg truncate" title="/${escapeHtmlAttr(b.slug)}">← ${escapeHtmlAttr(b.title)}</a>`).join('');

    const validSiteNodes = siteNodes.filter(sn => (sn.slug || '').trim() || (sn.title || '').trim());
    const siteNodesHtml = validSiteNodes.length === 0
        ? `<div class="text-stone-400 text-[11px] p-2 text-center">${i18n.editor.no_other_nodes}</div>`
        : validSiteNodes.map(sn => renderTemplate(siteNodeItemTemplate, {
            slug: escapeHtmlAttr(sn.slug || sn.title),
            title: escapeHtmlAttr((sn.title || '').trim() || sn.slug),
            quick_insert: i18n.editor.quick_insert_wiki
        })).join('');

    const pastVersionsHtml = renderPastVersionsHtml(pastVersions, versionItemTemplate, locale, timezone, i18n.editor, i18n.common.delete);

    const isMicro = initialType === 'micro';
    const backHref = isMicro ? '/admin/micros' : '/admin/articles';
    const rawNodeFolder = metaObj.folder !== undefined ? String(metaObj.folder).trim() : '';
    const nodeFolder = (rawNodeFolder && rawNodeFolder !== '/') ? rawNodeFolder : '';
    const folderSet = new Set<string>(props.existingFolders || []);
    if (nodeFolder) folderSet.add(nodeFolder);
    const folderOptionsHtml = Array.from(folderSet)
        .filter(f => f && f !== '/')
        .sort((a, b) => a.localeCompare(b))
        .map(f => {
            const isActive = nodeFolder === f;
            const safeVal = escapeHtmlAttr(f);
            return `<div data-value="${safeVal}" data-search="${escapeHtmlAttr(f.toLowerCase())}" onclick="window.selectArticleFolder && window.selectArticleFolder(this.getAttribute('data-value') || '')" class="px-3 py-1.5 hover:bg-[var(--admin-surface-hover)] cursor-pointer text-xs flex items-center justify-between gap-2 ${isActive ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-semibold' : 'text-[var(--admin-text)] font-medium'}"><span class="truncate">${safeVal}</span><span data-folder-check class="material-symbols-outlined text-[14px] shrink-0 ${isActive ? '' : 'hidden'}">check</span></div>`;
        })
        .join('');
    const clearFolderBtnClass = nodeFolder ? '' : 'hidden';

    const sidebarMicroTemplate = await fetchAsset('/admin/snippets/editor-sidebar-micro.html');
    const sidebarArticleTemplate = await fetchAsset('/admin/snippets/editor-sidebar-article.html');

    const cleanArticleSummary = String(node.summary || '').trim();
    const metaRobots = String(metaObj.robots || metaObj.meta_robots || 'index, follow').trim() || 'index, follow';
    const publishedAtInput = formatDatetimeLocalInput((node as any).published_at, timezone);
    const scheduledAtInput = formatDatetimeLocalInput(metaObj.scheduled_at || publishedAtInput, timezone);
    const metaAliasesText = Array.isArray(metaObj.aliases) ? metaObj.aliases.join('\n') : '';

    const canUseCommercialApi = props.canUseFeature ? props.canUseFeature('cms:api_token_bridge') : false;
    const visTemplateData = { vis_api_only_selected: nodeVisibility === 'api_only' ? 'selected' : '' };
    const slotMicroApiOnly = canUseCommercialApi
        ? (() => { const tpl = getCommercialSnippet('editor-micro-api-only.html', props.commercialVfs); return tpl ? renderTemplate(tpl, visTemplateData, i18n) : ''; })()
        : '';
    const accessControlHtml = isMicro
        ? ''
        : await renderEditorAccessControlHtml({
            status: node.status || 'published',
            visibility: nodeVisibility,
            accessPermission: metaObj.access_permission,
            accessPassword: String(metaObj.access_password || ''),
            scheduledAt: scheduledAtInput,
            timezone,
            canUseApiOnly: canUseCommercialApi,
            commercialVfs: props.commercialVfs,
            locale
        });

    const inspectorSidebarHtml = isMicro
        ? renderTemplate(sidebarMicroTemplate, {
            node_id: node.id || '',
            convert_article_class: props.isEdit && node.id ? '' : 'hidden',
            node_status: node.status || 'published',
            status_published_selected: (node.status || 'published') === 'published' ? 'selected' : '',
            status_draft_selected: node.status === 'draft' ? 'selected' : '',
            status_scheduled_selected: node.status === 'scheduled' ? 'selected' : '',
            scheduled_box_class: node.status === 'scheduled' ? '' : 'hidden',
            scheduled_at: escapeHtmlAttr(scheduledAtInput),
            node_visibility: escapeHtmlAttr(nodeVisibility),
            vis_public_selected: nodeVisibility === 'public' ? 'selected' : '',
            slot_micro_api_only_option: slotMicroApiOnly,
            vis_private_selected: nodeVisibility === 'private' ? 'selected' : '',
            current_locale: escapeHtmlAttr(currentLocale),
            locale_options_html: microLocaleOptionsHtml,
            published_at_input: escapeHtmlAttr(publishedAtInput),
            node_folder: escapeHtmlAttr(nodeFolder),
            folder_options_html: folderOptionsHtml,
            clear_folder_btn_class: clearFolderBtnClass,
            existing_tags_string: escapeHtmlAttr(existingTags.join(',')),
            current_progress: escapeHtmlAttr(String(currentProgress ?? '')),
            current_maturity: escapeHtmlAttr(String(currentMaturity ?? '')),
            field_progress: i18n.articles?.field_progress || i18n.field_progress || '',
            progress_badge: i18n.articles?.progress_badge || i18n.progress_badge || '',
            progress_placeholder: i18n.articles?.progress_placeholder || i18n.progress_placeholder || '',
            versions_count: i18n.t('editor.versions_count', { count: pastVersions.length }),
            past_versions_html: pastVersionsHtml,
            soft_delete_btn_class: (props.isEdit && node.id) ? '' : 'hidden',
            btn_trash_item: i18n.common?.btn_move_to_trash || i18n.editor.btn_trash_article
        }, i18n)
        : renderTemplate(sidebarArticleTemplate, {
            access_control_html: accessControlHtml,
            source_url: escapeHtmlAttr(sourceUrl),
            current_template_label: escapeHtmlAttr(currentTemplateLabel),
            template_options_html: templateOptionsHtml,
            current_locale_label: escapeHtmlAttr(getLocaleDisplayLabel(currentLocale, locale)),
            article_locale_options_html: articleLocaleOptionsHtml,
            node_slug: escapeHtmlAttr(node.slug || ''),
            node_folder: escapeHtmlAttr(nodeFolder),
            folder_options_html: folderOptionsHtml,
            clear_folder_btn_class: clearFolderBtnClass,
            published_at_input: escapeHtmlAttr(publishedAtInput),
            meta_aliases_text: escapeHtmlAttr(metaAliasesText),
            domain: escapeHtmlAttr(domain),
            node_slug_preview: escapeHtmlAttr(node.slug || 'slug'),
            tag_chips_html: tagChipsHtml,
            node_summary: escapeHtmlAttr(cleanArticleSummary),
            keywords: escapeHtmlAttr(keywords),
            og_image: escapeHtmlAttr(ogImage),
            og_image_preview_src: escapeHtmlAttr(ogImage || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
            meta_robots: escapeHtmlAttr(metaRobots),
            og_image_preview_class: ogImage ? '' : 'hidden',
            og_use_first_image_checked: (metaObj.og_use_first_image === true || metaObj.og_use_first_image === '1') ? 'checked' : '',
            current_schema_label: escapeHtmlAttr(schemaLabelMap[metaSchemaType] || metaSchemaType),
            schema_dropdown_options_html: schemaDropdownOptionsHtml,
            schema_fields_html: schemaFieldsHtml,
            current_trans_group_name: escapeHtmlAttr(currentTransGroup ? currentTransGroup.name : i18n.editor.trans_group_not_joined),
            trans_group_display_value: escapeHtmlAttr(transGroupDisplayValue),
            leave_trans_group_class: transGroupDisplayValue ? '' : 'hidden',
            trans_groups_options_html: transGroupsOptionsHtml,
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
            current_locale: escapeHtmlAttr(currentLocale),
            current_progress: escapeHtmlAttr(currentProgress),
            current_maturity: escapeHtmlAttr(currentMaturity)
        }, i18n);

    const modalNewSchemaHtml = isMicro
        ? ''
        : await renderNewSchemaModalHtml(locale, props.canUseFeature, i18n.common?.cancel || '', props.commercialVfs);

    const contentTransferModalHtml = await renderContentTransferModalHtml({
        module: isMicro ? 'micro' : 'article',
        context: 'editor',
        locale
    });

    const editorImageModalHtml = renderTemplate(editorImageModalTemplate, {}, i18n);
    const editorMdCompModalHtml = renderTemplate(editorMdCompModalTemplate, {}, i18n);
    const hasThemeMdComponents = Object.keys(props.mdComponents || {}).length > 0;

    const articleContractDataObj: Record<string, any> = isMicro
        ? {}
        : {
            availableTemplates: templatePages,
            supportedLocales: siteSupportedLocales,
            existingRoutes: (props.siteNodes || []).filter(n => n.type === 'article').slice(0, 60).map(n => ({
                slug: n.slug,
                path: `/${String(n.slug || '').replace(/^\/+/, '')}`,
                title: n.title,
                locale: currentLocale,
                type: 'article',
                ...((n as any).translation_group_id ? { translation_group: (n as any).translation_group_id } : {})
            })),
            siteTaxonomy: {
                folders: props.existingFolders || [],
                tags: existingTags,
                categories: []
            },
            mdComponents: Object.keys(props.mdComponents || {}),
            recentMedia: []
        };

    const contentTransferDataObj = isMicro
        ? {
            supportedLocales: siteSupportedLocales,
            folders: props.existingFolders || [],
            tags: existingTags,
            mdComponents: Object.keys(props.mdComponents || {}),
            existingRoutes: (props.siteNodes || []).filter(n => n.type === 'article' || n.type === 'page').slice(0, 60).map(n => ({
                slug: n.slug,
                path: `/${String(n.slug || '').replace(/^\/+/, '')}`,
                title: n.title,
                type: n.type
            }))
        }
        : articleContractDataObj;

    const previewLabel = i18n.articles?.preview || i18n.common?.preview || '';
    const previewTopBtnHtml = isMicro
        ? ''
        : `<button type="button" id="article-preview-top-btn" onclick="window.previewArticleInMemory && window.previewArticleInMemory()" class="h-8 bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] font-semibold text-[13px] px-2.5 md:px-3 rounded-lg border border-[var(--admin-border)] transition-colors duration-75 flex items-center space-x-1.5 cursor-pointer" title="${previewLabel}"><span class="material-symbols-outlined text-[16px]">visibility</span><span class="hidden sm:inline">${previewLabel}</span></button>`;

    const pageHtml = renderTemplate(contentEditorTemplate, {
        back_href: backHref,
        nav_module_label: initialType === 'micro' ? (i18n.nav?.micros || i18n.nav?.micro || '') : (i18n.nav?.articles || ''),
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
        node_id: escapeHtmlAttr(node.id || ''),
        expected_version_id: escapeHtmlAttr(node.current_version_id || latestVersion.id || ''),
        site_id: escapeHtmlAttr(props.currentSiteId),
        is_edit: props.isEdit ? 'true' : 'false',
        initial_type: escapeHtmlAttr(initialType),
        current_locale: escapeHtmlAttr(currentLocale),
        current_progress: escapeHtmlAttr(String(currentProgress ?? '')),
        current_maturity: escapeHtmlAttr(String(currentMaturity ?? '')),
        selected_template_id: escapeHtmlAttr(selectedTemplateId),
        selected_template_slug: escapeHtmlAttr(selectedTemplateSlug),
        meta_schema_type: escapeHtmlAttr(metaSchemaType),
        node_status: escapeHtmlAttr(node.status || 'published'),
        status_published_selected: (node.status || 'published') === 'published' ? 'selected' : '',
        status_draft_selected: node.status === 'draft' ? 'selected' : '',
        node_visibility: escapeHtmlAttr(nodeVisibility),
        meta_robots: escapeHtmlAttr(metaRobots),
        existing_tags_string: escapeHtmlAttr(existingTags.join(',')),
        translation_group_id: escapeHtmlAttr(node.translation_group_id || ''),
        node_title: escapeHtmlAttr(node.title || ''),
        latest_content_raw: escapeHtmlAttr(latestVersion.content_raw || ''),
        preview: i18n.articles?.preview || i18n.common?.preview || '',
        preview_label: i18n.t('editor.preview_label', { version: 1 }),
        vcs_versions_json: safeJsonStringify(vcsVersionsMap),
        article_tags_json: safeJsonStringify(existingTags)
    }, i18n).replace('WALNUT_MD_COMPONENTS_JSON_PLACEHOLDER', () => safeJsonStringify(props.mdComponents || {}));

    return (
        <AdminLayout
            title={props.isEdit ? `${isMicro ? (i18n.editor.title_edit_micro || '') : i18n.editor.title_edit}: ${node.title || ''}` : `${isMicro ? (i18n.editor.title_new_micro || '') : i18n.editor.title_new}`}
            {...props}
            hideMobileTopbar={true}
            clientI18nSections={['editor', 'articles', 'micro', 'schemas', 'media', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
