import type { Context } from 'hono';
import { fetchAsset } from '../../engine/core/assets';
import { renderTemplate } from '../../engine/render/template';
import { getAdminI18nSlice, formatSiteDateTime, formatDateTimeLocalInZone, normalizeLocaleCode, t } from '../../engine/core/i18n';
import { getCommercialSnippet } from '../../engine/core/crypto/vault';
import { normalizeContentVisibility, normalizePagination } from '../../engine/core/dal/content-common';
import { escapeHtml, escapeHtmlAttr, escapeJsAttr, parseJson } from '../../engine/core/utils';
import type { AuthenticatedUser, AppHonoEnv } from '../../engine/types';
import { hasTopLevelArticleContentSlot } from '../../shared/content-rules';

export interface AdminListPaginationMeta {
    page: number;
    limit: number;
    offset: number;
    total: number;
    totalPages: number;
}

export function getUserAdminListPageSize(user?: AuthenticatedUser | null): number {
    try {
        const raw = user?.metadata;
        const meta = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : {});
        const val = Number(meta?.list_page_size || 20);
        if (Number.isFinite(val) && val >= 10 && val <= 200) return Math.floor(val);
    } catch {}
    return 20;
}

export function resolveAdminListPagination(
    c: Context<AppHonoEnv>,
    user?: AuthenticatedUser | null,
    maxLimit = 200
): { page: number; limit: number; offset: number } {
    const pageQ = c.req.query('page');
    const limitQ = c.req.query('limit');
    const defaultLimit = getUserAdminListPageSize(user);
    return normalizePagination({
        page: pageQ,
        limit: limitQ || defaultLimit,
        maxLimit
    });
}

export function renderAdminPaginationHtml(params: {
    basePath: string;
    page: number;
    limit: number;
    total: number;
    query?: Record<string, string | undefined>;
    locale: string;
}): string {
    const total = Math.max(0, Number(params.total || 0));
    const limit = Math.max(1, Number(params.limit || 20));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.max(1, Math.min(totalPages, Number(params.page || 1)));
    if (total === 0 || (totalPages <= 1 && Number(params.page || 1) <= 1)) {
        return '';
    }

    const buildHref = (targetPage: number) => {
        const sp = new URLSearchParams();
        if (params.query) {
            for (const [k, v] of Object.entries(params.query)) {
                if (v !== undefined && v !== '') sp.set(k, v);
            }
        }
        sp.set('page', String(targetPage));
        sp.set('limit', String(limit));
        return `${params.basePath}?${sp.toString()}`;
    };

    const prevLabel = escapeHtmlAttr(t(params.locale, 'common.page_prev'));
    const nextLabel = escapeHtmlAttr(t(params.locale, 'common.page_next'));
    const infoLabel = escapeHtmlAttr(t(params.locale, 'common.page_info', { page, totalPages, total }));

    const prevHtml = page > 1
        ? `<a href="${escapeHtmlAttr(buildHref(page - 1))}" class="h-7 px-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] inline-flex items-center transition">${prevLabel}</a>`
        : `<span class="h-7 px-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] opacity-50 inline-flex items-center cursor-not-allowed">${prevLabel}</span>`;
    const nextHtml = page < totalPages
        ? `<a href="${escapeHtmlAttr(buildHref(page + 1))}" class="h-7 px-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] inline-flex items-center transition">${nextLabel}</a>`
        : `<span class="h-7 px-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] opacity-50 inline-flex items-center cursor-not-allowed">${nextLabel}</span>`;

    return `<div data-admin-pagination data-page="${page}" data-limit="${limit}" data-total="${total}" data-total-pages="${totalPages}" class="px-4 py-2.5 border-t border-[var(--admin-border)] bg-[var(--admin-chrome)]/50 flex items-center justify-between gap-3 text-xs shrink-0"><span class="font-mono text-[var(--admin-text-muted)]">${infoLabel}</span><div class="flex items-center space-x-2">${prevHtml}${nextHtml}</div></div>`;
}

export const renderEmptyTableRow = (colspan: string | number, message: string) =>
    `<tr class="table-empty-row"><td colspan="${colspan}" class="px-6 py-16 text-center text-stone-400">${message}</td></tr>`;

export const mi = (icon: string, cls = 'text-[16px]') =>
    `<span class="material-symbols-outlined ${cls}">${icon}</span>`;

