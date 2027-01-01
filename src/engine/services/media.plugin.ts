import { nanoId } from '../kernel';
import {
    type IPluginEngine,
    type HookContext,
    type MediaAsset
} from '../types';
import { markRoutesDirtyByDependency, purgeEdgeAndZoneCache } from '../core/dal/cache-purge.dal';
import { invalidateQueryCache } from '../core/dal/runtime-cache.dal';
import { invalidateSiteMemoryCache, buildUpdateSiteSettingsOnlyStatement } from '../core/dal/sites.dal';
import {
    buildInsertMediaAssetStatement,
    buildSoftDeleteMediaAssetStatement,
    buildRestoreMediaAssetStatement,
    buildHardDeleteMediaAssetStatement,
    buildRenameMediaAssetStatement,
    buildUpdateMediaAssetMetadataStatement,
    findMediaAssetById,
    findMediaAssetByIdAnyState,
    findMediaAssetsBySite,
    getMediaR2Key,
    normalizeMediaFolderPath,
    getParentMediaFolderPath,
    expandMediaFolderAncestors,
    extractMediaAssetFolder
} from '../core/dal/media.dal';
import { assertSiteAdmin, resolveActiveSiteId, denyCrossSite, assertPresent } from './auth-guard.helper';
import { validateMediaUploadFile } from '../core/utils';
import { buildContentVariantUrl } from '../core/url';
import type { D1PreparedStatement, R2Bucket } from '@cloudflare/workers-types';

export interface UploadMediaActionParams {
    file: File;
    siteId: string;
    uploaderId?: string;
    publicAssetsDomain?: string;
    folder?: string;
    variants?: { sm?: File; md?: File };
}

export interface BatchRenameItem {
    id: string;
    newName: string;
}

function parseSiteSettingsObj(raw: unknown): Record<string, any> {
    if (!raw) return {};
    if (typeof raw === 'string') {
        try { return JSON.parse(raw) || {}; } catch { return {}; }
    }
    return typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {};
}

function parseAssetMetadataObj(raw: unknown): Record<string, any> {
    if (!raw) return {};
    if (typeof raw === 'string') {
        try { return JSON.parse(raw) || {}; } catch { return {}; }
    }
    return typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {};
}

function collectAssetR2Keys(r2Key?: string | null, rawMeta?: unknown): string[] {
    const keys = new Set<string>();
    const cleanPrimary = String(r2Key || '').replace(/^\/+/, '');
    if (cleanPrimary && cleanPrimary.startsWith('content/')) {
        keys.add(cleanPrimary);
    }
    const meta = parseAssetMetadataObj(rawMeta);
    if (meta.variants && typeof meta.variants === 'object') {
        for (const vUrl of Object.values(meta.variants)) {
            const cleanV = typeof vUrl === 'string' ? vUrl.replace(/^\/+/, '') : '';
            if (cleanV && cleanV.startsWith('content/')) {
                keys.add(cleanV);
            }
        }
    }
    return Array.from(keys);
}

async function syncMediaR2CustomMetadata(
    bucket: R2Bucket | null | undefined,
    keys: string[],
    patch: Record<string, string>
): Promise<void> {
    if (!bucket || keys.length === 0) return;
    await Promise.allSettled(keys.map(async (key) => {
        const obj = await bucket.get(key);
        if (!obj) return;
        const body = await obj.arrayBuffer();
        await bucket.put(key, body, {
            httpMetadata: obj.httpMetadata,
            customMetadata: {
                ...(obj.customMetadata || {}),
                ...patch
            }
        });
    }));
}

