import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { IPluginEngine } from '../types';
import { buildLocalizedRoutePath, isFutureUtcTimestamp } from '../core/i18n';
import { normalizeRoutePath } from '../core/dal/route-fallback.dal';
import {
    removeEntityFromSiteRoutes,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    buildDeleteEntitySiteRoutesStatement,
    buildBatchDeleteEntitySiteRoutesStatement
} from '../core/dal/cache-index.dal';
import {
    markTranslationGroupPeersDirty,
    buildTouchSiteUpdatedAtStatement,
    markDescendantRoutesDirty,
    invalidateSiteCache,
    purgeEdgeAndZoneCache
} from '../core/dal/cache-purge.dal';
import { rebuildSiteSitemapRoute } from '../core/dal/sitemap.dal';
import { notifyIndexNowUrls } from './indexnow.helper';
import { invalidateSiteMemoryCache } from '../core/dal/sites.dal';
import { CORE_SYSTEM_FEED_PATHS } from '../core/dal/site-routes-fast.dal';
import {
    findNodeSiteAndSlug,
    findContentEntityById,
    findNodeMetadataById,
    findNodesForPrefixReplace,
    findLatestVersionIdsForNode,
    findRestoredNodeById,
    buildUpdateNodeMetadataStatements,
    buildUpdateNodeSlugAndMetaStatement
} from '../core/dal/content.dal';
import { findActiveTemplateDependents } from '../core/dal/pages.dal';
import { findInboundRelationSourcePaths } from '../core/dal/relations.dal';
import { normalizeContentVisibility, buildPurgeTrashedBySlugStatements } from '../core/dal/content-common';
import { findLatestEntityVersionByType } from '../core/dal/versions.dal';
import {
    findDeletedItemIdsForEmptyTrash,
    normalizeTrashCategory,
    buildSoftDeleteNodeStatements,
    buildBatchSoftDeleteNodesByTypeStatements,
    buildRestoreNodeStatements,
    buildHardDeleteNodeStatements,
    buildBatchHardDeleteNodesByTypeStatements,
    buildHardDeleteDeletedVersionsForEntityStatements,
    buildCleanupOrphanedDeletedDatasetCollectionsStatement
} from '../core/dal/trash.dal';
import {
    requireScopedSiteAdmin,
    resolveNodeLocalizedRoutePath,
    normalizeAliasesList,
    buildEntitySiteRouteSyncStatements,
    runBatchedStatements,
    assertActiveSlugFreeForRestore,
    syncWikiRelationsBatch,
    assertPresent,
    denyCrossSite
} from './common.helper';
import { parseJson } from '../core/utils';

