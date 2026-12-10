import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppHonoEnv, MediaAsset } from '../../engine';
import {
    findMediaAssetsBySite,
    findMediaAssetsForPicker,
    findSiteById,
    collectSiteMediaFolders,
    extractMediaAssetFolder,
    normalizeMediaFolderPath,
    parseJson,
    t,
    getRequestDb,
    isSecureContext
} from '../../engine';
import { MediaListPage } from '../pages/MediaList';
import { getAdminRouteContext, runAdminPipeline } from './common';

const mediaRouter = new Hono<AppHonoEnv>();

function resolveTargetSiteId(ctx: Awaited<ReturnType<typeof getAdminRouteContext>>, rawSiteId?: string): string | null {
    if (rawSiteId) {
        const matched = ctx.sites.find(s => s.id === rawSiteId);
        if (!matched && !ctx.isSuperAdmin) return null;
        return matched?.id || rawSiteId;
    }
    return ctx.activeSite?.id || ctx.siteId || '';
}

mediaRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const siteIdFromQuery = c.req.query('site_id');
    const activeSiteId = resolveTargetSiteId(ctx, siteIdFromQuery);
    if (activeSiteId === null) {
        return c.text('Forbidden', 403);
    }
    if (siteIdFromQuery && activeSiteId && activeSiteId !== ctx.siteId) {
        setCookie(c, 'edge_active_site', activeSiteId, {
            path: '/',
            httpOnly: true,
            sameSite: 'Lax',
            maxAge: 2592000,
            secure: isSecureContext(c)
        });
    }
    const activeSite = ctx.sites.find(s => s.id === activeSiteId) || ctx.activeSite;
    const siteSettings = parseJson<Record<string, any>>(activeSite?.settings, {});
    const explicitFolders = Array.isArray(siteSettings.media_folders) ? siteSettings.media_folders : [];

    const assets = await findMediaAssetsBySite(ctx.db, activeSiteId);
    const initialFolder = normalizeMediaFolderPath(c.req.query('folder') || '');
    const initialView = c.req.query('view') === 'list' ? 'list' : 'grid';

    return c.html(
        <MediaListPage
            assets={assets}
            explicitFolders={explicitFolders}
            initialFolder={initialFolder}
            initialView={initialView}
            {...ctx}
            currentSiteId={activeSiteId}
        />
    );
});

mediaRouter.get('/api/list', async (c) => {
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const user = c.get('user');
    const isSuper = user?.global_role === 'superadmin';
    const reqSiteId = c.req.query('site_id');
    const siteId = (isSuper && reqSiteId) ? reqSiteId : (c.get('siteId') || '');
    const [rawAssets, siteRow] = await Promise.all([
        findMediaAssetsForPicker(db, siteId, 500),
        siteId ? findSiteById(db, siteId) : Promise.resolve(null)
    ]);
    const siteSettings = parseJson<Record<string, any>>(siteRow?.settings, {});
    const explicitFolders = Array.isArray(siteSettings.media_folders) ? siteSettings.media_folders : [];
    const folders = collectSiteMediaFolders(rawAssets, explicitFolders);

    const assets = rawAssets.map((a) => {
        const meta = parseJson<Record<string, any>>(a.metadata, {});
        const alt = typeof meta.alt === 'string' ? meta.alt.trim() : '';
        const title = typeof meta.title === 'string' ? meta.title.trim() : '';
        const folder = extractMediaAssetFolder(a);
        return {
            id: a.id,
            file_name: a.file_name,
            file_size: a.file_size,
            public_url: a.public_url,
            mime_type: a.mime_type,
            r2_key: a.r2_key,
            is_public: a.is_public,
            alt,
            title,
            folder,
            metadata: meta,
            created_at: a.created_at
        };
    });
    return c.json({ success: true, assets, folders });
});

