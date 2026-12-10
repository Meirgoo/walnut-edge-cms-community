import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext, ArticleStatus } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { isValidRedirectTarget, sanitizeRedirectTarget } from '../core/utils';
import {
    normalizeRoutePath,
    removeEntityFromSiteRoutes,
    markTranslationGroupPeersDirty,
    markDescendantRoutesDirty,
    rebuildSiteSitemapRoute,
    purgeEdgeAndZoneCache,
    buildSiteFeedAndSystemPaths,
    findNodeSiteAndSlug,
    buildSoftDeleteNodeStatements,
    markRoutesDirtyByDependency,
    getSiteSettingsString,
    buildUpdateSiteSettingsOnlyStatement,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    buildUpsertSiteRouteStatement,
    buildDeleteOtherSiteRoutesStatement,
    buildDeleteEntitySiteRoutesStatement,
    buildMarkHomeAndSitemapRoutesDirtyStatement,
    buildMarkSitemapRouteDirtyStatement,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    buildTouchSiteUpdatedAtStatement,
    findPageLookupTargetBySlug,
    findPageForVcs,
    findEntityVersionById,
    findLatestPageVersion,
    findMaxEntityVersionNumber,
    findActiveTemplateDependents,
    isRestrictedAccess,
    normalizeContentVisibility,
    buildUpdatePageMetadataOnlyStatement,
    buildUpdatePageVersionSnapshotStatement,
    buildInsertPageVersionStatement,
    buildUpdatePageWithVersionStatement,
    buildPurgeTrashedBySlugStatements,
    buildInsertPageStatement,
    findPublishedTheme,
    invalidateSiteMemoryCache,
    findInboundRelationSourcePaths,
    markSiteRoutesDirty
} from '../core/dal';
import {
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizeEntitySlug,
    normalizePublishedAtInput,
    resolveNormalizedPublishState,
    isExplicitPublishedAtNull,
    assertExpectedVersionMatch,
    normalizeAliasesList,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    resolveAndValidateEntityTranslationGroup,
    resolveTemplateRefFromJsonContract,
    pruneEmptyOptionalMetaFields,
    denyCrossSite,
    SaveEntityPayload,
    SaveEntityResult,
    SaveNodePayload,
    SaveNodeResult
} from './common.helper';

export interface SetDefaultTemplatePayload {
    siteId: string;
    templateId: string;
}

import { parseJson } from '../core/utils';

function collectStringsFromBlocks(val: unknown, out: string[] = []): string {
    if (typeof val === 'string') {
        if (val.includes('[[')) out.push(val);
    } else if (Array.isArray(val)) {
        for (const item of val) collectStringsFromBlocks(item, out);
    } else if (val && typeof val === 'object') {
        for (const v of Object.values(val)) collectStringsFromBlocks(v, out);
    }
    return out.join('\n\n');
}

function sortJsonValue(val: unknown): unknown {
    if (Array.isArray(val)) return val.map(sortJsonValue);
    if (val && typeof val === 'object') {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(val as Record<string, unknown>).sort()) {
            const v = (val as Record<string, unknown>)[k];
            if (v !== undefined) sorted[k] = sortJsonValue(v);
        }
        return sorted;
    }
    return val;
}

function normalizePageMetaForDiff(meta: Record<string, any>): string {
    const out: Record<string, unknown> = {};
    const pageType = String(meta?.page_type || 'single');
    for (const [k, rawV] of Object.entries(meta || {})) {
        if (rawV === undefined || rawV === null || rawV === '') continue;
        if (k === 'robots' && rawV === 'index, follow') continue;
        if (k === 'access_permission' && rawV === 'public') continue;
        if (k === 'redirect_code' && pageType !== 'redirect' && (String(rawV) === '301' || String(rawV) === '302')) continue;
        if (Array.isArray(rawV) && rawV.length === 0 && (k === 'aliases' || k === 'tags' || k === 'keywords')) continue;
        out[k] = sortJsonValue(rawV);
    }
    return JSON.stringify(sortJsonValue(out));
}

function isPageContentSemanticallyEqual(rawA: string, rawB: string): boolean {
    if (rawA === rawB) return true;
    const parsedA = parseJson<unknown>(rawA, null);
    const parsedB = parseJson<unknown>(rawB, null);
    if (parsedA === null || parsedB === null) return false;
    return JSON.stringify(sortJsonValue(parsedA)) === JSON.stringify(sortJsonValue(parsedB));
}

export function stripDisallowedBlockCustomJs(blocks: any[], allowCustomJsSlugs: Set<string>): boolean {
    if (!Array.isArray(blocks) || blocks.length === 0) return false;
    let stripped = false;
    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        const compSlug = String(block.component || block.componentSlug || block.componentType || block.type || '').trim().toLowerCase();
        if (allowCustomJsSlugs.has(compSlug)) continue;
        if ('custom_js' in block) {
            delete block.custom_js;
            stripped = true;
        }
        if (block.props && typeof block.props === 'object' && 'custom_js' in block.props) {
            delete block.props.custom_js;
            stripped = true;
        }
        if (block.data && typeof block.data === 'object' && 'custom_js' in block.data) {
            delete block.data.custom_js;
            stripped = true;
        }
    }
    return stripped;
}

