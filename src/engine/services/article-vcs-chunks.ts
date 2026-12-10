import type { IPluginEngine, HookContext } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { renderMarkdownToHtml } from '../render/markdown-parser';
import {
    normalizeRoutePath,
    markTranslationGroupPeersDirty,
    rebuildSiteSitemapRoute,
    markSiteRoutesDirty,
    markRoutesDirtyByDependency,
    markDescendantRoutesDirty,
    purgeEdgeAndZoneCache,
    buildSiteFeedAndSystemPaths,
    CORE_SYSTEM_FEED_PATHS,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    findNodeSiteAndSlug,
    findNodeById,
    findNodeTranslationInfo,
    findPeerTranslationNodes,
    findInboundRelationSourcePaths,
    findEntityVersionById,
    findEntityVersions,
    findThemeById,
    buildSoftDeleteVersionStatements,
    buildRestoreVersionStatements,
    buildHardDeleteVersionStatements,
    buildDeleteTranslationGroupStatements,
    buildJoinTranslationGroupStatements,
    buildLeaveTranslationGroupStatements,
    saveArticleChunkInPlace,
    findLatestArticleVersion,
    invalidateQueryCache,
    getSiteSettingsString,
    buildUpdateSiteSettingsOnlyStatement,
    invalidateSiteMemoryCache,
    normalizeTranslationGroupKey,
    assertTranslationGroupConstraints
} from '../core/dal';
import { requireScopedSiteAdmin, syncWikiRelationsBatch, resolveActiveSiteId, buildEntitySiteRouteSyncStatements, assertActiveSlugFreeForRestore, assertPresent, denyCrossSite, compileMicroMarkdownHtml, syncSavedEntityCacheAfterHook } from './common.helper';
import { parseJson } from '../core/utils';

async function assertVersionMutableAndNotCurrent(
    ctx: HookContext<any>,
    versionId: string,
    expectedNodeId?: string
) {
    const scopeSiteId = await requireScopedSiteAdmin(ctx);
    const isSuper = ctx.user?.global_role === 'superadmin';
    const verRow = await findEntityVersionById(ctx.dal.db, versionId, isSuper ? undefined : scopeSiteId);
    if (!verRow) throw new Error('VERSION_NOT_FOUND');
    if (expectedNodeId && verRow.entity_id !== expectedNodeId) {
        throw new Error('VERSION_ENTITY_MISMATCH');
    }
    if (verRow.entity_type === 'theme') {
        const theme = await findThemeById(ctx.dal.db, verRow.entity_id, isSuper ? undefined : scopeSiteId);
        if (!isSuper && (!theme || theme.site_id !== scopeSiteId)) {
            denyCrossSite();
        }
        if (theme?.current_version_id === versionId) {
            throw new Error('CANNOT_DELETE_ACTIVE_VERSION');
        }
    } else {
        const parent = await findNodeById(ctx.dal.db, verRow.entity_id, verRow.entity_type, isSuper ? undefined : scopeSiteId);
        if (parent?.current_version_id === versionId) {
            throw new Error('CANNOT_DELETE_ACTIVE_VERSION');
        }
    }
    return { verRow, scopeSiteId, isSuper };
}

