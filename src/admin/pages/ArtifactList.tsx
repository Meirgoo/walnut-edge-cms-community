import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, formatRelativeOrShortTime, getUserTimezone, normalizeLocaleCode, getSiteSupportedLocales } from '../../engine/core/i18n';
import { DEFAULT_DEV_HOST } from '../../engine/core/url';
import { ENGINE_CORE_VERSION } from '../../engine/kernel';
import { buildLocalizedMdComponentContractItems } from '../../engine/core/dal/themes.dal';
import { safeJsonStringify } from '../../engine/core/utils';
import { escapeHtmlAttr } from '../../shared/safe-html';
import { formatTagsHtml, formatProgressBadgeHtml, formatStatusBadgeInfo, renderEmptyTableRow, renderCategoryChips, renderContentTransferModalHtml, renderAdminPaginationHtml, resolveNextMissingLocale, renderAddLocalePillHtml } from '../routes/common-ui';

export interface ArticleRow {
    id: string;
    slug: string;
    title: string;
    type: string;
    locale: string;
    translation_group_id?: string;
    translation_group_name?: string;
    status: string;
    progress?: string;
    tags?: string[];
    category?: string;
    updated_at: string;
}

export const ArtifactListPage = async (props: {
    items: ArticleRow[];
    sites: Site[];
    currentSiteId: string;
    currentDomain?: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    locale?: string;
    trashCount?: number;
    pagination?: { page: number; limit: number; total: number; totalRows?: number };
    templatePages?: Array<{ id: string; title: string; slug: string; locale?: string; status?: string }>;
    mdComponents?: string[];
    mdComponentsMap?: Record<string, string>;
    themeLocales?: Record<string, any>;
    siteTaxonomy?: { categories: string[]; tags: string[] };
    recentMedia?: Array<{ url: string; filename: string; alt: string }>;
    existingRoutes?: Array<{ slug: string; path: string; title: string; locale: string; type?: string }>;
}) => {
    const locale = props.locale || 'zh-CN';
    const domain = props.currentDomain || DEFAULT_DEV_HOST;
    const trashCount = props.trashCount || 0;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const siteDefaultLocale = normalizeLocaleCode(activeSite?.default_locale || 'zh-CN');
    const siteSupportedLocales = getSiteSupportedLocales(activeSite);
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const i18n = getAdminI18nSlice(locale, ['articles', 'editor', 'common']);

    const [
        artifactListTemplate,
        articleRowTemplate,
        contentTransferModalHtml
    ] = await Promise.all([
        fetchAsset('/admin/pages/artifact-list.html'),
        fetchAsset('/admin/snippets/article-row.html'),
        renderContentTransferModalHtml({ module: 'article', context: 'list', locale })
    ]);

    const distinctCategories = Array.from(new Set(props.items.map(n => (n.category || '').trim()).filter(c => c && c !== '/')));

    const transGroupsMap: Record<string, ArticleRow[]> = {};
    const standAloneNodes: ArticleRow[] = [];

    props.items.forEach(node => {
        if (node.translation_group_id) {
            if (!transGroupsMap[node.translation_group_id]) {
                transGroupsMap[node.translation_group_id] = [];
            }
            transGroupsMap[node.translation_group_id].push(node);
        } else {
            standAloneNodes.push(node);
        }
    });

    const groupedEntries: Array<{ isGroup: boolean; groupId?: string; groupName?: string; items: ArticleRow[] }> = [];

    Object.keys(transGroupsMap).forEach(gid => {
        const items = transGroupsMap[gid];
        const groupName = items[0].translation_group_name || gid;
        groupedEntries.push({ isGroup: true, groupId: gid, groupName, items });
    });

    standAloneNodes.forEach(node => {
        groupedEntries.push({ isGroup: false, items: [node] });
    });

    const trashBadgeHtml = trashCount > 0
        ? `<span class="bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-400 px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold">${trashCount}</span>`
        : '';

    const categoryChipsHtml = renderCategoryChips(distinctCategories, 'articles-table', 'articles-category-chips');

    const renderArticleRow = (item: ArticleRow, groupItems?: ArticleRow[]) => {
        const displayTitle = escapeHtmlAttr(item.title || '');
        const safeSlug = escapeHtmlAttr(item.slug || '');
        const safeId = escapeHtmlAttr(item.id || '');
        const titleHtml = `<div class="flex items-center space-x-2 min-w-0"><a href="/admin/articles/edit/${encodeURIComponent(item.id)}" class="font-semibold text-[var(--admin-text)] hover:text-[var(--admin-accent-text)] truncate transition-colors">${displayTitle}</a><button type="button" data-preview-path="/${safeSlug}" data-preview-title="${displayTitle}" onclick="window.openSandboxedPreview(this.getAttribute('data-preview-path'), this.getAttribute('data-preview-title'))" class="text-[11px] text-[var(--admin-text-muted)] hover:text-[var(--admin-accent-text)] font-mono bg-[var(--admin-chrome)] px-1.5 py-0.5 rounded truncate max-w-[180px] shrink-0 cursor-pointer transition-colors">/${safeSlug}</button></div>`;

        const tagsHtml = formatTagsHtml(item.tags);
        const progressHtml = formatProgressBadgeHtml(item.progress, i18n);
        const { badgeClass: statusBadgeClass, badgeText: statusBadgeText } = formatStatusBadgeInfo(item.status, i18n);

        const transGroupBadgeHtml = item.translation_group_name
            ? `<span class="text-xs font-mono text-indigo-600 dark:text-indigo-400 max-w-[160px] truncate inline-block align-middle" title="${escapeHtmlAttr(item.translation_group_name)}">${escapeHtmlAttr(item.translation_group_name)}</span>`
            : `<span class="text-stone-300 dark:text-stone-600 text-xs">-</span>`;

        const variants = groupItems && groupItems.length > 1
            ? [...groupItems].sort((a, b) => {
                if (a.id === item.id) return -1;
                if (b.id === item.id) return 1;
                return String(a.locale || '').localeCompare(String(b.locale || ''));
            })
            : [item];
        const nextMissingLocale = resolveNextMissingLocale(siteSupportedLocales, variants.map(v => v.locale || siteDefaultLocale));
        const addLocaleHref = `/admin/articles/new/article?source_id=${encodeURIComponent(item.id)}${item.translation_group_id ? `&translation_group_id=${encodeURIComponent(item.translation_group_id)}` : ''}${nextMissingLocale ? `&locale=${encodeURIComponent(nextMissingLocale)}` : ''}`;
        const addLocalePillHtml = renderAddLocalePillHtml({
            href: addLocaleHref,
            label: i18n.editor?.btn_add_translation || i18n.common?.add || '+',
            targetLocale: nextMissingLocale || undefined
        });
        const localeBadgesHtml = `<div class="inline-flex items-center gap-1 whitespace-nowrap justify-center">${variants.map(v => {
            const isCurrent = v.id === item.id;
            return `<a href="/admin/articles/edit/${encodeURIComponent(v.id)}" class="list-pill ${isCurrent ? 'list-pill-locale-active' : 'list-pill-locale'}" title="${escapeHtmlAttr(v.title || '')}">${escapeHtmlAttr(v.locale || '')}</a>`;
        }).join('')}${addLocalePillHtml}</div>`;

        const ts = formatRelativeOrShortTime(item.updated_at, locale, timezone);
        const categoryVal = (item.category && item.category !== '/') ? item.category.trim() : '';
        const categoryBadgeHtml = categoryVal
            ? `<span class="inline-flex items-center space-x-1 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] whitespace-nowrap"><span class="material-symbols-outlined text-[13px] text-[var(--admin-accent-text)] opacity-80">label</span><span>${escapeHtmlAttr(categoryVal)}</span></span>`
            : `<span class="text-[var(--admin-text-muted)] opacity-70 text-xs">${escapeHtmlAttr(i18n.common?.uncategorized || i18n.uncategorized || '')}</span>`;

        return renderTemplate(articleRowTemplate, {
            id: item.id || '',
            category: categoryVal,
            category_badge_html: categoryBadgeHtml,
            title: item.title || '',
            title_html: titleHtml,
            trans_group_badge_html: transGroupBadgeHtml,
            slug: item.slug || '',
            locale_badges_html: localeBadgesHtml,
            tags_html: tagsHtml,
            progress_html: progressHtml,
            status_badge_class: statusBadgeClass,
            status_badge_text: statusBadgeText,
            updated_at: item.updated_at || '',
            updated_at_formatted: ts.short,
            updated_at_full: ts.full,
            domain,
            preview: i18n.preview,
            edit: i18n.edit,
            confirm_delete: i18n.confirm_delete,
            delete: i18n.soft_delete,
            btn_move_to_trash: i18n.btn_move_to_trash || i18n.soft_delete
        });
    };

    const articlesTableBodyHtml = props.items.length === 0
        ? renderEmptyTableRow('11', i18n.empty)
        : groupedEntries.map(entry => {
            if (entry.isGroup && entry.items.length > 1) {
                const primaryItem = entry.items.find(it => normalizeLocaleCode(it.locale) === siteDefaultLocale) || entry.items[0];
                return renderArticleRow(primaryItem, entry.items);
            }
            return renderArticleRow(entry.items[0]);
        }).join('');

    const totalGroupsCount = props.pagination ? props.pagination.total : groupedEntries.length;
    const totalRowsCount = props.pagination?.totalRows !== undefined ? props.pagination.totalRows : props.items.length;
    const totalRecordsText = totalGroupsCount !== totalRowsCount
        ? i18n.format(i18n.total_grouped_records, { groups: totalGroupsCount, count: totalRowsCount })
        : i18n.format(i18n.total_records, { count: totalRowsCount });
    const paginationHtml = props.pagination
        ? renderAdminPaginationHtml({
            basePath: '/admin/articles',
            page: props.pagination.page,
            limit: props.pagination.limit,
            total: props.pagination.total,
            locale
        })
        : '';

    const articleContractData = {
        availableTemplates: (props.templatePages || []).filter(tp => !tp.status || tp.status === 'published'),
        supportedLocales: getSiteSupportedLocales(activeSite),
        existingRoutes: props.existingRoutes || [],
        siteTaxonomy: props.siteTaxonomy || { categories: [], tags: [] },
        mdComponents: props.mdComponentsMap
            ? buildLocalizedMdComponentContractItems(props.mdComponentsMap, props.themeLocales, locale)
            : (props.mdComponents || []),
        recentMedia: props.recentMedia || []
    };

    const pageHtml = renderTemplate(artifactListTemplate, {
        trash_badge_html: trashBadgeHtml,
        category_chips_html: categoryChipsHtml,
        total_records_text: totalRecordsText,
        selected_count_zero: i18n.format(i18n.selected_count, { count: 0 }),
        articles_table_body: articlesTableBodyHtml,
        pagination_html: paginationHtml,
        content_transfer_modal: contentTransferModalHtml,
        article_contract_json: safeJsonStringify(articleContractData),
        engine_version: ENGINE_CORE_VERSION
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            clientI18nSections={['articles', 'editor', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