function isSingleSegmentValid(name: string): boolean {
    const trimmed = String(name || '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') return false;
    if (trimmed.includes('/') || trimmed.includes('\\')) return false;
    return !/[\x00-\x1f<>"]/.test(trimmed);
}

async function prepareSiteMediaFoldersUpdate(
    dal: HookContext['dal'],
    siteId: string,
    updater: (currentFolders: string[]) => string[]
): Promise<{ folders: string[]; statement: D1PreparedStatement | null }> {
    const site = await dal.findSiteById(siteId);
    if (!site) return { folders: [], statement: null };
    const settings = parseSiteSettingsObj(site.settings);
    const existingRaw = Array.isArray(settings.media_folders) ? settings.media_folders.map((v: any) => String(v || '')) : [];
    const currentNorm = expandMediaFolderAncestors(existingRaw);
    const nextNorm = expandMediaFolderAncestors(updater(currentNorm));
    const unchanged = currentNorm.length === nextNorm.length && currentNorm.every((v, idx) => v === nextNorm[idx]);
    if (unchanged) {
        return { folders: nextNorm, statement: null };
    }
    const nextSettings = { ...settings };
    if (nextNorm.length > 0) {
        nextSettings.media_folders = nextNorm;
    } else {
        delete nextSettings.media_folders;
    }
    return {
        folders: nextNorm,
        statement: buildUpdateSiteSettingsOnlyStatement(dal.db, siteId, JSON.stringify(nextSettings))
    };
}

export function registerMediaServices(engine: IPluginEngine): void {
    engine.tapBefore<UploadMediaActionParams>('MEDIA_UPLOAD', async (ctx) => {
        const check = await validateMediaUploadFile(ctx.data?.file);
        if (!check.ok) {
            throw new Error(`${check.code}: ${check.error}`);
        }
    });

    engine.registerService<UploadMediaActionParams, MediaAsset>('MEDIA_UPLOAD', async (ctx) => {
        const params = ctx.data;
        const targetSiteId = await resolveActiveSiteId(ctx.dal, params.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);
        const bucket = ctx.dal.bucket;
        if (!bucket) {
            throw new Error('R2 Bucket not configured');
        }

        const uploaderId = params.uploaderId || ctx.user?.id || 'admin';
        const originalName = (params.file.name || 'image.png').trim();
        const baseName = originalName.split(/[\\/]/).pop()?.trim() || 'image.png';
        const dotIdx = baseName.lastIndexOf('.');
        const rawExt = dotIdx >= 0 ? baseName.slice(dotIdx + 1).toLowerCase() : '';
        const ext = /^[a-z0-9]{1,16}$/.test(rawExt) ? rawExt : 'bin';
        const nanoid = nanoId();
        const year = new Date().getFullYear();
        const month = String(new Date().getMonth() + 1).padStart(2, '0');
        const targetFolder = normalizeMediaFolderPath(params.folder);

        const r2Path = `content/sites/${targetSiteId}/${year}/${month}/${nanoid}.${ext}`;
        const fileBuffer = await params.file.arrayBuffer();

        const r2CustomMeta = { visibility: 'public', deleted: '0', site_id: targetSiteId };
        await bucket.put(r2Path, fileBuffer, {
            httpMetadata: { contentType: params.file.type },
            customMetadata: r2CustomMeta
        });

        const uploadedVariantKeys: string[] = [];
        const variantMap: { sm?: string; md?: string } = {};
        if (params.variants && typeof params.variants === 'object') {
            const baseR2Key = r2Path.replace(/\.[^/.]+$/, '');
            const candidates: Array<{ tier: 'sm' | 'md'; width: number; file?: File }> = [
                { tier: 'sm', width: 480, file: params.variants.sm },
                { tier: 'md', width: 960, file: params.variants.md }
            ];
            for (const c of candidates) {
                if (!c.file || c.file.size <= 0 || c.file.size > 2 * 1024 * 1024) continue;
                const vCheck = await validateMediaUploadFile(c.file);
                if (!vCheck.ok || !String(c.file.type || '').startsWith('image/') || c.file.type === 'image/svg+xml') continue;
                const vKey = `${baseR2Key}__w${c.width}.webp`;
                await bucket.put(vKey, await c.file.arrayBuffer(), {
                    httpMetadata: { contentType: c.file.type || 'image/webp' },
                    customMetadata: r2CustomMeta
                });
                uploadedVariantKeys.push(vKey);
                variantMap[c.tier] = `/${vKey}`;
            }
        }

        const publicUrl = `/${r2Path}`;
        const mediaId = `media_${nanoid}`;
        const nowIso = new Date().toISOString();
        const metaObj: Record<string, any> = {};
        if (targetFolder) metaObj.folder = targetFolder;
        if (Object.keys(variantMap).length > 0) metaObj.variants = variantMap;
        const metadataStr = Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : null;
        const thumbnailUrl = variantMap.sm || (String(params.file.type || '').startsWith('image/') ? buildContentVariantUrl(publicUrl, 'sm') : publicUrl);

        const assetRecord: MediaAsset = {
            id: mediaId,
            site_id: targetSiteId,
            file_name: originalName,
            file_size: params.file.size,
            mime_type: params.file.type,
            r2_key: r2Path,
            public_url: publicUrl,
            thumbnail_url: thumbnailUrl,
            ...(Object.keys(variantMap).length > 0 ? { variants: variantMap } : {}),
            metadata: metadataStr || undefined,
            is_public: 1,
            uploader_id: uploaderId,
            created_at: nowIso
        };

        const stmts: D1PreparedStatement[] = [
            buildInsertMediaAssetStatement(ctx.dal.db, {
                id: mediaId,
                siteId: targetSiteId,
                fileName: originalName,
                fileSize: params.file.size,
                mimeType: params.file.type,
                r2Key: r2Path,
                publicUrl,
                metadataStr,
                uploaderId,
                createdAt: nowIso
            })
        ];
        let touchedSettings = false;
        if (targetFolder) {
            const folderPatch = await prepareSiteMediaFoldersUpdate(ctx.dal, targetSiteId, (cur) => [...cur, targetFolder]);
            if (folderPatch.statement) {
                stmts.push(folderPatch.statement);
                touchedSettings = true;
            }
        }

        try {
            await ctx.dal.batch(stmts);
        } catch (err) {
            await Promise.allSettled([r2Path, ...uploadedVariantKeys].map(k => bucket.delete(k)));
            throw err;
        }
        if (touchedSettings) {
            invalidateSiteMemoryCache(targetSiteId);
        }

        return assetRecord;
    });

    const runMediaLifecycleAction = async (
        ctx: HookContext<{ id: string; siteId?: string }, { success: boolean; siteId?: string; r2Key?: string; publicUrl?: string }>,
        mode: 'delete' | 'restore' | 'purge'
    ) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);
        const mediaId = ctx.data.id;
        const isSuper = ctx.user?.global_role === 'superadmin';
        const scopeSiteId = isSuper ? undefined : siteId;
        const asset = assertPresent(mode === 'delete'
            ? await findMediaAssetById(ctx.dal.db, mediaId, scopeSiteId)
            : await findMediaAssetByIdAnyState(ctx.dal.db, mediaId, scopeSiteId));
        let r2Key = asset.r2_key || undefined;
        let keysToTouch: string[] = [];
        if (mode === 'purge') {
            r2Key = asset.r2_key || await getMediaR2Key(ctx.dal.db, mediaId) || undefined;
        }
        keysToTouch = collectAssetR2Keys(r2Key, asset.metadata);
        const stmt = mode === 'delete'
            ? buildSoftDeleteMediaAssetStatement(ctx.dal.db, mediaId, scopeSiteId)
            : (mode === 'restore'
                ? buildRestoreMediaAssetStatement(ctx.dal.db, mediaId, scopeSiteId)
                : buildHardDeleteMediaAssetStatement(ctx.dal.db, mediaId, scopeSiteId));
        // Delete D1 metadata before R2 blobs so a D1 failure never leaves dangling broken URLs.
        await ctx.dal.batch([stmt]);
        if (mode === 'purge' && keysToTouch.length > 0 && ctx.dal.bucket) {
            await Promise.allSettled(keysToTouch.map(k => ctx.dal.bucket!.delete(k)));
        } else if ((mode === 'delete' || mode === 'restore') && keysToTouch.length > 0 && ctx.dal.bucket) {
            const isPub = (asset as any).is_public === 0 ? 'private' : 'public';
            await syncMediaR2CustomMetadata(ctx.dal.bucket, keysToTouch, {
                visibility: isPub,
                deleted: mode === 'delete' ? '1' : '0',
                site_id: asset.site_id
            });
        }
        return {
            success: true,
            siteId: asset.site_id,
            r2Key,
            publicUrl: asset.public_url || undefined,
            metadata: asset.metadata
        };
    };

    engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; r2Key?: string; publicUrl?: string }>(
        'MEDIA_DELETE',
        (ctx) => runMediaLifecycleAction(ctx, 'delete')
    );
    engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; r2Key?: string; publicUrl?: string }>(
        'MEDIA_RESTORE',
        (ctx) => runMediaLifecycleAction(ctx, 'restore')
    );
    engine.registerService<{ id: string; siteId?: string }, { success: boolean; siteId?: string; r2Key?: string; publicUrl?: string }>(
        'MEDIA_PURGE',
        (ctx) => runMediaLifecycleAction(ctx, 'purge')
    );

    engine.registerService<{ items: BatchRenameItem[] }, { count: number; success: boolean }>(
        'MEDIA_BATCH_RENAME',
        async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);
            const isSuper = ctx.user?.global_role === 'superadmin';
            const items = ctx.data.items || [];
            if (items.length === 0) return { success: true, count: 0 };
            if (items.length > 15) throw new Error('BATCH_LIMIT_EXCEEDED');

            const updates = items
                .filter(i => i.id && i.newName && i.newName.trim())
                .map(i => ({ id: i.id, newName: i.newName.trim() }));

            const statements = updates.map(item =>
                buildRenameMediaAssetStatement(ctx.dal.db, item.id, item.newName, isSuper ? undefined : siteId)
            );

            if (statements.length > 0) {
                await ctx.dal.batch(statements);
            }

            return { success: true, count: updates.length };
        }
    );

    engine.tapBefore('MEDIA_UPDATE', async (ctx) => {
        await assertSiteAdmin(ctx.dal, await resolveActiveSiteId(ctx.dal, ctx.siteId), ctx.user);
    });

    engine.registerService<
        {
            id: string;
            fileName?: string;
            title?: string;
            alt?: string;
            folder?: string;
            isPublic?: boolean;
        },
        { success: boolean; asset?: MediaAsset }
    >('MEDIA_UPDATE', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.siteId);
        const mediaId = ctx.data.id;
        const existing = await findMediaAssetById(ctx.dal.db, mediaId);
        if (!existing) throw new Error('Media asset not found');
        if (existing.site_id !== siteId && ctx.user?.global_role !== 'superadmin') {
            denyCrossSite();
        }

        const prevMeta = parseAssetMetadataObj(existing.metadata);
        const nextMeta: Record<string, any> = {
            ...prevMeta,
            ...(ctx.data.title !== undefined ? { title: String(ctx.data.title).trim() } : {}),
            ...(ctx.data.alt !== undefined ? { alt: String(ctx.data.alt).trim() } : {})
        };
        let folderToPersist = '';
        if (ctx.data.folder !== undefined) {
            const cleanFolder = normalizeMediaFolderPath(ctx.data.folder);
            if (cleanFolder) {
                nextMeta.folder = cleanFolder;
                folderToPersist = cleanFolder;
            } else {
                delete nextMeta.folder;
            }
        }

        const nextFileName = ctx.data.fileName !== undefined && ctx.data.fileName.trim()
            ? ctx.data.fileName.trim()
            : existing.file_name;
        const nextIsPublic = ctx.data.isPublic !== undefined ? (ctx.data.isPublic ? 1 : 0) : ((existing as any).is_public ?? 1);

        const stmts: D1PreparedStatement[] = [
            buildUpdateMediaAssetMetadataStatement(ctx.dal.db, {
                id: mediaId,
                fileName: nextFileName,
                metadataStr: JSON.stringify(nextMeta),
                isPublic: nextIsPublic
            })
        ];
        let touchedSettings = false;
        if (folderToPersist) {
            const folderPatch = await prepareSiteMediaFoldersUpdate(ctx.dal, existing.site_id, (cur) => [...cur, folderToPersist]);
            if (folderPatch.statement) {
                stmts.push(folderPatch.statement);
                touchedSettings = true;
            }
        }

        await ctx.dal.batch(stmts);
        const prevIsPublic = (existing as any).is_public ?? 1;
        if (nextIsPublic !== prevIsPublic && ctx.dal.bucket) {
            const keysToSync = collectAssetR2Keys(existing.r2_key, existing.metadata);
            await syncMediaR2CustomMetadata(ctx.dal.bucket, keysToSync, {
                visibility: nextIsPublic === 1 ? 'public' : 'private',
                deleted: existing.deleted_at ? '1' : '0',
                site_id: existing.site_id
            });
        }
        if (touchedSettings) {
            invalidateSiteMemoryCache(existing.site_id);
        }

        const updated = await findMediaAssetById(ctx.dal.db, mediaId);
        return { success: true, asset: updated || undefined };
    });

    engine.registerService<
        { ids: string[]; folder: string; siteId?: string },
        { success: boolean; count: number; folder: string; siteId: string; affectedPaths: string[] }
    >('MEDIA_BATCH_MOVE_FOLDER', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);
        const isSuper = ctx.user?.global_role === 'superadmin';
        const ids = Array.isArray(ctx.data?.ids) ? ctx.data.ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
        if (ids.length === 0) throw new Error('NO_NODES_SELECTED');
        if (ids.length > 50) throw new Error('BATCH_LIMIT_EXCEEDED');

        const targetFolder = normalizeMediaFolderPath(ctx.data?.folder);
        const stmts: D1PreparedStatement[] = [];
        const affectedPaths: string[] = [];
        const affectedSites = new Set<string>([siteId]);

        for (const id of ids) {
            const existing = assertPresent(await findMediaAssetById(ctx.dal.db, id, isSuper ? undefined : siteId));
            const meta = parseAssetMetadataObj(existing.metadata);
            if (targetFolder) meta.folder = targetFolder;
            else delete meta.folder;

            stmts.push(buildUpdateMediaAssetMetadataStatement(ctx.dal.db, {
                id: existing.id,
                siteId: isSuper ? undefined : siteId,
                fileName: existing.file_name,
                metadataStr: JSON.stringify(meta),
                isPublic: (existing as any).is_public ?? 1
            }));
            affectedSites.add(existing.site_id);
            if (existing.r2_key) affectedPaths.push(existing.r2_key);
            if (existing.public_url) affectedPaths.push(existing.public_url);
        }

        let touchedSettingsSiteId: string | null = null;
        if (targetFolder) {
            const folderPatch = await prepareSiteMediaFoldersUpdate(ctx.dal, siteId, (cur) => [...cur, targetFolder]);
            if (folderPatch.statement) {
                stmts.push(folderPatch.statement);
                touchedSettingsSiteId = siteId;
            }
        }

        if (stmts.length > 0) {
            await ctx.dal.batch(stmts);
        }
        if (touchedSettingsSiteId) {
            invalidateSiteMemoryCache(touchedSettingsSiteId);
        }

        return { success: true, count: ids.length, folder: targetFolder, siteId, affectedPaths };
    });

    engine.registerService<
        { path?: string; parentPath?: string; name?: string; siteId?: string },
        { success: boolean; path: string; folders: string[]; siteId: string }
    >('MEDIA_FOLDER_CREATE', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);

        let rawTarget = '';
        if (ctx.data?.name !== undefined) {
            const singleName = String(ctx.data.name || '').trim();
            if (!isSingleSegmentValid(singleName)) {
                throw new Error('INVALID_FOLDER_NAME');
            }
            const parentNorm = normalizeMediaFolderPath(ctx.data.parentPath);
            rawTarget = parentNorm ? `${parentNorm}/${singleName}` : singleName;
        } else {
            rawTarget = String(ctx.data?.path || '');
        }
        const targetPath = normalizeMediaFolderPath(rawTarget);
        if (!targetPath) {
            throw new Error('INVALID_FOLDER_PATH');
        }

        const folderPatch = await prepareSiteMediaFoldersUpdate(ctx.dal, siteId, (cur) => [...cur, targetPath]);
        if (folderPatch.statement) {
            await ctx.dal.batch([folderPatch.statement]);
            invalidateSiteMemoryCache(siteId);
        }

        return { success: true, path: targetPath, folders: folderPatch.folders, siteId };
    });