export const renderTrashBadgeHtml = (count?: number) => {
    const n = Number(count || 0);
    return n > 0
        ? `<span class="bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-400 px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold">${n}</span>`
        : '';
};

export const renderCategoryChips = (categories: string[], tableId: string, chipsId: string) =>
    categories.map(cat => {
        const safeCat = escapeHtmlAttr(cat);
        const jsCat = escapeJsAttr(cat);
        return `<button type="button" class="folder-chip folder-chip-inactive category-chip" data-category="${safeCat}" onclick="window.filterByCategory('${tableId}', '${jsCat}', '${chipsId}')">${mi('label', 'text-[13px] opacity-75')}<span>${safeCat}</span></button>`;
    }).join('');

const STATUS_CLASSES: Record<string, string> = {
    success: 'text-green-600',
    error: 'text-red-600',
    warning: 'text-amber-600'
};

export function asciiSafeJson(obj: unknown): string {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function validateNewPasswordPair(
    formData: Record<string, any>,
    locale: string
): { ok: true; newPassword: string } | { ok: false; error: string } {
    const newPassword = (formData.new_password as string || '').trim();
    const confirmPassword = (formData.confirm_password as string || '').trim();
    if (!newPassword || newPassword.length < 6) {
        return { ok: false, error: t(locale, 'profile.password_min_length') };
    }
    if (newPassword !== confirmPassword) {
        return { ok: false, error: t(locale, 'profile.passwords_mismatch') };
    }
    return { ok: true, newPassword };
}

export function renderStatusMessage(
    c: Context,
    message: string,
    type: 'error' | 'success' | 'warning' = 'success',
    status: number = (type === 'error' ? 400 : 200)
) {
    const cls = STATUS_CLASSES[type] || 'text-stone-600';
    if (c.req.header('HX-Request') && (type === 'error' || type === 'warning') && !c.res.headers.get('HX-Trigger')) {
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message, type } }));
    }
    return c.html(`<span class="${cls} font-bold">${escapeHtml(message)}</span>`, status as any);
}

export function renderStatusBadge(message: string, statusClass: string): string {
    return `<span class="${statusClass} font-bold">${escapeHtml(message)}</span>`;
}

export function formatTagsHtml(tags?: string[]): string {
    if (!tags || tags.length === 0) return `<span class="text-stone-300 dark:text-stone-600 text-xs">-</span>`;
    const allSafe = escapeHtmlAttr(tags.join(', '));
    const visible = tags.slice(0, 2).map(tag => `<span class="bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-400 border border-amber-100 dark:border-amber-800 px-1.5 py-0.5 rounded text-[10px] font-bold">#${escapeHtmlAttr(tag)}</span>`).join('');
    const extra = tags.length > 2
        ? `<span class="bg-stone-100 dark:bg-stone-800 text-stone-500 dark:text-stone-400 border border-stone-200 dark:border-stone-700 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold" title="${allSafe}">+${tags.length - 2}</span>`
        : '';
    return `<div class="inline-flex items-center gap-1.5 flex-nowrap whitespace-nowrap justify-center" title="${allSafe}">${visible}${extra}</div>`;
}

export function formatProgressBadgeHtml(progress: string | undefined, _i18n?: any): string {
    const val = (progress || '').trim();
    if (!val || val === 'none') {
        return `<span class="text-stone-400 text-xs font-mono">-</span>`;
    }
    const safeVal = escapeHtml(val);
    return `<span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-stone-100 dark:bg-stone-800 text-stone-700 dark:text-stone-300 border border-stone-200 dark:border-stone-700">${safeVal}</span>`;
}

