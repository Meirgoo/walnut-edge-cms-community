import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser } from '../../engine';
import { renderTemplate, fetchAsset, getAdminI18nSlice, formatRelativeOrShortTime, getUserTimezone, normalizeLocaleCode, getSiteSupportedLocales, DEFAULT_DEV_HOST, ENGINE_CORE_VERSION, t, getCommercialSnippet, isFeatureEnabled, escapeJsAttr } from '../../engine';
import { safeJsonStringify } from '../../engine/render/markdown-parser';
import { escapeHtmlAttr, formatStatusBadgeInfo, renderEmptyTableRow, renderFolderChips, renderTrashBadgeHtml, serializePageContractContext, renderContentTransferModalHtml, renderAdminPaginationHtml } from '../routes/common';

export interface PageRow {
    id: string;
    slug: string;
    route_path?: string;
    title: string;
    page_type?: string;
    template_name?: string;
    template_title?: string;
    locale: string;
    status: string;
    folder?: string;
    translation_group_id?: string;
    updated_at: string;
}

export const PagesListPage = async (props: {
    pages: PageRow[];
    templates?: any[];
    themeComponents?: any[];
    datasetCollections?: any[];
    datasetSchemas?: any[];
    siteTaxonomy?: any;
    recentMedia?: Array<{ url: string; filename: string; alt: string }>;
    externalExtensions?: Array<{ slug: string; name: string }>;
    slotQuotas?: Record<string, number | null>;
    existingRoutes?: Array<{ slug: string; path: string; title: string; locale: string }>;
    trashCount?: number;
    pagination?: { page: number; limit: number; total: number; totalRows?: number };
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
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const domain = props.currentDomain || DEFAULT_DEV_HOST;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const i18n = getAdminI18nSlice(locale, ['pages', 'editor', 'common']);

    const [
        pagesListTemplate,
        pageRowTemplate,
        contentTransferModalHtml
    ] = await Promise.all([
        fetchAsset('/admin/pages/pages-list.html'),
        fetchAsset('/admin/snippets/page-row.html'),
        renderContentTransferModalHtml({ module: 'page', context: 'list', locale })
    ]);

    const distinctFolders = Array.from(new Set(props.pages.map(p => (p.folder || '').trim()).filter(f => f && f !== '/')));

    const folderChipsHtml = renderFolderChips(distinctFolders, 'pages-table', 'pages-folder-chips');

    const transGroupsMap: Record<string, PageRow[]> = {};
    const groupedEntries: Array<{ isGroup: boolean; groupId?: string; items: PageRow[] }> = [];
    const seenGroupIds = new Set<string>();

    props.pages.forEach(page => {
        if (page.translation_group_id) {
            if (!transGroupsMap[page.translation_group_id]) {
                transGroupsMap[page.translation_group_id] = [];
            }
            transGroupsMap[page.translation_group_id].push(page);
        }
    });

    // Preserve updated_at DESC display order while collapsing sibling translations at their newest group member.
    props.pages.forEach(page => {
        if (page.translation_group_id) {
            if (!seenGroupIds.has(page.translation_group_id)) {
                seenGroupIds.add(page.translation_group_id);
                groupedEntries.push({
                    isGroup: true,
                    groupId: page.translation_group_id,
                    items: transGroupsMap[page.translation_group_id]
                });
            }
        } else {
            groupedEntries.push({ isGroup: false, items: [page] });
        }
    });

    const siteDefaultLocale = normalizeLocaleCode(activeSite?.default_locale || 'zh-CN');

    const renderPageRow = (page: PageRow, groupItems?: PageRow[], treeOpts?: { depth: number; barePath: string; parentPath: string; hasChildren: boolean }) => {
        const { badgeClass: statusClass, badgeText: statusText } = formatStatusBadgeInfo(page.status, i18n);

        const isTemplate = page.page_type === 'template';
        const normRoute = isTemplate ? '' : (page.route_path || (page.slug === '/' ? '/' : `/${page.slug.replace(/^\/+/, '')}`));
        const displayTpl = page.template_title || page.template_name || i18n.default_template;
        const safeJsTitle = escapeJsAttr(page.title || '');
        const safeJsRoute = escapeJsAttr(normRoute);

        const routePathHtml = isTemplate
            ? ''
            : `<button type="button" onclick="window.openSandboxedPreview('${safeJsRoute}', '${safeJsTitle}')" class="text-[11px] font-mono text-[var(--admin-text-muted)] hover:text-[var(--admin-accent-text)] bg-[var(--admin-chrome)] px-1.5 py-0.5 rounded truncate max-w-[200px] shrink-0 cursor-pointer">${escapeHtmlAttr(normRoute)}</button>`;
        const previewHtml = isTemplate
            ? ''
            : `<button type="button" onclick="window.openSandboxedPreview('${safeJsRoute}', '${safeJsTitle}')" class="text-xs font-medium text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer transition">${i18n.preview}</button>`;

        const rawVariants = groupItems && groupItems.length > 1 ? [...groupItems] : [page];
        rawVariants.sort((a, b) => {
            if (a.id === page.id) return -1;
            if (b.id === page.id) return 1;
            return (a.locale || '').localeCompare(b.locale || '');
        });

        const translationPillsHtml = `<div class="inline-flex items-center gap-1 whitespace-nowrap justify-center">${rawVariants.map(peer => {
            const isCurrent = peer.id === page.id;
            return `<a href="/admin/pages/edit/${peer.id}" class="list-pill ${isCurrent ? 'list-pill-locale-active' : 'list-pill-locale'}" title="${escapeHtmlAttr(peer.title || '')}">${escapeHtmlAttr(peer.locale || 'zh-CN')}</a>`;
        }).join('')}</div>`;

        const searchTokens = new Set<string>();
        rawVariants.forEach(v => {
            if (v.title) searchTokens.add(v.title);
            if (v.slug) searchTokens.add(v.slug);
            if (v.route_path) searchTokens.add(v.route_path);
            if (v.locale) searchTokens.add(v.locale);
            if (v.template_title) searchTokens.add(v.template_title);
        });
        const searchText = Array.from(searchTokens).join(' ');

        const ts = formatRelativeOrShortTime(page.updated_at, locale, timezone);
        const folderVal = (page.folder && page.folder !== '/') ? page.folder.trim() : '';
        const folderBadgeHtml = folderVal
            ? `<span class="inline-flex items-center space-x-1 px-2 py-0.5 rounded text-[11px] font-medium bg-stone-100 dark:bg-stone-700 text-stone-600 dark:text-stone-300 whitespace-nowrap"><span class="material-symbols-outlined text-[13px] text-amber-500">folder</span><span>${escapeHtmlAttr(folderVal)}</span></span>`
            : `<span class="text-stone-400 dark:text-stone-500 text-xs">${escapeHtmlAttr(i18n.common?.uncategorized || i18n.uncategorized || '')}</span>`;

        const treeDepth = treeOpts?.depth || 0;
        const barePath = treeOpts?.barePath || '';
        const parentPath = treeOpts?.parentPath || '';
        const hasChildren = Boolean(treeOpts?.hasChildren && barePath);
        const safeJsBarePath = escapeJsAttr(barePath);
        const treeToggleHtml = hasChildren
            ? `<button type="button" onclick="event.stopPropagation(); window.togglePathTreeGroup && window.togglePathTreeGroup('${safeJsBarePath}')" class="p-0.5 rounded hover:bg-stone-200 dark:hover:bg-stone-700 text-[var(--admin-text-muted)] shrink-0 cursor-pointer flex items-center justify-center"><span class="material-symbols-outlined text-[16px] transition-transform path-tree-chevron" data-group-chevron="${escapeHtmlAttr(barePath)}">expand_more</span></button>`
            : (treeDepth > 0 ? `<span class="w-4 shrink-0 inline-block"></span>` : '');
        const treeIndentStyle = treeDepth > 0 ? `padding-left: ${treeDepth * 18}px;` : '';

        return renderTemplate(pageRowTemplate, {
            id: escapeHtmlAttr(page.id),
            folder: escapeHtmlAttr(folderVal),
            folder_badge_html: folderBadgeHtml,
            bare_path: escapeHtmlAttr(barePath),
            parent_path: escapeHtmlAttr(parentPath),
            self_group_attr: hasChildren ? escapeHtmlAttr(barePath) : '',
            tree_depth: String(treeDepth),
            tree_indent_style: treeIndentStyle,
            tree_toggle_html: treeToggleHtml,
            title: escapeHtmlAttr(page.title || ''),
            slug: escapeHtmlAttr(page.slug || ''),
            route_path: escapeHtmlAttr(normRoute),
            route_path_html: routePathHtml,
            preview_html: previewHtml,
            template_name: escapeHtmlAttr(displayTpl),
            locale: escapeHtmlAttr(page.locale || ''),
            translation_pills_html: translationPillsHtml,
            search_text: escapeHtmlAttr(searchText),
            status_badge_class: statusClass,
            status_text: statusText,
            updated_at: page.updated_at,
            updated_at_formatted: ts.short,
            updated_at_full: ts.full,
            domain,
            preview: i18n.preview,
            edit: i18n.edit,
            confirm_delete: escapeHtmlAttr(i18n.format(i18n.confirm_delete, { title: page.title })),
            delete: i18n.delete,
            btn_move_to_trash: i18n.btn_move_to_trash
        });
    };

    interface PathTrieNode {
        segment: string;
        prefix: string;
        entries: Array<{ primary: PageRow; items: PageRow[]; isGroup: boolean }>;
        childOrder: string[];
        children: Map<string, PathTrieNode>;
    }

    const rootTrie: PathTrieNode = { segment: '', prefix: '', entries: [], childOrder: [], children: new Map() };
    groupedEntries.forEach((entry, idx) => {
        const primaryItem = entry.isGroup && entry.items.length > 1
            ? (entry.items.find(it => normalizeLocaleCode(it.locale) === siteDefaultLocale) || entry.items[0])
            : entry.items[0];
        const cleanBare = primaryItem.page_type === 'template'
            ? ''
            : String(primaryItem.slug || '').trim().replace(/^\/+|\/+$/g, '');
        if (!cleanBare || cleanBare === 'index' || primaryItem.slug.trim() === '/') {
            const leafKey = `__leaf_${idx}`;
            rootTrie.childOrder.push(leafKey);
            rootTrie.children.set(leafKey, {
                segment: leafKey,
                prefix: '',
                entries: [{ primary: primaryItem, items: entry.items, isGroup: entry.isGroup }],
                childOrder: [],
                children: new Map()
            });
            return;
        }
        const segs = cleanBare.split('/').filter(Boolean);
        let cur = rootTrie;
        let acc = '';
        for (const seg of segs) {
            acc = acc ? `${acc}/${seg}` : seg;
            let child = cur.children.get(seg);
            if (!child) {
                child = { segment: seg, prefix: acc, entries: [], childOrder: [], children: new Map() };
                cur.children.set(seg, child);
                cur.childOrder.push(seg);
            }
            cur = child;
        }
        cur.entries.push({ primary: primaryItem, items: entry.items, isGroup: entry.isGroup });
    });

    const virtualGroupBadge = escapeHtmlAttr(i18n.pages.badge_virtual_path_group || 'Path Group Only');
    const renderVirtualGroupRow = (node: PathTrieNode, depth: number, parentPath: string): string => {
        const safeJsPath = escapeJsAttr(node.prefix);
        const indentPx = depth * 18;
        return `<tr class="virtual-path-group-row h-10 bg-stone-50/70 dark:bg-stone-800/40 hover:bg-stone-100/80 dark:hover:bg-stone-700/40 transition-colors cursor-pointer select-none" data-path-group="${escapeHtmlAttr(node.prefix)}" data-parent-path="${escapeHtmlAttr(parentPath)}" data-depth="${depth}" onclick="window.togglePathTreeGroup && window.togglePathTreeGroup('${safeJsPath}')">`
            + `<td class="w-12 px-4 py-2 text-center"></td>`
            + `<td class="px-6 py-2 text-left" data-col="title" data-sort-val="${escapeHtmlAttr(node.prefix)}">`
            + `<div class="flex items-center space-x-2 min-w-0" style="padding-left: ${indentPx}px;">`
            + `<span class="material-symbols-outlined text-[16px] text-[var(--admin-text-muted)] transition-transform path-tree-chevron shrink-0" data-group-chevron="${escapeHtmlAttr(node.prefix)}">expand_more</span>`
            + `<span class="material-symbols-outlined text-[15px] text-[var(--admin-text-muted)] shrink-0">folder</span>`
            + `<span class="font-semibold text-sm text-[var(--admin-text)] truncate">${escapeHtmlAttr(node.segment)}</span>`
            + `<code class="text-[11px] font-mono text-[var(--admin-text-muted)] bg-[var(--admin-chrome)] px-1.5 py-0.5 rounded shrink-0">/${escapeHtmlAttr(node.prefix)}</code>`
            + `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-stone-200/80 dark:bg-stone-700 text-stone-600 dark:text-stone-300 whitespace-nowrap shrink-0">${virtualGroupBadge}</span>`
            + `</div></td>`
            + `<td class="px-6 py-2 text-center col-folder hidden whitespace-nowrap" data-col="folder"></td>`
            + `<td class="px-6 py-2 text-center col-template" data-col="template"></td>`
            + `<td class="px-6 py-2 text-center col-locale" data-col="locale"></td>`
            + `<td class="px-6 py-2 text-center col-status" data-col="status"></td>`
            + `<td class="px-6 py-2 text-center col-updated" data-col="updated"></td>`
            + `<td class="px-6 py-2 text-center col-actions" data-col="actions"></td>`
            + `</tr>`;
    };

    const flattenTrieRows = (node: PathTrieNode, depth: number, parentPath: string): string[] => {
        const out: string[] = [];
        for (const key of node.childOrder) {
            const child = node.children.get(key)!;
            const hasChildren = child.childOrder.length > 0;
            if (child.entries.length > 0) {
                child.entries.forEach((ent, eIdx) => {
                    out.push(renderPageRow(ent.primary, ent.isGroup && ent.items.length > 1 ? ent.items : undefined, {
                        depth,
                        barePath: child.prefix,
                        parentPath,
                        hasChildren: hasChildren && eIdx === 0
                    }));
                });
            } else if (hasChildren) {
                out.push(renderVirtualGroupRow(child, depth, parentPath));
            }
            if (hasChildren) {
                out.push(...flattenTrieRows(child, depth + 1, child.prefix));
            }
        }
        return out;
    };

    const pagesTableBodyHtml = props.pages.length === 0
        ? renderEmptyTableRow('8', i18n.empty)
        : flattenTrieRows(rootTrie, 0, '').join('');

    let bulkLandingButtonHtml = '';
    if (props.canUseFeature?.('cms:bulk_landing') && isFeatureEnabled('bulkLanding')) {
        const btnTpl = getCommercialSnippet('bulk-landing-button.html', props.commercialVfs);
        if (btnTpl) {
            bulkLandingButtonHtml = renderTemplate(btnTpl, {
                pages: {
                    bulk_landing_btn: i18n.bulk_landing_btn || t(locale, 'pages.bulk_landing_btn'),
                    bulk_landing_btn_tip: i18n.bulk_landing_btn_tip || t(locale, 'pages.bulk_landing_btn_tip')
                },
                bulk_landing_btn: i18n.bulk_landing_btn || t(locale, 'pages.bulk_landing_btn'),
                bulk_landing_btn_tip: i18n.bulk_landing_btn_tip || t(locale, 'pages.bulk_landing_btn_tip')
            }, i18n);
        }
    }

    const totalGroupsCount = props.pagination ? props.pagination.total : groupedEntries.length;
    const totalRowsCount = props.pagination?.totalRows !== undefined ? props.pagination.totalRows : props.pages.length;
    const totalRecordsText = totalGroupsCount !== totalRowsCount
        ? i18n.format(i18n.total_grouped_records, { groups: totalGroupsCount, count: totalRowsCount })
        : i18n.format(i18n.total_records, { count: totalRowsCount });
    const paginationHtml = props.pagination
        ? renderAdminPaginationHtml({
            basePath: '/admin/pages',
            page: props.pagination.page,
            limit: props.pagination.limit,
            total: props.pagination.total,
            locale
        })
        : '';

    const hasPublicExtensions = Boolean(props.canUseFeature?.('cms:worker_bridge') && Array.isArray(props.externalExtensions) && props.externalExtensions.length > 0);
    const {
        componentsPayload: contractComponents,
        templatesPayload: contractTemplates,
        datasetsPayload: contractDatasets
    } = serializePageContractContext({
        themeComponents: props.themeComponents || [],
        templatePages: props.templates || [],
        datasetCollections: props.datasetCollections || [],
        datasetSchemas: props.datasetSchemas || [],
        siteTaxonomy: props.siteTaxonomy,
        recentMedia: props.recentMedia || [],
        externalExtensions: hasPublicExtensions ? (props.externalExtensions || []) : [],
        extIslandEnabled: hasPublicExtensions,
        slotQuotas: props.slotQuotas || {},
        existingRoutes: props.existingRoutes || [],
        supportedLocales: getSiteSupportedLocales(activeSite),
        includeTemplateHtmlAndPreview: false
    });
    const pageHtml = renderTemplate(pagesListTemplate, {
        trash_badge_html: renderTrashBadgeHtml(props.trashCount),
        slot_bulk_landing_button: bulkLandingButtonHtml,
        folder_chips_html: folderChipsHtml,
        total_records_text: totalRecordsText,
        selected_count_zero: i18n.format(i18n.selected_count, { count: 0 }),
        entity_name: t(locale, 'nav.pages'),
        pages_table_body: pagesTableBodyHtml,
        pagination_html: paginationHtml,
        content_transfer_modal: contentTransferModalHtml,
        theme_components_json: safeJsonStringify(contractComponents),
        theme_templates_json: safeJsonStringify(contractTemplates),
        page_datasets_json: safeJsonStringify(contractDatasets),
        engine_version: ENGINE_CORE_VERSION
    }, i18n);

    return (
        <AdminLayout
            title={i18n.pages.title}
            {...props}
            clientI18nSections={['pages', 'editor', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
