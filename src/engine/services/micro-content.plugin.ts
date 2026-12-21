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
    buildUpdateEntityVersionSnapshotStatement,
    buildInsertMicroVersionStatement,
    buildUpdateMicroWithVersionStatement,
    buildInsertMicroStatement,
    buildPurgeTrashedBySlugStatements,
    findPublishedTheme,
    invalidateSiteMemoryCache,
    invalidateQueryCache,
    invalidateSiteCache,
    normalizeContentVisibility
} from '../core/dal';
import { assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { parseJson } from '../core/utils';
import {
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizeEntitySlug,
    resolveEntityPersistPublishState,
    preserveUntouchedCategoryMeta,
    extractEntityTaxonomyTerms,
    collectTaxonomyParamPurgePaths,
    assertExpectedVersionMatch,
    compileMicroMarkdownHtml,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    pruneEmptyOptionalMetaFields,
    normalizeMetaForDiff,
    denyCrossSite,
    SaveEntityPayload,
    SaveEntityResult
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
    const progress = typeof data.progress === 'string' ? (data.progress.trim() === 'none' ? '' : data.progress.trim()) : '';
    const nowIso = new Date().toISOString();
    const visibility = normalizeContentVisibility(data.visibility);
    const explicitStatus = typeof data.status === 'string' && data.status.trim() ? (data.status.trim() as ArticleStatus) : undefined;
    let status: ArticleStatus = explicitStatus || 'draft';
    const contentRaw = data.contentRaw || '';
    const commitMessage = (data.commitMessage || '').trim();
    const rawMetaObj: Record<string, any> = { ...(data.metadata || {}) };
    if ((data as any).category !== undefined && rawMetaObj.category === undefined) {
        rawMetaObj.category = (data as any).category;
    }
    pruneEmptyOptionalMetaFields(rawMetaObj);
    let metadataStr = JSON.stringify(rawMetaObj);

    const contentHtml = await compileMicroMarkdownHtml(dal, siteId, contentRaw, locale, siteDefaultLocale, theme?.metadata);

    let title = (data.title || '').trim();
    if (!title) {
        title = contentRaw ? contentRaw.slice(0, 30).replace(/[\r\n#*`]/g, '').trim() || 'Micro Memo' : 'Micro Memo';
    }

    const slug = normalizeEntitySlug(data.slug || '', 'micro');

    const makeResult = (verId: string, verNum: number, unchanged: boolean, isEditMode: boolean, extraPurgePaths?: string[]): SaveEntityResult => ({
        id: microId,
        versionId: verId,
        versionNumber: verNum,
        isEdit: isEditMode,
        unchanged,
        siteId,
        slug,
        title,
        type: 'micro',
        locale,
        status,
        metadata: rawMetaObj,
        extraPurgePaths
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
            const pubState = resolveEntityPersistPublishState({
                data,
                explicitStatus,
                existingStatus: existing.status,
                existingPublishedAt: existing.published_at,
                timeZone,
                nowIso,
                metaObj: rawMetaObj
            });
            status = pubState.status;
            const resolvedPublishedAt = pubState.publishedAt;
            const resolvedClearPub = pubState.clearPublishedAt;
            const existingMetaStr = typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata || {});
            const existingMetaObj = parseJson<Record<string, any>>(existingMetaStr, {});
            preserveUntouchedCategoryMeta(data, existingMetaObj, rawMetaObj);
            metadataStr = JSON.stringify(rawMetaObj);
            const isContentUnchanged = (latestVer.content_raw || '') === contentRaw;
            const isTitleUnchanged = existing.title === title;
            const isSlugUnchanged = existing.slug === slug;
            const existingProg = String(existing.progress || '').trim();
            const normExistingProg = existingProg === 'none' ? '' : existingProg;
            const isProgressUnchanged = normExistingProg === progress;
            const isStatusUnchanged = existing.status === status;
            const isVisibilityUnchanged = (existing.visibility || 'public') === visibility;
            const isLocaleUnchanged = (existing.locale || 'zh-CN') === locale;
            const isMetaUnchanged = normalizeMetaForDiff(existingMetaObj) === normalizeMetaForDiff(rawMetaObj);
            const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;

            if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isProgressUnchanged && isStatusUnchanged && isVisibilityUnchanged && isLocaleUnchanged && isMetaUnchanged && isPublishedAtUnchanged) {
                return makeResult(latestVer.id, latestVer.version_number, true, true);
            }

            const slugDupPurge = (!isSlugUnchanged || !isLocaleUnchanged)
                ? buildPurgeTrashedBySlugStatements(dal.db, 'micros', 'micro', siteId, slug, locale)
                : [];
            const oldTerms = extractEntityTaxonomyTerms(existingMetaObj);
            const newTerms = extractEntityTaxonomyTerms(rawMetaObj);
            const paramPurgePaths = await collectTaxonomyParamPurgePaths(
                dal.db,
                siteId,
                [...oldTerms.tags, ...newTerms.tags],
                [oldTerms.category, newTerms.category]
            );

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
                    }),
                    buildUpdateEntityVersionSnapshotStatement(dal.db, {
                        versionId: latestVer.id,
                        title,
                        summary: '',
                        metadataSnapshot: metadataStr
                    })
                ]);
                invalidateSiteMemoryCache(siteId);
                invalidateQueryCache(siteId);
                return makeResult(latestVer.id, latestVer.version_number, false, true, paramPurgePaths);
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

            return makeResult(newVersionId, nextVersionNumber, false, true, paramPurgePaths);
        }
    }

    const newVersionId = nanoId('ver');
    const pubStateNew = resolveEntityPersistPublishState({
        data,
        explicitStatus,
        timeZone,
        nowIso,
        metaObj: rawMetaObj
    });
    status = pubStateNew.status;
    const publishedAt = pubStateNew.publishedAt;
    if (status === 'scheduled' && publishedAt) {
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
        engine.tapBefore<SaveEntityPayload>('MICRO_SAVE', (ctx) => {
            ctx.data.type = 'micro';
            const rawProg = ctx.data.progress;
            const progress = typeof rawProg === 'string' ? (rawProg.trim() === 'none' ? '' : rawProg.trim()) : '';
            ctx.data.progress = progress;
            if (!ctx.data.slug && !ctx.data.isEdit && !ctx.data.id) {
                ctx.data.slug = `micro-${Date.now().toString(36)}`;
            }
        });

        engine.registerService<SaveEntityPayload, SaveEntityResult>('MICRO_SAVE', async (ctx) => {
            return await persistMicroWithVcs(ctx);
        });

        engine.tapAfter<SaveEntityPayload, SaveEntityResult>('MICRO_SAVE', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx);
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; slug?: string; deletedTags?: string[]; deletedCategory?: string }>(
            'MICRO_DELETE',
            async (ctx) => {
                const microId = ctx.data.id;
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const isSuper = ctx.user?.global_role === 'superadmin';
                const node = await findNodeSiteAndSlug(ctx.dal.db, microId, isSuper ? undefined : siteId);
                if (!node || node.type !== 'micro') denyCrossSite();
                const full = await findMicroForVcs(ctx.dal.db, microId);
                const delTerms = extractEntityTaxonomyTerms(full?.metadata);

                await ctx.dal.batch(buildSoftDeleteNodeStatements(ctx.dal.db, microId, 'micro', node.site_id));

                return {
                    success: true,
                    siteId: node.site_id,
                    slug: node.slug,
                    deletedTags: delTerms.tags,
                    deletedCategory: delTerms.category
                };
            }
        );

        engine.tapAfter<{ id: string }, { success: boolean; siteId?: string; slug?: string; deletedTags?: string[]; deletedCategory?: string }>(
            'MICRO_DELETE',
            async (ctx) => {
                if (ctx.result?.siteId) {
                    const sId = ctx.result.siteId;
                    const paramPurge = await collectTaxonomyParamPurgePaths(ctx.dal.db, sId, ctx.result.deletedTags || [], ctx.result.deletedCategory ? [ctx.result.deletedCategory] : []);
                    await invalidateSiteCache(ctx.dal.db, {
                        siteId: sId,
                        invalidateSiteMemory: false,
                        invalidateQuery: true,
                        dependencies: ['micro:*'],
                        purgePaths: paramPurge,
                        includeSystemFeeds: true,
                        env: ctx.env,
                        host: ctx.host
                    });
                }
            }
        );
    }
};

export const MicroPlugin = microPlugin;