export function buildVcsVersionsPayload(
    pastVersions: any[],
    locale: string,
    timezone: string,
    emptyContentFallback = ''
): { vcsVersionsMap: Record<string, string>; vcsVersionsMetaMap: Record<string, Record<string, any>> } {
    const vcsVersionsMap: Record<string, string> = {};
    const vcsVersionsMetaMap: Record<string, Record<string, any>> = {};
    for (const v of pastVersions || []) {
        if (!v?.id) continue;
        vcsVersionsMap[v.id] = v.content_raw || emptyContentFallback;
        const snapMeta = parseJson<Record<string, any>>(v.metadata_snapshot, {});
        vcsVersionsMetaMap[v.id] = {
            version_number: v.version_number,
            created_at: v.created_at ? formatSiteDateTime(v.created_at, locale, timezone) : '',
            commit_message: v.commit_message || '',
            title: v.title ?? snapMeta.title ?? '',
            summary: v.summary ?? snapMeta.summary ?? '',
            slug: snapMeta.slug ?? '',
            status: snapMeta.status ?? '',
            visibility: normalizeContentVisibility(snapMeta.visibility),
            category: snapMeta.category ?? '',
            tags: Array.isArray(snapMeta.tags) ? snapMeta.tags : []
        };
    }
    return { vcsVersionsMap, vcsVersionsMetaMap };
}

export function renderSharePreviewBtnHtml(
    entityType: 'article' | 'page',
    entityId: string | undefined,
    isEdit: boolean | undefined,
    label: string,
    titleAttr: string
): string {
    if (!isEdit || !entityId) return '';
    return `<button type="button" id="${entityType}-share-preview-btn" data-entity-id="${escapeHtmlAttr(entityId)}" onclick="window.copyEntitySharePreviewUrl && window.copyEntitySharePreviewUrl('${entityType}', this.getAttribute('data-entity-id'))" class="w-btn-ghost" title="${escapeHtmlAttr(titleAttr)}"><span class="material-symbols-outlined text-[15px] text-[var(--admin-accent-text)]">link</span><span class="hidden xl:inline">${escapeHtml(label)}</span></button>`;
}

export function resolveNextMissingLocale(
    supportedLocales: string[],
    existingLocales: Array<string | undefined | null>
): string {
    if (!Array.isArray(supportedLocales) || supportedLocales.length <= 1) return '';
    const existingSet = new Set(
        existingLocales
            .map(l => normalizeLocaleCode(String(l || '').trim()))
            .filter(Boolean)
    );
    for (const code of supportedLocales) {
        const norm = normalizeLocaleCode(code);
        if (norm && !existingSet.has(norm)) return norm;
    }
    return '';
}

export function renderAddLocalePillHtml(opts: {
    href: string;
    label: string;
    targetLocale?: string;
    id?: string;
    extraClass?: string;
}): string {
    const titleText = opts.targetLocale ? `${opts.label} (${opts.targetLocale})` : opts.label;
    const idAttr = opts.id ? ` id="${escapeHtmlAttr(opts.id)}"` : '';
    const cls = `list-pill-add-locale${opts.extraClass ? ` ${opts.extraClass}` : ''}`;
    return `<a${idAttr} href="${escapeHtmlAttr(opts.href)}" class="${cls}" title="${escapeHtmlAttr(titleText)}" aria-label="${escapeHtmlAttr(titleText)}"><span class="material-symbols-outlined text-[13px] leading-none">add</span></a>`;
}

export function renderPastVersionsHtml(
    pastVersions: any[],
    versionItemTemplate: string,
    locale: string,
    timezone: string,
    editorI18n: any,
    deleteLabel: string
): string {
    if (!pastVersions.length) {
        return `<div class="text-xs text-stone-400 py-3 text-center bg-stone-50 dark:bg-stone-950 rounded-xl border border-stone-100 dark:border-stone-800">${editorI18n.versions_empty}</div>`;
    }
    return pastVersions.map((v: any) => renderTemplate(versionItemTemplate, {
        id: v.id,
        version_number: v.version_number,
        version_tag: t(locale, 'editor.version_tag', { version: v.version_number }),
        created_at: formatSiteDateTime(v.created_at, locale, timezone),
        commit_message: v.commit_message || editorI18n.default_commit,
        btn_inspect: editorI18n.btn_inspect_snapshot,
        btn_rollback: editorI18n.btn_rollback_snapshot,
        delete_label: deleteLabel
    })).join('');
}

export async function renderNewSchemaModalHtml(
    locale: string,
    canUseFeature?: (feature?: string) => boolean,
    cancelLabel = '',
    commercialVfs?: any
): Promise<string> {
    const newSchemaModalTpl = await fetchAsset('/admin/modals/new-schema-modal.html');
    const schemasI18n = getAdminI18nSlice(locale, 'schemas');
    const canUseCommercialApi = canUseFeature ? canUseFeature('cms:api_token_bridge') : false;
    const schemaApiOnlyTpl = canUseCommercialApi ? getCommercialSnippet('schema-api-only.html', commercialVfs) : null;
    const slotSchemaApiOnly = schemaApiOnlyTpl ? renderTemplate(schemaApiOnlyTpl, {}, schemasI18n) : '';
    return renderTemplate(newSchemaModalTpl, {
        cancel: cancelLabel,
        slot_schema_api_only_option: slotSchemaApiOnly
    }, schemasI18n);
}