export async function persistPageWithVcs(
    ctx: HookContext<SaveEntityPayload, SaveEntityResult>
): Promise<SaveEntityResult> {
    const { dal, data, user } = ctx;
    const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
    await assertSiteAdmin(dal, siteId, user);

    const authorId = user?.id || 'admin';
    const isEdit = !!(data.isEdit && data.id);
    const pageId = data.id || nanoId('page');
    const siteRow = await dal.findSiteById(siteId);
    const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
    const locale = assertLocaleSupportedForSite(siteRow, data.locale);
    const timeZone = String(data.timezone || '').trim() || getUserTimezone(user, siteRow);
    const nowIso = new Date().toISOString();
    const explicitStatus = typeof data.status === 'string' && data.status.trim() ? (data.status.trim() as ArticleStatus) : undefined;
    let status: ArticleStatus = explicitStatus || 'draft';
    const summary = data.summary || '';
    const contentRaw = data.contentRaw || '[]';
    const commitMessage = (data.commitMessage || '').trim();

    const pageType = data.metadata?.page_type || 'single';
    const isTemplatePage = pageType === 'template';
    const isRedirectPage = pageType === 'redirect';
    const visibility = normalizeContentVisibility(data.visibility, data.metadata?.access_permission);
    if (isRedirectPage && data.metadata?.redirect_url && !isValidRedirectTarget(data.metadata.redirect_url)) {
        throw new Error('INVALID_REDIRECT_URL');
    }

    const isPageContentSlotBlock = (b: any) =>
        b && typeof b === 'object' && (b.component === '@slot:page_content' || b.component === 'slot:page_content' || b.id === '@slot:page_content');

    const metaObj: Record<string, any> = { ...(data.metadata || {}) };
    if ((data as any).folder !== undefined && metaObj.folder === undefined) {
        metaObj.folder = (data as any).folder;
    }
    pruneEmptyOptionalMetaFields(metaObj);
    if (data.visibility !== undefined && data.metadata?.access_permission === undefined) {
        delete metaObj.access_permission;
    }
    if (visibility === 'password' && !String(metaObj.access_password || '').trim()) {
        metaObj.access_password = String(Math.floor(100000 + Math.random() * 900000));
    }
    const parsedBlocks = parseJson<any>(contentRaw, null);
    let effectiveContentRaw = contentRaw;
    if (Array.isArray(parsedBlocks)) {
        const filtered = isTemplatePage ? parsedBlocks : parsedBlocks.filter((b: any) => !isPageContentSlotBlock(b));
        metaObj.blocks = filtered;
        if (!isTemplatePage && filtered.length !== parsedBlocks.length) {
            effectiveContentRaw = JSON.stringify(filtered);
        }
    } else if (parsedBlocks && Array.isArray(parsedBlocks.blocks)) {
        const filtered = isTemplatePage ? parsedBlocks.blocks : parsedBlocks.blocks.filter((b: any) => !isPageContentSlotBlock(b));
        metaObj.blocks = filtered;
        if (!isTemplatePage && filtered.length !== parsedBlocks.blocks.length) {
            effectiveContentRaw = JSON.stringify({ ...parsedBlocks, blocks: filtered });
        }
    } else if (!Array.isArray(metaObj.blocks)) {
        metaObj.blocks = [];
    } else if (!isTemplatePage) {
        metaObj.blocks = metaObj.blocks.filter((b: any) => !isPageContentSlotBlock(b));
    }

    // Default newly created master templates to include @slot:page_content so single pages can expand into them out of the box.
    if (!isEdit && isTemplatePage && metaObj.blocks.length === 0) {
        metaObj.blocks = [{ id: '@slot:page_content', component: '@slot:page_content', target_slot: 'main' }];
        effectiveContentRaw = JSON.stringify(metaObj.blocks);
    }

    // Strip custom_js unless the component explicitly opts in via allow_custom_js === true in the active theme.
    const hasIncomingCustomJs = Array.isArray(metaObj.blocks) && metaObj.blocks.some((b: any) =>
        b && typeof b === 'object' && (b.custom_js !== undefined || b.props?.custom_js !== undefined || b.data?.custom_js !== undefined)
    );
    if (hasIncomingCustomJs) {
        const theme = await findPublishedTheme(dal.db, siteId);
        const allowCustomJsSlugs = new Set<string>();
        const themeComps: any[] = theme?.metadata?.components || theme?.metadata?.componentNodes || [];
        for (const comp of themeComps) {
            const cMeta = parseJson<Record<string, any>>(comp?.metadata, {});
            if (comp?.allow_custom_js === true || cMeta?.allow_custom_js === true) {
                const s = String(comp.slug || comp.type || cMeta.slug || cMeta.type || '').trim().toLowerCase();
                if (s) allowCustomJsSlugs.add(s);
            }
        }
        if (stripDisallowedBlockCustomJs(metaObj.blocks, allowCustomJsSlugs)) {
            if (Array.isArray(parsedBlocks)) {
                effectiveContentRaw = JSON.stringify(metaObj.blocks);
            } else if (parsedBlocks && typeof parsedBlocks === 'object' && Array.isArray(parsedBlocks.blocks)) {
                parsedBlocks.blocks = metaObj.blocks;
                effectiveContentRaw = JSON.stringify(parsedBlocks);
            }
        }
    }

    if (metaObj.folder !== undefined) {
        const cleanFolder = String(metaObj.folder || '').trim();
        if (!cleanFolder || cleanFolder === '/') delete metaObj.folder;
        else metaObj.folder = cleanFolder;
    }

    let title = (data.title || '').trim() || 'Untitled Page';
    const slug = normalizeEntitySlug(data.slug, 'page');
    const routePath = normalizeRoutePath(slug);
    const localizedPath = !isTemplatePage
        ? await assertSiteRouteUnique(dal.db, siteId, routePath, isEdit ? pageId : null, locale, siteDefaultLocale)
        : routePath;

    const normalizedAliases = (!isTemplatePage && !isRedirectPage)
        ? normalizeAliasesList(metaObj.aliases, localizedPath)
        : [];
    if (normalizedAliases.length > 0) {
        metaObj.aliases = normalizedAliases;
        await assertAliasRoutesAvailable(dal.db, siteId, normalizedAliases, isEdit ? pageId : null);
    } else {
        delete metaObj.aliases;
    }

    const existing = isEdit ? await findPageForVcs(dal.db, pageId) : null;
    if (isEdit && existing && existing.site_id !== siteId) {
        denyCrossSite();
    }
    const existingMetaStr = existing
        ? (typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata || {}))
        : '{}';
    const existingMetaObj = existing ? parseJson<Record<string, any>>(existingMetaStr, {}) : {};

    const hasExplicitTgField = data.translationGroupId !== undefined
        || metaObj.translation_group !== undefined
        || metaObj.translation_group_id !== undefined;
    const rawExplicitTg = data.translationGroupId !== undefined
        ? data.translationGroupId
        : (metaObj.translation_group !== undefined ? metaObj.translation_group : metaObj.translation_group_id);
    delete metaObj.translation_group;

    const existingTgId = existing ? String(existing.translation_group_id || existingMetaObj.translation_group_id || '').trim() : '';
    const resolvedTgId = await resolveAndValidateEntityTranslationGroup(dal, {
        siteId,
        entityType: 'page',
        entityId: isEdit ? pageId : null,
        isEdit: Boolean(isEdit && existing),
        rawExplicitTg,
        hasExplicitTgField,
        existingTgId,
        locale,
        pageType: isTemplatePage ? 'template' : (isRedirectPage ? 'redirect' : 'single')
    });
    metaObj.translation_group_id = resolvedTgId;

    const metadataStr = JSON.stringify(metaObj);
    const pageMeta = metaObj;
    const normalizedVis = normalizeContentVisibility(visibility, metaObj.access_permission);
    const isPageRestricted = normalizedVis !== 'public';
    const isSpecialStatusPage = routePath === '/404' || routePath === '/500' || routePath === '/503' || routePath === '/maintenance';
    const effectiveRouteVis = isSpecialStatusPage ? 'unlisted' : normalizedVis;
    const resolvedStatusCode = isRedirectPage
        ? (String(data.metadata?.redirect_code) === '301' ? 301 : 302)
        : (routePath === '/404' ? 404 : (routePath === '/500' ? 500 : ((routePath === '/503' || routePath === '/maintenance') ? 503 : 200)));

    const buildPageRouteStmts = (effectiveStatus: ArticleStatus, resolvedPublishedAt?: string | null): D1PreparedStatement[] => {
        const nowTs = Date.now();
        const rawSchedAt = String(
            resolvedPublishedAt !== undefined
                ? (resolvedPublishedAt || '')
                : (data.publishedAt || data.published_at || metaObj.scheduled_at || '')
        ).trim();
        const normSchedIso = rawSchedAt ? (normalizePublishedAtInput(rawSchedAt, undefined, timeZone) || rawSchedAt.replace(' ', 'T')) : '';
        const schedTs = normSchedIso ? Date.parse(normSchedIso) : NaN;
        const isFutureScheduled = Boolean(normSchedIso && (!Number.isNaN(schedTs) ? schedTs > nowTs : normSchedIso > nowIso));
        const isLiveRoute = !isTemplatePage && effectiveStatus === 'published' && normalizedVis !== 'api_only' && !isFutureScheduled;
        const keepPaths = (isLiveRoute && !isRedirectPage) ? [localizedPath, ...normalizedAliases] : [localizedPath];
        const stmts: D1PreparedStatement[] = [
            buildDeleteOtherSiteRoutesStatement(dal.db, siteId, pageId, keepPaths)
        ];
        if (isLiveRoute) {
            stmts.push(
                buildUpsertSiteRouteStatement(dal.db, {
                    siteId,
                    path: localizedPath,
                    entityType: isRedirectPage ? 'redirect' : 'page',
                    entityId: pageId,
                    locale,
                    translationGroupId: pageMeta.translation_group_id || null,
                    title,
                    renderedHtml: null,
                    statusCode: resolvedStatusCode,
                    visibility: effectiveRouteVis,
                    redirectTarget: isRedirectPage ? sanitizeRedirectTarget(data.metadata?.redirect_url) : null,
                    isDirty: isRedirectPage ? 0 : 1,
                    changefreq: routePath === '/' ? 'daily' : 'weekly',
                    priority: routePath === '/' ? 1.0 : 0.6
                })
            );
            if (!isRedirectPage && !isSpecialStatusPage) {
                for (const aliasPath of normalizedAliases) {
                    stmts.push(
                        buildUpsertSiteRouteStatement(dal.db, {
                            siteId,
                            path: aliasPath,
                            entityType: 'redirect',
                            entityId: pageId,
                            locale,
                            translationGroupId: pageMeta.translation_group_id || null,
                            title,
                            renderedHtml: null,
                            statusCode: 301,
                            visibility: effectiveRouteVis,
                            redirectTarget: localizedPath,
                            isDirty: 0
                        })
                    );
                }
            }
        } else {
            stmts.push(
                buildDeleteEntitySiteRoutesStatement(dal.db, siteId, pageId)
            );
        }

        if (isTemplatePage) {
            stmts.push(buildMarkAllNonRedirectSiteRoutesDirtyStatement(dal.db, siteId, nowIso));
        } else if (localizedPath !== '/') {
            stmts.push(buildMarkHomeAndSitemapRoutesDirtyStatement(dal.db, siteId, nowIso));
        } else {
            stmts.push(buildMarkSitemapRouteDirtyStatement(dal.db, siteId, nowIso));
        }
        stmts.push(buildTouchSiteUpdatedAtStatement(dal.db, siteId, nowIso));
        return stmts;
    };

    const makeResult = (
        verId: string,
        verNum: number,
        unchanged: boolean,
        isEditMode: boolean,
        extra?: { extraDirtyPaths?: string[]; extraPurgePaths?: string[]; oldTranslationGroupId?: string | null; publishedAt?: string | null }
    ): SaveEntityResult => ({
        id: pageId,
        nodeId: pageId,
        versionId: verId,
        versionNumber: verNum,
        isEdit: isEditMode,
        unchanged,
        siteId,
        slug: isTemplatePage ? slug : localizedPath,
        title,
        type: 'page',
        locale,
        status,
        translationGroupId: pageMeta.translation_group_id || null,
        oldTranslationGroupId: extra?.oldTranslationGroupId ?? null,
        extraDirtyPaths: extra?.extraDirtyPaths,
        extraPurgePaths: extra?.extraPurgePaths,
        isTemplate: isTemplatePage,
        publishedAt: extra?.publishedAt,
        visibility,
        metadata: pageMeta
    });

    if (isEdit && existing) {
        if (existing.deleted_at) {
            throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
        }
        const latestVer = (existing.current_version_id ? await findEntityVersionById(dal.db, existing.current_version_id, siteId) : null)
            || await findLatestPageVersion(dal.db, pageId);
        if (!latestVer) {
            throw new Error('ENTITY_VERSION_NOT_FOUND');
        }

        // Preserve fields omitted by the PageEditor HTML form (e.g. AI-seeded seo_title, seo_description, template_slug) when untouched.
        if (metaObj.seo_title === undefined && data.metadata?.seo_title === undefined && existingMetaObj.seo_title) {
            metaObj.seo_title = existingMetaObj.seo_title;
        }
        if (metaObj.seo_description === undefined && data.metadata?.seo_description === undefined && existingMetaObj.seo_description && existingMetaObj.seo_description === summary) {
            metaObj.seo_description = existingMetaObj.seo_description;
        }
        if (metaObj.template_slug === undefined && data.metadata?.template_slug === undefined && existingMetaObj.template_slug && (metaObj.template_page_id || '') === (existingMetaObj.template_page_id || '')) {
            metaObj.template_slug = existingMetaObj.template_slug;
        }
        if (data.metadata?.folder === undefined && (data as any).folder === undefined && typeof existingMetaObj.folder === 'string' && existingMetaObj.folder.trim() && existingMetaObj.folder.trim() !== '/') {
            metaObj.folder = existingMetaObj.folder.trim();
        }
        const clearPub = isExplicitPublishedAtNull(data);
        const explicitPublishedAt = clearPub ? null : normalizePublishedAtInput(data.publishedAt ?? data.published_at, existing.published_at || null, timeZone);
        const pubState = resolveNormalizedPublishState({
            requestedStatus: explicitStatus || existing.status || 'draft',
            explicitPublishedAt,
            clearPublishedAt: clearPub,
            existingPublishedAt: existing.published_at || null,
            nowIso
        });
        status = pubState.status;
        if (status === 'scheduled' && pubState.publishedAt) {
            metaObj.scheduled_at = pubState.publishedAt;
        }
        const effectiveMetaStr = JSON.stringify(metaObj);
        const oldTgId = existing.translation_group_id || existingMetaObj.translation_group_id || null;
        const isTgColUnchanged = (existing.translation_group_id || null) === resolvedTgId;
            const isTitleUnchanged = existing.title === title;
            const isSlugUnchanged = existing.slug === slug;
            const isLocaleUnchanged = (existing.locale || 'zh-CN') === locale;
            const isStatusUnchanged = existing.status === status;
            const isVisibilityUnchanged = (existing.visibility || 'public') === visibility;
            const isSummaryUnchanged = (existing.summary || '') === summary;
            const isMetaUnchanged = normalizePageMetaForDiff(existingMetaObj) === normalizePageMetaForDiff(metaObj);

            const buildHierarchyCascade = async (): Promise<{
                stmts: D1PreparedStatement[];
                dirtyPaths: string[];
                purgePaths: string[];
            }> => {
                const purgeSet = new Set<string>();
                if (isSlugUnchanged && isLocaleUnchanged && isStatusUnchanged && isVisibilityUnchanged) {
                    return { stmts: [], dirtyPaths: [], purgePaths: [] };
                }
                const oldSelfBare = normalizeRoutePath(existing.slug);
                const oldSelfLoc = buildLocalizedRoutePath(oldSelfBare, existing.locale || siteDefaultLocale, siteDefaultLocale);
                if (oldSelfLoc !== localizedPath || status !== 'published' || isPageRestricted) {
                    purgeSet.add(oldSelfLoc);
                }
                return { stmts: [], dirtyPaths: [], purgePaths: Array.from(purgeSet) };
            };

            if (latestVer) {
                assertExpectedVersionMatch(existing, data.expectedVersionId ?? data.expected_version_id);
                const isContentUnchanged = isPageContentSemanticallyEqual(latestVer.content_raw || '', effectiveContentRaw);
                const resolvedPublishedAt = pubState.publishedAt;
                const resolvedClearPub = resolvedPublishedAt === null;
                const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;
                const oldAliases = normalizeAliasesList(existingMetaObj.aliases);
                const aliasPurgePaths = Array.from(new Set([...oldAliases, ...normalizedAliases]));

                if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isLocaleUnchanged && isStatusUnchanged && isVisibilityUnchanged && isSummaryUnchanged && isMetaUnchanged && isTgColUnchanged && isPublishedAtUnchanged) {
                    return makeResult(latestVer.id, latestVer.version_number, true, true);
                }

                const slugDupPurge = (!isSlugUnchanged || !isLocaleUnchanged)
                    ? buildPurgeTrashedBySlugStatements(dal.db, 'pages', 'page', siteId, slug, locale)
                    : [];
                const cascade = await buildHierarchyCascade();
                const allPurgePaths = Array.from(new Set([...cascade.purgePaths, ...aliasPurgePaths]));

                if (isContentUnchanged) {
                    await dal.batch([
                        ...slugDupPurge,
                        buildUpdatePageMetadataOnlyStatement(dal.db, {
                            title,
                            slug,
                            locale,
                            translationGroupId: pageMeta.translation_group_id || null,
                            status,
                            visibility,
                            summary,
                            metadataStr: effectiveMetaStr,
                            publishedAt: resolvedPublishedAt,
                            clearPublishedAt: resolvedClearPub,
                            pageId,
                            siteId
                        }),
                        buildUpdatePageVersionSnapshotStatement(dal.db, {
                            title,
                            summary,
                            metadataSnapshot: effectiveMetaStr,
                            versionId: latestVer.id
                        }),
                        ...buildPageRouteStmts(status, pubState.routePublishedAt),
                        ...cascade.stmts
                    ]);
                    invalidateSiteMemoryCache(siteId);
                    return makeResult(latestVer.id, latestVer.version_number, false, true, {
                        extraDirtyPaths: cascade.dirtyPaths,
                        extraPurgePaths: allPurgePaths,
                        oldTranslationGroupId: oldTgId,
                        publishedAt: resolvedPublishedAt
                    });
                }

                const maxVer = await findMaxEntityVersionNumber(dal.db, 'page', pageId);
                const nextVersionNumber = Math.max(latestVer.version_number, maxVer) + 1;
                const newVersionId = nanoId('ver');

                await dal.batch([
                    ...slugDupPurge,
                    buildInsertPageVersionStatement(dal.db, {
                        id: newVersionId,
                        siteId,
                        pageId,
                        versionNumber: nextVersionNumber,
                        title,
                        summary,
                        contentRaw: effectiveContentRaw,
                        metadataSnapshot: effectiveMetaStr,
                        commitMessage: commitMessage || `Page snapshot v${nextVersionNumber}`,
                        authorId,
                        createdAt: nowIso
                    }),
                    buildUpdatePageWithVersionStatement(dal.db, {
                        title,
                        slug,
                        locale,
                        translationGroupId: pageMeta.translation_group_id || null,
                        status,
                        visibility,
                        summary,
                        metadataStr: effectiveMetaStr,
                        versionId: newVersionId,
                        publishedAt: resolvedPublishedAt,
                        clearPublishedAt: resolvedClearPub,
                        pageId,
                        siteId
                    }),
                    ...buildPageRouteStmts(status, pubState.routePublishedAt),
                    ...cascade.stmts
                ]);
                invalidateSiteMemoryCache(siteId);
                await syncWikiRelationsBatch(dal, siteId, pageId, 'page', collectStringsFromBlocks(parseJson(effectiveContentRaw, [])), locale);

                return makeResult(newVersionId, nextVersionNumber, false, true, {
                    extraDirtyPaths: cascade.dirtyPaths,
                    extraPurgePaths: allPurgePaths,
                    oldTranslationGroupId: oldTgId,
                    publishedAt: resolvedPublishedAt
                });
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
        metaObj.scheduled_at = publishedAt;
    }
    const finalNewMetadataStr = JSON.stringify(metaObj);

    await dal.batch([
        ...buildPurgeTrashedBySlugStatements(dal.db, 'pages', 'page', siteId, slug, locale),
        buildInsertPageStatement(dal.db, {
            id: pageId,
            siteId,
            slug,
            locale,
            status,
            visibility,
            title,
            summary,
            metadataStr: finalNewMetadataStr,
            currentVersionId: newVersionId,
            curatorId: authorId,
            publishedAt,
            createdAt: nowIso,
            updatedAt: nowIso
        }),
        buildInsertPageVersionStatement(dal.db, {
            id: newVersionId,
            siteId,
            pageId,
            versionNumber: 1,
            title,
            summary,
            contentRaw: effectiveContentRaw,
            metadataSnapshot: finalNewMetadataStr,
            commitMessage: commitMessage || 'Initial page snapshot',
            authorId,
            createdAt: nowIso
        }),
        ...buildPageRouteStmts(status, pubStateNew.routePublishedAt)
    ]);
    invalidateSiteMemoryCache(siteId);
    await syncWikiRelationsBatch(dal, siteId, pageId, 'page', collectStringsFromBlocks(parseJson(effectiveContentRaw, [])), locale);

    return makeResult(newVersionId, 1, false, false, { publishedAt });
}