export function registerArticleBatchAndTrashServices(engine: IPluginEngine): void {
    engine.registerService<
        { ids: string[]; siteId?: string },
        { success: boolean; count: number; removedNodes: Array<{ id: string; site_id: string; slug: string; localizedPath?: string; translationGroupId?: string | null; type: string; isTemplate?: boolean }> }
    >('CONTENT_BATCH_SOFT_DELETE', async (ctx) => {
        const scopeSiteId = await requireScopedSiteAdmin(ctx);
        const isSuper = ctx.user?.global_role === 'superadmin';
        const ids = Array.isArray(ctx.data.ids) ? ctx.data.ids : [];
        if (ids.length === 0) {
            return { success: true, count: 0, removedNodes: [] };
        }
        if (ids.length > 50) {
            throw new Error('BATCH_LIMIT_EXCEEDED: Maximum 50 nodes per soft-delete batch');
        }

        const removedNodes: Array<{ id: string; site_id: string; slug: string; localizedPath?: string; translationGroupId?: string | null; type: string; isTemplate?: boolean }> = [];
        const groupedBySiteType = new Map<string, { siteId: string; type: any; ids: string[] }>();
        const allSiteIdsByGroup = new Map<string, string[]>();

        for (const id of ids) {
            const node = assertPresent(await findNodeSiteAndSlug(ctx.dal.db, id, isSuper ? undefined : scopeSiteId));
            const entityType = node.type || 'article';
            const existingNode = await findContentEntityById(ctx.dal.db, id, entityType, node.site_id);
            const nodeMeta = parseJson<Record<string, any>>(existingNode?.metadata, {});
            let isTemplate = false;
            if (entityType === 'page' && nodeMeta.page_type === 'template') {
                isTemplate = true;
                const deps = await findActiveTemplateDependents(ctx.dal.db, node.site_id, id, node.slug);
                if (deps.isDefaultTemplate || deps.referencingPageCount > 0) {
                    throw new Error('TEMPLATE_IN_USE_CANNOT_DELETE');
                }
            }
            const localizedPath = await resolveNodeLocalizedRoutePath(ctx.dal, node.site_id, entityType, node.slug, existingNode?.locale);
            const translationGroupId = existingNode?.translation_group_id || null;
            removedNodes.push({ id, site_id: node.site_id, slug: node.slug, localizedPath, translationGroupId, type: entityType, isTemplate });

            const key = `${node.site_id}:${entityType}`;
            let grp = groupedBySiteType.get(key);
            if (!grp) {
                grp = { siteId: node.site_id, type: entityType, ids: [] };
                groupedBySiteType.set(key, grp);
            }
            grp.ids.push(id);
            const siteList = allSiteIdsByGroup.get(node.site_id) || [];
            siteList.push(id);
            allSiteIdsByGroup.set(node.site_id, siteList);
        }

        const statements: D1PreparedStatement[] = [];
        for (const grp of groupedBySiteType.values()) {
            statements.push(...buildBatchSoftDeleteNodesByTypeStatements(ctx.dal.db, grp.ids, grp.type, grp.siteId));
        }
        for (const [sId, siteIds] of allSiteIdsByGroup.entries()) {
            statements.push(...buildBatchDeleteEntitySiteRoutesStatement(ctx.dal.db, sId, siteIds));
        }
        if (statements.length <= 45) {
            await ctx.dal.batch(statements);
        } else {
            await runBatchedStatements(ctx.dal, statements, 45);
        }
        return { success: true, count: ids.length, removedNodes };
    });

    engine.tapAfter<
        { ids: string[] },
        { success: boolean; count: number; removedNodes: Array<{ id: string; site_id: string; slug: string; localizedPath?: string; translationGroupId?: string | null; type: string; isTemplate?: boolean }> }
    >('CONTENT_BATCH_SOFT_DELETE', async (ctx) => {
        const sitePaths = new Map<string, Set<string>>();
        const siteTypes = new Map<string, Set<string>>();
        const templateSites = new Set<string>();
        const inboundItemsBySite = new Map<string, Array<{ id: string; slug: string; tgId?: string | null }>>();
        for (const node of ctx.result?.removedNodes ?? []) {
            if (!sitePaths.has(node.site_id)) sitePaths.set(node.site_id, new Set(CORE_SYSTEM_FEED_PATHS));
            if (!siteTypes.has(node.site_id)) siteTypes.set(node.site_id, new Set());
            if (!inboundItemsBySite.has(node.site_id)) inboundItemsBySite.set(node.site_id, []);
            if (node.localizedPath) sitePaths.get(node.site_id)!.add(node.localizedPath);
            else if (node.slug) sitePaths.get(node.site_id)!.add(normalizeRoutePath(node.slug));
            siteTypes.get(node.site_id)!.add(node.type);
            inboundItemsBySite.get(node.site_id)!.push({ id: node.id, slug: node.slug, tgId: node.translationGroupId });
            if (node.isTemplate) templateSites.add(node.site_id);
        }
        for (const [siteId, paths] of sitePaths) {
            const site = await ctx.dal.findSiteById(siteId);
            const types = siteTypes.get(siteId)!;
            const deps = [
                ...(types.has('micro') ? ['micro:*'] : []),
                ...(types.has('article') ? ['article:*'] : []),
                ...(types.has('dataset') ? ['dataset:*'] : [])
            ];
            for (const item of inboundItemsBySite.get(siteId) || []) {
                const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, siteId, item.id, item.tgId);
                peerPaths.forEach(p => paths.add(p));
                const inPaths = await findInboundRelationSourcePaths(ctx.dal.db, siteId, item.id, item.slug ? [item.slug] : [], site?.default_locale || 'zh-CN');
                inPaths.forEach(p => paths.add(p));
            }
            const isTplSite = templateSites.has(siteId);
            await invalidateSiteCache(ctx.dal.db, {
                siteId,
                invalidateQuery: types.has('dataset') || types.has('micro') || types.has('article'),
                dependencies: deps,
                dirtyPaths: Array.from(paths),
                includeSystemFeeds: true,
                markAllNonRedirectDirty: isTplSite,
                purgeEverything: isTplSite,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                if (!isTplSite && paths.size > 0) {
                    await notifyIndexNowUrls(site, Array.from(paths), { host: ctx.host, isRemoval: true });
                }
            }
        }
    });

    engine.tapBefore<{ ids: string[]; category?: string }>('NODE_BATCH_SET_CATEGORY', (ctx) => {
        if (!Array.isArray(ctx.data.ids) || ctx.data.ids.length === 0) {
            throw new Error('NO_NODES_SELECTED');
        }
    });

    engine.registerService<
        { ids: string[]; category?: string; siteId?: string },
        {
            success: boolean;
            count: number;
            category: string;
            affectedSites?: Array<{ siteId: string; depKeys: string[]; movedPaths: string[] }>;
        }
    >('NODE_BATCH_SET_CATEGORY', async (ctx) => {
        const scopeSiteId = await requireScopedSiteAdmin(ctx);
        const isSuper = ctx.user?.global_role === 'superadmin';
        const { ids, category } = ctx.data;
        const cleanCategory = String(category || '').trim();
        const normalizedCategory = (cleanCategory && cleanCategory !== '/') ? cleanCategory : '';
        const statements: D1PreparedStatement[] = [];
        const siteAffects = new Map<string, { depKeys: Set<string>; movedPaths: Set<string>; defaultLocale?: string }>();

        for (const nid of ids) {
            const node = assertPresent(await findNodeMetadataById(ctx.dal.db, nid, isSuper ? undefined : scopeSiteId));
            if (node.type === 'page') continue;
            const metaObj = parseJson<Record<string, any>>(node.metadata, {});
            delete metaObj.folder;
            if (normalizedCategory) {
                metaObj.category = normalizedCategory;
            } else {
                delete metaObj.category;
            }
            statements.push(...buildUpdateNodeMetadataStatements(ctx.dal.db, nid, JSON.stringify(metaObj), isSuper ? undefined : scopeSiteId, node.type));

            if (!siteAffects.has(node.site_id)) {
                const siteRow = await ctx.dal.findSiteById(node.site_id);
                siteAffects.set(node.site_id, {
                    depKeys: new Set<string>(),
                    movedPaths: new Set<string>(),
                    defaultLocale: siteRow?.default_locale || 'zh-CN'
                });
            }
            const entry = siteAffects.get(node.site_id)!;
            if (node.type === 'article') entry.depKeys.add('article:*');
            else if (node.type === 'micro') entry.depKeys.add('micro:*');

            if (node.status === 'published' && (!node.visibility || node.visibility === 'public')) {
                const locPath = buildLocalizedRoutePath(normalizeRoutePath(node.slug), node.locale || entry.defaultLocale || 'zh-CN', entry.defaultLocale || 'zh-CN');
                entry.movedPaths.add(locPath);
            }
        }

        if (statements.length > 0) {
            await runBatchedStatements(ctx.dal, statements, 45);
        }

        const affectedSites = Array.from(siteAffects.entries()).map(([siteId, info]) => ({
            siteId,
            depKeys: Array.from(info.depKeys),
            movedPaths: Array.from(info.movedPaths)
        }));

        return { success: true, count: ids.length, category: normalizedCategory, affectedSites };
    });

    engine.tapAfter<
        { ids: string[]; category?: string; siteId?: string },
        { success: boolean; count: number; category: string; affectedSites?: Array<{ siteId: string; depKeys: string[]; movedPaths: string[] }> }
    >('NODE_BATCH_SET_CATEGORY', async (ctx) => {
        const sites = ctx.result?.affectedSites || [];
        for (const item of sites) {
            const site = await ctx.dal.findSiteById(item.siteId);
            await invalidateSiteCache(ctx.dal.db, {
                siteId: item.siteId,
                invalidateQuery: true,
                dependencies: item.depKeys,
                dirtyPaths: item.movedPaths,
                includeSystemFeeds: true,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site && item.movedPaths.length > 0) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    });

    engine.registerService<
        { ids: string[]; fromPrefix?: string; toPrefix?: string; preserveAliases?: boolean; siteId?: string },
        {
            success: boolean;
            updatedCount: number;
            skippedCount: number;
            changes: Array<{ id: string; oldSlug: string; newSlug: string }>;
            affectedSites?: Array<{ siteId: string; depKeys: string[]; purgePaths: string[]; dirtyPaths: string[] }>;
        }
    >('NODE_BATCH_REPLACE_PREFIX', async (ctx) => {
        const scopeSiteId = await requireScopedSiteAdmin(ctx);
        const isSuper = ctx.user?.global_role === 'superadmin';
        const ids = Array.isArray(ctx.data.ids) ? ctx.data.ids : [];
        const fromPrefix = String(ctx.data.fromPrefix || '').trim().replace(/^\/+|\/+$/g, '');
        const toPrefix = String(ctx.data.toPrefix || '').trim().replace(/^\/+|\/+$/g, '');
        const preserveAliases = ctx.data.preserveAliases !== false;

        if (!fromPrefix && !toPrefix) {
            throw new Error('PREFIX_REPLACE_EMPTY_PARAMS');
        }

        const rows = await findNodesForPrefixReplace(ctx.dal.db, ids, isSuper ? undefined : scopeSiteId);
        if (rows.length !== Array.from(new Set(ids.filter(Boolean))).length) {
            denyCrossSite();
        }

        const stageStatements: D1PreparedStatement[] = [];
        const statements: D1PreparedStatement[] = [];
        const changes: Array<{ id: string; oldSlug: string; newSlug: string }> = [];
        const siteAffects = new Map<string, { depKeys: Set<string>; purgePaths: Set<string>; dirtyPaths: Set<string>; siteDefaultLocale: string }>();
        const pendingTargetsBySite = new Map<string, Set<string>>();
        const batchMovingIds = new Set(rows.map(r => r.id));

        for (const row of rows) {
            if (row.type !== 'page' && row.type !== 'article') continue;
            const metaObj = parseJson<Record<string, any>>(row.metadata, {});
            if (row.type === 'page' && metaObj.page_type === 'template') continue;

            const cleanSlug = String(row.slug || '').trim().replace(/^\/+|\/+$/g, '');
            if (!cleanSlug || row.slug.trim() === '/') continue;

            let nextBareSlug = '';
            if (fromPrefix) {
                if (cleanSlug !== fromPrefix && !cleanSlug.startsWith(`${fromPrefix}/`)) {
                    continue;
                }
                const suffix = cleanSlug === fromPrefix ? '' : cleanSlug.slice(fromPrefix.length + 1);
                nextBareSlug = [toPrefix, suffix].filter(Boolean).join('/');
            } else {
                nextBareSlug = [toPrefix, cleanSlug].filter(Boolean).join('/');
            }

            nextBareSlug = normalizeRoutePath(nextBareSlug).replace(/^\/+/, '');
            if (!nextBareSlug || nextBareSlug === cleanSlug) continue;

            if (!siteAffects.has(row.site_id)) {
                const siteRow = await ctx.dal.findSiteById(row.site_id);
                siteAffects.set(row.site_id, {
                    depKeys: new Set<string>(),
                    purgePaths: new Set<string>(),
                    dirtyPaths: new Set<string>(),
                    siteDefaultLocale: siteRow?.default_locale || 'zh-CN'
                });
            }
            const siteEntry = siteAffects.get(row.site_id)!;
            const defLoc = siteEntry.siteDefaultLocale;
            const nodeLocale = row.locale || defLoc;
            const oldLocalized = buildLocalizedRoutePath(normalizeRoutePath(cleanSlug), nodeLocale, defLoc);
            const newLocalized = await assertSiteRouteUnique(ctx.dal.db, row.site_id, normalizeRoutePath(nextBareSlug), row.id, nodeLocale, defLoc, batchMovingIds);

            let seenTargets = pendingTargetsBySite.get(row.site_id);
            if (!seenTargets) {
                seenTargets = new Set<string>();
                pendingTargetsBySite.set(row.site_id, seenTargets);
            }
            if (seenTargets.has(newLocalized)) {
                throw new Error(`PREFIX_REPLACE_BATCH_CONFLICT: [${newLocalized}]`);
            }
            seenTargets.add(newLocalized);

            const isRedirect = row.type === 'page' && metaObj.page_type === 'redirect';
            if (preserveAliases && !isRedirect && oldLocalized !== newLocalized) {
                const mergedAliases = normalizeAliasesList([...(Array.isArray(metaObj.aliases) ? metaObj.aliases : []), oldLocalized], newLocalized);
                if (mergedAliases.length > 0) {
                    await assertAliasRoutesAvailable(ctx.dal.db, row.site_id, mergedAliases, row.id);
                    metaObj.aliases = mergedAliases;
                }
            } else if (Array.isArray(metaObj.aliases)) {
                metaObj.aliases = normalizeAliasesList(metaObj.aliases, newLocalized);
                if (metaObj.aliases.length === 0) delete metaObj.aliases;
            }

            // Stage intermediate unique slugs before final assignment so cascading/swapped renames never violate UNIQUE(site_id, slug, locale).
            stageStatements.push(
                buildUpdateNodeSlugAndMetaStatement(ctx.dal.db, row.type, row.id, `__swap_${row.id}`, row.metadata || '{}', row.site_id)
            );
            statements.push(
                ...buildPurgeTrashedBySlugStatements(ctx.dal.db, row.type === 'page' ? 'pages' : 'articles', row.type, row.site_id, nextBareSlug, nodeLocale),
                buildUpdateNodeSlugAndMetaStatement(ctx.dal.db, row.type, row.id, nextBareSlug, JSON.stringify(metaObj), row.site_id)
            );
            changes.push({ id: row.id, oldSlug: cleanSlug, newSlug: nextBareSlug });

            const tgId = row.translation_group_id || metaObj.translation_group_id || null;
            siteEntry.depKeys.add(row.type === 'article' ? 'article:*' : 'page:*');
            siteEntry.purgePaths.add(oldLocalized);
            siteEntry.purgePaths.add(newLocalized);
            if (oldLocalized !== '/') siteEntry.dirtyPaths.add(oldLocalized);
            const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, row.site_id, row.id, [cleanSlug, nextBareSlug, row.title].filter(Boolean), defLoc);
            for (const ip of inboundPaths) {
                siteEntry.dirtyPaths.add(ip);
                siteEntry.purgePaths.add(ip);
            }
            const descPaths = oldLocalized !== '/' ? await markDescendantRoutesDirty(ctx.dal.db, row.site_id, oldLocalized) : [];
            for (const dp of descPaths) siteEntry.purgePaths.add(dp);

            const routeSync = buildEntitySiteRouteSyncStatements(ctx.dal.db, {
                siteId: row.site_id,
                entityId: row.id,
                entityType: row.type,
                localizedPath: newLocalized,
                locale: nodeLocale,
                translationGroupId: tgId,
                title: row.title || 'Untitled',
                visibility: row.visibility,
                status: row.status,
                publishedAt: row.published_at,
                meta: metaObj,
                purgeOtherRoutes: true
            });
            statements.push(...routeSync.statements);
            if (routeSync.isLive) {
                for (const aliasPath of routeSync.aliasPaths) {
                    siteEntry.purgePaths.add(aliasPath);
                }
                siteEntry.dirtyPaths.add(newLocalized);
            }
        }

        for (const sId of siteAffects.keys()) {
            statements.push(buildTouchSiteUpdatedAtStatement(ctx.dal.db, sId));
        }
        const allStmts = [...stageStatements, ...statements];
        if (allStmts.length > 0) {
            if (allStmts.length > 80) {
                throw new Error('BATCH_SIZE_EXCEEDED: Keep prefix replacement under 15 nodes per atomic batch');
            }
            // Execute swap-stage and final rename statements inside one D1 transaction so failures never leave __swap_ slugs.
            await ctx.dal.batch(allStmts);
            for (const sId of siteAffects.keys()) {
                invalidateSiteMemoryCache(sId);
            }
        }

        const affectedSites = Array.from(siteAffects.entries()).map(([siteId, info]) => ({
            siteId,
            depKeys: Array.from(info.depKeys),
            purgePaths: Array.from(info.purgePaths),
            dirtyPaths: Array.from(info.dirtyPaths)
        }));

        return {
            success: true,
            updatedCount: changes.length,
            skippedCount: rows.length - changes.length,
            changes,
            affectedSites
        };
    });

    engine.tapAfter<
        { ids: string[]; fromPrefix?: string; toPrefix?: string; preserveAliases?: boolean; siteId?: string },
        { success: boolean; updatedCount: number; skippedCount: number; changes: Array<{ id: string; oldSlug: string; newSlug: string }>; affectedSites?: Array<{ siteId: string; depKeys: string[]; purgePaths: string[]; dirtyPaths: string[] }> }
    >('NODE_BATCH_REPLACE_PREFIX', async (ctx) => {
        const sites = ctx.result?.affectedSites || [];
        for (const item of sites) {
            const site = await ctx.dal.findSiteById(item.siteId);
            await invalidateSiteCache(ctx.dal.db, {
                siteId: item.siteId,
                invalidateQuery: true,
                dependencies: item.depKeys,
                dirtyPaths: item.dirtyPaths,
                purgePaths: item.purgePaths,
                includeSystemFeeds: true,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                if (Array.isArray(item.purgePaths) && item.purgePaths.length > 0) {
                    await notifyIndexNowUrls(site, item.purgePaths, { host: ctx.host });
                }
            }
        }
    });

    engine.registerService<{ id: string; siteId?: string }, { success: boolean; restoredNode?: any }>(
        'CONTENT_RESTORE',
        async (ctx) => {
            const nodeId = ctx.data.id;
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const existing = assertPresent(await findRestoredNodeById(ctx.dal.db, nodeId, isSuper ? undefined : scopeSiteId));
            await assertActiveSlugFreeForRestore(ctx.dal.db, ctx.dal, existing);
            const activeVersions = await findLatestVersionIdsForNode(ctx.dal.db, nodeId, existing.site_id, {
                nodeDeletedAt: existing.deleted_at || null
            });
            if (existing.current_version_id) {
                const verKey = existing.type === 'article' ? 'artVerId'
                    : (existing.type === 'page' ? 'pageVerId'
                        : (existing.type === 'micro' ? 'microVerId' : 'datasetVerId'));
                activeVersions[verKey] = existing.current_version_id;
            }

            await ctx.dal.batch(buildRestoreNodeStatements(ctx.dal.db, nodeId, activeVersions, existing.type, existing.site_id, existing.deleted_at || null));
            const restoredNode = await findRestoredNodeById(ctx.dal.db, nodeId, existing.site_id);

            return { success: true, restoredNode };
        }
    );

    engine.tapAfter<{ id: string }, { success: boolean; restoredNode?: any }>(
        'CONTENT_RESTORE',
        async (ctx) => {
            const node = ctx.result?.restoredNode;
            if (!node) return;
            if (node.type === 'article' || node.type === 'micro') {
                const latestVer = await findLatestEntityVersionByType(ctx.dal.db, node.type, node.id);
                const rawBody = latestVer?.content_raw ?? node.content_raw ?? '';
                await syncWikiRelationsBatch(ctx.dal, node.site_id, node.id, node.type, rawBody, node.locale);
            }
            if (node.status !== 'published') return;
            if (node.type === 'micro') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: node.site_id,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: ['micro:*'],
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const nodeMeta = parseJson<Record<string, any>>(node.metadata, {});
            if (node.type === 'dataset') {
                const keys = nodeMeta.schema_slug ? [`dataset:${nodeMeta.schema_slug}`, 'dataset:*'] : ['dataset:*'];
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: node.site_id,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: keys,
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            if (node.type === 'page' && nodeMeta.page_type === 'template') return;
            const tgId = node.translation_group_id || null;
            const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, node.site_id, node.id, tgId);
            const nodeVis = normalizeContentVisibility(node.visibility);
            if (nodeVis === 'api_only') {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: node.site_id,
                    invalidateSiteMemory: false,
                    purgePaths: peerPaths,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const nowIso = new Date().toISOString();
            if (isFutureUtcTimestamp(node.published_at, nowIso)) {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: node.site_id,
                    invalidateSiteMemory: false,
                    purgePaths: peerPaths,
                    env: ctx.env,
                    host: ctx.host
                });
                return;
            }
            const normPath = normalizeRoutePath(node.slug);
            const site = await ctx.dal.findSiteById(node.site_id);
            const siteDefaultLocale = site?.default_locale || 'zh-CN';
            const nodeLocale = node.locale || siteDefaultLocale;
            const localizedPath = buildLocalizedRoutePath(normPath, nodeLocale, siteDefaultLocale);
            const routeSync = buildEntitySiteRouteSyncStatements(ctx.dal.db, {
                siteId: node.site_id,
                entityId: node.id,
                entityType: node.type,
                localizedPath,
                locale: nodeLocale,
                translationGroupId: tgId,
                title: node.title || 'Untitled',
                visibility: node.visibility,
                status: node.status,
                publishedAt: node.published_at,
                meta: nodeMeta
            });
            const aliases = routeSync.aliasPaths;
            await ctx.dal.batch(routeSync.statements);
            const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, node.site_id, node.id, [node.slug, node.title].filter(Boolean), siteDefaultLocale);
            await invalidateSiteCache(ctx.dal.db, {
                siteId: node.site_id,
                invalidateQuery: true,
                dependencies: node.type === 'article' ? ['article:*'] : undefined,
                dirtyPaths: inboundPaths,
                purgePaths: [localizedPath, ...aliases, ...peerPaths],
                includeSystemFeeds: true,
                siteOverride: site,
                env: ctx.env,
                host: ctx.host
            });
            if (site) {
                await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                if (nodeVis === 'public') {
                    await notifyIndexNowUrls(site, [localizedPath], {
                        host: ctx.host,
                        entityRobots: nodeMeta?.robots || nodeMeta?.meta_robots
                    });
                }
            }
        }
    );

    engine.registerService<{ ids: string[]; siteId?: string }, { success: boolean; count: number; restoredNodes: any[] }>(
        'CONTENT_BATCH_RESTORE',
        async (ctx) => {
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const ids = Array.isArray(ctx.data.ids) ? ctx.data.ids : [];
            if (ids.length === 0) {
                return { success: true, count: 0, restoredNodes: [] };
            }

            const statements: D1PreparedStatement[] = [];
            const targetIds: Array<{ id: string; siteId: string }> = [];
            const siteLocaleCache = new Map<string, string>();
            const batchSlugKeys = new Set<string>();
            const batchTgKeys = new Set<string>();
            for (const id of ids) {
                const existing = assertPresent(await findRestoredNodeById(ctx.dal.db, id, isSuper ? undefined : scopeSiteId));
                await assertActiveSlugFreeForRestore(ctx.dal.db, ctx.dal, existing, siteLocaleCache);
                const defLoc = siteLocaleCache.get(existing.site_id) || 'zh-CN';
                if (existing.slug && (existing.type === 'article' || existing.type === 'page' || existing.type === 'micro')) {
                    const slugKey = `${existing.site_id}:${existing.type}:${existing.slug}:${existing.type === 'micro' ? '' : (existing.locale || defLoc)}`;
                    if (batchSlugKeys.has(slugKey)) {
                        throw new Error(`SLUG_CONFLICT: Duplicate slug [${existing.slug}] in restore batch`);
                    }
                    batchSlugKeys.add(slugKey);
                }
                if (existing.type === 'article' || existing.type === 'page') {
                    const tgId = String((existing as any).translation_group_id || '').trim();
                    if (tgId) {
                        const tgKey = `${existing.site_id}:${existing.type}:${tgId}:${String(existing.locale || defLoc).toLowerCase()}`;
                        if (batchTgKeys.has(tgKey)) {
                            throw new Error(`TRANSLATION_GROUP_LOCALE_CONFLICT: Duplicate translation group [${tgId}] locale [${existing.locale || defLoc}] in restore batch`);
                        }
                        batchTgKeys.add(tgKey);
                    }
                }
                const activeVersions = await findLatestVersionIdsForNode(ctx.dal.db, id, existing.site_id, {
                    nodeDeletedAt: existing.deleted_at || null
                });
                if (existing.current_version_id) {
                    const verKey = existing.type === 'article' ? 'artVerId'
                        : (existing.type === 'page' ? 'pageVerId'
                            : (existing.type === 'micro' ? 'microVerId' : 'datasetVerId'));
                    activeVersions[verKey] = existing.current_version_id;
                }
                statements.push(...buildRestoreNodeStatements(ctx.dal.db, id, activeVersions, existing.type, existing.site_id, existing.deleted_at || null));
                targetIds.push({ id, siteId: existing.site_id });
            }

            await runBatchedStatements(ctx.dal, statements, 50);
            const restoredNodes: any[] = [];
            for (const item of targetIds) {
                const r = await findRestoredNodeById(ctx.dal.db, item.id, item.siteId);
                if (r) restoredNodes.push(r);
            }
            return { success: true, count: ids.length, restoredNodes };
        }
    );

    engine.tapAfter<{ ids: string[] }, { success: boolean; count: number; restoredNodes: any[] }>(
        'CONTENT_BATCH_RESTORE',
        async (ctx) => {
            const nodes = ctx.result?.restoredNodes || [];
            const nowIso = new Date().toISOString();
            const bySite = new Map<string, any[]>();
            for (const n of nodes) {
                if (!n) continue;
                if (n.type === 'article' || n.type === 'micro') {
                    const latestVer = await findLatestEntityVersionByType(ctx.dal.db, n.type, n.id);
                    await syncWikiRelationsBatch(ctx.dal, n.site_id, n.id, n.type, latestVer?.content_raw ?? n.content_raw ?? '', n.locale);
                }
                if (n.status !== 'published') continue;
                const list = bySite.get(n.site_id) || [];
                list.push(n);
                bySite.set(n.site_id, list);
            }
            for (const [siteId, list] of bySite) {
                const site = await ctx.dal.findSiteById(siteId);
                const defaultLoc = site?.default_locale || 'zh-CN';
                const depKeys = new Set<string>();
                const dirtyPaths = new Set<string>();
                const routeStmts: D1PreparedStatement[] = [];
                for (const node of list) {
                    if (node.type === 'micro') {
                        depKeys.add('micro:*');
                        continue;
                    }
                    if (node.type === 'dataset') {
                        depKeys.add('dataset:*');
                        continue;
                    }
                    if (node.type === 'article') depKeys.add('article:*');
                    const nodeMeta = parseJson<Record<string, any>>(node.metadata, {});
                    if (node.type === 'page' && nodeMeta.page_type === 'template') continue;
                    const tgId = node.translation_group_id || null;
                    const peers = await markTranslationGroupPeersDirty(ctx.dal.db, siteId, node.id, tgId, node.type === 'page' ? 'page' : 'article');
                    peers.forEach(p => dirtyPaths.add(p));
                    const nodeVis = normalizeContentVisibility(node.visibility);
                    if (nodeVis === 'api_only' || isFutureUtcTimestamp(node.published_at, nowIso)) continue;
                    const normPath = normalizeRoutePath(node.slug);
                    const locPath = buildLocalizedRoutePath(normPath, node.locale || defaultLoc, defaultLoc);
                    const routeSync = buildEntitySiteRouteSyncStatements(ctx.dal.db, {
                        siteId,
                        entityId: node.id,
                        entityType: node.type,
                        localizedPath: locPath,
                        locale: node.locale || defaultLoc,
                        translationGroupId: tgId,
                        title: node.title || 'Untitled',
                        visibility: node.visibility,
                        status: node.status,
                        publishedAt: node.published_at,
                        meta: nodeMeta
                    });
                    routeStmts.push(...routeSync.statements);
                    routeSync.aliasPaths.forEach(a => dirtyPaths.add(a));
                    dirtyPaths.add(locPath);
                }
                if (routeStmts.length > 0) await runBatchedStatements(ctx.dal, routeStmts, 45);
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateQuery: true,
                    dependencies: Array.from(depKeys),
                    dirtyPaths: Array.from(dirtyPaths),
                    includeSystemFeeds: true,
                    siteOverride: site,
                    env: ctx.env,
                    host: ctx.host
                });
                if (site) await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    );

    engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; slug?: string; type?: string; translationGroupId?: string | null }>(
        'CONTENT_PURGE',
        async (ctx) => {
            const nodeId = ctx.data.id;
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const node = assertPresent(await findNodeSiteAndSlug(ctx.dal.db, nodeId, isSuper ? undefined : scopeSiteId));
            if (!node.deleted_at) {
                throw new Error('CANNOT_PURGE_ACTIVE_ENTITY');
            }

            let translationGroupId: string | null = null;
            if (node.type === 'article' || node.type === 'page') {
                const fullEntity = await findRestoredNodeById(ctx.dal.db, nodeId, node.site_id).catch(() => null);
                translationGroupId = (fullEntity as any)?.translation_group_id || null;
            }

            const stmts = buildHardDeleteNodeStatements(ctx.dal.db, nodeId, node.type, node.site_id);
            if (node.type === 'dataset') {
                stmts.push(buildCleanupOrphanedDeletedDatasetCollectionsStatement(ctx.dal.db, node.site_id));
            }
            await ctx.dal.batch(stmts);
            return { success: true, siteId: node.site_id, slug: node.slug, type: node.type, translationGroupId };
        }
    );

    engine.tapAfter<{ id: string }, { success: boolean; siteId?: string; slug?: string; type?: string; translationGroupId?: string | null }>(
        'CONTENT_PURGE',
        async (ctx) => {
            if (ctx.result?.siteId) {
                const sId = ctx.result.siteId;
                if (ctx.result.type === 'dataset') {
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
                const peerPaths = await markTranslationGroupPeersDirty(
                    ctx.dal.db,
                    sId,
                    ctx.data.id,
                    ctx.result.translationGroupId || undefined,
                    ctx.result.type === 'page' ? 'page' : (ctx.result.type === 'article' ? 'article' : undefined)
                );
                await removeEntityFromSiteRoutes(ctx.dal.db, sId, ctx.data.id);
                const site = await ctx.dal.findSiteById(sId);
                const normSlugPath = ctx.result.slug !== undefined ? normalizeRoutePath(ctx.result.slug) : '/';
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateQuery: true,
                    dependencies: [ctx.result.type === 'micro' ? 'micro:*' : (ctx.result.type === 'page' ? 'page:*' : 'article:*')],
                    purgePaths: [normSlugPath, ...peerPaths],
                    includeSystemFeeds: true,
                    siteOverride: site,
                    env: ctx.env,
                    host: ctx.host
                });
                if (site) {
                    await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                }
            }
        }
    );

    engine.registerService<{ ids: string[]; siteId?: string }, { success: boolean; count: number; removedNodes?: Array<{ id: string; site_id: string; slug: string; type: string }> }>(
        'CONTENT_BATCH_HARD_DELETE',
        async (ctx) => {
            const scopeSiteId = await requireScopedSiteAdmin(ctx);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const ids = Array.isArray(ctx.data.ids) ? ctx.data.ids : [];
            if (ids.length === 0) {
                return { success: true, count: 0, removedNodes: [] };
            }

            const removedNodes: Array<{ id: string; site_id: string; slug: string; type: string }> = [];
            const groupedBySiteType = new Map<string, { siteId: string; type: any; ids: string[] }>();
            const routeIdsBySite = new Map<string, string[]>();
            const datasetSites = new Set<string>();
            for (const id of ids) {
                const node = assertPresent(await findNodeSiteAndSlug(ctx.dal.db, id, isSuper ? undefined : scopeSiteId));
                if (!node.deleted_at) {
                    throw new Error('CANNOT_PURGE_ACTIVE_ENTITY');
                }
                removedNodes.push({ id, site_id: node.site_id, slug: node.slug, type: node.type });
                const key = `${node.site_id}:${node.type}`;
                let grp = groupedBySiteType.get(key);
                if (!grp) {
                    grp = { siteId: node.site_id, type: node.type, ids: [] };
                    groupedBySiteType.set(key, grp);
                }
                grp.ids.push(id);
                if (node.type === 'article' || node.type === 'page') {
                    const list = routeIdsBySite.get(node.site_id) || [];
                    list.push(id);
                    routeIdsBySite.set(node.site_id, list);
                } else if (node.type === 'dataset') {
                    datasetSites.add(node.site_id);
                }
            }
            const statements: D1PreparedStatement[] = [];
            for (const grp of groupedBySiteType.values()) {
                statements.push(...buildBatchHardDeleteNodesByTypeStatements(ctx.dal.db, grp.ids, grp.type, grp.siteId));
            }
            for (const [sId, routeIds] of routeIdsBySite.entries()) {
                statements.push(...buildBatchDeleteEntitySiteRoutesStatement(ctx.dal.db, sId, routeIds));
            }
            for (const dsSite of datasetSites) {
                statements.push(buildCleanupOrphanedDeletedDatasetCollectionsStatement(ctx.dal.db, dsSite));
            }

            if (statements.length <= 45) {
                await ctx.dal.batch(statements);
            } else {
                await runBatchedStatements(ctx.dal, statements, 45);
            }
            return { success: true, count: ids.length, removedNodes };
        }
    );

    engine.tapAfter<{ ids: string[] }, { success: boolean; count: number; removedNodes?: Array<{ id: string; site_id: string; slug: string; type: string }> }>(
        'CONTENT_BATCH_HARD_DELETE',
        async (ctx) => {
            const removed = ctx.result?.removedNodes || [];
            if (removed.length === 0) return;
            const bySite = new Map<string, Array<{ id: string; slug: string; type: string }>>();
            for (const r of removed) {
                const list = bySite.get(r.site_id) || [];
                list.push(r);
                bySite.set(r.site_id, list);
            }
            for (const [siteId, items] of bySite) {
                const types = new Set(items.map(i => i.type));
                const deps = [
                    ...(types.has('article') ? ['article:*'] : []),
                    ...(types.has('micro') ? ['micro:*'] : []),
                    ...(types.has('dataset') ? ['dataset:*'] : [])
                ];
                const site = await ctx.dal.findSiteById(siteId);
                const aggPaths = new Set<string>();
                const defLoc = site?.default_locale || 'zh-CN';
                for (const it of items) {
                    if (it.slug) aggPaths.add(normalizeRoutePath(it.slug));
                    const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, siteId, it.id, undefined, it.type === 'page' ? 'page' : (it.type === 'article' ? 'article' : undefined));
                    peerPaths.forEach(p => aggPaths.add(p));
                    const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, siteId, it.id, it.slug ? [it.slug] : [], defLoc);
                    inboundPaths.forEach(p => aggPaths.add(p));
                }
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateQuery: types.has('dataset') || types.has('micro') || types.has('article'),
                    dependencies: deps,
                    dirtyPaths: Array.from(aggPaths),
                    includeSystemFeeds: true,
                    siteOverride: site,
                    env: ctx.env,
                    host: ctx.host
                });
                if (site) await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
            }
        }
    );

    engine.registerService<{ siteId: string; category: string }, { success: boolean }>(
        'TRASH_EMPTY',
        async (ctx) => {
            const siteId = await requireScopedSiteAdmin(ctx);
            const category = normalizeTrashCategory(ctx.data.category);

            const { fullyDeletedIds, softDeletedVersionOnlyIds } = await findDeletedItemIdsForEmptyTrash(ctx.dal.db, siteId, category);
            const statements: D1PreparedStatement[] = [];
            for (const id of fullyDeletedIds) {
                statements.push(...buildHardDeleteNodeStatements(ctx.dal.db, id, category, siteId));
                if (category === 'article' || category === 'page') {
                    statements.push(buildDeleteEntitySiteRoutesStatement(ctx.dal.db, siteId, id));
                }
            }
            for (const id of softDeletedVersionOnlyIds) {
                statements.push(...buildHardDeleteDeletedVersionsForEntityStatements(ctx.dal.db, category, id, siteId));
            }
            if (category === 'dataset') {
                statements.push(buildCleanupOrphanedDeletedDatasetCollectionsStatement(ctx.dal.db, siteId));
            }

            for (let i = 0; i < statements.length; i += 50) {
                await ctx.dal.batch(statements.slice(i, i + 50));
            }
            if (category === 'dataset') {
                const purgePaths = await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: ['dataset:*'],
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host,
                    skipPurge: true
                });
                ctx.meta._trashEmptyPurge = { siteId, category, purgePaths, site: null };
            }
            if (fullyDeletedIds.length > 0 && (category === 'article' || category === 'page' || category === 'micro')) {
                const site = await ctx.dal.findSiteById(siteId);
                const purgePaths = await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateQuery: true,
                    dependencies: [`${category}:*`],
                    includeSystemFeeds: true,
                    siteOverride: site,
                    env: ctx.env,
                    host: ctx.host,
                    skipPurge: true
                });
                ctx.meta._trashEmptyPurge = { siteId, category, purgePaths, site };
            }
            return { success: true };
        }
    );

    engine.tapAfter<{ siteId: string; category: string }, { success: boolean }>(
        'TRASH_EMPTY',
        async (ctx) => {
            const p = ctx.meta?._trashEmptyPurge as { siteId: string; category: string; purgePaths: string[]; site: any } | undefined;
            if (!p?.siteId) return;
            await purgeEdgeAndZoneCache(ctx.dal.db, p.siteId, p.purgePaths || ['/'], {
                siteOverride: p.site,
                env: ctx.env
            });
            if (p.site && (p.category === 'article' || p.category === 'page')) {
                await rebuildSiteSitemapRoute(ctx.dal.db, p.site, ctx.host);
            }
        }
    );
}