export function formatDatetimeLocalInput(raw: unknown, timeZone = 'UTC'): string {
    return formatDateTimeLocalInZone(raw, timeZone);
}

export async function renderEditorAccessControlHtml(opts: {
    status?: string | null;
    visibility?: string | null;
    accessPassword?: string | null;
    scheduledAt?: string | null;
    timezone?: string;
    canUseApiOnly?: boolean;
    commercialVfs?: any;
    locale: string;
}): Promise<string> {
    const tpl = await fetchAsset('/admin/snippets/editor-access-control.html');
    const i18n = getAdminI18nSlice(opts.locale, ['common', 'editor']);
    const normStatus = (opts.status || 'draft').trim().toLowerCase() || 'draft';
    const normVis = normalizeContentVisibility(opts.visibility);
    const slotApiOnlyOption = opts.canUseApiOnly
        ? (() => {
            const apiOnlyTpl = getCommercialSnippet('editor-article-api-only.html', opts.commercialVfs);
            return apiOnlyTpl ? renderTemplate(apiOnlyTpl, { vis_api_only_selected: normVis === 'api_only' ? 'selected' : '' }, i18n) : '';
        })()
        : '';
    const hasExistingPassword = Boolean(String(opts.accessPassword || '').trim());
    return renderTemplate(tpl, {
        node_status: normStatus,
        status_published_selected: normStatus === 'published' ? 'selected' : '',
        status_draft_selected: normStatus === 'draft' ? 'selected' : '',
        status_scheduled_selected: normStatus === 'scheduled' ? 'selected' : '',
        node_visibility: normVis,
        vis_public_selected: normVis === 'public' ? 'selected' : '',
        vis_unlisted_selected: normVis === 'unlisted' ? 'selected' : '',
        slot_api_only_option: slotApiOnlyOption,
        vis_password_selected: normVis === 'password' ? 'selected' : '',
        vis_private_selected: normVis === 'private' ? 'selected' : '',
        scheduled_box_class: normStatus === 'scheduled' ? '' : 'hidden',
        scheduled_at: formatDatetimeLocalInput(opts.scheduledAt, opts.timezone),
        password_box_class: normVis === 'password' ? '' : 'hidden',
        access_password: '',
        access_password_has_existing: hasExistingPassword ? 'true' : 'false',
        access_password_placeholder: hasExistingPassword ? t(opts.locale, 'common.secret_keep_placeholder') : t(opts.locale, 'editor.access_password_placeholder'),
        access_password_hint: t(opts.locale, hasExistingPassword ? 'editor.access_password_keep_hint' : 'editor.access_password_new_hint')
    }, i18n);
}

export function formatStatusBadgeInfo(status: string, i18n: any): { badgeClass: string; badgeText: string } {
    const isScheduled = status === 'scheduled' || status.startsWith('scheduled:');
    const isPub = status === 'published';
    const isArchived = status === 'archived';
    const badgeClass = isScheduled
        ? 'list-pill list-pill-scheduled'
        : isPub
            ? 'list-pill list-pill-published'
            : isArchived
                ? 'list-pill list-pill-archived'
                : 'list-pill list-pill-draft';
    const badgeText = isScheduled
        ? (i18n.common?.status_scheduled || i18n.status_scheduled || i18n.scheduled_publish || 'Scheduled')
        : (isPub ? (i18n.common?.status_published || i18n.status_published || 'Published') : (isArchived ? (i18n.status_archived || 'Archived') : (i18n.common?.status_draft || i18n.status_draft || 'Draft')));
    return { badgeClass, badgeText };
}

export function resolveTranslationGroupDisplayValue(
    tgId: string,
    peerCount: number,
    isCustomName?: boolean
): string {
    const clean = String(tgId || '').trim();
    if (!clean) return '';
    if (!clean.startsWith('tg_') || peerCount > 0 || isCustomName) return clean;
    return '';
}

