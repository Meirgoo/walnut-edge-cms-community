import { Hono, type Context } from 'hono';
import type { AppHonoEnv } from '../../engine';
import {
    extractCFAccessIdentity,
    isCFAccessBuildEnabled,
    exportAuditLogsBySite,
    getAdminLocale,
    hashPassword,
    t,
    getRequestDb,
    setSessionCookie
} from '../../engine';
import { runAdminPipeline, renderStatusMessage } from './common';

export async function verifyRootAccess(c: Context<AppHonoEnv>): Promise<{ allowed: boolean; code?: string; error?: string }> {
    const user = c.get('user');
    const isSuperAdmin = Boolean(user && user.global_role === 'superadmin');
    if (!isSuperAdmin) {
        return { allowed: false, code: 'FORBIDDEN_SUPERADMIN_REQUIRED', error: 'Superadmin privileges required' };
    }
    if (!isCFAccessBuildEnabled()) {
        return { allowed: true };
    }
    if (user?.auth_provider !== 'cf_access') {
        return { allowed: false, code: 'ROOT_CFA_REQUIRED', error: 'Cloudflare Access authentication required' };
    }
    // Re-verify live Cf-Access-Jwt-Assertion sub per root request so bound CFA identity stays decoupled from editable email.
    const liveIdentity = await extractCFAccessIdentity(c);
    if (!liveIdentity?.sub || !user.cf_access_sub || liveIdentity.sub !== user.cf_access_sub) {
        return { allowed: false, code: 'ROOT_CFA_REQUIRED', error: 'Live Cloudflare Access assertion verification failed' };
    }
    return { allowed: true };
}

export async function hasAdminRootSession(c: Context<AppHonoEnv>): Promise<boolean> {
    const res = await verifyRootAccess(c);
    return res.allowed;
}

const errRootJson = (c: Context<AppHonoEnv>, e: any, fallback: string) => {
    const msg = String(e?.message || fallback);
    const status = msg.includes('LICENSE_') || msg.includes('UNAUTHORIZED') || msg.includes('FORBIDDEN') || msg.includes('ACTION_NOT_REGISTERED') ? 403 : 400;
    return c.json({ success: false, error: msg }, status);
};

export const rootRouter = new Hono<AppHonoEnv>();

rootRouter.use('*', async (c, next) => {
    const guard = await verifyRootAccess(c);
    if (!guard.allowed) {
        const locale = getAdminLocale(c);
        const msg = t(locale, 'audit.cf_access_required') || guard.error || 'Forbidden';
        if (c.req.header('HX-Request') && !c.req.header('Accept')?.includes('application/json')) {
            return renderStatusMessage(c, msg, 'error', 403);
        }
        return c.json({ success: false, code: guard.code || 'ROOT_CFA_REQUIRED', error: guard.error || msg }, 403);
    }
    await next();
});

rootRouter.post('/backups/create', async (c) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const result = await runAdminPipeline<any, { backupKey: string; sizeBytes: number }>(
            c,
            'D1_SNAPSHOT_EXPORT',
            { siteId, backupTag: `site-${siteId}` },
            siteId
        );
        const wantsJson = Boolean(c.req.header('Accept')?.includes('application/json') || c.req.header('Content-Type')?.includes('application/json'));
        if (c.req.header('HX-Request') && !wantsJson) {
            c.header('HX-Refresh', 'true');
            return renderStatusMessage(c, t(locale, 'audit.backup_created_success'), 'success');
        }
        return c.json({
            success: true,
            data: result,
            backupKey: result.backupKey,
            sizeBytes: result.sizeBytes,
            message: t(locale, 'settings.backup_success_msg', {
                backupKey: result.backupKey,
                sizeKb: Math.round((result.sizeBytes || 0) / 1024)
            })
        });
    } catch (e: any) {
        if (c.req.header('HX-Request')) {
            return renderStatusMessage(c, e?.message || t(locale, 'common.error'), 'error', e?.message?.includes('LICENSE_') ? 403 : 500);
        }
        return errRootJson(c, e, 'Failed to backup snapshot');
    }
});

rootRouter.get('/backups', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const result = await runAdminPipeline(c, 'D1_SNAPSHOT_LIST', { siteId }, siteId);
        return c.json({ success: true, data: result });
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to list backups');
    }
});

