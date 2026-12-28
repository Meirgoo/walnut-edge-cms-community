import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, MediaAsset } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice } from '../../engine/core/i18n';
import { collectSiteMediaFolders, extractMediaAssetFolder, getParentMediaFolderPath, getMediaFolderBasename, normalizeMediaFolderPath } from '../../engine/core/dal/media.dal';
import { escapeHtmlAttr, safeJsonStringify, parseJson } from '../../engine/core/utils';

function buildThumbHtml(asset: MediaAsset): string {
    const displayUrl = escapeHtmlAttr(asset.public_url || '');
    const safeName = escapeHtmlAttr(asset.file_name || '');
    const makeThumb = (col: string, ico: string, txt: string) =>
        `<div class="flex flex-col items-center justify-center text-${col}-500"><span class="material-symbols-outlined text-[42px]">${ico}</span><span class="text-[10px] font-bold text-stone-600 dark:text-stone-300 uppercase font-mono mt-0.5">${escapeHtmlAttr(txt)}</span></div>`;

    if (asset.mime_type && asset.mime_type.startsWith('image/')) {
        const isSvg = asset.mime_type === 'image/svg+xml' || asset.file_name.toLowerCase().endsWith('.svg');
        return isSvg
            ? `<img src="${displayUrl}" alt="${safeName}" class="w-full h-full object-contain p-4 bg-[var(--admin-chrome)] group-hover:scale-105 transition" loading="lazy" />`
            : `<img src="${displayUrl}" alt="${safeName}" class="w-full h-full object-cover group-hover:scale-105 transition" loading="lazy" />`;
    }
    if (asset.file_name.endsWith('.pdf') || asset.mime_type === 'application/pdf') return makeThumb('red', 'picture_as_pdf', 'PDF');
    if (asset.mime_type?.startsWith('audio/') || /\.(mp3|wav|ogg|m4a)$/i.test(asset.file_name)) return makeThumb('purple', 'audio_file', 'AUDIO');
    if (asset.mime_type?.startsWith('video/') || /\.(mp4|mov|webm)$/i.test(asset.file_name)) return makeThumb('rose', 'video_file', 'VIDEO');
    if (/\.(zip|tar|gz|7z|rar)$/i.test(asset.file_name)) return makeThumb('amber', 'folder_zip', 'ZIP');
    return makeThumb('blue', 'description', asset.file_name.split('.').pop() || '');
}