export function renderTranslationGroupOptionsHtml(
    groups: Array<{ id: string; name: string; locales?: string[]; isCustomName?: boolean }>,
    opts: {
        emptyLabel: string;
        deleteTitle: string;
        emptyHintId?: string;
        itemIdPrefix: string;
        onSelectFn: string;
        onDeleteFn: string;
    }
): string {
    if (!groups || groups.length === 0) {
        return `<div id="${escapeHtmlAttr(opts.emptyHintId || 'tg-empty-hint')}" class="px-3 py-2 text-xs text-[var(--admin-text-muted)] italic">${escapeHtmlAttr(opts.emptyLabel)}</div>`;
    }
    const emptyRow = `<div data-value="" data-label="${escapeHtmlAttr(opts.emptyLabel)}" data-search="" onclick="${opts.onSelectFn}('', '')" class="w-opt text-xs font-bold text-[var(--admin-text-muted)]">${escapeHtmlAttr(opts.emptyLabel)}</div>`;
    const rows = groups.map(g => {
        const localesArr = Array.isArray(g.locales) ? g.locales.filter(Boolean) : [];
        const localeTag = localesArr.length > 0 ? `(${localesArr.join(', ')})` : '';
        const subtitle = (g.name && g.name !== g.id) ? ` · ${g.name}` : '';
        const searchStr = `${g.id} ${g.name || ''} ${localesArr.join(' ')}`.toLowerCase();
        const safeId = escapeHtmlAttr(g.id);
        const safeJsId = escapeJsAttr(g.id);
        const safeLabel = escapeHtmlAttr(g.name || g.id);
        return `<div id="${opts.itemIdPrefix}${safeId}" data-value="${safeId}" data-label="${safeLabel}" data-search="${escapeHtmlAttr(searchStr)}" onclick="${opts.onSelectFn}(this.getAttribute('data-value') || '', this.getAttribute('data-label') || '')" class="w-opt text-xs font-medium flex items-center justify-between gap-2"><span class="min-w-0 flex-1 truncate flex items-center gap-1.5"><span class="font-mono font-semibold text-[var(--admin-text)] truncate">${safeId}</span>${localeTag ? `<span class="text-[11px] font-mono text-[var(--admin-accent-text)] shrink-0">${escapeHtmlAttr(localeTag)}</span>` : ''}${subtitle ? `<span class="text-[11px] text-[var(--admin-text-muted)] truncate">${escapeHtmlAttr(subtitle)}</span>` : ''}</span><button type="button" onclick="event.stopPropagation(); ${opts.onDeleteFn}('${safeJsId}')" class="text-[var(--admin-text-muted)] hover:text-red-500 shrink-0 cursor-pointer" title="${escapeHtmlAttr(opts.deleteTitle)}">${mi('delete', 'text-[14px]')}</button></div>`;
    });
    return [emptyRow, ...rows].join('');
}