export interface CreatePageFromJsonPayload {
    siteId?: string;
    payload: Record<string, any>;
    grantedDomains?: string[] | Record<string, boolean>;
}

export interface CreatePageFromJsonResult extends SaveEntityResult {
    success: boolean;
    pageId: string;
    editUrl: string;
}

function normalizePageGrantDomains(raw?: string[] | Record<string, boolean>): { meta: boolean; seo: boolean; blocks: boolean } {
    if (!raw) return { meta: true, seo: true, blocks: true };
    if (Array.isArray(raw)) {
        const set = new Set(raw.map(v => String(v || '').trim().toLowerCase()));
        return {
            meta: set.has('meta'),
            seo: set.has('seo'),
            blocks: set.has('blocks')
        };
    }
    return {
        meta: Boolean(raw.meta),
        seo: Boolean(raw.seo),
        blocks: Boolean(raw.blocks)
    };
}

export const pagePlugin: WalnutPlugin = {
    name: 'page',
    setup(engine) {
        engine.tapBefore<SaveNodePayload>('PAGE_SAVE', (ctx) => {
            ctx.data.type = 'page';
        });

        engine.registerService<SaveNodePayload, SaveNodeResult>('PAGE_SAVE', async (ctx) => {
            return await persistPageWithVcs(ctx);
        });

        engine.tapAfter<SaveNodePayload, SaveNodeResult>('PAGE_SAVE', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx);
        });

        engine.registerService<CreatePageFromJsonPayload, CreatePageFromJsonResult>('PAGE_CREATE_FROM_JSON', async (ctx) => {
            const { dal, data, user } = ctx;
            const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
            await assertSiteAdmin(dal, siteId, user);

            const siteRow = await dal.findSiteById(siteId);
            const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
            const grants = normalizePageGrantDomains(data.grantedDomains);
            const raw = (data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)) ? data.payload : {};
            const rawMeta = (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) ? raw.meta : {};
            const rawSeo = (raw.seo && typeof raw.seo === 'object' && !Array.isArray(raw.seo)) ? raw.seo : {};
            const rawLegacyMeta = (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)) ? raw.metadata : {};

            const title = grants.meta
                ? (String(rawMeta.title ?? raw.title ?? '').trim() || 'Untitled Page')
                : 'Untitled Page';
            const rawSlug = grants.meta
                ? String(rawMeta.slug ?? raw.slug ?? '').trim()
                : '';
            const slug = rawSlug || ('page-' + Date.now().toString(36));

            const rawType = grants.meta
                ? String(rawMeta.page_type ?? raw.page_type ?? rawLegacyMeta.page_type ?? 'single').trim()
                : 'single';
            const pageType = (rawType === 'template' || rawType === 'redirect') ? rawType : 'single';
            const rawInputLocale = grants.meta
                ? String(rawMeta.locale ?? raw.locale ?? '').trim()
                : '';
            const locale = assertLocaleSupportedForSite(siteRow, rawInputLocale);
            const folder = grants.meta
                ? String(rawMeta.folder ?? rawLegacyMeta.folder ?? '').trim()
                : '';

            let resolvedTemplatePageId = '';
            let resolvedTemplateSlug = '';
            let resolvedTranslationGroup = '';

            if (grants.meta) {
                const rawTgRef = rawMeta.translation_group ?? rawMeta.translationGroup ?? rawMeta.translation_group_id ?? raw.translation_group ?? rawLegacyMeta.translation_group ?? rawLegacyMeta.translation_group_id;
                if (rawTgRef !== undefined && String(rawTgRef).trim() !== '') {
                    resolvedTranslationGroup = String(rawTgRef).trim();
                }
            }

            if (grants.meta && pageType === 'single') {
                const tplRef = await resolveTemplateRefFromJsonContract(dal.db, siteId, locale, rawMeta, raw, rawLegacyMeta);
                resolvedTemplatePageId = tplRef.id;
                resolvedTemplateSlug = tplRef.slug;
            }

            const redirectUrl = (grants.meta && pageType === 'redirect')
                ? String(rawMeta.redirect_url ?? rawLegacyMeta.redirect_url ?? '').trim()
                : '';
            const redirectCode = (grants.meta && pageType === 'redirect')
                ? String(rawMeta.redirect_code ?? rawLegacyMeta.redirect_code ?? '302').trim()
                : '';

            const summary = grants.seo
                ? String(rawSeo.description ?? rawSeo.summary ?? raw.summary ?? rawLegacyMeta.seo_description ?? '').trim()
                : '';
            const seoTitle = grants.seo
                ? String(rawSeo.title ?? rawSeo.seo_title ?? rawLegacyMeta.seo_title ?? '').trim()
                : '';
            const canonicalUrl = grants.seo
                ? String(rawSeo.canonical_url ?? rawSeo.canonical ?? rawLegacyMeta.canonical_url ?? '').trim()
                : '';
            const ogImage = grants.seo
                ? String(rawSeo.og_image ?? rawSeo.ogImage ?? rawLegacyMeta.og_image ?? '').trim()
                : '';
            const aliases = grants.seo
                ? (Array.isArray(rawSeo.aliases) ? rawSeo.aliases : (Array.isArray(rawLegacyMeta.aliases) ? rawLegacyMeta.aliases : undefined))
                : undefined;

            const rawBlocks = grants.blocks
                ? (Array.isArray(raw.blocks)
                    ? raw.blocks
                    : (Array.isArray(raw.page_payload)
                        ? raw.page_payload
                        : (Array.isArray(rawLegacyMeta.blocks) ? rawLegacyMeta.blocks : [])))
                : [];

            // Hard-lock security-sensitive fields so AI JSON payloads cannot publish or bypass site/access/robots guardrails.
            const metadata: Record<string, any> = {
                page_type: pageType,
                ...(folder ? { folder } : {}),
                ...(resolvedTemplatePageId ? { template_page_id: resolvedTemplatePageId, template_id: resolvedTemplatePageId } : {}),
                ...(resolvedTemplateSlug ? { template_slug: resolvedTemplateSlug } : {}),
                ...(redirectUrl ? { redirect_url: redirectUrl, redirect_code: redirectCode || '302' } : {}),
                ...(seoTitle ? { seo_title: seoTitle } : {}),
                ...(summary ? { seo_description: summary } : {}),
                ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
                ...(ogImage ? { og_image: ogImage } : {}),
                ...(aliases ? { aliases } : {}),
                blocks: rawBlocks
            };

            const saveCtx: HookContext<SaveEntityPayload, SaveEntityResult> = {
                ...ctx,
                action: 'PAGE_SAVE',
                siteId,
                data: {
                    type: 'page',
                    siteId,
                    isEdit: false,
                    title,
                    slug,
                    summary,
                    locale,
                    status: 'draft',
                    visibility: 'public',
                    ...(resolvedTranslationGroup ? { translationGroupId: resolvedTranslationGroup } : {}),
                    contentRaw: JSON.stringify(rawBlocks),
                    metadata,
                    commitMessage: 'Created whole page from AI JSON contract'
                }
            };

            const res = await persistPageWithVcs(saveCtx);
            return {
                ...res,
                success: true,
                pageId: res.id,
                editUrl: `/admin/pages/edit/${res.id}`
            };
        });

        engine.tapAfter<CreatePageFromJsonPayload, CreatePageFromJsonResult>('PAGE_CREATE_FROM_JSON', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx as any);
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; slug?: string; isTemplate?: boolean; translationGroupId?: string | null; localizedPath?: string; descendantPurgePaths?: string[] }>(
            'PAGE_DELETE',
            async (ctx) => {
                const pageId = ctx.data.id;
                const scopeSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, scopeSiteId, ctx.user);
                const isSuper = ctx.user?.global_role === 'superadmin';
                const node = await findNodeSiteAndSlug(ctx.dal.db, pageId, isSuper ? undefined : scopeSiteId);
                if (!node || node.type !== 'page') denyCrossSite();
                const pageRow = await findPageForVcs(ctx.dal.db, pageId, node.site_id);
                const pageMeta = parseJson<Record<string, any>>(pageRow?.metadata, {});
                const isTemplate = pageMeta.page_type === 'template';
                if (isTemplate) {
                    const deps = await findActiveTemplateDependents(ctx.dal.db, node.site_id, pageId, node.slug);
                    if (deps.isDefaultTemplate || deps.referencingPageCount > 0) {
                        throw new Error('TEMPLATE_IN_USE_CANNOT_DELETE');
                    }
                }
                const site = await ctx.dal.findSiteById(node.site_id);
                const siteDefaultLocale = site?.default_locale || 'zh-CN';
                const localizedPath = buildLocalizedRoutePath(normalizeRoutePath(node.slug), pageRow?.locale || siteDefaultLocale, siteDefaultLocale);
                const translationGroupId = (pageRow as any)?.translation_group_id || pageMeta.translation_group_id || null;

                await ctx.dal.batch([
                    ...buildSoftDeleteNodeStatements(ctx.dal.db, pageId, 'page', node.site_id),
                    buildDeleteEntitySiteRoutesStatement(ctx.dal.db, node.site_id, pageId)
                ]);

                return {
                    success: true,
                    siteId: node.site_id,
                    slug: node.slug,
                    isTemplate,
                    translationGroupId,
                    localizedPath,
                    descendantPurgePaths: []
                };
            }
        );

        engine.tapAfter<{ id: string }, { success: boolean; siteId?: string; slug?: string; isTemplate?: boolean; translationGroupId?: string | null; localizedPath?: string; descendantPurgePaths?: string[] }>(
            'PAGE_DELETE',
            async (ctx) => {
                if (ctx.result?.siteId) {
                    const sId = ctx.result.siteId;
                    const peerPaths = await markTranslationGroupPeersDirty(ctx.dal.db, sId, ctx.data.id, ctx.result.translationGroupId);
                    await removeEntityFromSiteRoutes(ctx.dal.db, sId, ctx.data.id);
                    const descendantPaths = (!ctx.result.isTemplate && ctx.result.localizedPath)
                        ? await markDescendantRoutesDirty(ctx.dal.db, sId, ctx.result.localizedPath)
                        : [];
                    const site = await ctx.dal.findSiteById(sId);
                    const inboundPaths = await findInboundRelationSourcePaths(ctx.dal.db, sId, ctx.data.id, ctx.result.slug ? [ctx.result.slug] : [], site?.default_locale || 'zh-CN');
                    const extraDirty = Array.from(new Set([...buildSiteFeedAndSystemPaths(site), ...inboundPaths]));
                    await markRoutesDirtyByDependency(ctx.dal.db, sId, ['page:*'], extraDirty);
                    if (ctx.result.isTemplate) {
                        await buildMarkAllNonRedirectSiteRoutesDirtyStatement(ctx.dal.db, sId).run();
                    }
                    await purgeEdgeAndZoneCache(
                        ctx.dal.db,
                        sId,
                        [ctx.result.localizedPath || '/', ...(ctx.result.descendantPurgePaths || []), ...descendantPaths, ...peerPaths, ...extraDirty],
                        { purgeEverything: Boolean(ctx.result.isTemplate) }
                    );
                    if (site) {
                        await rebuildSiteSitemapRoute(ctx.dal.db, site, ctx.host);
                    }
                }
            }
        );

        engine.tapBefore<SetDefaultTemplatePayload>('PAGE_SET_DEFAULT_TEMPLATE', async (ctx) => {
            if (!ctx.data.siteId) {
                throw new Error('MISSING_SITE_ID');
            }
            await assertSiteAdmin(ctx.dal, ctx.data.siteId, ctx.user);
        });

        engine.registerService<SetDefaultTemplatePayload, { success: boolean }>(
            'PAGE_SET_DEFAULT_TEMPLATE',
            async (ctx) => {
                const { siteId, templateId } = ctx.data;
                const settingsStr = await getSiteSettingsString(ctx.dal.db, siteId);
                const settings = parseJson<Record<string, any>>(settingsStr, {});

                settings.default_template_page_id = templateId;
                await ctx.dal.batch([
                    buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(settings)),
                    buildMarkAllNonRedirectSiteRoutesDirtyStatement(ctx.dal.db, siteId)
                ]);
                invalidateSiteMemoryCache(siteId);

                return { success: true };
            }
        );

        engine.tapAfter<SetDefaultTemplatePayload, { success: boolean }>(
            'PAGE_SET_DEFAULT_TEMPLATE',
            async (ctx) => {
                if (ctx.data?.siteId) {
                    await purgeEdgeAndZoneCache(ctx.dal.db, ctx.data.siteId, ['/', '/sitemap.xml'], { purgeEverything: true });
                }
            }
        );
    }
};
