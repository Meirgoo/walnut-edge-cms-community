import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext } from '../types';
import { ThemeComponentManifestZod } from '../types';
import { nanoId } from '../kernel';
import {
    buildUpsertThemeStatement,
    buildInsertThemeVersionStatement,
    buildUpdateThemeMetadataStatement,
    buildCreateThemeStatement,
    buildUpdateThemeInfoStatement,
    buildActivateThemeStatements,
    buildActivateThemeBySlugStatements,
    findLatestThemeBySite,
    findPublishedTheme,
    findThemeById,
    findThemesBySite,
    findThemeVersions,
    countActiveThemesBySite,
    isThemeActiveOnAnySite,
    findSiteIdsUsingTheme,
    invalidateSiteCache,
    buildSoftDeleteThemeStatement,
    buildRestoreThemeStatement,
    buildPurgeThemeStatements,
    buildRollbackThemeStatement,
    findThemeVersionByIdOrNumber,
    findThemeRawById,
    checkThemeSlugExists,
    markSiteRoutesDirty,
    invalidateSiteMemoryCache,
    invalidateQueryCache,
    findSiteById
} from '../core/dal';
import {
    encryptRepoToken,
    decryptRepoToken,
    getRootSecret
} from '../core/crypto';
import {
    fetchRepoThemeData,
    assertThemeSafe,
    assertThemeManifestSafe
} from './theme-repo';

import { assertAdminUser, resolveActiveSiteId } from './common.helper';

import {
    computeCodeHash,
    resolveThemeSiteId,
    sanitizeSafeThemeSlug,
    sanitizeSafeThemeAssetRelPath,
    assertThemeOwnershipForMutation,
    makeThemeMeta,
    makeThemeUpsertBatch,
    mergeThemeComponentsThreeWay,
    syncRepoAssetsToR2
} from "./theme-sync.helper";
import { markThemeSitesDirty, registerThemeStudioServices } from './theme-studio.plugin';

export {
    computeCodeHash,
    mergeThemeComponentsThreeWay
};