export function serializePageContractContext(opts: {
    themeComponents?: any[];
    templatePages?: any[];
    datasetCollections?: any[];
    datasetSchemas?: any[];
    siteTaxonomy?: any;
    recentMedia?: Array<{ url: string; filename: string; alt: string }>;
    externalExtensions?: any[];
    slotQuotas?: Record<string, number | null>;
    mdComponents?: string[];
    existingRoutes?: Array<{ slug: string; path: string; title: string; locale: string }>;
    supportedLocales?: string[];
    currentPageType?: string;
    extIslandEnabled?: boolean;
    includeTemplateHtmlAndPreview?: boolean;
}) {
    const componentsPayload = (opts.themeComponents || []).map((comp: any) => {
        const cMeta = parseJson<Record<string, any>>(comp.metadata, {});
        const tplHtml = String(cMeta.template_html || cMeta.templateHtml || comp.template_html || '');
        const hasArticleSlot = hasTopLevelArticleContentSlot(tplHtml);
        const description = String(cMeta.description || comp.description || comp.summary || cMeta.summary || comp.title || comp.name || '').trim();
        const role = cMeta.role || comp.role || (hasArticleSlot ? 'article_content_slot' : undefined);
        const enrichedMeta: Record<string, any> = {
            ...cMeta,
            ...(description ? { description } : {}),
            ...(role ? { role } : {})
        };
        if (opts.includeTemplateHtmlAndPreview) {
            return {
                ...comp,
                ...(description ? { description } : {}),
                ...(role ? { role } : {}),
                metadata: enrichedMeta
            };
        }
        // PagesList only renders contract metadata, so strip raw template_html at SSR.
        const { template_html: _t1, templateHtml: _t2, ...cleanMeta } = enrichedMeta;
        return {
            slug: comp.slug,
            title: comp.title,
            summary: comp.summary || description,
            description,
            ...(role ? { role } : {}),
            metadata: cleanMeta
        };
    });

    const templatesPayload = (opts.templatePages || []).map((tp: any) => {
        const meta = parseJson<Record<string, any>>(tp.metadata, {});
        let blocks: any[] = Array.isArray(tp.blocks) ? tp.blocks : [];
        if (blocks.length === 0) {
            try {
                const raw = tp.content_raw ? JSON.parse(tp.content_raw) : meta.blocks;
                blocks = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.blocks) ? raw.blocks : []);
            } catch {
                blocks = Array.isArray(meta.blocks) ? meta.blocks : [];
            }
        }
        const isContentHole = (b: any) =>
            b && (b.component === '@slot:page_content' || b.component === 'slot:page_content' || b.id === '@slot:page_content');
        const occupiedSlots = Array.from(new Set(
            blocks.filter((b: any) => !isContentHole(b)).map((b: any) => String(b?.target_slot || 'main').trim()).filter(Boolean)
        ));
        const tplTg = String(tp.translation_group_id || meta?.translation_group_id || '').trim();
        const tplLocale = String(tp.locale || meta?.locale || '').trim();
        return {
            id: tp.id,
            slug: tp.slug,
            title: tp.title,
            ...(tplLocale ? { locale: tplLocale } : {}),
            ...(tplTg ? { translation_group: tplTg } : {}),
            occupied_slots: occupiedSlots,
            has_page_content_slot: blocks.some(isContentHole),
            ...(opts.includeTemplateHtmlAndPreview ? { blocks } : {})
        };
    });

    const datasetsPayload = {
        collections: opts.datasetCollections || [],
        schemas: opts.datasetSchemas || [],
        ...(opts.siteTaxonomy ? { siteTaxonomy: opts.siteTaxonomy } : {}),
        ...(Array.isArray(opts.recentMedia) ? { recentMedia: opts.recentMedia } : {}),
        ...(Array.isArray(opts.mdComponents) ? { mdComponents: opts.mdComponents } : {}),
        externalExtensions: opts.externalExtensions || [],
        extIslandEnabled: Boolean(opts.extIslandEnabled),
        slotQuotas: opts.slotQuotas || {},
        existingRoutes: Array.isArray(opts.existingRoutes) ? opts.existingRoutes : [],
        ...(Array.isArray(opts.supportedLocales) ? { supportedLocales: opts.supportedLocales } : {}),
        ...(opts.currentPageType ? { currentPageType: opts.currentPageType } : {})
    };

    return { componentsPayload, templatesPayload, datasetsPayload };
}

