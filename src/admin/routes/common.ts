import type { Context, Hono } from 'hono';
import type { AppHonoEnv, SaveEntityResult } from '../../engine';
import {
    createHookContext,
    findActiveSites,
    findUserAdminSites,
    findPublishedTheme,
    getAdminLocale,
    getUserTimezone,
    parseDateTimeLocalInZoneToUtcIso,
    isSystemInstalled,
    getSharedPluginEngine,
    isLicenseFeatureGranted,
    getTranslationGroupsData,
    t,
    DEFAULT_DEV_HOST,
    normalizeRoutePath,
    normalizeContentSlug,
    normalizeEntitySlug,
    normalizeOptionalSortOrder,
    inspectSpecialRoute,
    normalizeContentVisibility,
    escapeHtml,
    escapeHtmlAttr,
    parseJson,
    getRequestDb,
    getRawD1Database
} from '../../engine';
import { renderStatusMessage, renderStatusBadge } from './common-ui';

export * from './common-ui';
export { escapeHtml, escapeHtmlAttr, parseJson };

const installedDbSet = new WeakSet<object>();

export { getSharedPluginEngine };

export function resetSystemInstalledCache(db?: any): void {
    if (db) {
        const raw = (getRawD1Database(db) || db) as object;
        installedDbSet.delete(raw);
    }
}

export async function checkSystemInstalledCached(db: any): Promise<boolean> {
    if (!db) return false;
    const rawKey = (getRawD1Database(db) || db) as object;
    if (installedDbSet.has(rawKey)) return true;
    const installed = await isSystemInstalled(db);
    if (installed) {
        installedDbSet.add(rawKey);
    }
    return installed;
}

export function hasCommercialFeature(c: Context<AppHonoEnv>, feature: string = 'cms:*'): boolean {
    const isBuildCommunity = typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community';
    if (isBuildCommunity) return false;

    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    if (!pluginEngine.hasCommercialPlugins()) return false;

    const licenseResult = c.get('licenseResult' as any);
    if (!licenseResult || !licenseResult.valid) {
        return false;
    }

    const features: string[] = Array.isArray(licenseResult.features)
        ? licenseResult.features
        : (Array.isArray(licenseResult.payload?.limits?.features) ? licenseResult.payload.limits.features : []);

    return isLicenseFeatureGranted(features, feature);
}

export function initAdminPluginEngine(c: Context<AppHonoEnv>) {
    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    c.set('pluginEngine', pluginEngine);
    return pluginEngine;
}

export async function getAdminRouteContext(c: Context<AppHonoEnv>, preloadedSites?: any[]) {
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const user = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin');
    const siteId = c.get('siteId');
    const locale = getAdminLocale(c);
    const canUseFeature = (feature: string = 'cms:*') => hasCommercialFeature(c, feature);
    const commercialVfs = (c.get('commercialVfs' as any) ?? null) as any;

    const tDbStart = performance.now();
    const sites = preloadedSites || (
        isSuperAdmin
            ? await findActiveSites(db)
            : (user?.id ? await findUserAdminSites(db, user.id) : await findActiveSites(db))
    );
    if (!preloadedSites) {
        const timing = c.get('serverTiming' as any) as any;
        if (timing?.add) timing.add('db_sites', performance.now() - tDbStart);
    }
    const activeSite = (siteId ? sites.find(s => s.id === siteId) : sites[0]) || sites[0];
    const activeSiteId = activeSite?.id || '';
    const currentDomain = activeSite?.primary_domain || DEFAULT_DEV_HOST;
    const requestHost = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;

    return {
        db,
        user,
        currentUser: user,
        isSuperAdmin: Boolean(isSuperAdmin),
        siteId,
        locale,
        canUseFeature,
        commercialVfs,
        sites,
        activeSite,
        activeSiteId,
        currentSiteId: activeSiteId,
        currentDomain,
        requestHost,
        autoClaimedDomain: String(c.get('autoClaimedDomain' as any) || ''),
        cfAccessEmail: c.get('cfAccessEmail') || '',
        cfAccessTeam: c.get('cfAccessTeam') || '',
        csrfToken: String(c.get('adminCsrfToken' as any) || '')
    };
}

