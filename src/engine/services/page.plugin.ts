import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext, ArticleStatus } from '../types';
import { nanoId } from '../kernel';
import { buildLocalizedRoutePath, assertLocaleSupportedForSite, getUserTimezone } from '../core/i18n';
import { isValidRedirectTarget, sanitizeRedirectTarget } from '../core/utils';
import { validatePageSlugParams, isParameterizedPageSlug, inspectBlockInlineApiSyntax } from '../../shared/content-rules';
import { inspectBlockApiRouteParams } from '../render/api-protocol';
import { normalizeRoutePath } from '../../shared/route-path-utils';
import { inspectSpecialRoute } from '../core/dal/special-route-check';
import {
    removeEntityFromSiteRoutes,
    assertSiteRouteUnique,
    assertAliasRoutesAvailable,
    buildEntitySiteRouteSyncStatementsInDb,
    buildDeleteEntitySiteRoutesStatement,
    detectRedirectCycleForSite
} from '../core/dal/cache-index.dal';
import {
    markTranslationGroupPeersDirty,
    markDescendantRoutesDirty,
    invalidateSiteCache,
    buildSiteFeedAndSystemPaths,
    markRoutesDirtyByDependency,
    buildMarkAllNonRedirectSiteRoutesDirtyStatement,
    markSiteRoutesDirty
} from '../core/dal/cache-purge.dal';
import { rebuildSiteSitemapRoute } from '../core/dal/sitemap.dal';
import { findNodeSiteAndSlug } from '../core/dal/content.dal';
import { buildSoftDeleteNodeStatements } from '../core/dal/trash.dal';
import { getSiteSettingsString, buildUpdateSiteSettingsOnlyStatement, invalidateSiteMemoryCache } from '../core/dal/sites.dal';
import { buildPurgeTrashedBySlugStatements, findMaxEntityVersionNumber, normalizeContentVisibility } from '../core/dal/content-common';
import {
    findPageLookupTargetBySlug,
    findPageForVcs,
    findLatestPageVersion,
    findActiveTemplateDependents,
    buildUpdatePageMetadataOnlyStatement,
    buildUpdatePageVersionSnapshotStatement,
    buildInsertPageVersionStatement,
    buildUpdatePageWithVersionStatement,
    buildInsertPageStatement
} from '../core/dal/pages.dal';
import { findEntityVersionById } from '../core/dal/versions.dal';
import { findPublishedTheme } from '../core/dal/themes.dal';
import { findInboundRelationSourcePaths, backfillBrokenWikiRelationTargets } from '../core/dal/relations.dal';
import {
    resolveActiveSiteId,
    assertSiteAdmin,
    normalizeEntitySlug,
    normalizePublishedAtInput,
    resolveEntityPersistPublishState,
    parseJsonContractEnvelope,
    assertExpectedVersionMatch,
    normalizeAliasesList,
    syncWikiRelationsBatch,
    syncSavedEntityCacheAfterHook,
    resolveAndValidateEntityTranslationGroup,
    resolveTemplateRefFromJsonContract,
    pruneEmptyOptionalMetaFields,
    resolveAndStripEntityCoverInput,
    sortJsonValue,
    normalizeMetaForDiff,
    isJsonSemanticallyEqual,
    denyCrossSite,
    SaveEntityPayload,
    SaveEntityResult
} from './common.helper';

export interface SetDefaultTemplatePayload {
    siteId: string;
    templateId: string;
}

import { parseJson, generateSecureAccessPassword } from '../core/utils';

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

function normalizePageMetaForDiff(meta: Record<string, any>): string {
    const pageType = String(meta?.page_type || 'single');
    return normalizeMetaForDiff(meta, (k, rawV) =>
        k === 'blocks' || (k === 'redirect_code' && pageType !== 'redirect' && (String(rawV) === '301' || String(rawV) === '302'))
    );
}

