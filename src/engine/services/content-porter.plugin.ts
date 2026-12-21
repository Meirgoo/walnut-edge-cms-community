import type { WalnutPlugin, IPluginEngine, HookContext } from '../types';
import {
    findContentEntitiesByIdsForExport,
    findActiveNodeIdBySlugInTable,
    rebuildSiteSitemapRoute,
    purgeEdgeAndZoneCache,
    buildSiteFeedAndSystemPaths,
    markRoutesDirtyByDependency,
    normalizeContentVisibility
} from '../core/dal';
import { normalizeContentSlug, normalizeOptionalSortOrder } from '../../shared/content-rules';
import { extractLegacyCoverImageInput, resolveLegacyCoverImageUrl, resolveLegacyMaturityToProgress, stripLegacyCoverImageField } from '../../shared/legacy-adapters';
import { parseUtcDate } from '../core/i18n';
import { resolveActiveSiteId, assertAdminUser, assertSiteAdmin } from './common.helper';

export interface ContentBatchExportInput {
    siteId?: string;
    ids: string[];
    type?: string;
}

export interface ContentBatchExportResult {
    success: boolean;
    items: Array<{
        id: string;
        slug: string;
        title: string;
        type: string;
        locale: string;
        summary?: string;
        content: string;
        metadata: Record<string, any>;
        published_at?: string | null;
        created_at?: string | null;
        updated_at?: string | null;
    }>;
    count: number;
}

export interface ContentBatchImportInput {
    siteId?: string;
    items: any[];
    defaultType?: 'article' | 'page' | 'micro';
    conflictStrategy?: 'skip' | 'upsert';
    statusMode?: 'preserve' | 'draft';
}

export interface ContentBatchImportResult {
    success: boolean;
    count: number;
    skippedCount?: number;
    failedCount: number;
    errors: string[];
}

function normalizeNaiveUtcIso(val: unknown): string | null | undefined {
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(val.trim())) {
        return parseUtcDate(val)?.toISOString() || val;
    }
    return val as string | null | undefined;
}

function normalizeLegacyPorterItem(raw: Record<string, any>, index: number, defaultType: 'article' | 'page' | 'micro', siteDefaultLocale = 'zh-CN') {
    const itemType = (raw.type || defaultType) as 'article' | 'page' | 'micro' | string;
    const title = String(raw.title || raw.name || '').trim();
    const rawSlugStr = String(raw.slug || '').trim();
    const slugKind = itemType === 'page' ? 'page' : (itemType === 'micro' ? 'micro' : 'article');
    const normSlug = rawSlugStr ? normalizeContentSlug(rawSlugStr, slugKind) : '';
    const baseSlug = normSlug
        ? (itemType === 'page' && normSlug === '/' ? '/' : normSlug.replace(/^\/+/, '') || (itemType === 'page' ? '/' : ''))
        : (itemType === 'micro' ? `memo-${Date.now().toString(36)}-${index}` : '');
    const contentRaw = String(raw.content ?? raw.contentRaw ?? raw.body ?? raw.markdown ?? raw.content_raw ?? '');
    const rawMeta = typeof raw.metadata === 'string'
        ? (() => { try { return JSON.parse(raw.metadata); } catch { return {}; } })()
        : (typeof raw.metadata === 'object' && raw.metadata !== null ? { ...raw.metadata } : {});

    // Normalize legacy v0.9 export metadata keys (top-level template_id/seo/blocks/schema_slug) into v1.0 entity shapes.
    if (raw.template_id && !rawMeta.template_id) rawMeta.template_id = raw.template_id;
    if (raw.template_slug && !rawMeta.template_slug) rawMeta.template_slug = raw.template_slug;
    if (raw.seo && typeof raw.seo === 'object' && !rawMeta.seo) rawMeta.seo = raw.seo;
    if (raw.page_type && !rawMeta.page_type) rawMeta.page_type = raw.page_type;
    // Outer import boundary: migrate legacy folder -> category on articles/micros and strip folder from pages.
    if (itemType === 'article' || itemType === 'micro') {
        const legacyCategory = String(rawMeta.category ?? raw.category ?? rawMeta.folder ?? raw.folder ?? '').trim();
        if (legacyCategory && legacyCategory !== '/') rawMeta.category = legacyCategory;
    }
    delete rawMeta.folder;
    const rawSortOrder = rawMeta.sort_order !== undefined
        ? rawMeta.sort_order
        : (raw.sort_order ?? raw.sortOrder ?? rawMeta.sortOrder);
    if (rawSortOrder !== undefined) {
        const cleanSortOrder = normalizeOptionalSortOrder(rawSortOrder);
        if (cleanSortOrder !== undefined) rawMeta.sort_order = cleanSortOrder;
        else delete rawMeta.sort_order;
    }
    if (Array.isArray(raw.tags) && !rawMeta.tags) rawMeta.tags = raw.tags;

    const status = raw.status === 'published' || raw.status === 'scheduled' || raw.status === 'draft'
        ? (raw.status as 'published' | 'scheduled' | 'draft')
        : ('draft' as const);
    const hasExplicitVis = raw.visibility !== undefined && raw.visibility !== null && String(raw.visibility).trim() !== '';
    const visibility = normalizeContentVisibility(
        hasExplicitVis ? raw.visibility : rawMeta.visibility,
        hasExplicitVis ? undefined : rawMeta.access_permission
    );
    if (hasExplicitVis && rawMeta.access_permission !== undefined && normalizeContentVisibility(rawMeta.access_permission) !== visibility) {
        delete rawMeta.access_permission;
    }
    const translationGroupId = raw.translation_group_id ?? raw.translationGroupId ?? rawMeta.translation_group_id ?? rawMeta.translation_group;
    const progress = resolveLegacyMaturityToProgress(
        raw.progress ?? rawMeta.progress,
        raw.maturity ?? rawMeta.maturity,
        itemType === 'micro' ? 'micro' : 'article'
    );
    const rawPub = raw.published_at !== undefined ? raw.published_at : raw.publishedAt;
    const publishedAt = normalizeNaiveUtcIso(rawPub);

    const covInput = extractLegacyCoverImageInput({
        coverImageUrl: raw.coverImageUrl,
        cover_image_url: raw.cover_image_url,
        cover_image: raw.cover_image,
        metadata: rawMeta
    });
    stripLegacyCoverImageField(rawMeta);

    return {
        itemType,
        title,
        baseSlug,
        contentRaw,
        summary: String(raw.summary || ''),
        locale: String(raw.locale || siteDefaultLocale || 'zh-CN'),
        status,
        visibility,
        publishedAt,
        progress,
        translationGroupId: translationGroupId ? String(translationGroupId).trim() : undefined,
        pageType: rawMeta.page_type || 'single',
        ...(covInput.hasExplicitInput ? { coverImageUrl: covInput.value } : {}),
        meta: rawMeta
    };
}

