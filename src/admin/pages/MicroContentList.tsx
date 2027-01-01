import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, formatRelativeOrShortTime, getUserTimezone, getSiteSupportedLocales } from '../../engine/core/i18n';
import { parseJson, safeJsonStringify } from '../../engine/core/utils';
import { ENGINE_CORE_VERSION } from '../../engine/kernel';
import { buildLocalizedMdComponentContractItems } from '../../engine/core/dal/themes.dal';
import { escapeHtmlAttr } from '../../shared/safe-html';
import { formatTagsHtml, formatProgressBadgeHtml, formatStatusBadgeInfo, renderEmptyTableRow, renderCategoryChips, renderTrashBadgeHtml, renderContentTransferModalHtml, renderAdminPaginationHtml } from '../routes/common-ui';

export interface MicroRow {
    id: string;
    slug?: string;
    type?: string;
    title: string;
    summary?: string;
    content_raw?: string;
    locale: string;
    progress?: string;
    status: string;
    category?: string;
    updated_at: string;
    metadata?: any;
}

export const MicroListPage = async (props: {
    micros: MicroRow[];
    sites: Site[];
    currentSiteId: string;
    currentDomain?: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    locale?: string;
    activeType?: string;
    trashCount?: number;
    pagination?: { page: number; limit: number; total: number };
    mdComponents?: Record<string, string>;
    themeLocales?: Record<string, any>;
    siteNodes?: Array<{ id: string; title: string; slug: string; locale?: string; type: string }>;
    existingProgress?: string[];
}) => {
    const locale = props.locale || 'zh-CN';
    const trashCount = props.trashCount || 0;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const siteDefaultLocale = activeSite?.default_locale || 'zh-CN';
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const i18n = getAdminI18nSlice(locale, ['micro', 'common']);

    const [
        microListTemplate,
        microRowTemplate,
        contentTransferModalHtml
    ] = await Promise.all([
        fetchAsset('/admin/pages/micro-list.html'),
        fetchAsset('/admin/snippets/micro-row.html'),
        renderContentTransferModalHtml({ module: 'micro', context: 'list', locale })
    ]);

    const distinctCategories = Array.from(new Set(props.micros.map(n => n.category || '').filter(Boolean)));
    const distinctTags = Array.from(new Set(props.micros.flatMap(n => {
        const meta = parseJson<Record<string, any>>(n.metadata, {});
        return Array.isArray(meta?.tags) ? meta.tags : [];
    }).filter(Boolean)));

    const trashBadgeHtml = renderTrashBadgeHtml(trashCount);

    const categoryChipsHtml = renderCategoryChips(distinctCategories, 'micro-table', 'micro-category-chips');

    const emptyText = i18n.empty;
    const microTableBodyHtml = props.micros.length === 0
        ? renderEmptyTableRow('9', emptyText)
        : props.micros.map(node => {
            const meta = parseJson<Record<string, any>>(node.metadata, {});
            const tags: string[] = Array.isArray(meta?.tags) ? meta.tags : [];

            const tagsHtml = formatTagsHtml(tags);
            const progressHtml = formatProgressBadgeHtml(node.progress, i18n);
            const { badgeClass: statusBadgeClass, badgeText: statusBadgeText } = formatStatusBadgeInfo(node.status, i18n);
            const ts = formatRelativeOrShortTime(node.updated_at, locale, timezone);

            const rawBody = String(node.content_raw || node.summary || '');
            const cleanExcerpt = rawBody
                .replace(/```[\s\S]*?```/g, ' ')
                .replace(/`([^`]*)`/g, '$1')
                .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
                .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
                .replace(/[#>*_~\-]+/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            const fallbackExcerpt = cleanExcerpt.length > 72 ? cleanExcerpt.slice(0, 72) + '…' : cleanExcerpt;
            const displayTitle = (node.title || '').trim() || fallbackExcerpt || node.slug || node.id;

            return renderTemplate(microRowTemplate, {
                id: node.id,
                category: node.category || '',
                category_badge_html: (node.category && node.category !== '/')
                    ? `<span class="inline-flex items-center space-x-1 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--admin-chrome)] text-[var(--admin-text-muted)]"><span class="material-symbols-outlined text-[13px] opacity-75">label</span><span>${escapeHtmlAttr(node.category)}</span></span>`
                    : `<span class="text-stone-400 dark:text-stone-500 text-xs">${escapeHtmlAttr(i18n.common?.uncategorized || i18n.uncategorized || '')}</span>`,
                title: displayTitle,
                status_badge_class: statusBadgeClass,
                status_badge_text: statusBadgeText,
                progress_html: progressHtml,
                locale: node.locale || siteDefaultLocale,
                tags_html: tagsHtml,
                updated_at: node.updated_at,
                updated_at_formatted: ts.short,
                updated_at_full: ts.full,
                btn_convert_to_article: i18n.btn_convert_to_article,
                edit: i18n.edit,
                confirm_delete: i18n.confirm_delete,
                delete: i18n.delete,
                btn_move_to_trash: i18n.btn_move_to_trash || i18n.delete
            });
        }).join('');

    const totalCount = props.pagination ? props.pagination.total : props.micros.length;
    const paginationHtml = props.pagination
        ? renderAdminPaginationHtml({
            basePath: '/admin/micros',
            page: props.pagination.page,
            limit: props.pagination.limit,
            total: props.pagination.total,
            query: props.activeType && props.activeType !== 'all' ? { type: props.activeType } : undefined,
            locale
        })
        : '';
    const pageHtml = renderTemplate(microListTemplate, {
        title: i18n.title,
        trash_badge_html: trashBadgeHtml,
        category_chips_html: categoryChipsHtml,
        total_records_text: i18n.format(i18n.total_records, { count: totalCount }),
        selected_count_zero: i18n.format(i18n.selected_count, { count: 0 }),
        entity_name: i18n.title,
        micro_table_body: microTableBodyHtml,
        pagination_html: paginationHtml,
        content_transfer_modal: contentTransferModalHtml,
        content_transfer_json: safeJsonStringify({
            supportedLocales: getSiteSupportedLocales(activeSite),
            categories: distinctCategories,
            tags: distinctTags,
            existingProgress: Array.from(new Set([
                ...(Array.isArray(props.existingProgress) ? props.existingProgress : []),
                ...props.micros.map(n => (n.progress || '').trim()).filter(p => p && p !== 'none')
            ])).sort((a, b) => a.localeCompare(b)),
            mdComponents: buildLocalizedMdComponentContractItems(props.mdComponents, props.themeLocales, locale),
            existingRoutes: (props.siteNodes || []).filter(n => n.type === 'article' || n.type === 'page').slice(0, 25).map(n => ({
                slug: n.slug,
                title: n.title,
                locale: n.locale || siteDefaultLocale,
                type: n.type
            }))
        }),
        engine_version: ENGINE_CORE_VERSION
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            clientI18nSections={['micro', 'editor', 'content_transfer']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