export async function renderContentTransferModalHtml(opts: {
    module: 'article' | 'micro' | 'page' | 'dataset';
    context: 'list' | 'editor';
    locale: string;
    collectionOptionsHtml?: string;
}): Promise<string> {
    const i18n = getAdminI18nSlice(opts.locale, ['content_transfer', 'articles', 'pages', 'datasets', 'common']);
    const tpl = await fetchAsset('/admin/modals/content-transfer-modal.html');

    const moduleLabelMap: Record<string, string> = {
        article: i18n.content_transfer?.module_article || 'Article',
        micro: i18n.content_transfer?.module_micro || 'Micro',
        page: i18n.content_transfer?.module_page || 'Page',
        dataset: i18n.content_transfer?.module_dataset || 'Dataset'
    };

    const renderGrantBox = (items: Array<{ id: string; label: string; checked?: boolean }>, notice: string) => {
        const checkboxes = items.map(it =>
            `<label class="inline-flex items-center space-x-1.5 cursor-pointer select-none">` +
            `<input type="checkbox" id="${escapeHtmlAttr(it.id)}"${it.checked ? ' checked' : ''} class="w-3.5 h-3.5 rounded accent-[var(--admin-accent)] border-[var(--admin-border)] cursor-pointer" />` +
            `<span>${escapeHtml(it.label)}</span></label>`
        ).join('');
        return `<div class="flex flex-wrap items-center justify-between gap-2">` +
            `<span class="text-[11px] font-bold text-[var(--admin-text-muted)] uppercase tracking-wider">${escapeHtml(i18n.articles?.contract_grant_domains_label || i18n.pages?.contract_grant_domains_label || '')}</span>` +
            `<div class="flex flex-wrap items-center gap-3 text-xs text-[var(--admin-text)]">${checkboxes}</div>` +
            `</div>` +
            `<div class="transfer-grant-lock-notice flex items-center space-x-1.5 text-[11px] text-[var(--admin-text-muted)]">` +
            `${mi('lock', 'text-[13px] text-amber-500 shrink-0')}` +
            `<span>${escapeHtml(notice)}</span></div>`;
    };

    let grantDomainsHtml = '';
    if (opts.module === 'article') {
        grantDomainsHtml = renderGrantBox([
            { id: 'article-contract-grant-meta', label: i18n.articles?.contract_grant_meta || '' },
            { id: 'article-contract-grant-seo', label: i18n.articles?.contract_grant_seo || '' },
            { id: 'article-contract-grant-content', label: i18n.articles?.contract_grant_content || '', checked: true }
        ], i18n.articles?.contract_forbidden_notice || '');
    } else if (opts.module === 'page') {
        grantDomainsHtml = renderGrantBox([
            { id: 'page-contract-grant-meta', label: i18n.pages?.contract_grant_meta || '' },
            { id: 'page-contract-grant-seo', label: i18n.pages?.contract_grant_seo || '' },
            { id: 'page-contract-grant-blocks', label: i18n.pages?.contract_grant_blocks || '', checked: true },
            { id: 'page-contract-grant-datasets', label: i18n.pages?.contract_grant_datasets || '', checked: true }
        ], i18n.pages?.contract_forbidden_notice || '');
    }

    const titleLabel = opts.module === 'page'
        ? (i18n.pages?.import_page_title_label || '')
        : (i18n.articles?.import_article_title_label || '');
    const titlePh = opts.module === 'page'
        ? (i18n.pages?.import_page_title_ph || '')
        : (i18n.articles?.import_article_title_ph || '');
    const slugLabel = opts.module === 'page'
        ? (i18n.pages?.import_page_slug_label || '')
        : (i18n.articles?.import_article_slug_label || '');
    const slugPh = opts.module === 'page'
        ? (i18n.pages?.import_page_slug_ph || '')
        : (i18n.articles?.import_article_slug_ph || '');
    const includePayloadLabel = opts.module === 'page'
        ? (i18n.pages?.contract_include_payload_label || '')
        : (i18n.articles?.contract_include_payload_label || '');

    return renderTemplate(tpl, {
        transfer_module: opts.module,
        transfer_ctx_mode: opts.context,
        transfer_module_label: moduleLabelMap[opts.module] || opts.module,
        transfer_grants_bar_class: grantDomainsHtml ? '' : 'hidden',
        transfer_grant_domains_html: grantDomainsHtml,
        transfer_list_only_class: opts.context === 'list' ? '' : 'hidden',
        transfer_editor_only_class: opts.context === 'editor' ? '' : 'hidden',
        transfer_collection_options_html: opts.collectionOptionsHtml || '',
        transfer_title_label: titleLabel,
        transfer_title_ph: titlePh,
        transfer_slug_label: slugLabel,
        transfer_slug_ph: slugPh,
        transfer_include_payload_label: includePayloadLabel
    }, i18n);
}

const SCHEMA_ALLOWED_INPUT_TYPES = new Set(['text', 'url', 'number', 'email', 'password', 'date', 'tel']);