async function patchSiteMediaFolderAssets(
    ctx: any,
    siteId: string,
    targetFolder: string,
    mapFolder: (curFolder: string) => string,
    mutateFoldersList: (cur: string[]) => string[]
): Promise<{ updatedCount: number; folders: string[]; affectedPaths: string[] }> {
    const assets = await findMediaAssetsBySite(ctx.dal.db, siteId);
    const stmts: D1PreparedStatement[] = [];
    const affectedPaths: string[] = [];
    let updatedCount = 0;

    for (const asset of assets) {
        const curFolder = extractMediaAssetFolder(asset);
        if (curFolder !== targetFolder && !curFolder.startsWith(`${targetFolder}/`)) continue;
        const nextFolder = mapFolder(curFolder);
        const meta = parseAssetMetadataObj(asset.metadata);
        if (nextFolder) meta.folder = nextFolder;
        else delete meta.folder;

        stmts.push(buildUpdateMediaAssetMetadataStatement(ctx.dal.db, {
            id: asset.id,
            siteId,
            fileName: asset.file_name,
            metadataStr: JSON.stringify(meta),
            isPublic: (asset as any).is_public ?? 1
        }));
        updatedCount++;
        if (asset.r2_key) affectedPaths.push(asset.r2_key);
        if (asset.public_url) affectedPaths.push(asset.public_url);
    }

    const folderPatch = await prepareSiteMediaFoldersUpdate(ctx.dal, siteId, mutateFoldersList);
    if (folderPatch.statement) stmts.push(folderPatch.statement);

    for (let i = 0; i < stmts.length; i += 45) {
        await ctx.dal.batch(stmts.slice(i, i + 45));
    }
    if (stmts.length > 0 && folderPatch.statement) {
        invalidateSiteMemoryCache(siteId);
    }

    return { updatedCount, folders: folderPatch.folders, affectedPaths };
}

    engine.registerService<
        { oldPath: string; newName?: string; newPath?: string; siteId?: string },
        { success: boolean; oldPath: string; newPath: string; updatedCount: number; folders: string[]; siteId: string; affectedPaths: string[] }
    >('MEDIA_FOLDER_RENAME', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);

        const oldPath = normalizeMediaFolderPath(ctx.data?.oldPath);
        if (!oldPath) throw new Error('INVALID_FOLDER_PATH');

        let nextPath = '';
        if (ctx.data?.newName !== undefined) {
            const singleName = String(ctx.data.newName || '').trim();
            if (!isSingleSegmentValid(singleName)) {
                throw new Error('INVALID_FOLDER_NAME');
            }
            const parent = getParentMediaFolderPath(oldPath);
            nextPath = normalizeMediaFolderPath(parent ? `${parent}/${singleName}` : singleName);
        } else {
            nextPath = normalizeMediaFolderPath(ctx.data?.newPath);
        }
        if (!nextPath || nextPath === oldPath) throw new Error('INVALID_FOLDER_PATH');
        if (nextPath.startsWith(`${oldPath}/`)) throw new Error('CANNOT_MOVE_FOLDER_INTO_SELF');

        const patch = await patchSiteMediaFolderAssets(
            ctx,
            siteId,
            oldPath,
            (curFolder) => (curFolder === oldPath ? nextPath : `${nextPath}${curFolder.slice(oldPath.length)}`),
            (cur) => {
                const mapped = cur.map((f) => {
                    if (f === oldPath) return nextPath;
                    if (f.startsWith(`${oldPath}/`)) return `${nextPath}${f.slice(oldPath.length)}`;
                    return f;
                });
                mapped.push(nextPath);
                return mapped;
            }
        );

        return {
            success: true,
            oldPath,
            newPath: nextPath,
            updatedCount: patch.updatedCount,
            folders: patch.folders,
            siteId,
            affectedPaths: patch.affectedPaths
        };
    });

    engine.registerService<
        { path: string; siteId?: string },
        { success: boolean; path: string; parentPath: string; updatedCount: number; folders: string[]; siteId: string; affectedPaths: string[] }
    >('MEDIA_FOLDER_DELETE', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);

        const targetPath = normalizeMediaFolderPath(ctx.data?.path);
        if (!targetPath) throw new Error('INVALID_FOLDER_PATH');
        const parentPath = getParentMediaFolderPath(targetPath);

        const liftFolder = (f: string): string => {
            if (f === targetPath) return parentPath;
            if (f.startsWith(`${targetPath}/`)) {
                const rest = f.slice(targetPath.length + 1);
                return parentPath ? `${parentPath}/${rest}` : rest;
            }
            return f;
        };

        const patch = await patchSiteMediaFolderAssets(
            ctx,
            siteId,
            targetPath,
            liftFolder,
            (cur) => {
                const nextList: string[] = [];
                for (const f of cur) {
                    if (f === targetPath) continue;
                    const lifted = liftFolder(f);
                    if (lifted) nextList.push(lifted);
                }
                return nextList;
            }
        );

        return {
            success: true,
            path: targetPath,
            parentPath,
            updatedCount: patch.updatedCount,
            folders: patch.folders,
            siteId,
            affectedPaths: patch.affectedPaths
        };
    });

    const markMediaDepDirty = async (ctx: HookContext<any, any>) => {
        const assetObj = ctx.result?.asset || ctx.result;
        const resolvedSiteId = await resolveActiveSiteId(ctx.dal, assetObj?.site_id || ctx.result?.siteId || ctx.data?.siteId || ctx.siteId);
        invalidateQueryCache(resolvedSiteId);
        await markRoutesDirtyByDependency(ctx.dal.db, resolvedSiteId, ['media:*'], []);

        const mediaPaths = new Set<string>();
        const addUrlOrKey = (raw?: string | null) => {
            const v = String(raw || '').trim();
            if (!v) return;
            let pathOnly = v;
            if (v.startsWith('http://') || v.startsWith('https://')) {
                try {
                    pathOnly = new URL(v).pathname;
                } catch {
                    return;
                }
            }
            const normalized = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
            mediaPaths.add(normalized);
            if (normalized.startsWith('/content/') && !normalized.includes('?')) {
                mediaPaths.add(`${normalized}?w=480`);
                mediaPaths.add(`${normalized}?w=960`);
                mediaPaths.add(`${normalized}?size=sm`);
                mediaPaths.add(`${normalized}?size=md`);
            }
        };
        addUrlOrKey(assetObj?.r2_key);
        addUrlOrKey(assetObj?.r2Key);
        addUrlOrKey(assetObj?.public_url);
        addUrlOrKey(assetObj?.publicUrl);
        for (const variantKey of collectAssetR2Keys(undefined, assetObj?.metadata)) {
            addUrlOrKey(variantKey);
        }
        if (Array.isArray(ctx.result?.affectedPaths)) {
            for (const p of ctx.result.affectedPaths) {
                addUrlOrKey(p);
            }
        }
        if (mediaPaths.size > 0) {
            await purgeEdgeAndZoneCache(ctx.dal.db, resolvedSiteId, Array.from(mediaPaths));
        }
    };
    for (const mediaAct of [
        'MEDIA_UPLOAD',
        'MEDIA_UPDATE',
        'MEDIA_DELETE',
        'MEDIA_RESTORE',
        'MEDIA_PURGE',
        'MEDIA_BATCH_RENAME',
        'MEDIA_BATCH_MOVE_FOLDER',
        'MEDIA_FOLDER_CREATE',
        'MEDIA_FOLDER_RENAME',
        'MEDIA_FOLDER_DELETE'
    ]) {
        engine.tapAfter(mediaAct, markMediaDepDirty);
    }
}