rootRouter.post('/backups/restore', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json().catch(() => ({})) as Record<string, any>;
        const result = await runAdminPipeline<any, any>(
            c,
            'D1_SNAPSHOT_IMPORT',
            {
                snapshot: body.snapshot,
                backupKey: body.backupKey || body.key,
                cleanImport: body.cleanImport === true
            },
            siteId
        );
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to restore snapshot');
    }
});

rootRouter.get('/backups/download', async (c) => {
    const locale = getAdminLocale(c);
    const key = c.req.query('key');
    if (!key || (!key.startsWith('database-snapshots/') && !key.startsWith('backups/d1/'))) {
        return renderStatusMessage(c, t(locale, 'common.not_found'), 'error', 400);
    }
    const dal = c.get('dal');
    if (!dal) return renderStatusMessage(c, t(locale, 'common.not_found'), 'error', 404);
    const object = await dal.getBackupObject(key);
    if (!object) return renderStatusMessage(c, t(locale, 'common.not_found'), 'error', 404);
    const rawFilename = key.split('/').pop() || 'd1-backup.json';
    const filename = rawFilename.replace(/[^a-zA-Z0-9._-]/g, '_') || 'd1-backup.json';
    return new Response(object.body, {
        headers: {
            'Content-Type': 'application/json',
            'Content-Disposition': `attachment; filename="${filename}"`
        }
    });
});