mediaRouter.delete('/api/delete/:id', async (c) => {
    const id = c.req.param('id');
    try {
        await runAdminPipeline<{ id: string }, { success: boolean }>(c, 'MEDIA_DELETE', { id });
        return c.body(null, 200);
    } catch (err: any) {
        console.error('Delete media action error:', err);
        return c.body(null, 500);
    }
});

mediaRouter.post('/api/update/:id', async (c) => {
    const id = c.req.param('id');
    try {
        const body = await c.req.json();
        const result = await runAdminPipeline<
            { id: string; fileName?: string; title?: string; alt?: string; folder?: string; isPublic?: boolean },
            { success: boolean; asset?: MediaAsset }
        >(c, 'MEDIA_UPDATE', {
            id,
            fileName: body.file_name,
            title: body.title,
            alt: body.alt,
            folder: body.folder,
            isPublic: body.is_public !== undefined ? Boolean(body.is_public) : undefined
        });
        return c.json({ success: true, asset: result.asset });
    } catch (err: any) {
        return c.json({ success: false, error: err.message || 'Update failed' }, 400);
    }
});

mediaRouter.post('/api/upload', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const reqSiteId = c.req.query('site_id');
    const targetSiteId = (ctx.isSuperAdmin && reqSiteId) ? reqSiteId : (ctx.activeSite?.id || ctx.siteId || '');

    try {
        const formData = await c.req.formData();
        const files: Array<{ file: File; variants?: { sm?: File; md?: File } }> = [];
        const rawFolder = formData.get('folder');
        const folder = typeof rawFolder === 'string'
            ? rawFolder
            : (c.req.query('folder') || '');

        let idx = 0;
        for (const [key, val] of formData.entries()) {
            if ((key === 'files' || key === 'file' || key === 'image') && val instanceof File && val.size > 0) {
                const smRaw = formData.get(`variant_sm_${idx}`) || (idx === 0 ? formData.get('variant_sm') : null);
                const mdRaw = formData.get(`variant_md_${idx}`) || (idx === 0 ? formData.get('variant_md') : null);
                const variants = (smRaw instanceof File || mdRaw instanceof File)
                    ? {
                        sm: smRaw instanceof File && smRaw.size > 0 ? smRaw : undefined,
                        md: mdRaw instanceof File && mdRaw.size > 0 ? mdRaw : undefined
                    }
                    : undefined;
                files.push({ file: val, variants });
                idx++;
            }
        }

        const locale = ctx.locale;
        if (files.length === 0) {
            return c.json({ error: t(locale, 'errors.no_files') }, 400);
        }

        const uploadedAssets: MediaAsset[] = [];
        for (const item of files) {
            const asset = await runAdminPipeline<
                { file: File; siteId: string; uploaderId?: string; folder?: string; variants?: { sm?: File; md?: File } },
                MediaAsset
            >(
                c,
                'MEDIA_UPLOAD',
                { file: item.file, siteId: targetSiteId, uploaderId: ctx.user?.id, folder, variants: item.variants },
                targetSiteId
            );
            uploadedAssets.push(asset);
        }

        return c.json({ success: true, count: uploadedAssets.length, assets: uploadedAssets });
    } catch (err: any) {
        console.error('[MediaUpload Error]', err);
        return c.json({ error: err.message || t(ctx.locale, 'common.error') }, 500);
    }
});

mediaRouter.post('/api/batch-rename', async (c) => {
    try {
        const body = await c.req.json();
        const items = Array.isArray(body?.items) ? body.items : [];
        if (items.length === 0) return c.json({ success: true, count: 0 });
        if (items.length > 15) return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 15 items per batch' }, 422);

        const result = await runAdminPipeline<
            { items: { id: string; newName: string }[] },
            { count: number; success: boolean }
        >(c, 'MEDIA_BATCH_RENAME', { items });

        return c.json(result);
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Batch rename failed' }, err?.message?.includes('UNAUTHORIZED') ? 403 : 400);
    }
});