export const ContentPorterPlugin: WalnutPlugin = {
    name: 'content-porter:core',
    tier: 'community',

    setup(engine: IPluginEngine): void {
        engine.tapBefore<ContentBatchExportInput>('CONTENT_BATCH_EXPORT', async (ctx) => {
            assertAdminUser(ctx);
            const targetSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);

            if (!ctx.data?.ids || !Array.isArray(ctx.data.ids) || ctx.data.ids.length === 0) {
                throw new Error('EXPORT_IDS_EMPTY');
            }
            if (ctx.data.ids.length > 200) {
                throw new Error('EXPORT_LIMIT_EXCEEDED');
            }
        });

        engine.registerService<ContentBatchExportInput, ContentBatchExportResult>(
            'CONTENT_BATCH_EXPORT',
            async (ctx) => {
                const ids = ctx.data.ids.map(id => String(id || '').trim()).filter(Boolean).slice(0, 200);
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);

                // Always lock single-site exports to the requested siteId, even for superadmins.
                const [site, rows] = await Promise.all([
                    ctx.dal.findSiteById(siteId),
                    findContentEntitiesByIdsForExport(ctx.dal.db, ids, siteId)
                ]);
                const siteDefLocale = site?.default_locale || 'zh-CN';
                const validRows = (rows || []).filter((r: any) => !r.site_id || r.site_id === siteId);

                const items = validRows.map((r: any) => {
                    let meta: Record<string, any> = {};
                    if (typeof r.metadata === 'string') {
                        try {
                            meta = JSON.parse(r.metadata);
                        } catch {
                            meta = {};
                        }
                    } else if (r.metadata && typeof r.metadata === 'object') {
                        meta = { ...r.metadata };
                    }
                    delete meta.access_password;
                    delete meta.password;
                    delete meta.password_hash;
                    const coverImageUrl = resolveLegacyCoverImageUrl((r as any).cover_image_url, meta.cover_image_url);
                    stripLegacyCoverImageField(meta);

                    const hasDbVis = Boolean(r.visibility && String(r.visibility).trim());
                    const expVis = normalizeContentVisibility(
                        hasDbVis ? r.visibility : meta.visibility,
                        hasDbVis ? undefined : meta.access_permission
                    );
                    return {
                        id: r.id,
                        slug: r.slug,
                        title: r.title,
                        type: r.type,
                        locale: r.locale || siteDefLocale,
                        status: r.status || 'draft',
                        visibility: expVis,
                        progress: (r.type === 'micro' || r.type === 'article')
                            ? resolveLegacyMaturityToProgress((r as any).progress, (r as any).maturity, r.type)
                            : undefined,
                        translation_group_id: (r as any).translation_group_id || meta.translation_group_id || null,
                        summary: r.summary || '',
                        ...(coverImageUrl ? { cover_image_url: coverImageUrl } : {}),
                        content: r.content_raw || '',
                        metadata: meta,
                        published_at: normalizeNaiveUtcIso(r.published_at) ?? null,
                        created_at: r.created_at,
                        updated_at: r.updated_at
                    };
                });

                return {
                    success: true,
                    items,
                    count: items.length
                };
            }
        );

        const checkImportLicense = async (ctx: HookContext<any>) => {
            assertAdminUser(ctx);
            const targetSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);

            if (!Array.isArray(ctx.data?.items) || ctx.data.items.length === 0) {
                throw new Error('IMPORT_ITEMS_EMPTY');
            }
            if (ctx.data.items.length > 15) {
                throw new Error('BATCH_LIMIT_EXCEEDED');
            }
        };

        const executeBatchImport = async (
            ctx: HookContext<ContentBatchImportInput>
        ): Promise<ContentBatchImportResult> => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            const site = await ctx.dal.findSiteById(siteId);
            const siteDefaultLocale = site?.default_locale || 'zh-CN';
            const defaultType = ctx.data.defaultType || 'article';
            const conflictStrategy = ctx.data.conflictStrategy === 'upsert' ? 'upsert' : 'skip';
            const forceDraftStatus = ctx.data.statusMode === 'draft' || (ctx.data as any).status_mode === 'draft';
            let importedCount = 0;
            let skippedCount = 0;
            let failedCount = 0;
            const errors: string[] = [];

            for (let i = 0; i < ctx.data.items.length; i++) {
                const item = ctx.data.items[i];
                if (!item || typeof item !== 'object') continue;

                const norm = normalizeLegacyPorterItem(item, i, defaultType, siteDefaultLocale);
                const effectiveStatus = forceDraftStatus ? 'draft' : norm.status;
                const { itemType, title, baseSlug, contentRaw, summary, locale, visibility, publishedAt, progress, translationGroupId, pageType, coverImageUrl, meta } = norm;
                const status = effectiveStatus;
                if (!title || !baseSlug) {
                    failedCount++;
                    errors.push(`Item #${i + 1} missing required slug or title`);
                    continue;
                }

                const table = itemType === 'page' ? 'pages' : (itemType === 'micro' ? 'micros' : 'articles');
                const existing = await findActiveNodeIdBySlugInTable(ctx.dal.db, table, siteId, baseSlug, itemType === 'micro' ? undefined : locale);
                if (existing && conflictStrategy === 'skip') {
                    skippedCount++;
                    continue;
                }
                const editFields = existing && conflictStrategy === 'upsert' ? { id: existing.id, isEdit: true } : {};

                try {
                    if (itemType === 'page') {
                        await engine.runPipeline({
                            ...ctx,
                            meta: { ...(ctx.meta || {}), skipSyncCompile: true },
                            action: 'PAGE_SAVE',
                            data: {
                                ...editFields,
                                siteId,
                                slug: baseSlug,
                                title,
                                contentRaw,
                                summary,
                                ...(coverImageUrl !== undefined ? { coverImageUrl } : {}),
                                locale,
                                status,
                                visibility,
                                publishedAt,
                                ...(translationGroupId ? { translationGroupId } : {}),
                                pageType,
                                metadata: meta,
                                commitMessage: 'Bulk imported page'
                            }
                        });
                    } else if (itemType === 'micro') {
                        await engine.runPipeline({
                            ...ctx,
                            meta: { ...(ctx.meta || {}), skipSyncCompile: true },
                            action: 'MICRO_SAVE',
                            data: {
                                ...editFields,
                                siteId,
                                slug: baseSlug,
                                title,
                                contentRaw,
                                summary,
                                locale,
                                status,
                                visibility,
                                publishedAt,
                                progress,
                                metadata: meta,
                                commitMessage: 'Bulk imported micro content'
                            }
                        });
                    } else {
                        await engine.runPipeline({
                            ...ctx,
                            meta: { ...(ctx.meta || {}), skipSyncCompile: true },
                            action: 'ARTICLE_SAVE',
                            data: {
                                ...editFields,
                                siteId,
                                slug: baseSlug,
                                type: 'article',
                                title,
                                summary,
                                ...(coverImageUrl !== undefined ? { coverImageUrl } : {}),
                                contentRaw,
                                locale,
                                progress: progress || 'none',
                                status,
                                visibility,
                                publishedAt,
                                ...(translationGroupId ? { translationGroupId } : {}),
                                metadata: meta,
                                commitMessage: 'Bulk imported article'
                            }
                        });
                    }
                    importedCount++;
                } catch (err: any) {
                    failedCount++;
                    errors.push(`Item #${i + 1} [${title}] import failed: ${err.message || 'Unknown error'}`);
                }
            }

            if (importedCount > 0) {
                const site = await ctx.dal.findSiteById(siteId);
                const sysPaths = buildSiteFeedAndSystemPaths(site);
                await markRoutesDirtyByDependency(ctx.dal.db, siteId, ['article:*', 'page:*', 'micro:*'], sysPaths);
                if (site) {
                    await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                }
                await purgeEdgeAndZoneCache(ctx.dal.db, siteId, sysPaths);
            }

            return {
                success: importedCount > 0 || skippedCount > 0 || failedCount === 0,
                count: importedCount,
                skippedCount,
                failedCount,
                errors
            };
        };

        engine.tapBefore('CONTENT_BATCH_IMPORT', checkImportLicense);
        engine.registerService<ContentBatchImportInput, ContentBatchImportResult>(
            'CONTENT_BATCH_IMPORT',
            executeBatchImport
        );
    }
};