rootRouter.get('/audit/export', async (c) => {
    const siteId = c.get('siteId') || '';
    const limit = Math.min(5000, Math.max(1, Number(c.req.query('limit') || 1000)));
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const rows = db ? await exportAuditLogsBySite(db, siteId, limit, Boolean(c.get('isSuperAdmin'))) : [];
    const payload = JSON.stringify({ siteId, exportedAt: new Date().toISOString(), total: rows.length, logs: rows }, null, 2);
    return new Response(payload, {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="audit-logs-${siteId || 'site'}.json"`
        }
    });
});

rootRouter.post('/audit/purge', async (c) => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.json().catch(() => ({})) as Record<string, any>;
    const retentionDays = Math.max(1, Math.min(3650, Number(body.retention_days ?? body.retentionDays ?? 90)));
    try {
        const res = await runAdminPipeline<{ siteId: string; retentionDays: number }, { success: boolean; deleted: number; cutoffIso: string }>(
            c,
            'AUDIT_LOG_PURGE',
            { siteId, retentionDays },
            siteId
        );
        return c.json(res);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to purge audit logs');
    }
});

rootRouter.get('/tokens', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const result = await runAdminPipeline(c, 'API_TOKEN_LIST', { siteId }, siteId);
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to list API tokens');
    }
});

rootRouter.post('/tokens/generate', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json().catch(() => ({})) as Record<string, any>;
        const targetSiteId = body.siteId || siteId;
        const result = await runAdminPipeline(c, 'API_TOKEN_GENERATE', {
            siteId: targetSiteId,
            name: body.name,
            scopes: Array.isArray(body.scopes) ? body.scopes : ['content:read', 'datasets:read'],
            expiresInDays: body.expiresInDays ?? null
        }, targetSiteId);
        return c.json({ success: true, ...(result || {}) });
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to generate API token');
    }
});

rootRouter.patch('/tokens/:id', async (c) => {
    const siteId = c.get('siteId') || '';
    const id = c.req.param('id');
    try {
        const body = await c.req.json().catch(() => ({})) as Record<string, any>;
        const result = await runAdminPipeline(c, 'API_TOKEN_UPDATE_SCOPES', {
            id,
            siteId: body.siteId || siteId,
            scopes: Array.isArray(body.scopes) ? body.scopes : []
        }, siteId);
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to update API token scopes');
    }
});

rootRouter.delete('/tokens/:id', async (c) => {
    const siteId = c.get('siteId') || '';
    const id = c.req.param('id');
    try {
        const result = await runAdminPipeline(c, 'API_TOKEN_REVOKE', { id, siteId }, siteId);
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to revoke API token');
    }
});

rootRouter.post('/webhooks/save', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const body = await c.req.json();
        const siteId = c.get('siteId') || body.site_id || '';
        const result = await runAdminPipeline(c, 'WEBHOOK_CONFIG_SAVE', { ...body, site_id: siteId }, siteId);
        return c.json({ success: true, data: result });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.save_failed') }, 400);
    }
});

rootRouter.delete('/webhooks/:id', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const id = c.req.param('id');
        const siteId = c.get('siteId') || '';
        await runAdminPipeline(c, 'WEBHOOK_CONFIG_DELETE', { id, siteId }, siteId);
        return c.json({ success: true });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.delete_failed') }, 400);
    }
});

rootRouter.post('/sites/clone', async (c) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const body = await c.req.parseBody();
        const newSiteName = String(body['new_site_name'] || '').trim();
        const newPrimaryDomain = String(body['new_primary_domain'] || '').trim().toLowerCase();
        if (!newSiteName || !newPrimaryDomain) {
            return c.json({ success: false, error: t(locale, 'errors.missing_required_fields') }, 400);
        }
        const result = await runAdminPipeline<any, any>(c, 'SITE_CLONE', {
            sourceSiteId: String(body['source_site_id'] || siteId).trim(),
            sourceBackupKey: String(body['source_backup_key'] || '').trim() || undefined,
            newSiteName,
            newPrimaryDomain,
            cloneAll: body['clone_all'] !== '0',
            cleanFeatures: body['clean_features'] !== '0'
        }, siteId);
        return c.json({
            success: true,
            data: { ...result, domain: newPrimaryDomain, sourceMode: body['source_backup_key'] ? 'r2_snapshot' : 'live_d1' },
            newSiteId: result.newSiteId,
            clonedContentCount: result.clonedContentCount,
            message: t(locale, 'settings.clone_success_msg', { siteName: newSiteName, count: result.clonedContentCount })
        });
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to clone site');
    }
});

rootRouter.post('/sites/delete', async (c) => {
    const body = await c.req.json().catch(() => c.req.parseBody().catch(() => ({}))) as Record<string, any>;
    const targetSiteId = String(body.siteId || body.site_id || body.id || '').trim();
    try {
        const result = await runAdminPipeline(c, 'SITE_DELETE', { siteId: targetSiteId }, targetSiteId || c.get('siteId'));
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to delete site');
    }
});

rootRouter.delete('/sites/:id', async (c) => {
    const targetSiteId = c.req.param('id');
    try {
        const result = await runAdminPipeline(c, 'SITE_DELETE', { siteId: targetSiteId }, targetSiteId || c.get('siteId'));
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to delete site');
    }
});

rootRouter.post('/sites/switch-master', async (c) => {
    const ct = c.req.header('content-type') || '';
    const body = ct.includes('application/json')
        ? await c.req.json().catch(() => ({}))
        : await c.req.parseBody().catch(() => ({}));
    const targetSiteId = String((body as any).targetSiteId || (body as any).site_id || (body as any).siteId || '').trim();
    try {
        const result = await runAdminPipeline(c, 'MASTER_SITE_SWITCH', { targetSiteId }, targetSiteId || c.get('siteId'));
        return c.json(result);
    } catch (e: any) {
        return errRootJson(c, e, 'Failed to switch master site');
    }
});

rootRouter.post('/profile/change-password', async (c) => {
    const formData = await c.req.parseBody();
    const currentUser = c.get('user');
    const locale = getAdminLocale(c);
    if (!currentUser) {
        return renderStatusMessage(c, t(locale, 'profile.unauthenticated'), 'error', 401);
    }
    // Passwordless superadmin reset requires an active Cloudflare Access session and is disabled on nocfa builds.
    if (!isCFAccessBuildEnabled() || currentUser.auth_provider !== 'cf_access') {
        return renderStatusMessage(c, t(locale, 'profile.cf_access_only_superadmin'), 'error', 403);
    }
    const newPassword = (formData.new_password as string || '').trim();
    const confirmPassword = (formData.confirm_password as string || '').trim();
    if (!newPassword || newPassword.length < 6) {
        return renderStatusMessage(c, t(locale, 'profile.password_min_length'), 'error', 400);
    }
    if (newPassword !== confirmPassword) {
        return renderStatusMessage(c, t(locale, 'profile.passwords_mismatch'), 'error', 400);
    }
    const newPasswordHash = await hashPassword(newPassword);
    try {
        await runAdminPipeline<{ userId: string; newPasswordHash: string }, { success: boolean }>(
            c, 'USER_PASSWORD_CHANGE', { userId: currentUser.id, newPasswordHash }
        );
        await setSessionCookie(c, currentUser.id, 7, undefined, 'cf_access');
    } catch (e: any) {
        return renderStatusMessage(c, e?.message || t(locale, 'common.error'), 'error', 400);
    }
    const i18n = getAdminI18nSliceSafe(locale);
    return renderStatusMessage(c, i18n, 'success');
});

function getAdminI18nSliceSafe(locale: string): string {
    return t(locale, 'profile.password_update_success');
}