export function registerArticleVcsAndChunkServices(engine: IPluginEngine): void {
    engine.registerService<
        { nodeId: string; versionId: string; siteId?: string },
        { success: boolean; remainingCount: number }
    >('VERSION_DELETE', async (ctx) => {
        const { versionId, nodeId } = ctx.data;
        const { verRow, scopeSiteId, isSuper } = await assertVersionMutableAndNotCurrent(ctx, versionId, nodeId);
        const activeList = await findEntityVersions(ctx.dal.db, verRow.entity_type, verRow.entity_id);
        await ctx.dal.batch(buildSoftDeleteVersionStatements(ctx.dal.db, versionId, isSuper ? undefined : scopeSiteId));
        return { success: true, remainingCount: Math.max(0, activeList.filter(v => v.id !== versionId).length) };
    });

    engine.registerService<{ nodeId: string; versionId: string; siteId?: string }, { success: boolean; siteId: string; nodeId: string; entityType: string }>(
        'VERSION_RESTORE',
        async (ctx) => {
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const { nodeId, versionId } = ctx.data;
            const verRow = await findEntityVersionById(ctx.dal.db, versionId, isSuper ? undefined : scopeSiteId);
            if (!verRow) throw new Error('VERSION_NOT_FOUND');
            if (nodeId && verRow.entity_id !== nodeId) {
                throw new Error('VERSION_ENTITY_MISMATCH');
            }
            const resolvedNodeId = nodeId || verRow.entity_id;
            const targetSite = verRow.site_id || scopeSiteId;
            if (verRow.entity_type === 'theme') {
                const theme = await findThemeById(ctx.dal.db, resolvedNodeId, isSuper ? undefined : scopeSiteId);
                if (!isSuper && (!theme || theme.site_id !== scopeSiteId)) {
                    throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
                }
            } else if (resolvedNodeId) {
                if (!isSuper) {
                    assertPresent(await findNodeSiteAndSlug(ctx.dal.db, resolvedNodeId, scopeSiteId));
                }
                const fullNode = await findNodeById(ctx.dal.db, resolvedNodeId, verRow.entity_type, targetSite);
                if (fullNode && fullNode.deleted_at) {
                    await assertActiveSlugFreeForRestore(ctx.dal.db, ctx.dal, fullNode);
                }
            }
            let microRenderedHtml: string | undefined;
            if (verRow.entity_type === 'micro') {
                const [targetNode, siteRow] = await Promise.all([
                    resolvedNodeId ? findNodeById(ctx.dal.db, resolvedNodeId, 'micro', targetSite) : Promise.resolve(null),
                    ctx.dal.findSiteById(targetSite).catch(() => null)
                ]);
                microRenderedHtml = await compileMicroMarkdownHtml(
                    ctx.dal,
                    targetSite,
                    verRow.content_raw || '',
                    targetNode?.locale || siteRow?.default_locale,
                    siteRow?.default_locale
                );
            }
            const stmts = buildRestoreVersionStatements(
                ctx.dal.db,
                versionId,
                resolvedNodeId,
                isSuper ? undefined : scopeSiteId,
                verRow,
                microRenderedHtml
            );
            let syncExtraStmts: any[] = [];
            if ((verRow.entity_type === 'article' || verRow.entity_type === 'page') && resolvedNodeId) {
                const targetNode = await findNodeById(ctx.dal.db, resolvedNodeId, verRow.entity_type, targetSite);
                if (targetNode) {
                    const snapMeta = parseJson<Record<string, any>>(verRow.metadata_snapshot, parseJson<Record<string, any>>(targetNode.metadata, {}));
                    const siteRow = await ctx.dal.findSiteById(targetSite);
                    const defLoc = siteRow?.default_locale || 'zh-CN';
                    const isTpl = verRow.entity_type === 'page' && snapMeta.page_type === 'template';
                    if (!isTpl) {
                        const selfPath = buildLocalizedRoutePath(normalizeRoutePath(targetNode.slug), targetNode.locale || defLoc, defLoc);
                        const nowIso = new Date().toISOString();
                        const routeSync = buildEntitySiteRouteSyncStatements(ctx.dal.db, {
                            siteId: targetSite,
                            entityId: resolvedNodeId,
                            entityType: verRow.entity_type,
                            localizedPath: selfPath,
                            locale: targetNode.locale || defLoc,
                            translationGroupId: (targetNode as any).translation_group_id || snapMeta.translation_group_id || null,
                            title: verRow.title || targetNode.title || 'Untitled',
                            visibility: targetNode.visibility,
                            status: targetNode.status,
                            publishedAt: targetNode.published_at,
                            meta: snapMeta,
                            purgeOtherRoutes: true
                        });
                        syncExtraStmts = [
                            ...routeSync.statements,
                            buildMarkHomeAndSitemapRoutesDirtyStatement(ctx.dal.db, targetSite, nowIso),
                            buildTouchSiteUpdatedAtStatement(ctx.dal.db, targetSite, nowIso)
                        ];
                    }
                }
            }
            await ctx.dal.batch([...stmts, ...syncExtraStmts]);
            if ((verRow.entity_type === 'article' || verRow.entity_type === 'micro') && resolvedNodeId) {
                await syncWikiRelationsBatch(ctx.dal, targetSite, resolvedNodeId, verRow.entity_type, verRow.content_raw || '');
            }
            invalidateSiteMemoryCache(targetSite);
            invalidateQueryCache(targetSite);
            return { success: true, siteId: targetSite, nodeId: resolvedNodeId, entityType: verRow.entity_type };
        }
    );

    engine.tapAfter<{ nodeId: string; versionId: string; siteId?: string }, { success: boolean; siteId: string; nodeId: string; entityType: string }>(
        'VERSION_RESTORE',
        async (ctx) => {
            if (!ctx.result?.success || !ctx.result.nodeId) return;
            const sId = ctx.result.siteId;
            if (ctx.result.entityType === 'theme') {
                await markSiteRoutesDirty(ctx.dal.db, sId);
                await purgeEdgeAndZoneCache(ctx.dal.db, sId, ['/'], { purgeEverything: true });
                return;
            }
            const node = await findNodeById(ctx.dal.db, ctx.result.nodeId);
            if (!node) return;
            if (node.type === 'dataset') {
                invalidateQueryCache(sId);
                await markRoutesDirtyByDependency(ctx.dal.db, sId, ['dataset:*'], ['/']);
                await purgeEdgeAndZoneCache(ctx.dal.db, sId, ['/']);
                return;
            }
            const meta = parseJson<Record<string, any>>(node.metadata, {});
            if (node.type === 'micro') {
                await markRoutesDirtyByDependency(ctx.dal.db, sId, ['micro:*'], [...CORE_SYSTEM_FEED_PATHS]);
                await purgeEdgeAndZoneCache(ctx.dal.db, sId, [...CORE_SYSTEM_FEED_PATHS]);
                return;
            }
            if (node.type === 'page' && meta.page_type === 'template') {
                await markRoutesDirtyByDependency(ctx.dal.db, sId, [`template:${node.id}`, `template:${node.slug}`], ['/']);
                await purgeEdgeAndZoneCache(ctx.dal.db, sId, ['/']);
                return;
            }
            const tgId = (node as any).translation_group_id || meta.translation_group_id || null;
            const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, node.id, tgId ? [tgId] : undefined);
            const site = await ctx.dal.findSiteById(sId);
            const defaultLoc = site?.default_locale || 'zh-CN';
            const selfPath = buildLocalizedRoutePath(normalizeRoutePath(node.slug), node.locale || defaultLoc, defaultLoc);
            const sysFeedPaths = buildSiteFeedAndSystemPaths(site);
            const depKey = node.type === 'page' ? 'page:*' : 'article:*';
            const descendantPaths = selfPath !== '/' ? await markDescendantRoutesDirty(ctx.dal.db, sId, selfPath) : [];
            const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, sId, node.id, [node.slug, node.title].filter(Boolean), defaultLoc);
            const dirtyTargets = Array.from(new Set([selfPath, ...peerPaths, ...descendantPaths, ...inboundPaths, ...sysFeedPaths]));
            await markRoutesDirtyByDependency(ctx.dal.db, sId, [depKey], dirtyTargets);
            await purgeEdgeAndZoneCache(ctx.dal.db, sId, dirtyTargets);
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    );

    engine.registerService<{ versionId: string; nodeId?: string; siteId?: string }, { success: boolean }>(
        'VERSION_HARD_DELETE',
        async (ctx) => {
            const { scopeSiteId, isSuper } = await assertVersionMutableAndNotCurrent(ctx, ctx.data.versionId, ctx.data?.nodeId);
            await ctx.dal.batch(buildHardDeleteVersionStatements(ctx.dal.db, ctx.data.versionId, isSuper ? undefined : scopeSiteId));
            return { success: true };
        }
    );

    engine.registerService<
        { siteId: string; name: string },
        { id: string; name: string; success: boolean }
    >('TRANSLATION_GROUP_CREATE', async (ctx) => {
        const siteId = await requireScopedSiteAdmin(ctx);
        const name = String(ctx.data.name || '').trim();
        if (!name) throw new Error('GROUP_NAME_REQUIRED');
        const id = nanoId('tg', 8).toLowerCase();
        const settingsStr = await getSiteSettingsString(ctx.dal.db, siteId);
        const settings = parseJson<Record<string, any>>(settingsStr, {});
        const customNames = (settings.translation_group_names && typeof settings.translation_group_names === 'object' && !Array.isArray(settings.translation_group_names))
            ? { ...settings.translation_group_names }
            : {};
        customNames[id] = name;
        settings.translation_group_names = customNames;
        await ctx.dal.batch([
            buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(settings))
        ]);
        invalidateSiteMemoryCache(siteId);
        return { id, name, success: true };
    });

    engine.registerService<{ siteId: string; groupId: string }, { success: boolean; siteId: string; affectedPaths: string[] }>(
        'TRANSLATION_GROUP_DELETE',
        async (ctx) => {
            const siteId = await requireScopedSiteAdmin(ctx);
            const peers = await findPeerTranslationNodes(ctx.dal.db, siteId, ctx.data.groupId);
            const site = await ctx.dal.findSiteById(siteId);
            const defLoc = site?.default_locale || 'zh-CN';
            const affectedPaths = peers.map(p => buildLocalizedRoutePath(normalizeRoutePath(p.slug), p.locale || defLoc, defLoc));
            const stmts = buildDeleteTranslationGroupStatements(ctx.dal.db, ctx.data.groupId, siteId);
            const settings = parseJson<Record<string, any>>(site?.settings, {});
            if (settings.translation_group_names && typeof settings.translation_group_names === 'object' && ctx.data.groupId in settings.translation_group_names) {
                const nextNames = { ...settings.translation_group_names };
                delete nextNames[ctx.data.groupId];
                settings.translation_group_names = nextNames;
                stmts.push(buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(settings)));
            }
            await ctx.dal.batch(stmts);
            invalidateSiteMemoryCache(siteId);
            return { success: true, siteId, affectedPaths };
        }
    );

    engine.tapAfter<{ siteId: string; groupId: string }, { success: boolean; siteId: string; affectedPaths: string[] }>(
        'TRANSLATION_GROUP_DELETE',
        async (ctx) => {
            if (!ctx.result?.success || !ctx.result.affectedPaths?.length) return;
            await markSiteRoutesDirty(ctx.dal.db, ctx.result.siteId, ctx.result.affectedPaths);
            await purgeEdgeAndZoneCache(ctx.dal.db, ctx.result.siteId, ctx.result.affectedPaths);
        }
    );

    const syncTranslationGroupMembership = async (
        ctx: HookContext<{ nodeId: string; groupId?: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>,
        mode: 'join' | 'leave'
    ) => {
        const siteId = await requireScopedSiteAdmin(ctx);
        const isSuper = ctx.user?.global_role === 'superadmin';
        if (!isSuper) {
            assertPresent(await findNodeSiteAndSlug(ctx.dal.db, ctx.data.nodeId, siteId));
        }
        const prevInfo = await findNodeTranslationInfo(ctx.dal.db, ctx.data.nodeId);
        const scope = isSuper ? undefined : siteId;
        let nextGroupId = '';
        if (mode === 'join') {
            nextGroupId = normalizeTranslationGroupKey(ctx.data.groupId);
            if (!nextGroupId) throw new Error('GROUP_NAME_REQUIRED');
            const targetNode = await findNodeById(ctx.dal.db, ctx.data.nodeId, undefined, scope);
            if (!targetNode) throw new Error('NODE_NOT_FOUND');
            await assertTranslationGroupConstraints(ctx.dal.db, {
                siteId,
                entityType: targetNode.type === 'page' ? 'page' : 'article',
                entityId: targetNode.id,
                translationGroupId: nextGroupId,
                locale: targetNode.locale || 'zh-CN',
                pageType: targetNode.type === 'page' ? String(parseJson<Record<string, any>>(targetNode.metadata, {}).page_type || 'single') : undefined
            });
        }
        const stmts = mode === 'join'
            ? buildJoinTranslationGroupStatements(ctx.dal.db, ctx.data.nodeId, nextGroupId, scope)
            : buildLeaveTranslationGroupStatements(ctx.dal.db, ctx.data.nodeId, scope);
        await ctx.dal.batch(stmts);
        return { success: true, siteId, oldTranslationGroupId: prevInfo?.translation_group_id ?? null };
    };

    const markTranslationGroupMembershipDirty = async (
        ctx: HookContext<{ nodeId: string; groupId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>
    ) => {
        if (!ctx.result?.success) return;
        const sId = ctx.result.siteId;
        const tgIds = [ctx.result.oldTranslationGroupId, ctx.data.groupId].filter((v): v is string => !!v);
        const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, ctx.data.nodeId, tgIds.length ? tgIds : undefined);
        const node = await findNodeById(ctx.dal.db, ctx.data.nodeId);
        const paths = [...peerPaths];
        if (node && !node.deleted_at && node.status === 'published') {
            const site = await ctx.dal.findSiteById(sId);
            const defLoc = site?.default_locale || 'zh-CN';
            paths.push(buildLocalizedRoutePath(normalizeRoutePath(node.slug), node.locale || defLoc, defLoc));
        }
        if (paths.length > 0) {
            await markSiteRoutesDirty(ctx.dal.db, sId, paths);
            await purgeEdgeAndZoneCache(ctx.dal.db, sId, paths);
        }
    };

    engine.registerService<{ nodeId: string; groupId: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>(
        'TRANSLATION_GROUP_JOIN',
        (ctx) => syncTranslationGroupMembership(ctx, 'join')
    );
    engine.tapAfter('TRANSLATION_GROUP_JOIN', markTranslationGroupMembershipDirty);

    engine.registerService<{ nodeId: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>(
        'TRANSLATION_GROUP_LEAVE',
        (ctx) => syncTranslationGroupMembership(ctx, 'leave')
    );
    engine.tapAfter('TRANSLATION_GROUP_LEAVE', markTranslationGroupMembershipDirty);

    engine.registerService<any, any>(
        'ARTICLE_CHUNK_SAVE',
        async (ctx) => {
            const siteId = await requireScopedSiteAdmin(ctx);
            const siteRow = await ctx.dal.findSiteById(siteId);
            const rawLocaleInput = ctx.data?.locale;
            let validatedLocale: string | undefined;
            if (rawLocaleInput !== undefined && String(rawLocaleInput).trim() !== '') {
                validatedLocale = assertLocaleSupportedForSite(siteRow, String(rawLocaleInput));
            }
            const chunkText = String(ctx.data?.chunkText || '');
            // Strip <script> per ~40KB chunk rather than scanning the full document on commit so the event loop is not blocked.
            const cleanChunk = chunkText.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
            const articleId = String(ctx.data?.articleId || nanoId('art'));
            const versionId = String(ctx.data?.versionId || nanoId('ver'));
            const chunkMode = (ctx.data?.chunkMode || 'init') as 'init' | 'append' | 'commit';
            const timeZone = String(ctx.data?.timezone || '').trim() || getUserTimezone(ctx.user, siteRow);
            return await saveArticleChunkInPlace(ctx.dal.db, {
                siteId,
                articleId,
                versionId,
                chunkMode,
                chunkText: cleanChunk,
                title: ctx.data?.title,
                slug: ctx.data?.slug,
                summary: ctx.data?.summary,
                locale: validatedLocale,
                status: ctx.data?.status,
                visibility: ctx.data?.visibility,
                publishedAt: ctx.data?.publishedAt,
                timezone: timeZone,
                authorId: ctx.user?.id || 'admin',
                metadata: ctx.data?.metadata,
                maturity: ctx.data?.maturity,
                translationGroupId: ctx.data?.translationGroupId,
                expectedVersionId: ctx.data?.expectedVersionId ?? ctx.data?.expected_version_id
            });
        }
    );

    engine.tapAfter<any, any>('ARTICLE_CHUNK_SAVE', async (ctx) => {
        if (ctx.result?.chunkMode === 'commit') {
            const sId = await resolveActiveSiteId(ctx.dal, ctx.result.siteId || ctx.data?.siteId || ctx.siteId);
            const site = await ctx.dal.findSiteById(sId);
            const latestVer = await findLatestArticleVersion(ctx.dal.db, ctx.result.id);
            const finalLocale = ctx.result.locale || ctx.data?.locale || site?.default_locale || 'zh-CN';
            if (latestVer) {
                await syncWikiRelationsBatch(ctx.dal, sId, ctx.result.id, 'article', latestVer.content_raw || '', finalLocale);
            }
            invalidateSiteMemoryCache(sId);
            invalidateQueryCache(sId);
            const inboundPaths = await findInboundRelationSourcePaths(
                ctx.dal.db,
                sId,
                ctx.result.id,
                [ctx.result.slug, ctx.data?.slug].filter(Boolean) as string[],
                site?.default_locale || 'zh-CN'
            );
            const oldLocPath = ctx.result.oldLocalizedPath && ctx.result.oldLocalizedPath !== ctx.result.localizedPath
                ? [ctx.result.oldLocalizedPath]
                : [];
            const normSlugPath = normalizeRoutePath(ctx.result.slug || ctx.data?.slug || ctx.result.id);
            const siteDefLocale = site?.default_locale || 'zh-CN';
            const locSelfPath = ctx.result.localizedPath || buildLocalizedRoutePath(normSlugPath, finalLocale, siteDefLocale);
            await syncSavedEntityCacheAfterHook({
                ...ctx,
                meta: { ...(ctx.meta || {}), skipSyncCompile: true },
                data: {
                    ...ctx.data,
                    siteId: sId,
                    visibility: ctx.result.visibility ?? ctx.data?.visibility,
                    metadata: ctx.result.metadata ?? ctx.data?.metadata
                },
                result: {
                    id: ctx.result.id,
                    nodeId: ctx.result.id,
                    versionId: ctx.result.versionId,
                    versionNumber: ctx.result.versionNumber || 1,
                    isEdit: true,
                    unchanged: false,
                    siteId: sId,
                    slug: ctx.result.slug || ctx.data?.slug || ctx.result.id,
                    title: ctx.data?.title || 'Untitled Article',
                    type: 'article',
                    locale: finalLocale,
                    status: ctx.result.status || 'published',
                    publishedAt: ctx.result.publishedAt,
                    visibility: ctx.result.visibility,
                    metadata: ctx.result.metadata,
                    extraDirtyPaths: Array.from(new Set([locSelfPath, ...inboundPaths])),
                    extraPurgePaths: oldLocPath,
                    oldTranslationGroupId: ctx.result.oldTranslationGroupId,
                    translationGroupId: ctx.result.translationGroupId
                }
            } as any);
            await purgeEdgeAndZoneCache(ctx.dal.db, sId, Array.from(new Set([locSelfPath, ...oldLocPath, ...buildSiteFeedAndSystemPaths(site)])));
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    });
}