/** Unified SSR schema field renderer (f.key || f.name) shared by ContentEditor and DatasetEditor. */
export function renderSchemaFieldsHtml(
    fields: any[],
    valuesMap: Record<string, any> = {},
    opts: {
        namePrefix?: string;
        idPrefix?: string;
        emptyHtml?: string;
        variant?: 'compact' | 'card';
    } = {}
): string {
    if (!Array.isArray(fields) || fields.length === 0) {
        return opts.emptyHtml || '';
    }
    const namePrefix = opts.namePrefix ?? '';
    const idPrefix = opts.idPrefix ?? '';
    const isCompact = opts.variant === 'compact';
    const labelCls = isCompact
        ? 'block text-[10px] font-bold text-stone-600 dark:text-stone-300 mb-0.5'
        : 'block text-xs font-bold text-stone-700 dark:text-stone-300 mb-1';
    const baseInputCls = isCompact
        ? 'w-full h-7 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-md px-2 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]'
        : 'w-full bg-stone-50 dark:bg-stone-950 border border-stone-300 dark:border-stone-700 rounded-xl px-3 py-2 text-xs font-semibold text-stone-800 dark:text-stone-100 outline-none focus:border-amber-500';
    const checkLabelCls = isCompact
        ? 'text-[11px] font-bold text-stone-600 dark:text-stone-300 cursor-pointer'
        : 'text-xs font-bold text-stone-700 dark:text-stone-300 cursor-pointer';

    return fields.map((f: any) => {
        if (!f || typeof f !== 'object') return '';
        const fieldKey = String(f.key || f.name || '').trim();
        if (!fieldKey) return '';
        const safeKey = escapeHtmlAttr(fieldKey);
        const safeLabel = escapeHtmlAttr(f.label || fieldKey);
        const safePlaceholder = escapeHtmlAttr(f.placeholder || (isCompact ? (f.label || fieldKey) : ''));
        const reqMark = f.required ? '<span class="text-red-500 font-bold ml-0.5">*</span>' : '';
        const reqAttr = f.required ? 'required' : '';
        const val = valuesMap[fieldKey] !== undefined ? valuesMap[fieldKey] : (f.default ?? '');
        const fieldName = `${namePrefix}${safeKey}`;
        const fid = idPrefix ? `${idPrefix}${safeKey}` : `schema_field_${safeKey}`;
        const keyHint = isCompact ? ` <span class="font-mono text-stone-400 font-normal">(${safeKey})</span>` : '';
        const labelHtml = `<label class="${labelCls}" for="${fid}">${safeLabel}${keyHint}${reqMark}</label>`;

        if (f.type === 'textarea') {
            return `<div>${labelHtml}<textarea id="${fid}" name="${fieldName}" ${reqAttr} placeholder="${safePlaceholder}" class="${baseInputCls} ${isCompact ? '!h-16 py-1.5' : 'h-24'} resize-none leading-relaxed">${escapeHtmlAttr(String(val ?? ''))}</textarea></div>`;
        }
        if (f.type === 'select' && Array.isArray(f.options)) {
            const optionsHtml = f.options.map((opt: any) => {
                const oVal = opt && typeof opt === 'object' ? (opt.value ?? opt.label ?? '') : opt;
                const oLbl = opt && typeof opt === 'object' ? (opt.label || opt.value || '') : opt;
                return `<option value="${escapeHtmlAttr(String(oVal))}" ${String(oVal) === String(val) ? 'selected' : ''}>${escapeHtmlAttr(String(oLbl))}</option>`;
            }).join('');
            return `<div>${labelHtml}<edge-select id="${fid}" name="${fieldName}" class="${baseInputCls} ${isCompact ? '' : 'p-2.5'}">${optionsHtml}</edge-select></div>`;
        }
        if (f.type === 'boolean') {
            const checkedAttr = (val === true || val === 'true' || val === 1 || val === '1') ? 'checked' : '';
            return `<div class="flex items-center space-x-2 ${isCompact ? 'pt-1' : 'pt-2'}"><input type="hidden" name="${namePrefix}__bool_${safeKey}" value="1" /><input type="checkbox" id="${fid}" name="${fieldName}" value="true" ${checkedAttr} class="rounded text-amber-600 focus:ring-0 cursor-pointer w-4 h-4" /><label class="${checkLabelCls}" for="${fid}">${safeLabel}${reqMark}</label></div>`;
        }
        const safeType = SCHEMA_ALLOWED_INPUT_TYPES.has(String(f.type || '')) ? String(f.type) : 'text';
        return `<div>${labelHtml}<input type="${safeType}" id="${fid}" name="${fieldName}" value="${escapeHtmlAttr(String(val ?? ''))}" ${reqAttr} placeholder="${safePlaceholder}" class="${baseInputCls}" /></div>`;
    }).join('');
}
