import type { Context } from 'hono';
import type { AppHonoEnv, MediaAsset } from '../types';
import { resolveMasterSiteId } from '../core/dal/sites.dal';
import { getRequestDb } from '../core/dal/d1-session';
import { resolveCurrentUser } from '../core/auth/session';
import { createHookContext } from '../kernel';
import { t, getAdminLocale } from '../core/i18n';
import { DEFAULT_DEV_HOST } from '../core/url';
import { verifySameOriginRequest, validateMediaUploadFile } from '../core/utils';

export async function handleMediaUpload(c: Context<AppHonoEnv>) {
    const user = c.get('user') || await resolveCurrentUser(c);
    const locale = getAdminLocale(c);

    if (!user) {
        return c.json({ error: 'Unauthorized: Authentication required for media upload', code: 'UNAUTHENTICATED' }, 401);
    }
    const isSuperAdmin = user.global_role === 'superadmin';
    const isSiteAdmin = user.site_role === 'admin';
    if (!isSuperAdmin && !isSiteAdmin) {
        return c.json({ error: 'Forbidden: Admin privileges required for media upload', code: 'FORBIDDEN' }, 403);
    }
    const expectedHost = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    const originCheck = verifySameOriginRequest(c, expectedHost);
    if (!originCheck.valid) {
        return c.json({ success: false, error: originCheck.error || 'Forbidden' }, 403);
    }

    try {
        let body: Record<string, any>;
        try {
            body = await c.req.parseBody();
        } catch {
            return c.json({ error: `${t(locale, 'common.error')}: Invalid upload body`, code: 'INVALID_BODY' }, 400);
        }
        const file = (body['file'] || body['image']) as File;
        const validation = await validateMediaUploadFile(file);
        if (!validation.ok) {
            if (validation.code === 'FILE_MISSING') {
                return c.json({ error: `${t(locale, 'common.error')}: File missing` }, 400);
            }
            return c.json({ error: validation.error, code: validation.code }, validation.status);
        }

        const reqDb = getRequestDb(c, 'first-primary');
        const siteId = c.get('siteId') || (reqDb ? await resolveMasterSiteId(reqDb) : 'site_default');
        const pluginEngine = c.get('pluginEngine');
        const folder = typeof body['folder'] === 'string'
            ? body['folder']
            : (c.req.query('folder') || '');
        const smVar = body['variant_sm'];
        const mdVar = body['variant_md'];
        const variants = (smVar instanceof File || mdVar instanceof File)
            ? {
                sm: smVar instanceof File && smVar.size > 0 ? smVar : undefined,
                md: mdVar instanceof File && mdVar.size > 0 ? mdVar : undefined
            }
            : undefined;

        const txContext = createHookContext<
            { file: File; siteId: string; uploaderId?: string; folder?: string; variants?: { sm?: File; md?: File } },
            MediaAsset
        >({
            action: 'MEDIA_UPLOAD',
            data: {
                file,
                siteId,
                uploaderId: user.id,
                folder,
                variants
            },
            c,
            user,
            siteId
        });

        const asset = await pluginEngine.runPipeline(txContext);

        return c.json({
            id: asset.id,
            file_name: asset.file_name,
            url: asset.public_url,
            thumbnail_url: asset.thumbnail_url,
            variants: asset.variants,
            r2_key: asset.r2_key
        });
    } catch (e: any) {
        console.error('R2 media upload action error:', e);
        return c.json({ error: `${t(locale, 'common.error')}: ${e.message || 'R2 error'}` }, 500);
    }
}