export const themePlugin: WalnutPlugin = {
    name: 'theme',
    setup(engine) {
        [
            'THEME_IMPORT', 'THEME_CHUNK_INIT', 'THEME_CHUNK_ASSET', 'THEME_CHUNK_BLOCKS', 'THEME_CHUNK_FINISH',
            'THEME_REPO_IMPORT', 'THEME_UPDATE', 'THEME_ROLLBACK', 'THEME_ACTIVATE',
            'THEME_DELETE', 'THEME_RESTORE', 'THEME_PURGE', 'TEMPLATE_DELETE', 'COMPONENT_DELETE',
            'THEME_CREATE', 'THEME_FORK', 'THEME_UPDATE_METADATA', 'THEME_COMPONENT_CREATE', 'THEME_COMPONENT_UPDATE',
            'THEME_COMPONENT_ACCEPT_UPSTREAM', 'THEME_COMPONENT_DISMISS_CONFLICT'
        ].forEach(act => engine.tapBefore(act, assertAdminUser));

        engine.registerService<{ pkg: Record<string, any> }, { themeNodeId: string; success: boolean }>(
            'THEME_IMPORT',
            async (ctx) => {
                const siteId = await resolveThemeSiteId(ctx);
                const authorId = ctx.user?.id || 'admin';
                const pkg: Record<string, any> = ctx.data.pkg || {};

                const themeSlug = sanitizeSafeThemeSlug(pkg.slug || pkg.id || `theme-${Date.now().toString(36)}`);
                const allThemes = await findThemesBySite(ctx.dal.db, siteId, true);
                const existingSameSlug = allThemes.find((t) => t.slug === themeSlug && t.site_id === siteId) || allThemes.find((t) => t.slug === themeSlug);
                if (existingSameSlug) {
                    await assertThemeOwnershipForMutation(ctx, existingSameSlug, siteId);
                }

                const themeTitle = pkg.name || pkg.title || 'Untitled Theme';
                const themeSummary = pkg.description || pkg.summary || '';
                const fullPkgMetadata = makeThemeMeta(pkg, {
                    id: themeSlug,
                    global_assets: pkg.global_assets || {
                        styles: pkg.assets?.css ? [pkg.assets.css] : [],
                        scripts: pkg.assets?.js ? [pkg.assets.js] : []
                    },
                    custom_css: pkg.assets?.custom_css || '',
                    custom_js: pkg.assets?.custom_js || '',
                    js_cdn: pkg.assets?.js_cdn || pkg.themeNode?.metadata?.js_cdn || [],
                    md_components: pkg.md_components || pkg.themeNode?.metadata?.md_components || {},
                    ...(pkg.themeNode?.metadata || {})
                });

                assertThemeManifestSafe(fullPkgMetadata);

                const metadataStr = JSON.stringify(fullPkgMetadata);
                const themeId = existingSameSlug?.id || nanoId('theme', 10);
                const versionId = `ver_${themeId}_${Date.now().toString(36)}`;

                await ctx.dal.batch(makeThemeUpsertBatch(
                    ctx.dal.db,
                    { id: themeId, siteId, slug: themeSlug, name: themeTitle, author: pkg.author, version: String(pkg.version || '1.0.0'), description: themeSummary, previewImage: pkg.preview_image || pkg.previewImage || '', metadataJson: metadataStr, versionId },
                    { id: versionId, versionTag: String(pkg.version || '1.0.0'), metadataSnapshot: metadataStr, authorId }
                ));

                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateQuery: true,
                    invalidateAssetCache: true,
                    markAllNonRedirectDirty: true,
                    includeSystemFeeds: true,
                    purgeEverything: true,
                    env: ctx.env,
                    host: ctx.host
                });

                return { themeNodeId: themeId, success: true };
            }
        );

        engine.registerService<
            {
                siteId: string;
                themeSlug: string;
                themeTitle: string;
                themeSummary: string;
                metadataJson: string;
            },
            { themeNodeId: string; success: boolean }
        >('THEME_CHUNK_INIT', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const params = ctx.data;
            const safeSlug = sanitizeSafeThemeSlug(params.themeSlug);
            const allThemes = await findThemesBySite(ctx.dal.db, siteId, true);
            const existingSameSlug = allThemes.find((t) => t.slug === safeSlug && t.site_id === siteId) || allThemes.find((t) => t.slug === safeSlug);
            if (existingSameSlug) {
                await assertThemeOwnershipForMutation(ctx, existingSameSlug, siteId);
            }
            const themeNodeId = existingSameSlug?.id || `theme_${safeSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
            const parsedChunkMeta = (() => {
                try { return JSON.parse(String(params.metadataJson || '{}')); } catch { return {}; }
            })();
            assertThemeManifestSafe(parsedChunkMeta);
            const versionId = `ver_${themeNodeId}_${Date.now().toString(36)}`;

            await ctx.dal.batch([
                buildUpsertThemeStatement(ctx.dal.db, {
                    id: themeNodeId,
                    siteId,
                    slug: safeSlug,
                    name: params.themeTitle,
                    description: params.themeSummary,
                    metadataJson: params.metadataJson,
                    currentVersionId: versionId
                }),
                buildInsertThemeVersionStatement(ctx.dal.db, {
                    id: versionId,
                    siteId,
                    themeId: themeNodeId,
                    versionNumber: 1,
                    versionTag: '1.0.0',
                    metadataSnapshot: params.metadataJson,
                    commitMessage: 'Chunked theme import',
                    authorId: ctx.user?.id || 'admin'
                })
            ]);

            return { themeNodeId, success: true };
        });

        engine.registerService<
            {
                siteId?: string;
                themeSlug: string;
                relPath: string;
                content: string;
                isBase64?: boolean;
                contentType?: string;
            },
            { r2Key: string; success: boolean }
        >('THEME_CHUNK_ASSET', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const { themeSlug, relPath, content, isBase64, contentType } = ctx.data;
            const safeSlug = sanitizeSafeThemeSlug(themeSlug);
            const allThemes = await findThemesBySite(ctx.dal.db, siteId, true);
            const existingSameSlug = allThemes.find((t) => t.slug === safeSlug && t.site_id === siteId) || allThemes.find((t) => t.slug === safeSlug);
            if (existingSameSlug) {
                await assertThemeOwnershipForMutation(ctx, existingSameSlug, siteId);
            }

            const bucket = ctx.dal.bucket;
            const backupBucket = ctx.dal.backupBucket;
            const normalizedPath = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
            // Confine R2 storage to static assets under assets/; keep HTML/JSON manifests in D1 only.
            if (!normalizedPath.startsWith('assets/') || /\.(html|json)$/i.test(normalizedPath)) {
                return { r2Key: '', success: true, skipped: true } as any;
            }
            const cleanPath = sanitizeSafeThemeAssetRelPath(normalizedPath, true);
            if (/\.(js|mjs|html|svg|css)$/i.test(cleanPath)) {
                const decodedText = isBase64 ? atob(content) : content;
                const scanMode = cleanPath.endsWith('.css') ? 'css' : ((cleanPath.endsWith('.js') || cleanPath.endsWith('.mjs')) ? 'js' : 'html');
                assertThemeSafe(String(decodedText || ''), `Asset [${cleanPath}]`, scanMode);
            }
            const r2Key = `theme/${safeSlug}/${cleanPath}`;

            if (bucket && typeof bucket.put === 'function') {
                let fileData: Uint8Array | string = content;
                if (isBase64) {
                    const binaryStr = atob(content);
                    const bytes = new Uint8Array(binaryStr.length);
                    for (let i = 0; i < binaryStr.length; i++) {
                        bytes[i] = binaryStr.charCodeAt(i);
                    }
                    fileData = bytes;
                }

                const mime = contentType || (cleanPath.endsWith('.css') ? 'text/css' : (cleanPath.endsWith('.js') ? 'application/javascript' : 'application/octet-stream'));
                await bucket.put(r2Key, fileData, {
                    httpMetadata: { contentType: mime }
                });

                if (backupBucket && typeof backupBucket.put === 'function') {
                    ctx.executionCtx?.waitUntil(
                        backupBucket.put(r2Key, fileData, {
                            httpMetadata: { contentType: mime }
                        })
                    );
                }
            }

            return { r2Key, success: true };
        });

        engine.tapAfter<
            { themeSlug: string; relPath: string },
            { r2Key: string; success: boolean; skipped?: boolean }
        >('THEME_CHUNK_ASSET', async (ctx) => {
            if (!ctx.result?.success || ctx.result?.skipped || !ctx.result?.r2Key) return;
            const slug = ctx.data?.themeSlug;
            const matchingSites = slug
                ? await findSiteIdsUsingTheme(ctx.dal.db, `theme_${slug}`, slug)
                : [];
            const siteIds = matchingSites.length > 0 ? matchingSites : [await resolveActiveSiteId(ctx.dal, ctx.siteId)];
            const assetPath = ctx.result.r2Key.startsWith('/') ? ctx.result.r2Key : `/${ctx.result.r2Key}`;
            for (const sId of siteIds) {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: sId,
                    invalidateSiteMemory: true,
                    invalidateAssetCache: true,
                    purgePaths: [assetPath],
                    env: ctx.env
                });
            }
        });

        engine.registerService<
            {
                siteId: string;
                themeSlug?: string;
                components?: any[];
                templates?: any[];
                schemas?: any[];
            },
            { count: number; success: boolean }
        >('THEME_CHUNK_BLOCKS', async (ctx) => {
            const params = ctx.data;
            const siteId = await resolveThemeSiteId(ctx);
            const targetThemeId = params.themeSlug
                ? `theme_${sanitizeSafeThemeSlug(params.themeSlug).replace(/[^a-zA-Z0-9_]/g, '_')}`
                : '';
            // Target the explicitly initialized theme by slug/id so same-second SQLite timestamps never misroute blocks.
            const theme = (targetThemeId ? await findThemeById(ctx.dal.db, targetThemeId, siteId) : null)
                || await findLatestThemeBySite(ctx.dal.db, siteId);
            if (theme) {
                await assertThemeOwnershipForMutation(ctx, theme, siteId);
            }

            let count = 0;
            if (theme) {
                let meta: any;
                try {
                    meta = typeof theme.metadata === 'string' ? JSON.parse(theme.metadata) : (theme.metadata || {});
                } catch {
                    meta = {};
                }

                const upsertItems = (existing: any[], incoming: any[], getKey: (x: any) => string, parse?: (x: any) => any) => {
                    for (const item of incoming) {
                        const data = parse ? parse(item) : item;
                        if (!data) continue;
                        const key = getKey(data);
                        const idx = existing.findIndex((x: any) => getKey(x) === key);
                        if (idx >= 0) existing[idx] = data; else existing.push(data);
                        count++;
                    }
                    return existing;
                };

                if (params.components?.length) {
                    meta.components = upsertItems(meta.components || [], params.components, c => c.slug || c.type, c => {
                        const parsed = ThemeComponentManifestZod.safeParse(c);
                        if (!parsed.success) return null;
                        const tpl = parsed.data.template_html || (parsed.data as any).template || '';
                        if (tpl) assertThemeSafe(String(tpl), `Component [${parsed.data.slug}]`);
                        return parsed.data;
                    });
                }
                if (params.templates?.length) {
                    meta.templates = upsertItems(meta.templates || [], params.templates, t => t.slug || t.key || '', t => {
                        if (t?.templateHtml) assertThemeSafe(String(t.templateHtml), `Template [${t.slug || t.key || ''}]`);
                        if (t?.template_html) assertThemeSafe(String(t.template_html), `Template [${t.slug || t.key || ''}]`);
                        return t;
                    });
                }
                if (params.schemas?.length) {
                    meta.schemas = upsertItems(meta.schemas || [], params.schemas, s => s.slug || s.type || '');
                }

                await ctx.dal.batch([
                    buildUpdateThemeMetadataStatement(ctx.dal.db, theme.id, JSON.stringify(meta))
                ]);
            }

            return { count, success: true };
        });

        engine.registerService<
            {
                siteId: string;
                themeSlug: string;
                activate?: boolean;
            },
            { success: boolean }
        >('THEME_CHUNK_FINISH', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const params = ctx.data;
            const safeSlug = sanitizeSafeThemeSlug(params.themeSlug);
            const themeNodeId = `theme_${safeSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
            const statements: D1PreparedStatement[] = [];

            if (params.activate) {
                statements.push(
                    ...buildActivateThemeBySlugStatements(ctx.dal.db, siteId, safeSlug, themeNodeId)
                );
            }

            if (statements.length > 0) {
                await ctx.dal.batch(statements);
            }
            await invalidateSiteCache(ctx.dal.db, {
                siteId,
                invalidateQuery: true,
                invalidateAssetCache: true,
                markAllNonRedirectDirty: true,
                includeSystemFeeds: true,
                purgeEverything: true,
                env: ctx.env,
                host: ctx.host
            });
            return { success: true };
        });

        engine.tapBefore('THEME_REPO_IMPORT', (ctx) => {
            if (!ctx.data?.repoUrl || !ctx.data.repoUrl.trim()) {
                throw new Error('REPO_URL_REQUIRED');
            }
        });

        engine.registerService<
            {
                siteId?: string;
                repoUrl: string;
                branch?: string;
                token?: string;
                activate?: boolean;
                fetchFn?: typeof fetch;
            },
            { success: boolean; themeId: string; themeNodeId: string; version: string }
        >('THEME_REPO_IMPORT', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const authorId = ctx.user?.id || 'admin';
            const envSecret = ctx.env.SESSION_SECRET || await getRootSecret(ctx.env, ctx.dal.db);

            let encryptedToken: string | undefined;
            let tokenIv: string | undefined;
            const rawToken = ctx.data.token?.trim();
            if (rawToken) {
                const encResult = await encryptRepoToken(rawToken, envSecret);
                encryptedToken = encResult.encryptedToken;
                tokenIv = encResult.tokenIv;
            }

            const repoData = await fetchRepoThemeData({
                repoUrl: ctx.data.repoUrl,
                branch: ctx.data.branch,
                token: rawToken,
                fetchFn: ctx.data.fetchFn
            });

            const manifest = repoData.manifest;
            const themeSlug = sanitizeSafeThemeSlug(manifest.id || `theme-${Date.now().toString(36)}`);
            const existingThemes = await findThemesBySite(ctx.dal.db, siteId, true);
            const existingSameSlug = existingThemes.find((t) => t.slug === themeSlug && t.site_id === siteId) || existingThemes.find((t) => t.slug === themeSlug);
            if (existingSameSlug) {
                await assertThemeOwnershipForMutation(ctx, existingSameSlug, siteId);
            }
            const themeTitle = manifest.name || 'Untitled Theme';
            const themeSummary = manifest.description || '';
            const versionTag = manifest.version || '1.0.0';

            const themeMetadata = makeThemeMeta(manifest, {
                id: themeSlug,
                version: versionTag,
                tokens: repoData.tokens,
                templates: repoData.templates,
                components: repoData.components,
                schemas: repoData.schemas,
                repo_config: {
                    ...repoData.repoConfig,
                    encrypted_token: encryptedToken || undefined,
                    token_iv: tokenIv || undefined
                }
            });
            assertThemeManifestSafe(themeMetadata);

            await syncRepoAssetsToR2(ctx.dal, themeSlug, repoData.assets, ctx.executionCtx);

            const metadataJson = JSON.stringify(themeMetadata);
            const themeId = `theme_${themeSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
            const versionId = `ver_${themeId}_1`;

            const statements: D1PreparedStatement[] = makeThemeUpsertBatch(
                ctx.dal.db,
                { id: themeId, siteId, slug: themeSlug, name: themeTitle, author: manifest.author, version: versionTag, description: themeSummary, previewImage: manifest.preview_image || '', metadataJson, versionId },
                { id: versionId, versionNumber: 1, versionTag, metadataSnapshot: metadataJson, commitMessage: `[Repo Import] Initial import from ${repoData.repoConfig.url}`, authorId }
            );

            if (ctx.data.activate) {
                statements.push(...buildActivateThemeStatements(ctx.dal.db, siteId, themeId));
            }

            await ctx.dal.batch(statements);
            if (ctx.data.activate) {
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateQuery: true,
                    invalidateAssetCache: true,
                    markAllNonRedirectDirty: true,
                    includeSystemFeeds: true,
                    purgeEverything: true,
                    env: ctx.env,
                    host: ctx.host
                });
            }

            return {
                success: true,
                themeId,
                themeNodeId: themeId,
                version: versionTag
            };
        });

        engine.tapBefore('THEME_UPDATE', (ctx) => {
            if (!ctx.data?.themeId) {
                throw new Error('THEME_ID_REQUIRED');
            }
        });

        engine.registerService<
            { siteId?: string; themeId: string; force?: boolean; fetchFn?: typeof fetch; repoUrl?: string; token?: string },
            { success: boolean; updated: boolean; alreadyLatest?: boolean; version: string; versionNumber?: number }
        >('THEME_UPDATE', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const themeId = ctx.data.themeId;
            const envSecret = ctx.env.SESSION_SECRET || await getRootSecret(ctx.env, ctx.dal.db);
            const authorId = ctx.user?.id || 'admin';

            const theme = await findThemeById(ctx.dal.db, themeId, siteId);
            if (!theme || theme.deleted_at) {
                throw new Error('THEME_NOT_FOUND');
            }
            await assertThemeOwnershipForMutation(ctx, theme, siteId);

            const repoConfig = theme.metadata?.repo_config;
            if (!repoConfig || !repoConfig.url) {
                throw new Error('THEME_NOT_A_REPO');
            }

            // Clear stored credentials and require token re-auth when repo URL changes to prevent token exfiltration.
            let plaintextToken: string | undefined;
            if (ctx.data.repoUrl && ctx.data.repoUrl.trim() && ctx.data.repoUrl.trim() !== repoConfig.url) {
                if (!ctx.data.token) {
                    repoConfig.url = ctx.data.repoUrl.trim();
                    delete repoConfig.encrypted_token;
                    delete repoConfig.token_iv;
                    await buildUpdateThemeMetadataStatement(ctx.dal.db, themeId, JSON.stringify(theme.metadata)).run();
                    throw new Error('TOKEN_REAUTH_REQUIRED');
                }
                repoConfig.url = ctx.data.repoUrl.trim();
                plaintextToken = ctx.data.token;
            } else if (ctx.data.token) {
                plaintextToken = ctx.data.token;
            } else if (repoConfig.encrypted_token && repoConfig.token_iv) {
                plaintextToken = await decryptRepoToken(repoConfig.encrypted_token, repoConfig.token_iv, envSecret);
            }

            const repoData = await fetchRepoThemeData({
                repoUrl: repoConfig.url,
                branch: repoConfig.branch,
                token: plaintextToken,
                fetchFn: ctx.data.fetchFn
            });

            const newVersionTag = repoData.manifest.version || '1.0.0';

            const sameCommit = Boolean(repoConfig.commit_hash && repoData.commitHash && repoConfig.commit_hash === repoData.commitHash);
            if (!ctx.data.force && theme.version === newVersionTag && (!repoData.commitHash || sameCommit)) {
                return {
                    success: true,
                    updated: false,
                    alreadyLatest: true,
                    version: theme.version
                };
            }

            await syncRepoAssetsToR2(ctx.dal, theme.slug, repoData.assets, ctx.executionCtx);

            const versions = await findThemeVersions(ctx.dal.db, theme.id);
            const nextVersionNumber = versions.length > 0 ? Math.max(...versions.map(v => v.version_number)) + 1 : 2;
            const newVersionId = `ver_${theme.id}_${nextVersionNumber}`;

            const localComponents = theme.metadata?.components || [];
            const upstreamComponents = repoData.components || [];
            const compMergeResult = await mergeThemeComponentsThreeWay(localComponents, upstreamComponents, newVersionTag);

            const localTemplates = theme.metadata?.templates || [];
            const upstreamTemplates = repoData.templates || [];
            const tplMergeResult = await mergeThemeComponentsThreeWay(localTemplates, upstreamTemplates, newVersionTag);

            const updatedMetadata = {
                ...theme.metadata,
                ...repoData.manifest,
                version: newVersionTag,
                tokens: repoData.tokens || theme.metadata?.tokens || {},
                templates: tplMergeResult.components,
                components: compMergeResult.components,
                schemas: repoData.schemas || theme.metadata?.schemas || [],
                repo_config: {
                    ...repoConfig,
                    last_synced_at: new Date().toISOString(),
                    commit_hash: repoData.commitHash || undefined
                }
            };
            assertThemeManifestSafe(updatedMetadata);
            const updatedMetadataJson = JSON.stringify(updatedMetadata);

            await ctx.dal.batch(makeThemeUpsertBatch(
                ctx.dal.db,
                { id: theme.id, siteId, slug: theme.slug, name: repoData.manifest.name || theme.name, author: repoData.manifest.author || theme.author, version: newVersionTag, description: repoData.manifest.description || theme.description || '', previewImage: repoData.manifest.preview_image || theme.preview_image || '', metadataJson: updatedMetadataJson, versionId: newVersionId },
                { id: newVersionId, versionNumber: nextVersionNumber, versionTag: newVersionTag, metadataSnapshot: updatedMetadataJson, commitMessage: `[Repo Update] Updated to version ${newVersionTag}`, authorId }
            ));

            await markThemeSitesDirty(ctx.dal.db, theme.id, theme.slug, siteId);

            return {
                success: true,
                updated: true,
                version: newVersionTag,
                versionNumber: nextVersionNumber
            };
        });

        engine.tapBefore('THEME_ROLLBACK', (ctx) => {
            if (!ctx.data?.themeId || (!ctx.data?.targetVersionId && !ctx.data?.targetVersionNumber)) {
                throw new Error('ROLLBACK_PARAM_REQUIRED');
            }
        });

        engine.registerService<
            { siteId?: string; themeId: string; targetVersionId?: string; targetVersionNumber?: number },
            { success: boolean; themeId: string; rolledBackToVersion: string }
        >('THEME_ROLLBACK', async (ctx) => {
            const siteId = await resolveThemeSiteId(ctx);
            const themeId = ctx.data.themeId;

            const theme = await findThemeById(ctx.dal.db, themeId, siteId);
            if (!theme || theme.deleted_at) {
                throw new Error('THEME_NOT_FOUND');
            }
            await assertThemeOwnershipForMutation(ctx, theme, siteId);

            const targetVersion = await findThemeVersionByIdOrNumber(ctx.dal.db, theme.id, ctx.data.targetVersionId, ctx.data.targetVersionNumber);
            if (!targetVersion) {
                throw new Error('VERSION_NOT_FOUND');
            }
            const rawSnap = String(targetVersion.metadata_snapshot || '').trim();
            if (!rawSnap || rawSnap === '{}') {
                throw new Error('THEME_VERSION_SNAPSHOT_EMPTY');
            }

            const rollbackTag = targetVersion.version_tag || String(targetVersion.version_number);

            await ctx.dal.batch([
                buildRollbackThemeStatement(
                    ctx.dal.db,
                    theme.id,
                    targetVersion.metadata_snapshot,
                    rollbackTag,
                    targetVersion.id
                )
            ]);

            await markThemeSitesDirty(ctx.dal.db, theme.id, theme.slug, siteId);

            return {
                success: true,
                themeId: theme.id,
                rolledBackToVersion: rollbackTag
            };
        });

        const handleThemeSwitch = async (ctx: HookContext<{ themeId: string }>) => {
            const siteId = await resolveThemeSiteId(ctx);
            const themeId = ctx.data.themeId;

            const theme = await findThemeById(ctx.dal.db, themeId, siteId);
            if (!theme || theme.deleted_at) {
                throw new Error('THEME_NOT_FOUND');
            }

            // Switch only the active theme pointer/flag; leave content, routes, and user settings untouched.
            await ctx.dal.batch(buildActivateThemeStatements(ctx.dal.db, siteId, theme.id));
            await invalidateSiteCache(ctx.dal.db, {
                siteId,
                invalidateQuery: true,
                invalidateAssetCache: true,
                markAllNonRedirectDirty: true,
                includeSystemFeeds: true,
                purgeEverything: true,
                env: ctx.env,
                host: ctx.host
            });

            return { success: true, themeNodeId: theme.id };
        };

        engine.registerService<{ themeId: string }, { success: boolean; themeNodeId: string }>(
            'THEME_ACTIVATE',
            handleThemeSwitch
        );

        engine.tapBefore('THEME_DELETE', (ctx) => {
            if (!ctx.data?.themeId) {
                throw new Error('THEME_ID_REQUIRED');
            }
        });

        engine.registerService<{ siteId?: string; themeId: string }, { success: boolean; themeId: string }>(
            'THEME_DELETE',
            async (ctx) => {
                const siteId = await resolveThemeSiteId(ctx);
                const themeId = ctx.data.themeId;
                const ownerScope = ctx.user?.global_role === 'superadmin' ? undefined : siteId;

                const activeCount = await countActiveThemesBySite(ctx.dal.db, siteId);
                if (activeCount <= 1) {
                    throw new Error('CANNOT_DELETE_LAST_THEME');
                }

                const theme = await findThemeById(ctx.dal.db, themeId, siteId);
                if (!theme) {
                    throw new Error('THEME_NOT_FOUND');
                }
                await assertThemeOwnershipForMutation(ctx, theme, siteId);

                const isCurrentlyActive = await isThemeActiveOnAnySite(ctx.dal.db, theme.id, theme.slug);

                if (isCurrentlyActive) {
                    throw new Error('CANNOT_DELETE_ACTIVE_THEME');
                }

                await ctx.dal.batch([
                    buildSoftDeleteThemeStatement(ctx.dal.db, theme.id, ownerScope)
                ]);

                return { success: true, themeId: theme.id };
            }
        );

        const resolveAuthorizedThemeForTrashOp = async (ctx: any, requireTrashed: boolean) => {
            const siteId = await resolveThemeSiteId(ctx);
            const themeId = ctx.data.themeId;
            const ownerScope = ctx.user?.global_role === 'superadmin' ? undefined : siteId;
            const row = await findThemeRawById(ctx.dal.db, themeId);
            if (!row) {
                throw new Error('THEME_NOT_FOUND');
            }
            await assertThemeOwnershipForMutation(ctx, row, siteId);
            if (requireTrashed && !row.deleted_at) {
                throw new Error('PURGE_ONLY_IN_TRASH');
            }
            return { siteId, themeId, ownerScope, row };
        };

        engine.registerService<{ siteId?: string; themeId: string }, { success: boolean; themeId: string }>(
            'THEME_RESTORE',
            async (ctx) => {
                const { themeId, ownerScope } = await resolveAuthorizedThemeForTrashOp(ctx, false);
                await ctx.dal.batch([
                    buildRestoreThemeStatement(ctx.dal.db, themeId, ownerScope)
                ]);
                return { success: true, themeId };
            }
        );

        engine.registerService<{ siteId?: string; themeId: string }, { success: boolean; themeId: string }>(
            'THEME_PURGE',
            async (ctx) => {
                const { themeId, ownerScope, row } = await resolveAuthorizedThemeForTrashOp(ctx, true);
                if (await isThemeActiveOnAnySite(ctx.dal.db, row.id, row.slug)) {
                    throw new Error('CANNOT_DELETE_ACTIVE_THEME');
                }
                await ctx.dal.batch(buildPurgeThemeStatements(ctx.dal.db, themeId, ownerScope));
                return { success: true, themeId };
            }
        );

        const deleteThemeMetaItem = async (ctx: any, keys: string[], targetId: string) => {
            const siteId = await resolveThemeSiteId(ctx);
            const theme = await findPublishedTheme(ctx.dal.db, siteId);
            if (theme) {
                await assertThemeOwnershipForMutation(ctx, theme, siteId);
                const meta = typeof theme.metadata === 'string' ? JSON.parse(theme.metadata) : (theme.metadata || {});
                const primaryKey = keys[0];
                const list = (meta[primaryKey] || []).filter(
                    (x: any) => !keys.some(k => x[k] === targetId || x.id === targetId || x.slug === targetId)
                );
                meta[primaryKey] = list;
                await ctx.dal.batch([buildUpdateThemeMetadataStatement(ctx.dal.db, theme.id, JSON.stringify(meta))]);
                await markThemeSitesDirty(ctx.dal.db, theme.id, theme.slug, siteId || undefined);
            }
            return { success: true };
        };
        engine.registerService<{ siteId: string; templateId: string }, { success: boolean }>('TEMPLATE_DELETE', (ctx) => deleteThemeMetaItem(ctx, ['templates', 'key'], ctx.data.templateId));
        engine.registerService<{ siteId: string; componentId: string }, { success: boolean }>('COMPONENT_DELETE', (ctx) => deleteThemeMetaItem(ctx, ['components', 'type'], ctx.data.componentId));

        registerThemeStudioServices(engine);
    }
};
