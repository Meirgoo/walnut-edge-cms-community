import type { IPluginEngine, HookContext } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { renderMarkdownToHtml } from '../render/markdown-parser';
import { normalizeRoutePath } from '../core/dal/route-fallback.dal';
import {
    markTranslationGroupPeersDirty,
    markDescendantRoutesDirty,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    invalidateSiteCache
} from '../core/dal/cache-purge.dal';
import { rebuildSiteSitemapRoute } from '../core/dal/sitemap.dal';
import { findNodeSiteAndSlug, findContentEntityById } from '../core/dal/content.dal';
import {
    findNodeTranslationInfo,
    findPeerTranslationNodes,
    findInboundRelationSourcePaths,
    buildDeleteTranslationGroupStatements,
    buildJoinTranslationGroupStatements,
    buildLeaveTranslationGroupStatements,
    normalizeTranslationGroupKey,
    findTranslationGroups,
    assertTranslationGroupConstraints
} from '../core/dal/relations.dal';
import { findEntityVersionById, findEntityVersions } from '../core/dal/versions.dal';
import { findThemeById } from '../core/dal/themes.dal';
import { buildSoftDeleteVersionStatements, buildRestoreVersionStatements, buildHardDeleteVersionStatements } from '../core/dal/trash.dal';
import { saveArticleChunkInPlace, findLatestArticleVersion } from '../core/dal/articles.dal';
import { getSiteSettingsString, buildUpdateSiteSettingsOnlyStatement, invalidateSiteMemoryCache } from '../core/dal/sites.dal';
import { invalidateQueryCache } from '../core/dal/runtime-cache.dal';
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
        const parent = await findContentEntityById(ctx.dal.db, verRow.entity_id, verRow.entity_type, isSuper ? undefined : scopeSiteId);
        if (parent?.current_version_id === versionId) {
            throw new Error('CANNOT_DELETE_ACTIVE_VERSION');
        }
    }
    return { verRow, scopeSiteId, isSuper };
}