export const parseNodeMetadata = (metadata: unknown): Record<string, any> => parseJson<Record<string, any>>(metadata, {});

export function extractNodeCategory(metaObj: Record<string, any>, fallback = ''): string {
    const raw = metaObj && typeof metaObj.category === 'string' ? metaObj.category.trim() : '';
    return (raw && raw !== '/') ? raw : fallback;
}

export function parseEntityIds(input: unknown): string[] {
    if (Array.isArray(input)) return input;
    if (typeof input === 'string') {
        try {
            const parsed = JSON.parse(input);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

export async function extractReqEntityIds(c: Context<any>): Promise<string[]> {
    const isJson = Boolean(c.req.header('content-type')?.includes('application/json'));
    const body = isJson ? await c.req.json().catch(() => ({})) : await c.req.parseBody().catch(() => ({}));
    return parseEntityIds((body as any).ids);
}

export async function runAdminPipeline<TData = any, TResult = any>(
    c: Context<AppHonoEnv>,
    action: string,
    data: TData,
    siteId?: string
): Promise<TResult> {
    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    const txContext = createHookContext<TData, TResult>({ action, data, c, siteId });
    return pluginEngine.runPipeline(txContext);
}

export async function handleSaveEntity(c: Context<AppHonoEnv>) {
    const formData = await c.req.parseBody();
    const locale = getAdminLocale(c);
    const ctx = await getAdminRouteContext(c);

    const id = formData.id as string;
    const isEdit = formData.is_edit === 'true';
    const formSiteId = (formData.site_id as string || '').trim();
    const resolvedCtxSiteId = ctx.activeSiteId || c.get('siteId') || '';
    if (formSiteId && resolvedCtxSiteId && formSiteId !== resolvedCtxSiteId) {
        return renderStatusMessage(c, t(locale, 'common.site_context_mismatch'), 'error', 409);
    }
    const siteId = formSiteId || resolvedCtxSiteId;
    const targetSite = (siteId ? ctx.sites.find((s: any) => s.id === siteId) : ctx.activeSite) || ctx.activeSite;
    const siteDefaultLocale = targetSite?.default_locale || 'zh-CN';

    const type = (formData.type as any) || 'article';
    const title = (formData.title as string) || '';
    const rawSlug = (formData.slug as string || '').trim();
    const preCheck = rawSlug ? inspectSpecialRoute(rawSlug, null, locale) : null;
    const slugKind = type === 'page' ? 'page' : (type === 'micro' ? 'micro' : 'article');
    // Keep exact dotted system paths intact when forbidden so save services return a clean route validation error.
    const cleanSlug = (preCheck && preCheck.level === 'forbidden')
        ? (preCheck.normPath.startsWith('/') ? preCheck.normPath.slice(1) : preCheck.normPath)
        : normalizeContentSlug(rawSlug, slugKind);

    const nodeLocale = ((formData.locale as string) || '').trim() || siteDefaultLocale;
    const progress = formData.progress !== undefined && formData.progress !== null ? String(formData.progress).trim() : '';
    const status = typeof formData.status === 'string' && formData.status.trim() ? (formData.status.trim() as any) : undefined;
    const summary = ((formData.summary as string) || '').trim();
    const contentRaw = (formData.content_raw as string) || '';
    const commitMessage = (formData.commit_message as string || '').trim();

    const metadata: Record<string, any> = {};
    const hasCategoryField = Object.prototype.hasOwnProperty.call(formData, 'meta_category')
        || Object.prototype.hasOwnProperty.call(formData, 'category');
    if (hasCategoryField && type !== 'page') {
        const rawCat = (formData.meta_category !== undefined ? String(formData.meta_category) : String(formData.category)).trim();
        metadata.category = rawCat === '/' ? '' : rawCat;
    }
    const srcUrl = formData.meta_source_url !== undefined
        ? formData.meta_source_url
        : (formData.link !== undefined ? formData.link : formData.source_url);
    if (srcUrl !== undefined && type !== 'micro') {
        const cleanSrc = String(srcUrl || '').trim();
        if (cleanSrc) metadata.source_url = cleanSrc;
        else delete metadata.source_url;
    }
    if (formData.meta_page_type) metadata.page_type = formData.meta_page_type;
    if (formData.meta_template_page_id !== undefined) {
        const cleanTplId = String(formData.meta_template_page_id || '').trim();
        if (cleanTplId) {
            metadata.template_page_id = cleanTplId;
        } else {
            delete metadata.template_page_id;
        }
    }
    const metaDirectFields = ['redirect_url', 'redirect_code', 'canonical_url', 'robots', 'og_image'];
    for (const f of metaDirectFields) {
        if (formData[`meta_${f}`] !== undefined) {
            const val = typeof formData[`meta_${f}`] === 'string' ? String(formData[`meta_${f}`]).trim() : formData[`meta_${f}`];
            if (val !== '' && val !== null) metadata[f] = val;
            else delete metadata[f];
        }
    }
    const hasCoverField = Object.prototype.hasOwnProperty.call(formData, 'cover_image_url')
        || Object.prototype.hasOwnProperty.call(formData, 'meta_cover_image_url');
    const rawCoverVal = formData.cover_image_url !== undefined ? formData.cover_image_url : formData.meta_cover_image_url;
    const coverImageUrl = hasCoverField ? String(rawCoverVal || '').trim() : undefined;
    if (formData.meta_og_use_first_image === '1' || formData.meta_og_use_first_image === 'true') {
        metadata.og_use_first_image = true;
    } else if (type === 'article') {
        delete metadata.og_use_first_image;
    }
    if (formData.meta_tags !== undefined) {
        const parsedTags = String(formData.meta_tags || '').split(/[,，]+/).map(t => t.trim()).filter(Boolean);
        if (parsedTags.length > 0) {
            metadata.tags = Array.from(new Set(parsedTags));
        } else {
            delete metadata.tags;
        }
    }
    if (formData.meta_keywords !== undefined) {
        const parsedKeywords = String(formData.meta_keywords || '').split(/[,，]+/).map(k => k.trim()).filter(Boolean);
        if (parsedKeywords.length > 0) {
            metadata.keywords = Array.from(new Set(parsedKeywords));
        } else {
            delete metadata.keywords;
        }
    }
    if (formData.meta_aliases !== undefined) {
        const rawAliases = String(formData.meta_aliases || '').trim();
        if (rawAliases) {
            metadata.aliases = rawAliases.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
        } else {
            delete metadata.aliases;
        }
    }
    if (formData.meta_sort_order !== undefined) {
        const parsedSortOrder = normalizeOptionalSortOrder(formData.meta_sort_order);
        if (parsedSortOrder !== undefined) metadata.sort_order = parsedSortOrder;
        else delete metadata.sort_order;
    }
    if (formData.meta_schema_type) metadata.schema_type = formData.meta_schema_type;
    if (formData.metadata_fields_json) {
        try {
            metadata.fields = typeof formData.metadata_fields_json === 'string'
                ? JSON.parse(formData.metadata_fields_json)
                : formData.metadata_fields_json;
        } catch {}
    }
    const schemaSlug = String(formData.meta_schema_type || '').trim();
    const schemaBoolKeys = new Set<string>();
    for (const key of Object.keys(formData)) {
        if (key.startsWith('meta___bool_')) {
            schemaBoolKeys.add(key.slice('meta___bool_'.length));
        }
    }
    if (schemaSlug && targetSite?.id) {
        const theme = await findPublishedTheme(ctx.db, targetSite.id).catch(() => null);
        const schemaDef = (theme?.metadata?.schemas || []).find((s: any) => s?.slug === schemaSlug || s?.id === schemaSlug);
        const schemaFields: any[] = Array.isArray(schemaDef?.fields) ? schemaDef.fields : [];
        for (const sf of schemaFields) {
            if (sf?.type === 'boolean' && (sf.key || sf.name)) {
                schemaBoolKeys.add(String(sf.key || sf.name).trim());
            }
        }
    }
    for (const boolKey of schemaBoolKeys) {
        const rawBool = String(formData[`meta_${boolKey}`] ?? '').trim();
        metadata[boolKey] = rawBool === 'true' || rawBool === '1' || rawBool === 'on';
    }
    const explicitlyClearedMetaKeys = new Set(['category', 'source_url', 'tags', 'keywords', 'aliases', 'sort_order', 'template_page_id', 'cover_image_url', ...metaDirectFields]);
    Object.keys(formData).forEach(key => {
        if (!key.startsWith('meta_') || key.startsWith('meta___bool_')) return;
        const cleanKey = key.slice('meta_'.length);
        if (explicitlyClearedMetaKeys.has(cleanKey) || schemaBoolKeys.has(cleanKey)) return;
        const rawVal = formData[key];
        const trimmedVal = typeof rawVal === 'string' ? rawVal.trim() : rawVal;
        if (trimmedVal === '' || trimmedVal === null || trimmedVal === undefined) {
            delete metadata[cleanKey];
        } else if (metadata[cleanKey] === undefined) {
            metadata[cleanKey] = trimmedVal;
        }
    });

    let finalTitle = title;
    let finalSlug = cleanSlug;
    const finalProgress = progress;
    let finalType = type;

    if (type === 'micro') {
        finalType = 'micro';
        if (!contentRaw.trim() && !finalTitle.trim()) {
            const isHtmx = Boolean(c.req.header('HX-Request'));
            const acceptsJson = !isHtmx || Boolean(c.req.header('accept')?.includes('application/json'));
            const valMsg = t(locale, 'editor.at_least_one_field');
            if (acceptsJson) {
                return c.json({ success: false, error: valMsg }, 400);
            }
            return c.html(await renderStatusBadge(valMsg, 'text-red-500'), 400);
        }
        if (!finalTitle.trim()) {
            if (contentRaw.trim()) {
                const stripMdChars = (str: string) => Array.from(str).filter(ch => !'\r\n#*`'.includes(ch)).join('').trim();
                finalTitle = stripMdChars(contentRaw.slice(0, 24)) || t(locale, 'micro.title');
            } else {
                finalTitle = t(locale, 'micro.title');
            }
        }
        if (!finalSlug) {
            finalSlug = normalizeEntitySlug('', 'micro');
        }
    } else if (type === 'page' && !finalSlug) {
        finalSlug = normalizeEntitySlug('', 'page');
    }

    const pipelineAction =
        type === 'page'
            ? 'PAGE_SAVE'
            : type === 'micro'
              ? 'MICRO_SAVE'
              : 'ARTICLE_SAVE';

    const acceptsJson = !c.req.header('HX-Request') || Boolean(c.req.header('accept')?.includes('application/json'));
    const cardCls = 'px-4 py-2 rounded-xl shadow-lg border block ';
    const okCls = 'text-amber-700 bg-amber-50 border-amber-200';
    const respond = async (jsonObj: any, badgeMsg: string, badgeClass: string, status = 200) =>
        acceptsJson ? c.json(jsonObj, status as any) : c.html(await renderStatusBadge(badgeMsg, cardCls + badgeClass), status as any);

    try {
        const timeZone = getUserTimezone(c.get('user'), c.get('site'));
        const rawTgInput = formData.translation_group_id;
        const hasPubInput = formData.published_at !== undefined;
        const rawPublishedAt = hasPubInput ? String(formData.published_at).trim() : '';
        const resolvedPublishedAt = rawPublishedAt || (hasPubInput ? null : undefined);
        const result = await runAdminPipeline<any, SaveEntityResult>(c, pipelineAction, {
            id,
            siteId,
            slug: finalSlug,
            type: finalType,
            translationGroupId: rawTgInput !== undefined ? (String(rawTgInput).trim() || null) : undefined,
            locale: nodeLocale,
            title: finalTitle,
            summary,
            ...(coverImageUrl !== undefined ? { coverImageUrl } : {}),
            contentRaw,
            progress: finalProgress,
            status,
            visibility: normalizeContentVisibility(formData.visibility),
            publishedAt: resolvedPublishedAt,
            timezone: timeZone,
            expectedVersionId: formData.expected_version_id !== undefined ? String(formData.expected_version_id || '').trim() || undefined : undefined,
            expectedUpdatedAt: formData.expected_updated_at !== undefined ? String(formData.expected_updated_at || '').trim() || undefined : undefined,
            commitMessage,
            metadata,
            isEdit
        }, siteId);

        const noticesPayload = result.notices && result.notices.length > 0 ? { notices: result.notices } : {};
        if (isEdit) {
            if (result.unchanged) {
                const msg = t(locale, 'editor.no_changes_detected');
                return respond({ success: true, unchanged: true, message: msg, versionNumber: result.versionNumber, versionId: result.versionId, slug: result.slug, rawSlug: finalSlug, id: result.id, ...noticesPayload }, `ℹ️ ${msg}`, 'text-amber-600 bg-amber-50 border-amber-200');
            }
            const msg = t(locale, 'articles.save_success_version', { version: result.versionNumber });
            return respond({ success: true, unchanged: false, message: msg, versionNumber: result.versionNumber, versionId: result.versionId, slug: result.slug, rawSlug: finalSlug, id: result.id, ...noticesPayload }, msg, okCls);
        } else {
            const redirectTarget = type === 'page' ? '/admin/pages' : (type === 'micro' ? '/admin/micros' : '/admin/articles');
            c.header('HX-Redirect', redirectTarget);
            const msg = t(locale, 'articles.save_success_redirect');
            return respond({ success: true, isNew: true, redirectUrl: redirectTarget, message: msg, versionId: result.versionId, slug: result.slug, rawSlug: finalSlug, id: result.id, ...noticesPayload }, msg, okCls);
        }
    } catch (err: any) {
        console.error('Save node action error:', err);
        const rawCode = String(err?.message || '');
        const statusCode = /conflict|occupied|exists|TRANSLATION_GROUP_LOCALE_CONFLICT/i.test(rawCode) ? 409 : 400;
        const localizedCodeMap: Record<string, string> = {
            INLINE_API_PICK_REQUIRED: 'pages.err_inline_api_pick_required',
            INLINE_API_INVALID_SYNTAX: 'pages.err_inline_api_invalid_syntax',
            MULTIPLE_PAGE_PAGINATION_BLOCKS_FORBIDDEN: 'pages.err_multiple_pagination_blocks',
            INVALID_PAGE_PARAM: 'pages.err_invalid_page_param',
            PAGE_PARAM_NOT_ALLOWED_FOR_TYPE: 'pages.err_page_param_not_allowed_for_type',
            MULTIPLE_PAGE_PARAMS_FORBIDDEN: 'pages.err_multiple_page_params_forbidden'
        };
        const mappedKey = localizedCodeMap[rawCode];
        const localizedReason = mappedKey ? t(locale, mappedKey) : (rawCode || t(locale, 'common.error'));
        const errMsg = t(locale, 'articles.save_rejected', { reason: localizedReason });
        return respond({
            success: false,
            error: localizedReason,
            ...(mappedKey ? { errorCode: rawCode } : {})
        }, errMsg, 'text-red-600 bg-red-50 border-red-200', statusCode);
    }
}

export function resolveAdminErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 500 {
    const msg = String((err as any)?.message || err || '');
    if (/FORBIDDEN|UNAUTHORIZED|LICENSE_/i.test(msg)) return 403;
    if (/NOT_FOUND/i.test(msg)) return 404;
    if (/CONFLICT|occupied|exists|VERSION_CONFLICT/i.test(msg)) return 409;
    if (/INVALID|REQUIRED|EXCEEDED|EMPTY|CANNOT_|VALIDATION|CONTRACT_VIOLATION|JSON|SyntaxError|BAD_REQUEST|UNSUPPORTED_LOCALE|REDIRECT_LOOP/i.test(msg) || (err instanceof SyntaxError)) return 400;
    return 500;
}

export const createDeleteRouteHandler = (action: string) => async (c: Context<AppHonoEnv>) => {
    try {
        await runAdminPipeline(c, action, { id: c.req.param('id') });
        c.header('HX-Trigger', 'walnut:refresh-list');
        return c.body(null, 200);
    } catch (err: any) {
        const status = resolveAdminErrorStatus(err);
        if (status >= 500) console.error(`${action} execution error:`, err);
        return c.json({ success: false, error: err?.message || 'Delete failed' }, status);
    }
};

export const createBatchSoftDeleteHandler = () => async (c: Context<AppHonoEnv>) => {
    const ids = await extractReqEntityIds(c);
    if (!ids.length) {
        return c.json({ success: false, error: t(getAdminLocale(c), 'common.no_items_selected') }, 400);
    }
    if (ids.length > 45) {
        return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 45 items per batch' }, 422);
    }
    try {
        await runAdminPipeline(c, 'CONTENT_BATCH_SOFT_DELETE', { ids });
        return c.json({ success: true, count: ids.length });
    } catch (err: any) {
        return c.json({ error: err.message }, resolveAdminErrorStatus(err));
    }
};

export const createBatchCategoryHandler = () => async (c: Context<AppHonoEnv>) => {
    const formData = await c.req.parseBody();
    const rawCategory = formData.category !== undefined ? String(formData.category) : '';
    const category = rawCategory.trim() === '/' ? '' : rawCategory.trim();
    const ids = parseEntityIds(formData.ids);
    if (!ids.length) {
        return c.json({ success: false, error: t(getAdminLocale(c), 'common.no_items_selected') }, 400);
    }
    if (ids.length > 45) {
        return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 45 items per batch' }, 422);
    }
    try {
        await runAdminPipeline(c, 'NODE_BATCH_SET_CATEGORY', { ids, category });
        return c.json({ success: true, count: ids.length, category });
    } catch (err: any) {
        return c.json({ error: err.message }, resolveAdminErrorStatus(err));
    }
};

export const createBatchPrefixReplaceHandler = () => async (c: Context<AppHonoEnv>) => {
    const formData = await c.req.parseBody();
    const fromPrefix = String(formData.from_prefix ?? formData.fromPrefix ?? '').trim();
    const toPrefix = String(formData.to_prefix ?? formData.toPrefix ?? '').trim();
    const preserveRaw = String(formData.preserve_aliases ?? formData.preserveAliases ?? 'true').trim().toLowerCase();
    const preserveAliases = preserveRaw !== 'false' && preserveRaw !== '0' && preserveRaw !== 'off';
    const ids = parseEntityIds(formData.ids);
    if (!ids.length) {
        return c.json({ success: false, error: t(getAdminLocale(c), 'common.no_items_selected') }, 400);
    }
    if (ids.length > 20) {
        return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 20 items per batch' }, 422);
    }
    if (!fromPrefix.replace(/^\/+|\/+$/g, '') && !toPrefix.replace(/^\/+|\/+$/g, '')) {
        return c.json({ success: false, error: t(getAdminLocale(c), 'common.prefix_replace_empty_error') }, 400);
    }
    try {
        const res = await runAdminPipeline<any, { updatedCount: number; skippedCount: number }>(
            c,
            'NODE_BATCH_REPLACE_PREFIX',
            { ids, fromPrefix, toPrefix, preserveAliases }
        );
        return c.json({ success: true, updatedCount: res.updatedCount, skippedCount: res.skippedCount });
    } catch (err: any) {
        const msg = String(err?.message || 'Batch prefix replace failed');
        const status = /CONFLICT|occupied|exists|PREFIX_REPLACE/i.test(msg) ? 409 : 400;
        return c.json({ success: false, error: msg }, status);
    }
};

export const createExportSelectedHandler = (type: string) => async (c: Context<AppHonoEnv>) => {
    const siteId = c.get('siteId') || '';
    const ids = (c.req.query('ids') || '').split(',').filter(Boolean);
    if (!ids.length) return c.text(t(getAdminLocale(c), 'common.no_items_selected'), 400);
    try {
        const { items } = await runAdminPipeline<any, { items: any[]; count: number }>(c, 'CONTENT_BATCH_EXPORT', { siteId, ids, type });
        c.header('Content-Type', 'application/json; charset=utf-8');
        c.header('Content-Disposition', `attachment; filename="${type}s-export-${Date.now()}.json"`);
        return c.json(items);
    } catch (err: any) {
        const status = err instanceof SyntaxError ? 400 : resolveAdminErrorStatus(err);
        return c.json({ success: false, error: err?.message || 'Export failed' }, status);
    }
};

export const createBatchImportHandler = (defaultType: string) => async (c: Context<AppHonoEnv>) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json();
        const rawItems = Array.isArray(body)
            ? body
            : (Array.isArray(body?.items)
                ? body.items
                : (body && typeof body === 'object' ? [body] : null));
        if (!Array.isArray(rawItems) || !rawItems.length) {
            return c.json({ success: false, error: t(getAdminLocale(c), 'editor.import_empty') }, 400);
        }
        if (rawItems.length > 15) {
            return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 15 items per batch' }, 422);
        }
        const items = defaultType === 'page'
            ? rawItems.map((it: any) => {
                if (it && Array.isArray(it.page_payload) && !it.content && !it.content_raw && !it.metadata?.blocks) {
                    return { ...it, content_raw: JSON.stringify(it.page_payload), metadata: { ...(it.metadata || {}), blocks: it.page_payload } };
                }
                if (it && Array.isArray(it.blocks) && !it.content && !it.content_raw && !it.metadata?.blocks) {
                    return { ...it, content_raw: JSON.stringify(it.blocks), metadata: { ...(it.metadata || {}), blocks: it.blocks } };
                }
                return it;
            })
            : rawItems;
        const conflictStrategy = body?.conflictStrategy === 'upsert' || body?.conflict_strategy === 'upsert' ? 'upsert' : 'skip';
        const statusMode = (body?.statusMode === 'draft' || body?.status_mode === 'draft') ? 'draft' : 'preserve';
        const res = await runAdminPipeline<any, { count: number; skippedCount?: number; code?: string; nextCursor?: number }>(c, 'CONTENT_BATCH_IMPORT', { siteId, items, defaultType, conflictStrategy, statusMode });
        if (res.code === 'SOFT_CPU_LIMIT') {
            return c.json({ success: false, code: 'SOFT_CPU_LIMIT', nextCursor: res.nextCursor, count: res.count, skippedCount: res.skippedCount || 0 }, 422);
        }
        return c.json({ success: true, count: res.count, skippedCount: res.skippedCount || 0 });
    } catch (err: any) {
        const status = err instanceof SyntaxError ? 400 : resolveAdminErrorStatus(err);
        return c.json({ success: false, error: err?.message || 'Import failed' }, status);
    }
};

export async function handleCreateFromJsonRequest(
    c: Context<AppHonoEnv>,
    entityLabel: 'article' | 'page',
    invalidJsonKey: string,
    executePipeline: (siteId: string, payload: Record<string, any>, grantedDomains: unknown) => Promise<Record<string, any>>
) {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const body = await c.req.json();
        const requestedSiteId = body?.expected_site_id || body?.expectedSiteId;
        if (requestedSiteId && String(requestedSiteId) !== siteId) {
            return c.json({ success: false, error: t(locale, 'common.site_context_mismatch') || 'Site context mismatch' }, 409);
        }
        const payload = (body && typeof body.payload === 'object' && body.payload !== null && !Array.isArray(body.payload))
            ? body.payload
            : body;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return c.json({ success: false, error: t(locale, invalidJsonKey) }, 400);
        }
        const grantedDomains = body?.grantedDomains ?? body?.granted_domains;
        const result = await executePipeline(siteId, payload, grantedDomains);
        return c.json(result);
    } catch (err: any) {
        const msg = String(err?.message || `Failed to create ${entityLabel} from JSON`);
        const status = (msg.includes('UNAUTHORIZED') || msg.includes('FORBIDDEN'))
            ? 403
            : (/conflict|occupied|exists/i.test(msg) ? 409 : 400);
        return c.json({ success: false, error: msg }, status);
    }
}