mediaRouter.post('/api/batch-move', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const body = await c.req.json().catch(() => ({}));
        const targetSiteId = resolveTargetSiteId(ctx, typeof body?.site_id === 'string' ? body.site_id : undefined);
        if (!targetSiteId) return c.json({ success: false, error: 'Forbidden' }, 403);

        const ids = Array.isArray(body?.ids) ? body.ids.map((v: any) => String(v || '').trim()).filter(Boolean) : [];
        if (ids.length === 0) return c.json({ success: false, error: t(ctx.locale, 'common.no_nodes_selected') }, 400);
        if (ids.length > 50) return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 50 items per batch' }, 422);

        const folder = typeof body?.folder === 'string' ? body.folder : '';
        const result = await runAdminPipeline<
            { ids: string[]; folder: string; siteId?: string },
            { success: boolean; count: number; folder: string }
        >(c, 'MEDIA_BATCH_MOVE_FOLDER', { ids, folder, siteId: targetSiteId }, targetSiteId);

        return c.json({ success: true, count: result.count, folder: result.folder });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Batch move failed' }, 400);
    }
});

mediaRouter.post('/api/folders/create', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const body = await c.req.json().catch(() => ({}));
        const targetSiteId = resolveTargetSiteId(ctx, typeof body?.site_id === 'string' ? body.site_id : undefined);
        if (!targetSiteId) return c.json({ success: false, error: 'Forbidden' }, 403);

        const result = await runAdminPipeline<
            { path?: string; parentPath?: string; name?: string; siteId?: string },
            { success: boolean; path: string; folders: string[] }
        >(c, 'MEDIA_FOLDER_CREATE', {
            path: typeof body?.path === 'string' ? body.path : undefined,
            parentPath: typeof body?.parentPath === 'string' ? body.parentPath : undefined,
            name: typeof body?.name === 'string' ? body.name : undefined,
            siteId: targetSiteId
        }, targetSiteId);

        return c.json({ success: true, path: result.path, folders: result.folders });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Create folder failed' }, 400);
    }
});

mediaRouter.post('/api/folders/rename', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const body = await c.req.json().catch(() => ({}));
        const targetSiteId = resolveTargetSiteId(ctx, typeof body?.site_id === 'string' ? body.site_id : undefined);
        if (!targetSiteId) return c.json({ success: false, error: 'Forbidden' }, 403);

        const result = await runAdminPipeline<
            { oldPath: string; newName?: string; newPath?: string; siteId?: string },
            { success: boolean; oldPath: string; newPath: string; updatedCount: number; folders: string[] }
        >(c, 'MEDIA_FOLDER_RENAME', {
            oldPath: String(body?.oldPath || ''),
            newName: typeof body?.newName === 'string' ? body.newName : undefined,
            newPath: typeof body?.newPath === 'string' ? body.newPath : undefined,
            siteId: targetSiteId
        }, targetSiteId);

        return c.json({
            success: true,
            oldPath: result.oldPath,
            newPath: result.newPath,
            updatedCount: result.updatedCount,
            folders: result.folders
        });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Rename folder failed' }, 400);
    }
});

mediaRouter.post('/api/folders/delete', async (c) => {
    try {
        const ctx = await getAdminRouteContext(c);
        const body = await c.req.json().catch(() => ({}));
        const targetSiteId = resolveTargetSiteId(ctx, typeof body?.site_id === 'string' ? body.site_id : undefined);
        if (!targetSiteId) return c.json({ success: false, error: 'Forbidden' }, 403);

        const result = await runAdminPipeline<
            { path: string; siteId?: string },
            { success: boolean; path: string; parentPath: string; updatedCount: number; folders: string[] }
        >(c, 'MEDIA_FOLDER_DELETE', {
            path: String(body?.path || ''),
            siteId: targetSiteId
        }, targetSiteId);

        return c.json({
            success: true,
            path: result.path,
            parentPath: result.parentPath,
            updatedCount: result.updatedCount,
            folders: result.folders
        });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Delete folder failed' }, 400);
    }
});

export { mediaRouter };