export const MediaListPage = async (props: {
    assets: MediaAsset[];
    explicitFolders?: string[];
    initialFolder?: string;
    initialView?: 'grid' | 'list';
    sites: Site[];
    currentSiteId: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const i18n = getAdminI18nSlice(locale, ['common', 'media']);

    const [
        mediaListTemplate,
        batchRenameModalTemplate,
        mediaCardTemplate,
        emptyPlaceholderTemplate
    ] = await Promise.all([
        fetchAsset('/admin/pages/media-list.html'),
        fetchAsset('/admin/modals/media-batch-rename-modal.html'),
        fetchAsset('/admin/snippets/media-card.html'),
        fetchAsset('/admin/snippets/empty-placeholder.html')
    ]);

    const currentFolder = normalizeMediaFolderPath(props.initialFolder || '');
    const viewMode = props.initialView === 'list' ? 'list' : 'grid';
    const allFolders = collectSiteMediaFolders(props.assets, props.explicitFolders);

    const normalizedAssets = props.assets.map((asset) => {
        const meta = parseJson<Record<string, any>>(asset.metadata, {});
        const folder = extractMediaAssetFolder(asset);
        return {
            ...asset,
            folder,
            title: typeof meta.title === 'string' ? meta.title.trim() : '',
            alt: typeof meta.alt === 'string' ? meta.alt.trim() : ''
        };
    });

    const childFolders = allFolders.filter((f) => getParentMediaFolderPath(f) === currentFolder);
    const directAssets = normalizedAssets.filter((a) => a.folder === currentFolder);

    const countDirectFolderItems = (folderPath: string) => {
        const subDirCount = allFolders.filter((f) => getParentMediaFolderPath(f) === folderPath).length;
        const fileCount = normalizedAssets.filter((a) => a.folder === folderPath).length;
        return subDirCount + fileCount;
    };

    const folderCardsHtml = childFolders.map((folderPath) => {
        const name = getMediaFolderBasename(folderPath);
        const itemCount = countDirectFolderItems(folderPath);
        const safePath = escapeHtmlAttr(folderPath);
        const safeName = escapeHtmlAttr(name);
        return `<div class="media-folder-item group bg-[var(--admin-surface)] rounded-xl border border-[var(--admin-border)] hover:border-[var(--admin-accent)] overflow-hidden shadow-sm hover:shadow-md transition flex flex-col justify-between relative cursor-pointer select-none" data-folder-path="${safePath}" data-folder-name="${safeName}">`
            + `<div class="h-36 bg-amber-50/40 dark:bg-amber-950/20 flex flex-col items-center justify-center relative px-3">`
            + `<span class="material-symbols-outlined text-[52px] text-amber-500/90 dark:text-amber-400/90 group-hover:scale-105 transition">folder</span>`
            + `<span class="text-[10px] font-mono text-stone-500 dark:text-stone-400 mt-1">${escapeHtmlAttr(i18n.format(i18n.folder_items_count || '{count} items', { count: itemCount }))}</span>`
            + `</div>`
            + `<div class="p-2.5 flex items-center justify-between gap-1.5 border-t border-[var(--admin-border)]/60">`
            + `<div class="min-w-0 flex-1">`
            + `<div class="text-xs font-bold text-[var(--admin-text)] truncate" title="${safePath}">${safeName}</div>`
            + `<div class="text-[10px] text-[var(--admin-text-muted)] font-mono truncate">/${safePath}</div>`
            + `</div>`
            + `</div>`
            + `</div>`;
    }).join('');

    const fileCardsHtml = directAssets.map((asset) => {
        const displayUrl = asset.public_url || '';
        const assetJson = JSON.stringify(asset);
        return renderTemplate(mediaCardTemplate, {
            id: asset.id,
            asset_json: assetJson,
            public_url: displayUrl,
            file_name: asset.file_name,
            folder_path: asset.folder,
            folder_badge_class: 'hidden',
            thumb_content: buildThumbHtml(asset),
            click_to_zoom: i18n.click_to_zoom,
            file_size_formatted: `${(asset.file_size / 1024).toFixed(1)} KB`,
            file_ext: asset.file_name.split('.').pop() || ''
        });
    }).join('');

    const mediaGridContentHtml = (childFolders.length === 0 && directAssets.length === 0)
        ? renderTemplate(emptyPlaceholderTemplate, { message: currentFolder ? (i18n.empty_folder || i18n.empty) : i18n.empty })
        : `<div id="media-grid-container" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4">${folderCardsHtml}${fileCardsHtml}</div>`;

    const batchRenameModalHtml = renderTemplate(batchRenameModalTemplate, {
        modal_rename_title: i18n.format(i18n.modal_rename_title, { count: 0 }),
    }, i18n);

    const explorerStatePayload = safeJsonStringify({
        siteId: props.currentSiteId,
        currentFolder,
        viewMode,
        folders: allFolders,
        assets: normalizedAssets
    });

    const totalInView = childFolders.length + directAssets.length;
    const pageHtml = renderTemplate(mediaListTemplate, {
        total_records_text: i18n.format(i18n.total_records, { count: totalInView }),
        selected_count_zero: i18n.format(i18n.selected_count, { count: 0 }),
        btn_batch_rename_class: '',
        media_grid_content: mediaGridContentHtml,
        batch_rename_modal: batchRenameModalHtml,
        explorer_state_json: explorerStatePayload
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            clientI18nSections={['media', 'editor', 'common']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