export function mountTranslationGroupRoutes(router: Hono<AppHonoEnv>, entityType: 'article' | 'page'): void {
    router.get('/api/translation-groups', async (c) =>
        c.json({ groups: await getTranslationGroupsData(getRequestDb(c, 'first-primary') ?? c.env.DB, c.get('siteId') || '', entityType) })
    );

    router.post('/api/translation-groups/create', async (c) => {
        const siteId = c.get('siteId') || '';
        const name = String((await c.req.parseBody()).name || '').trim();
        if (!name) return c.json({ success: false, error: t(getAdminLocale(c), 'editor.group_name_required') }, 400);
        try {
            const { id } = await runAdminPipeline<any, { id: string }>(c, 'TRANSLATION_GROUP_CREATE', { siteId, name, entityType });
            return c.json({ success: true, group: { id, name } });
        } catch (err: any) {
            return c.json({ success: false, error: err?.message || 'Error' }, resolveAdminErrorStatus(err));
        }
    });

    router.delete('/api/translation-groups/delete/:id', async (c) => {
        try {
            await runAdminPipeline(c, 'TRANSLATION_GROUP_DELETE', { siteId: c.get('siteId') || '', groupId: c.req.param('id'), entityType });
            return c.json({ success: true });
        } catch (err: any) {
            return c.json({ success: false, error: err?.message || 'Error' }, resolveAdminErrorStatus(err));
        }
    });

    router.post('/api/translation-groups/join', async (c) => {
        const body = await c.req.parseBody();
        if (!body.id || !body.group_id) return c.json({ success: false, error: t(getAdminLocale(c), 'common.missing_params') }, 400);
        try {
            await runAdminPipeline(c, 'TRANSLATION_GROUP_JOIN', { id: body.id, groupId: body.group_id });
            return c.json({ success: true });
        } catch (err: any) {
            const msg = String(err?.message || 'Failed to join translation group');
            const status = /conflict|occupied|exists|TRANSLATION_GROUP_LOCALE_CONFLICT/i.test(msg) ? 409 : 400;
            return c.json({ success: false, error: msg }, status);
        }
    });

    router.post('/api/translation-groups/leave', async (c) => {
        const body = await c.req.parseBody();
        if (!body.id) return c.json({ success: false, error: t(getAdminLocale(c), 'common.missing_params') }, 400);
        try {
            await runAdminPipeline(c, 'TRANSLATION_GROUP_LEAVE', { id: body.id });
            return c.json({ success: true });
        } catch (err: any) {
            return c.json({ success: false, error: err?.message || 'Error' }, resolveAdminErrorStatus(err));
        }
    });
}