export function stripDisallowedBlockCustomJs(blocks: any[], allowCustomJsSlugs: Set<string>, strippedComponentsOut?: string[]): boolean {
    if (!Array.isArray(blocks) || blocks.length === 0) return false;
    let stripped = false;
    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        const compSlug = String(block.component || '').trim().toLowerCase();
        if (allowCustomJsSlugs.has(compSlug)) continue;
        let blockStripped = false;
        if ('custom_js' in block) {
            delete block.custom_js;
            stripped = true;
            blockStripped = true;
        }
        if (block.props && typeof block.props === 'object' && 'custom_js' in block.props) {
            delete block.props.custom_js;
            stripped = true;
            blockStripped = true;
        }
        if (blockStripped && strippedComponentsOut && compSlug && !strippedComponentsOut.includes(compSlug)) {
            strippedComponentsOut.push(compSlug);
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
    const visibility = normalizeContentVisibility(data.visibility);
    if (isRedirectPage && data.metadata?.redirect_url && !isValidRedirectTarget(data.metadata.redirect_url)) {
        throw new Error('INVALID_REDIRECT_URL');
    }

    const isPageContentSlotBlock = (b: any) =>
        b && typeof b === 'object' && b.component === '@slot:page_content';

    const notices: string[] = [];
    const metaObj: Record<string, any> = { ...(data.metadata || {}) };
    if (isRedirectPage && typeof metaObj.redirect_url === 'string' && metaObj.redirect_url.trim()) {
        metaObj.redirect_url = sanitizeRedirectTarget(metaObj.redirect_url, '');
        if (!metaObj.redirect_url || !isValidRedirectTarget(metaObj.redirect_url)) {
            throw new Error('INVALID_REDIRECT_URL');
        }
    }
    const { hasExplicitCoverInput, explicitCoverImageUrl } = resolveAndStripEntityCoverInput(data, metaObj);
    delete metaObj.folder;
    delete metaObj.blocks;
    pruneEmptyOptionalMetaFields(metaObj);
    const parsedBlocks = parseJson<any>(contentRaw, null);
    let effectiveContentRaw = contentRaw;
    let workingBlocks: any[] = [];
    if (Array.isArray(parsedBlocks)) {
        const filtered = isTemplatePage ? parsedBlocks : parsedBlocks.filter((b: any) => !isPageContentSlotBlock(b));
        workingBlocks = filtered;
        if (!isTemplatePage && filtered.length !== parsedBlocks.length) {
            effectiveContentRaw = JSON.stringify(filtered);
            notices.push('page_slot_stripped');
        }
    } else if (parsedBlocks && Array.isArray(parsedBlocks.blocks)) {
        const filtered = isTemplatePage ? parsedBlocks.blocks : parsedBlocks.blocks.filter((b: any) => !isPageContentSlotBlock(b));
        workingBlocks = filtered;
        if (!isTemplatePage && filtered.length !== parsedBlocks.blocks.length) {
            notices.push('page_slot_stripped');
        }
        effectiveContentRaw = JSON.stringify(filtered);
    }

    // Default newly created master templates to include @slot:page_content so single pages can expand into them out of the box.
    if (!isEdit && isTemplatePage && workingBlocks.length === 0) {
        workingBlocks = [{ id: '@slot:page_content', component: '@slot:page_content', target_slot: 'main' }];
        effectiveContentRaw = JSON.stringify(workingBlocks);
        notices.push('page_slot_added');
    }

    // Strip custom_js unless the component explicitly opts in via allow_custom_js === true in the active theme,
    // and validate inline {@api:...} expressions against component markdown schemas in one theme lookup.
    const hasIncomingCustomJs = workingBlocks.some((b: any) =>
        b && typeof b === 'object' && (b.custom_js !== undefined || b.props?.custom_js !== undefined)
    );
    const hasInlineApiToken = effectiveContentRaw.toLowerCase().includes('{@api:');
    const theme = (hasIncomingCustomJs || hasInlineApiToken)
        ? await findPublishedTheme(dal.db, siteId)
        : null;
    const themeComps: any[] = theme?.metadata?.components || [];

    if (hasIncomingCustomJs) {
        const allowCustomJsSlugs = new Set<string>();
        for (const comp of themeComps) {
            const cMeta = parseJson<Record<string, any>>(comp?.metadata, {});
            if (comp?.allow_custom_js === true || cMeta?.allow_custom_js === true) {
                const s = String(comp.slug || comp.type || cMeta.slug || cMeta.type || '').trim().toLowerCase();
                if (s) allowCustomJsSlugs.add(s);
            }
        }
        const strippedCustomJsComps: string[] = [];
        if (stripDisallowedBlockCustomJs(workingBlocks, allowCustomJsSlugs, strippedCustomJsComps)) {
            effectiveContentRaw = JSON.stringify(workingBlocks);
            if (strippedCustomJsComps.length > 0) {
                notices.push(`custom_js_stripped:${strippedCustomJsComps.join(',')}`);
            }
        }
    }

    if (hasInlineApiToken) {
        const inlineCheck = inspectBlockInlineApiSyntax(workingBlocks, themeComps);
        if (!inlineCheck.ok) {
            throw new Error(inlineCheck.errorCode || 'INLINE_API_PICK_REQUIRED');
        }
    }

    const blockParamStats = inspectBlockApiRouteParams(workingBlocks);
    if (blockParamStats.pageBindBlockCount > 1) {
        throw new Error('MULTIPLE_PAGE_PAGINATION_BLOCKS_FORBIDDEN');
    }

    let title = (data.title || '').trim() || 'Untitled Page';
    if (!isTemplatePage && typeof data.slug === 'string' && data.slug.trim()) {
        const rawRouteCheck = inspectSpecialRoute(data.slug, null, locale);
        if (rawRouteCheck.level === 'forbidden') {
            throw new Error(rawRouteCheck.message || 'Reserved system path');
        }
    }
    const slug = normalizeEntitySlug(data.slug, 'page');
    const paramCheck = validatePageSlugParams(slug, pageType);
    if (!paramCheck.ok) {
        throw new Error(paramCheck.errorCode || 'INVALID_PAGE_PARAM');
    }
    const isParamPage = isParameterizedPageSlug(slug);
    const routePath = normalizeRoutePath(slug);
    const localizedPath = !isTemplatePage
        ? await assertSiteRouteUnique(dal.db, siteId, routePath, isEdit ? pageId : null, locale, siteDefaultLocale)
        : routePath;
    if (isRedirectPage && data.metadata?.redirect_url) {
        const hasLoop = await detectRedirectCycleForSite(
            dal.db,
            siteId,
            [routePath, localizedPath],
            String(data.metadata.redirect_url),
            isEdit ? pageId : null
        );
        if (hasLoop) {
            throw new Error('REDIRECT_LOOP_DETECTED');
        }
    }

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

    const hasExplicitTgField = data.translationGroupId !== undefined;
    const rawExplicitTg = data.translationGroupId;
    delete metaObj.translation_group;
    delete metaObj.translation_group_id;

    const existingTgId = existing ? String(existing.translation_group_id || '').trim() : '';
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

    const pageMeta = metaObj;
    const normalizedVis = normalizeContentVisibility(visibility);
    const isPageRestricted = normalizedVis !== 'public';
    const buildPageRouteStmts = (effectiveStatus: ArticleStatus, resolvedPublishedAt?: string | null, isNewEntity = false): D1PreparedStatement[] => {
        const rawSchedAt = String(
            resolvedPublishedAt !== undefined
                ? (resolvedPublishedAt || '')
                : (data.publishedAt || data.published_at || '')
        ).trim();
        const normSchedIso = rawSchedAt ? (normalizePublishedAtInput(rawSchedAt, undefined, timeZone) || rawSchedAt.replace(' ', 'T')) : null;
        return buildEntitySiteRouteSyncStatementsInDb(dal.db, {
            siteId,
            entityId: pageId,
            entityType: 'page',
            localizedPath,
            barePath: routePath,
            locale,
            translationGroupId: resolvedTgId || null,
            title,
            visibility: normalizedVis,
            status: effectiveStatus,
            publishedAt: normSchedIso,
            meta: pageMeta,
            normalizedAliases,
            purgeOtherRoutes: true,
            changefreq: routePath === '/' ? 'daily' : 'weekly',
            priority: routePath === '/' ? 1.0 : 0.6,
            dirtyMode: isTemplatePage ? 'template' : (!isParamPage && localizedPath !== '/' ? 'home_sitemap' : (!isParamPage ? 'sitemap' : 'none')),
            touchSiteUpdatedAt: true,
            isNewEntity,
            nowIso
        }).statements;
    };

    const makeResult = (
        verId: string,
        verNum: number,
        unchanged: boolean,
        isEditMode: boolean,
        extra?: { extraDirtyPaths?: string[]; extraPurgePaths?: string[]; oldTranslationGroupId?: string | null; publishedAt?: string | null }
    ): SaveEntityResult => ({
        id: pageId,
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
        translationGroupId: resolvedTgId || null,
        oldTranslationGroupId: extra?.oldTranslationGroupId ?? null,
        extraDirtyPaths: extra?.extraDirtyPaths,
        extraPurgePaths: extra?.extraPurgePaths,
        isTemplate: isTemplatePage,
        publishedAt: extra?.publishedAt,
        visibility,
        metadata: pageMeta,
        ...(notices.length > 0 ? { notices } : {})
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

        // Preserve fields omitted by the PageEditor HTML form when untouched.
        if (metaObj.seo_title === undefined && data.metadata?.seo_title === undefined && existingMetaObj.seo_title) {
            metaObj.seo_title = existingMetaObj.seo_title;
        }
        if (metaObj.seo_description === undefined && data.metadata?.seo_description === undefined && existingMetaObj.seo_description && existingMetaObj.seo_description === summary) {
            metaObj.seo_description = existingMetaObj.seo_description;
        }
        const pubState = resolveEntityPersistPublishState({
            data,
            explicitStatus,
            existingStatus: existing.status,
            existingPublishedAt: existing.published_at || null,
            timeZone,
            nowIso,
            metaObj
        });
        status = pubState.status;
        if (explicitStatus === 'scheduled' && status === 'published') notices.push('status_to_published');
        else if (explicitStatus === 'published' && status === 'scheduled') notices.push('status_to_scheduled');
        if (visibility === 'password' && !String(metaObj.access_password || '').trim()) {
            metaObj.access_password = String(existingMetaObj.access_password || '').trim() || generateSecureAccessPassword();
        }
        const resolvedCoverImageUrl = hasExplicitCoverInput ? explicitCoverImageUrl : (existing.cover_image_url || null);
        const isCoverUnchanged = (existing.cover_image_url || null) === resolvedCoverImageUrl;
        const effectiveMetaStr = JSON.stringify(metaObj);
        const oldTgId = existing.translation_group_id || null;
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
                assertExpectedVersionMatch(
                    existing,
                    data.expectedVersionId ?? data.expected_version_id,
                    data.expectedUpdatedAt ?? data.expected_updated_at ?? data._rev
                );
                const isContentUnchanged = isJsonSemanticallyEqual(latestVer.content_raw || '', effectiveContentRaw);
                const resolvedPublishedAt = pubState.publishedAt;
                const resolvedClearPub = resolvedPublishedAt === null;
                const isPublishedAtUnchanged = (existing.published_at || null) === resolvedPublishedAt;
                const oldAliases = normalizeAliasesList(existingMetaObj.aliases);
                const aliasPurgePaths = Array.from(new Set([...oldAliases, ...normalizedAliases]));

                if (isContentUnchanged && isTitleUnchanged && isSlugUnchanged && isLocaleUnchanged && isStatusUnchanged && isVisibilityUnchanged && isSummaryUnchanged && isCoverUnchanged && isMetaUnchanged && isTgColUnchanged && isPublishedAtUnchanged) {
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
                            translationGroupId: resolvedTgId || null,
                            status,
                            visibility,
                            summary,
                            coverImageUrl: resolvedCoverImageUrl,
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
                    const inboundDirtyPaths = (!isTemplatePage && (!isSlugUnchanged || !isStatusUnchanged || !isVisibilityUnchanged || !isTitleUnchanged))
                        ? await findInboundRelationSourcePaths(dal.db, siteId, pageId, [existing.slug, existing.title, slug, title], siteDefaultLocale)
                        : [];
                    if (!isTemplatePage && status === 'published' && visibility === 'public') {
                        await backfillBrokenWikiRelationTargets(dal.db, siteId, pageId, 'page', [slug, title]).catch(() => {});
                    }
                    return makeResult(latestVer.id, latestVer.version_number, false, true, {
                        extraDirtyPaths: Array.from(new Set([...cascade.dirtyPaths, ...inboundDirtyPaths])),
                        extraPurgePaths: Array.from(new Set([...allPurgePaths, ...inboundDirtyPaths])),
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
                        translationGroupId: resolvedTgId || null,
                        status,
                        visibility,
                        summary,
                        coverImageUrl: resolvedCoverImageUrl,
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
                const inboundDirtyPaths = (!isTemplatePage && (!isSlugUnchanged || !isStatusUnchanged || !isVisibilityUnchanged || !isTitleUnchanged))
                    ? await findInboundRelationSourcePaths(dal.db, siteId, pageId, [existing.slug, existing.title, slug, title], siteDefaultLocale)
                    : [];
                if (!isTemplatePage && status === 'published' && visibility === 'public') {
                    await backfillBrokenWikiRelationTargets(dal.db, siteId, pageId, 'page', [slug, title]).catch(() => {});
                }

                return makeResult(newVersionId, nextVersionNumber, false, true, {
                    extraDirtyPaths: Array.from(new Set([...cascade.dirtyPaths, ...inboundDirtyPaths])),
                    extraPurgePaths: Array.from(new Set([...allPurgePaths, ...inboundDirtyPaths])),
                    oldTranslationGroupId: oldTgId,
                    publishedAt: resolvedPublishedAt
                });
            }
    }

    const newVersionId = nanoId('ver');
    const pubStateNew = resolveEntityPersistPublishState({
        data,
        explicitStatus,
        timeZone,
        nowIso,
        metaObj
    });
    status = pubStateNew.status;
    if (explicitStatus === 'scheduled' && status === 'published') notices.push('status_to_published');
    else if (explicitStatus === 'published' && status === 'scheduled') notices.push('status_to_scheduled');
    if (visibility === 'password' && !String(metaObj.access_password || '').trim()) {
        metaObj.access_password = generateSecureAccessPassword();
    }
    const publishedAt = pubStateNew.publishedAt;
    const finalNewMetadataStr = JSON.stringify(metaObj);

    await dal.batch([
        ...buildPurgeTrashedBySlugStatements(dal.db, 'pages', 'page', siteId, slug, locale),
        buildInsertPageStatement(dal.db, {
            id: pageId,
            siteId,
            slug,
            locale,
            translationGroupId: resolvedTgId || null,
            status,
            visibility,
            title,
            summary,
            coverImageUrl: explicitCoverImageUrl,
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
        ...buildPageRouteStmts(status, pubStateNew.routePublishedAt, true)
    ]);
    invalidateSiteMemoryCache(siteId);
    await syncWikiRelationsBatch(dal, siteId, pageId, 'page', collectStringsFromBlocks(parseJson(effectiveContentRaw, [])), locale);
    const inboundDirtyPaths = !isTemplatePage
        ? await findInboundRelationSourcePaths(dal.db, siteId, pageId, [slug, title], siteDefaultLocale)
        : [];
    if (!isTemplatePage && status === 'published' && visibility === 'public') {
        await backfillBrokenWikiRelationTargets(dal.db, siteId, pageId, 'page', [slug, title]).catch(() => {});
    }

    return makeResult(newVersionId, 1, false, false, {
        extraDirtyPaths: inboundDirtyPaths,
        extraPurgePaths: inboundDirtyPaths,
        publishedAt
    });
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

export const pagePlugin: WalnutPlugin = {
    name: 'page',
    setup(engine) {
        engine.tapBefore<SaveEntityPayload>('PAGE_SAVE', (ctx) => {
            ctx.data.type = 'page';
        });

        engine.registerService<SaveEntityPayload, SaveEntityResult>('PAGE_SAVE', async (ctx) => {
            return await persistPageWithVcs(ctx);
        });

        engine.tapAfter<SaveEntityPayload, SaveEntityResult>('PAGE_SAVE', async (ctx) => {
            await syncSavedEntityCacheAfterHook(ctx);
        });

        engine.registerService<CreatePageFromJsonPayload, CreatePageFromJsonResult>('PAGE_CREATE_FROM_JSON', async (ctx) => {
            const { dal, data, user } = ctx;
            const siteId = await resolveActiveSiteId(dal, data.siteId || ctx.siteId);
            await assertSiteAdmin(dal, siteId, user);

            const siteRow = await dal.findSiteById(siteId);
            const siteDefaultLocale = siteRow?.default_locale || 'zh-CN';
            const env = parseJsonContractEnvelope({
                rawPayload: data.payload,
                grantedDomains: data.grantedDomains,
                thirdDomainKey: 'blocks',
                siteRow,
                fallbackTitle: 'Untitled Page',
                slugPrefix: 'page'
            });
            const { grants, raw, rawMeta, rawLegacyMeta, title, slug, locale, summary, seoTitle, canonicalUrl, ogImage, aliases } = env;
            const resolvedTranslationGroup = env.resolvedTranslationGroup;

            const rawType = grants.meta
                ? String(rawMeta.page_type ?? raw.page_type ?? rawLegacyMeta.page_type ?? 'single').trim()
                : 'single';
            const pageType = (rawType === 'template' || rawType === 'redirect') ? rawType : 'single';

            let resolvedTemplatePageId = '';

            if (grants.meta && pageType === 'single') {
                const tplRef = await resolveTemplateRefFromJsonContract(dal.db, siteId, locale, rawMeta, raw, rawLegacyMeta);
                resolvedTemplatePageId = tplRef.id;
            }

            const redirectUrl = (grants.meta && pageType === 'redirect')
                ? String(rawMeta.redirect_url ?? rawLegacyMeta.redirect_url ?? '').trim()
                : '';
            const redirectCode = (grants.meta && pageType === 'redirect')
                ? String(rawMeta.redirect_code ?? rawLegacyMeta.redirect_code ?? '302').trim()
                : '';

            const rawBlocks = grants.blocks && Array.isArray(raw.blocks) ? raw.blocks : [];
            const coverImageUrl = grants.meta
                ? String(raw.cover_image_url ?? raw.coverImageUrl ?? rawMeta.cover_image_url ?? rawLegacyMeta.cover_image_url ?? '').trim()
                : '';

            // Hard-lock security-sensitive fields so AI JSON payloads cannot publish or bypass site/access/robots guardrails.
            const metadata: Record<string, any> = {
                page_type: pageType,
                ...(resolvedTemplatePageId ? { template_page_id: resolvedTemplatePageId } : {}),
                ...(redirectUrl ? { redirect_url: redirectUrl, redirect_code: redirectCode || '302' } : {}),
                ...(seoTitle ? { seo_title: seoTitle } : {}),
                ...(summary ? { seo_description: summary } : {}),
                ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
                ...(ogImage ? { og_image: ogImage } : {}),
                ...(aliases ? { aliases } : {})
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
                    ...(coverImageUrl ? { coverImageUrl } : {}),
                    locale,
                    status: 'draft',
                    visibility: 'public',
                    ...(resolvedTranslationGroup ? { translationGroupId: resolvedTranslationGroup } : {}),
                    contentRaw: JSON.stringify(rawBlocks),
                    metadata,
                    commitMessage: 'Created whole page from AI JSON contract'
                }
            };

            const res = await ctx.engine.runPipeline(saveCtx);
            return {
                ...res,
                success: true,
                pageId: res.id,
                editUrl: `/admin/pages/edit/${res.id}`
            };
        });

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
                    await invalidateSiteCache(ctx.dal.db, {
                        siteId: ctx.data.siteId,
                        purgePaths: ['/', '/sitemap.xml'],
                        purgeEverything: true,
                        env: ctx.env,
                        host: ctx.host
                    });
                }
            }
        );
    }
};