export function registerArticleVcsAndChunkServices(engine: IPluginEngine): void {
    engine.registerService<
        { id: string; versionId: string; siteId?: string },
        { success: boolean; remainingCount: number }
    >('VERSION_DELETE', async (ctx) => {
        const { versionId, id } = ctx.data;
        const { verRow, scopeSiteId, isSuper } = await assertVersionMutableAndNotCurrent(ctx, versionId, id);
        const activeList = await findEntityVersions(ctx.dal.db, verRow.entity_type, verRow.entity_id);
        await ctx.dal.batch(buildSoftDeleteVersionStatements(ctx.dal.db, versionId, isSuper ? undefined : scopeSiteId));
        return { success: true, remainingCount: Math.max(0, activeList.filter(v => v.id !== versionId).length) };
    });

    engine.registerService<{ id: string; versionId: string; siteId?: string }, { success: boolean; siteId: string; id: string; entityType: string }>(
        'VERSION_RESTORE',
        async (ctx) => {
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const { id, versionId } = ctx.data;
            const verRow = await findEntityVersionById(ctx.dal.db, versionId, isSuper ? undefined : scopeSiteId);
            if (!verRow) throw new Error('VERSION_NOT_FOUND');
            if (id && verRow.entity_id !== id) {
                throw new Error('VERSION_ENTITY_MISMATCH');
            }
            const resolvedEntityId = id || verRow.entity_id;
            const targetSite = verRow.site_id || scopeSiteId;
            let fullNode: any = null;
            let resolvedRestoreTgId: string | null | undefined;
            if (verRow.entity_type === 'theme') {
                const theme = await findThemeById(ctx.dal.db, resolvedEntityId, isSuper ? undefined : scopeSiteId);
                if (!isSuper && (!theme || theme.site_id !== scopeSiteId)) {
                    throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
                }
            } else if (resolvedEntityId) {
                if (!isSuper) {
                    assertPresent(await findNodeSiteAndSlug(ctx.dal.db, resolvedEntityId, scopeSiteId));
                }
                fullNode = await findContentEntityById(ctx.dal.db, resolvedEntityId, verRow.entity_type, targetSite);
                if (fullNode && fullNode.deleted_at) {
                    await assertActiveSlugFreeForRestore(ctx.dal.db, ctx.dal, fullNode);
                }
                if (fullNode && (verRow.entity_type === 'article' || verRow.entity_type === 'page')) {
                    const snapMeta = parseJson<Record<string, any>>(verRow.metadata_snapshot, {});
                    const curMeta = parseJson<Record<string, any>>(fullNode.metadata, {});
                    const targetTgId = String((fullNode as any).translation_group_id || snapMeta.translation_group_id || '').trim();
                    resolvedRestoreTgId = targetTgId || undefined;
                    if (targetTgId) {
                        await assertTranslationGroupConstraints(ctx.dal.db, {
                            siteId: targetSite,
                            entityType: verRow.entity_type,
                            entityId: resolvedEntityId,
                            translationGroupId: targetTgId,
                            locale: fullNode.locale || 'zh-CN',
                            pageType: verRow.entity_type === 'page' ? String(snapMeta.page_type || curMeta.page_type || 'single').trim() || 'single' : undefined
                        });
                    }
                }
            }
            let microRenderedHtml: string | undefined;
            if (verRow.entity_type === 'micro') {
                const [targetNode, siteRow] = await Promise.all([
                    resolvedEntityId ? findContentEntityById(ctx.dal.db, resolvedEntityId, 'micro', targetSite) : Promise.resolve(null),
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
                resolvedEntityId,
                isSuper ? undefined : scopeSiteId,
                verRow,
                microRenderedHtml,
                resolvedRestoreTgId
            );
            let syncExtraStmts: any[] = [];
            if ((verRow.entity_type === 'article' || verRow.entity_type === 'page') && resolvedEntityId) {
                const targetNode = fullNode || await findContentEntityById(ctx.dal.db, resolvedEntityId, verRow.entity_type, targetSite);
                if (targetNode) {
                    const snapMeta = parseJson<Record<string, any>>(verRow.metadata_snapshot, parseJson<Record<string, any>>(targetNode.metadata, {}));
                    const siteRow = await ctx.dal.findSiteById(targetSite);
                    const defLoc = siteRow?.default_locale || 'zh-CN';
                    const isTpl = verRow.entity_type === 'page' && snapMeta.page_type === 'template';
                    const isParam = verRow.entity_type === 'page' && String(targetNode.slug || '').includes(':');
                    if (!isTpl && !isParam) {
                        const selfPath = buildLocalizedRoutePath(normalizeRoutePath(targetNode.slug), targetNode.locale || defLoc, defLoc);
                        const nowIso = new Date().toISOString();
                        const routeSync = buildEntitySiteRouteSyncStatements(ctx.dal.db, {
                            siteId: targetSite,
                            entityId: resolvedEntityId,
                            entityType: verRow.entity_type,
                            localizedPath: selfPath,
                            locale: targetNode.locale || defLoc,
                            translationGroupId: resolvedRestoreTgId || (targetNode as any).translation_group_id || null,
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
            if ((verRow.entity_type === 'article' || verRow.entity_type === 'micro') && resolvedEntityId) {
                await syncWikiRelationsBatch(ctx.dal, targetSite, resolvedEntityId, verRow.entity_type, verRow.content_raw || '');
            }
            invalidateSiteMemoryCache(targetSite);
            invalidateQueryCache(targetSite);
            return { success: true, siteId: targetSite, id: resolvedEntityId, entityType: verRow.entity_type };
        }
    );

    engine.tapAfter<{ id: string; versionId: string; siteId?: string }, { success: boolean; siteId: string; id: string; entityType: string }>(
        'VERSION_RESTORE',
        async (ctx) => {
            if (!ctx.result?.success || !ctx.result.id) return;
            const sId = ctx.result.siteId;
            if (ctx.result.entityType === 'theme') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateAssetCache: true,
                    markAllNonRedirectDirty: true,
                    includeSystemFeeds: true,
                    purgeEverything: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const node = await findContentEntityById(ctx.dal.db, ctx.result.id);
            if (!node) return;
            if (node.type === 'dataset') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: ['dataset:*'],
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const meta = parseJson<Record<string, any>>(node.metadata, {});
            if (node.type === 'micro') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: ['micro:*'],
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            if (node.type === 'page' && meta.page_type === 'template') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    dependencies: [`template:${node.id}`, `template:${node.slug}`],
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const tgId = (node as any).translation_group_id || null;
            const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, node.id, tgId ? [tgId] : undefined);
            const site = await ctx.dal.findSiteById(sId);
            const defaultLoc = site?.default_locale || 'zh-CN';
            const selfPath = buildLocalizedRoutePath(normalizeRoutePath(node.slug), node.locale || defaultLoc, defaultLoc);
            const depKey = node.type === 'page' ? 'page:*' : 'article:*';
            const descendantPaths = selfPath !== '/' ? await markDescendantRoutesDirty(ctx.dal.db, sId, selfPath) : [];
            const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, sId, node.id, [node.slug, node.title].filter(Boolean), defaultLoc);
            await invalidateSiteCache(ctx.dal.db, {
                siteId: sId,
                dependencies: [depKey],
                dirtyPaths: [selfPath, ...peerPaths, ...descendantPaths, ...inboundPaths],
                includeSystemFeeds: true,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    );

    engine.registerService<{ versionId: string; id?: string; siteId?: string }, { success: boolean }>(
        'VERSION_HARD_DELETE',
        async (ctx) => {
            const { scopeSiteId, isSuper } = await assertVersionMutableAndNotCurrent(ctx, ctx.data.versionId, ctx.data?.id);
            await ctx.dal.batch(buildHardDeleteVersionStatements(ctx.dal.db, ctx.data.versionId, isSuper ? undefined : scopeSiteId));
            return { success: true };
        }
    );

    engine.registerService<
        { siteId: string; name: string; entityType?: 'article' | 'page' },
        { id: string; name: string; success: boolean }
    >('TRANSLATION_GROUP_CREATE', async (ctx) => {
        const siteId = await requireScopedSiteAdmin(ctx);
        const name = String(ctx.data.name || '').trim();
        if (!name) throw new Error('GROUP_NAME_REQUIRED');
        const id = nanoId('tg', 8).toLowerCase();
        const scopeType = ctx.data.entityType === 'page' ? 'page' : (ctx.data.entityType === 'article' ? 'article' : undefined);
        const settingsStr = await getSiteSettingsString(ctx.dal.db, siteId);
        const settings = parseJson<Record<string, any>>(settingsStr, {});
        const customNames = (settings.translation_group_names && typeof settings.translation_group_names === 'object' && !Array.isArray(settings.translation_group_names))
            ? { ...settings.translation_group_names }
            : {};
        if (scopeType) {
            const sub = (customNames[scopeType] && typeof customNames[scopeType] === 'object' && !Array.isArray(customNames[scopeType]))
                ? { ...customNames[scopeType] }
                : {};
            sub[id] = name;
            customNames[scopeType] = sub;
        }
        settings.translation_group_names = customNames;
        await ctx.dal.batch([
            buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(settings))
        ]);
        invalidateSiteMemoryCache(siteId);
        return { id, name, success: true };
    });

    engine.registerService<{ siteId: string; groupId: string; entityType?: 'article' | 'page' }, { success: boolean; siteId: string; affectedPaths: string[] }>(
        'TRANSLATION_GROUP_DELETE',
        async (ctx) => {
            const siteId = await requireScopedSiteAdmin(ctx);
            const scopeType = ctx.data.entityType === 'page' ? 'page' : (ctx.data.entityType === 'article' ? 'article' : undefined);
            const peers = await findPeerTranslationNodes(ctx.dal.db, siteId, ctx.data.groupId, scopeType);
            const site = await ctx.dal.findSiteById(siteId);
            const defLoc = site?.default_locale || 'zh-CN';
            const affectedPaths = peers.map(p => buildLocalizedRoutePath(normalizeRoutePath(p.slug), p.locale || defLoc, defLoc));
            const stmts = buildDeleteTranslationGroupStatements(ctx.dal.db, ctx.data.groupId, siteId, scopeType);
            const settings = parseJson<Record<string, any>>(site?.settings, {});
            if (settings.translation_group_names && typeof settings.translation_group_names === 'object') {
                const nextNames = { ...settings.translation_group_names };
                let changed = false;
                if (scopeType) {
                    if (nextNames[scopeType] && typeof nextNames[scopeType] === 'object' && ctx.data.groupId in nextNames[scopeType]) {
                        nextNames[scopeType] = { ...nextNames[scopeType] };
                        delete nextNames[scopeType][ctx.data.groupId];
                        changed = true;
                    }
                } else {
                    for (const k of ['article', 'page'] as const) {
                        if (nextNames[k] && typeof nextNames[k] === 'object' && ctx.data.groupId in nextNames[k]) {
                            nextNames[k] = { ...nextNames[k] };
                            delete nextNames[k][ctx.data.groupId];
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    settings.translation_group_names = nextNames;
                    stmts.push(buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(settings)));
                }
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
            await invalidateSiteCache(ctx.dal.db, {
                siteId: ctx.result.siteId,
                dirtyPaths: ctx.result.affectedPaths,
                env: ctx.env,
                host: ctx.host
            });
        }
    );

    const syncTranslationGroupMembership = async (
        ctx: HookContext<{ id: string; groupId?: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null; entityType?: 'article' | 'page' }>,
        mode: 'join' | 'leave'
    ) => {
        const siteId = await requireScopedSiteAdmin(ctx);
        const isSuper = ctx.user?.global_role === 'superadmin';
        if (!isSuper) {
            assertPresent(await findNodeSiteAndSlug(ctx.dal.db, ctx.data.id, siteId));
        }
        const prevInfo = await findNodeTranslationInfo(ctx.dal.db, ctx.data.id);
        const scope = isSuper ? undefined : siteId;
        let nextGroupId = '';
        if (mode === 'join') {
            nextGroupId = normalizeTranslationGroupKey(ctx.data.groupId);
            if (!nextGroupId) throw new Error('GROUP_NAME_REQUIRED');
            const targetNode = await findContentEntityById(ctx.dal.db, ctx.data.id, undefined, scope);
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
            ? buildJoinTranslationGroupStatements(ctx.dal.db, ctx.data.id, nextGroupId, scope)
            : buildLeaveTranslationGroupStatements(ctx.dal.db, ctx.data.id, scope);
        await ctx.dal.batch(stmts);
        return { success: true, siteId, oldTranslationGroupId: prevInfo?.translation_group_id ?? null, entityType: prevInfo?.type };
    };

    const markTranslationGroupMembershipDirty = async (
        ctx: HookContext<{ id: string; groupId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null; entityType?: 'article' | 'page' }>
    ) => {
        if (!ctx.result?.success) return;
        const sId = ctx.result.siteId;
        const tgIds = [ctx.result.oldTranslationGroupId, ctx.data.groupId].filter((v): v is string => !!v);
        const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, ctx.data.id, tgIds.length ? tgIds : undefined, ctx.result.entityType);
        const node = await findContentEntityById(ctx.dal.db, ctx.data.id);
        const paths = [...peerPaths];
        if (node && !node.deleted_at && node.status === 'published') {
            const site = await ctx.dal.findSiteById(sId);
            const defLoc = site?.default_locale || 'zh-CN';
            paths.push(buildLocalizedRoutePath(normalizeRoutePath(node.slug), node.locale || defLoc, defLoc));
        }
        if (paths.length > 0) {
            await invalidateSiteCache(ctx.dal.db, {
                siteId: sId,
                invalidateSiteMemory: false,
                dirtyPaths: paths,
                env: ctx.env,
                host: ctx.host
            });
        }
    };

    engine.registerService<{ id: string; groupId: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>(
        'TRANSLATION_GROUP_JOIN',
        (ctx) => syncTranslationGroupMembership(ctx, 'join')
    );
    engine.tapAfter('TRANSLATION_GROUP_JOIN', markTranslationGroupMembershipDirty);

    engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId: string; oldTranslationGroupId: string | null }>(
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
                coverImageUrl: ctx.data?.coverImageUrl ?? ctx.data?.cover_image_url,
                locale: validatedLocale,
                status: ctx.data?.status,
                visibility: ctx.data?.visibility,
                publishedAt: ctx.data?.publishedAt,
                timezone: timeZone,
                authorId: ctx.user?.id || 'admin',
                metadata: ctx.data?.metadata,
                progress: ctx.data?.progress,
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
                    versionId: ctx.result.versionId,
                    versionNumber: ctx.result.versionNumber || 1,
                    isEdit: true,
                    unchanged: false,
                    siteId: sId,
                    slug: ctx.result.slug || ctx.data?.slug || ctx.result.id,
                    title: ctx.data?.title || '',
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
            await invalidateSiteCache(ctx.dal.db, {
                siteId: sId,
                invalidateQuery: true,
                purgePaths: [locSelfPath, ...oldLocPath],
                includeSystemFeeds: true,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    });
}
