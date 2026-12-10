import type { WalnutPlugin, HookContext, ArticleStatus } from '../types';
import { nanoId } from '../kernel';
import {
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    findNodeSiteAndSlug,
    buildSoftDeleteNodeStatements,
    findMicroForVcs,
    findEntityVersionById,
    findLatestMicroVersion,
    findMaxEntityVersionNumber,
    buildUpdateMicroMetadataOnlyStatement,
    buildInsertMicroVersionStatement,
    buildUpdateMicroWithVersionStatement,
    buildInsertMicroStatement,
    buildPurgeTrashedBySlugStatements,
    findPublishedTheme,
    invalidateSiteMemoryCache,
    invalidateQueryCache,
    purgeEdgeAndZoneCache,
    CORE_SYSTEM_FEED_PATHS,
    normalizeContentVisibility
} from '../core/dal';
import { processThemeMarkdownComponents } from '../render/markdown-parser';
import { assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { parseJson } from '../core/utils';
import {
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizePublishedAtInput,
    resolveNormalizedPublishState,
    isExplicitPublishedAtNull,
    assertExpectedVersionMatch,
    compileMicroMarkdownHtml,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    pruneEmptyOptionalMetaFields,
    denyCrossSite,
    SaveEntityPayload,
    SaveEntityResult,
    SaveNodePayload,
    SaveNodeResult
} from './common.helper';

export async function persistMicroWithVcs(
    ctx: HookContext<SaveEntityPayload, SaveEntityResult>
): Promise<SaveEntityResult> {
    const { dal, data, user } = ctx;
    const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
    await assertSiteAdmin(dal, siteId, user);
    const authorId = user?.id || 'admin';
    const isEdit = !!(data.isEdit && data.id);
    const microId = data.id || nanoId('micro');
    const [siteRow, theme] = await Promise.all([
        dal.findSiteById(siteId).catch(() => null),
        findPublishedTheme(dal.db, siteId).catch(() => null)
    ]);
    const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
    const locale = assertLocaleSupportedForSite(siteRow, data.locale);
    const timeZone = String(data.timezone || '').trim() || getUserTimezone(user, siteRow);
    const rawProg = data.progress !== undefined ? data.progress : data.maturity;
    const progress = typeof rawProg === 'string' ? (rawProg.trim() === 'none' ? '' : rawProg.trim()) : '';
    const nowIso = new Date().toISOString();
    const visibility = normalizeContentVisibility(data.visibility, data.metadata?.access_permission);
    const explicitStatus = typeof data.status === 'string' && data.status.trim() ? (data.status.trim() as ArticleStatus) : undefined;
    let status: ArticleStatus = explicitStatus || 'draft';
    const contentRaw = data.contentRaw || '';
    const commitMessage = (data.commitMessage || '').trim();
    const rawMetaObj: Record<string, any> = { ...(data.metadata || {}) };
    if ((data as any).folder !== undefined && rawMetaObj.folder === undefined) {
        rawMetaObj.folder = (data as any).folder;
    }
    pruneEmptyOptionalMetaFields(rawMetaObj);
    let metadataStr = JSON.stringify(rawMetaObj);

    const contentHtml = await compileMicroMarkdownHtml(dal, siteId, contentRaw, locale, siteDefaultLocale, theme?.metadata);

    let title = (data.title || '').trim();
    if (!title) {
        title = contentRaw ? contentRaw.slice(0, 30).replace(/[\r\n#*`]/g, '').trim() || 'Micro Memo' : 'Micro Memo';
    }

    let slug = (data.slug || '').trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/').toLowerCase();
    if (!slug) {
        slug = nanoId('micro', 8);
    }

    const makeResult = (verId: string, verNum: number, unchanged: boolean, isEditMode: boolean): SaveEntityResult => ({
        id: microId,
        nodeId: microId,
        versionId: verId,
        versionNumber: verNum,
        isEdit: isEditMode,
        unchanged,
        siteId,
        slug,
        title,
        type: 'micro',
        locale,
        status
    });

    if (isEdit) {
        const existing = await findMicroForVcs(dal.db, microId);
        if (existing && existing.site_id !== siteId) {
            denyCrossSite();
        }
        if (existing?.deleted_at) {
            throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
        }
        const latestVer = existing
            ? ((existing.current_version_id ? await findEntityVersionById(dal.db, existing.current_version_id, siteId) : null) || await findLatestMicroVersion(dal.db, microId))
            : null;
        if (existing && !latestVer) {
            throw new Error('ENTITY_VERSION_NOT_FOUND');
        }

        if (existing && latestVer) {
            assertExpectedVersionMatch(existing, data.expectedVersionId ?? data.expected_version_id);
            const clearPub = isExplicitPublishedAtNull(data);
            const explicitPublishedAt = clearPub ? null : normalizePublishedAtInput(data.publishedAt ?? data.published_at, existing.published_at, timeZone);
            const pubState = resolveNormalizedPublishState({
                requestedStatus: explicitStatus || existing.status || 'draft',
                explicitPublishedAt,
                clearPublishedAt: clearPub,
                existingPublishedAt: existing.published_at,
                nowIso
            });
            status = pubState.status;
            const resolvedPublishedAt = pubState.publishedAt;
            const resolvedClearPub = resolvedPublishedAt === null;
            if (status === 'scheduled' && resolvedPublishedAt) {
                rawMetaObj.scheduled_at = resolvedPublishedAt;
            }
            const existingMetaStr = typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata || {});
            const existingMetaObj = parseJson<Record<string, any>>(existingMetaStr, {});
            if (data.metadata?.folder === undefined && (data as any).folder === undefined && typeof existingMetaObj.folder === 'string' && existingMetaObj.folder.trim() && existingMetaObj.folder.trim() !== '/') {
                rawMetaObj.folder = existingMetaObj.folder.trim();
            }
            metadataStr = JSON.stringify(rawMetaObj);
            const isContentUnchanged = (latestVer.content_raw || '') === contentRaw;
            const isTitleUnchanged = existing.title === title;
            const isSlugUnchanged = existing.slug === slug;
            const existingProg = (existing.progress || existing.maturity || '').trim();
            const normExistingProg = existingProg === 'none' ? '' : existingProg;
            const isProgressUnchanged = normExistingProg === progress;
            const isStatusUnchanged = existing.status === status;
            const isVisibilityUnchanged = (existing.visibility || 'public') === visibility;
            const isLocaleUnchanged = (existing.locale || 'zh-CN') === locale;
            const isMetaUnchanged = existingMetaStr === metadataStr;
            const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;

            if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isProgressUnchanged && isStatusUnchanged && isVisibilityUnchanged && isLocaleUnchanged && isMetaUnchanged && isPublishedAtUnchanged) {
                return makeResult(latestVer.id, latestVer.version_number, true, true);
            }

            const slugDupPurge = (!isSlugUnchanged || !isLocaleUnchanged)
                ? buildPurgeTrashedBySlugStatements(dal.db, 'micros', 'micro', siteId, slug, locale)
                : [];

            if (isContentUnchanged) {
                await dal.batch([
                    ...slugDupPurge,
                    buildUpdateMicroMetadataOnlyStatement(dal.db, {
                        title,
                        slug,
                        locale,
                        progress,
                        status,
                        visibility,
                        metadataStr,
                        publishedAt: resolvedPublishedAt,
                        clearPublishedAt: resolvedClearPub,
                        microId,
                        siteId
                    })
                ]);
                invalidateSiteMemoryCache(siteId);
                invalidateQueryCache(siteId);
                return makeResult(latestVer.id, latestVer.version_number, false, true);
            }

            const maxVer = await findMaxEntityVersionNumber(dal.db, 'micro', microId);
            const nextVersionNumber = Math.max(latestVer.version_number, maxVer) + 1;
            const newVersionId = nanoId('ver');

            await dal.batch([
                ...slugDupPurge,
                buildInsertMicroVersionStatement(dal.db, {
                    id: newVersionId,
                    siteId,
                    microId,
                    versionNumber: nextVersionNumber,
                    title,
                    contentRaw,
                    contentRendered: contentHtml,
                    metadataSnapshot: metadataStr,
                    commitMessage: commitMessage || `Snapshot v${nextVersionNumber}`,
                    authorId,
                    createdAt: nowIso
                }),
                buildUpdateMicroWithVersionStatement(dal.db, {
                    title,
                    slug,
                    locale,
                    progress,
                    status,
                    visibility,
                    contentRaw,
                    contentHtml,
                    metadataStr,
                    publishedAt: resolvedPublishedAt,
                    clearPublishedAt: resolvedClearPub,
                    versionId: newVersionId,
                    microId,
                    siteId
                })
            ]);
            invalidateSiteMemoryCache(siteId);
            invalidateQueryCache(siteId);

            await syncWikiRelationsBatch(dal, siteId, microId, 'micro', contentRaw, locale);

            return makeResult(newVersionId, nextVersionNumber, false, true);
        }
    }

    const newVersionId = nanoId('ver');
    const clearPubNew = isExplicitPublishedAtNull(data);
    const explicitPublishedAtNew = clearPubNew ? null : normalizePublishedAtInput(data.publishedAt ?? data.published_at, undefined, timeZone);
    const pubStateNew = resolveNormalizedPublishState({
        requestedStatus: explicitStatus || 'draft',
        explicitPublishedAt: explicitPublishedAtNew,
        clearPublishedAt: clearPubNew,
        existingPublishedAt: null,
        nowIso
    });
    status = pubStateNew.status;
    const publishedAt = pubStateNew.publishedAt;
    if (status === 'scheduled' && publishedAt) {
        rawMetaObj.scheduled_at = publishedAt;
        metadataStr = JSON.stringify(rawMetaObj);
    }

    await dal.batch([
        ...buildPurgeTrashedBySlugStatements(dal.db, 'micros', 'micro', siteId, slug, locale),
        buildInsertMicroStatement(dal.db, {
            id: microId,
            siteId,
            slug,
            locale,
            progress,
            status,
            visibility,
            title,
            contentRaw,
            contentHtml,
            metadataStr,
            currentVersionId: newVersionId,
            curatorId: authorId,
            publishedAt,
            createdAt: nowIso,
            updatedAt: nowIso
        }),
        buildInsertMicroVersionStatement(dal.db, {
            id: newVersionId,
            siteId,
            microId,
            versionNumber: 1,
            title,
            contentRaw,
            contentRendered: contentHtml,
            metadataSnapshot: metadataStr,
            commitMessage: commitMessage || 'Initial memo snapshot',
            authorId,
            createdAt: nowIso
        })
    ]);
    invalidateSiteMemoryCache(siteId);
    invalidateQueryCache(siteId);

    await syncWikiRelationsBatch(dal, siteId, microId, 'micro', contentRaw);

    return makeResult(newVersionId, 1, false, false);
}

export const microPlugin: WalnutPlugin = {
    name: 'micro',
    setup(engine) {
        engine.tapBefore<SaveNodePayload>('MICRO_SAVE', (ctx) => {
            ctx.data.type = 'micro';
            const rawProg = ctx.data.progress !== undefined ? ctx.data.progress : ctx.data.maturity;
            const progress = typeof rawProg === 'string' ? (rawProg.trim() === 'none' ? '' : rawProg.trim()) : '';
            ctx.data.progress = progress;
            ctx.data.maturity = progress as any;
            if (!ctx.data.slug) {
                ctx.data.slug = `micro-${Date.now().toString(36)}`;
            }
        });

        engine.registerService<SaveNodePayload, SaveNodeResult>('MICRO_SAVE', async (ctx) => {
            return await persistMicroWithVcs(ctx);
        });

        engine.tapAfter<SaveNodePayload, SaveNodeResult>('MICRO_SAVE', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx);
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; slug?: string }>(
            'MICRO_DELETE',
            async (ctx) => {
                const microId = ctx.data.id;
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const isSuper = ctx.user?.global_role === 'superadmin';
                const node = await findNodeSiteAndSlug(ctx.dal.db, microId, isSuper ? undefined : siteId);
                if (!node || node.type !== 'micro') denyCrossSite();

                await ctx.dal.batch(buildSoftDeleteNodeStatements(ctx.dal.db, microId, 'micro', node.site_id));

                return {
                    success: true,
                    siteId: node.site_id,
                    slug: node.slug
                };
            }
        );

        engine.tapAfter<{ id: string }, { success: boolean; siteId?: string; slug?: string }>(
            'MICRO_DELETE',
            async (ctx) => {
                if (ctx.result?.siteId) {
                    const sId = ctx.result.siteId;
                    invalidateQueryCache(sId);
                    const aggPaths = [...CORE_SYSTEM_FEED_PATHS];
                    await markRoutesDirtyByDependency(ctx.dal.db, sId, ['micro:*'], aggPaths);
                    await purgeEdgeAndZoneCache(ctx.dal.db, sId, aggPaths);
                }
            }
        );
    }
};

export const MicroPlugin = microPlugin;
