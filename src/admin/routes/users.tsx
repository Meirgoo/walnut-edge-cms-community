import { Hono, type Context } from 'hono';
import type { AppHonoEnv, SiteRole } from '../../engine/types';
import { getAdminLocale, t } from '../../engine/core/i18n';
import { profileRouter } from './profile';
import { parseEntityIds } from './context';
import { runAdminPipeline, resolveAdminErrorStatus } from './pipeline';
import { renderStatusMessage } from './common-ui';

const usersRouter = new Hono<AppHonoEnv>();

const htmlError = (c: Context<AppHonoEnv>, msg: string, status: 400 | 401 | 403 = 400) =>
    renderStatusMessage(c, msg, 'error', status);

const htmlSuccess = (c: Context<AppHonoEnv>, msg: string, refresh = true) => {
    if (refresh) c.header('HX-Refresh', 'true');
    return renderStatusMessage(c, msg, 'success');
};

usersRouter.get('/', (c) => {
    const user = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin');
    if (user && user.site_role === 'visitor' && !isSuperAdmin && user.global_role !== 'superadmin') {
        return c.redirect('/admin');
    }
    return c.redirect('/admin/audit?tab=users', 302);
});

usersRouter.post('/api/create', async (c) => {
    const formData = await c.req.parseBody();
    const siteId = c.get('siteId') || '';
    const user = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin');
    const locale = getAdminLocale(c);

    if (!isSuperAdmin && user?.global_role !== 'superadmin' && user?.site_role !== 'admin') {
        return htmlError(c, t(locale, 'users.no_permission_create'), 403);
    }

    const username = (formData.username as string || '').trim();
    const email = (formData.email as string || '').trim();
    const password = (formData.password as string || '').trim();
    const rawRole = String(formData.role ?? '').trim();

    if (!username || !email || !password || (rawRole !== 'admin' && rawRole !== 'visitor')) {
        return htmlError(c, t(locale, 'users.validation_incomplete'), 400);
    }
    const role: SiteRole = rawRole;
    if (password.length < 6) {
        return htmlError(c, t(locale, 'users.password_too_short'), 400);
    }

    try {
        await runAdminPipeline(
            c,
            'USER_CREATE',
            { siteId, username, email, passwordPlain: password, role },
            siteId
        );
        return htmlSuccess(c, t(locale, 'users.create_success'));
    } catch (err: any) {
        const reason = err.message === 'PASSWORD_TOO_SHORT' ? t(locale, 'users.password_too_short') : err.message;
        return htmlError(c, t(locale, 'users.create_failed', { reason }), 400);
    }
});

usersRouter.post('/api/edit', async (c) => {
    const formData = await c.req.parseBody();
    const siteId = c.get('siteId') || '';
    const currentUser = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin');
    const locale = getAdminLocale(c);

    if (!isSuperAdmin && currentUser?.global_role !== 'superadmin' && currentUser?.site_role !== 'admin') {
        return htmlError(c, t(locale, 'users.no_permission_edit'), 403);
    }

    const userId = (formData.user_id as string || '').trim();
    const username = (formData.username as string || '').trim();
    const email = (formData.email as string || '').trim();
    const rawRole = String(formData.role ?? '').trim();
    const globalRole = isSuperAdmin || currentUser?.global_role === 'superadmin'
        ? (formData.global_role as string || 'user')
        : 'user';
    const newPassword = (formData.password as string || '').trim();

    if (currentUser && currentUser.id === userId) {
        return htmlError(c, t(locale, 'users.cannot_edit_self_here'), 400);
    }

    if (!userId || !username || !email || (rawRole !== 'admin' && rawRole !== 'visitor')) {
        return htmlError(c, t(locale, 'users.fill_required'), 400);
    }
    const role: SiteRole = rawRole;
    if (newPassword && newPassword.length < 6) {
        return htmlError(c, t(locale, 'users.password_too_short'), 400);
    }

    try {
        await runAdminPipeline(
            c,
            'USER_UPDATE',
            { userId, username, email, globalRole, siteId, role, newPassword },
            siteId
        );
        return htmlSuccess(c, t(locale, 'users.update_success'));
    } catch (err: any) {
        const reason = err.message === 'PASSWORD_TOO_SHORT' ? t(locale, 'users.password_too_short') : err.message;
        return htmlError(c, t(locale, 'users.update_failed', { reason }), 400);
    }
});

usersRouter.delete('/api/delete/:id', async (c) => {
    const id = c.req.param('id');
    const currentUser = c.get('user');
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);

    if (currentUser && currentUser.id === id) {
        return htmlError(c, t(locale, 'users.cannot_delete_self'), 400);
    }

    if (currentUser && currentUser.global_role !== 'superadmin' && currentUser.site_role !== 'admin') {
        return htmlError(c, t(locale, 'users.no_permission_delete'), 403);
    }

    try {
        await runAdminPipeline(c, 'USER_DELETE', { id }, siteId);
        return c.body(null, 200);
    } catch (err: any) {
        return htmlError(c, String(err?.message || t(locale, 'common.error')), resolveAdminErrorStatus(err) as any);
    }
});

usersRouter.get('/profile', (c) => c.redirect('/admin/profile'));
usersRouter.route('/profile', profileRouter);

usersRouter.post('/api/unbind-cfa', async (c) => {
    const currentUser = c.get('user');
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);

    if (!currentUser || (currentUser.global_role !== 'superadmin' && currentUser.site_role !== 'admin')) {
        return c.json({ success: false, error: t(locale, 'users.no_permission_edit') }, 403);
    }

    let userId = '';
    const ct = c.req.header('content-type') || '';
    if (ct.includes('application/json')) {
        const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
        userId = String(body.user_id || body.userId || '').trim();
    } else {
        const formData = (await c.req.parseBody().catch(() => ({}))) as Record<string, any>;
        userId = String(formData.user_id || formData.userId || '').trim();
    }
    if (!userId) {
        return c.json({ success: false, error: t(locale, 'users.fill_required') }, 400);
    }

    try {
        await runAdminPipeline(c, 'USER_UNBIND_CF_ACCESS', { userId, siteId }, siteId);
        return c.json({ success: true, message: t(locale, 'users.unbind_cfa_success') });
    } catch (err: any) {
        const msg = String(err?.message || 'Unbind failed');
        const status = msg.includes('FORBIDDEN') ? 403 : 400;
        return c.json({ success: false, error: t(locale, 'users.unbind_cfa_failed', { reason: msg }) }, status);
    }
});

usersRouter.post('/api/batch-delete', async (c) => {
    try {
        let userIds: string[];
        const contentType = c.req.header('content-type') || '';
        if (contentType.includes('application/json')) {
            const body = (await c.req.json().catch(() => ({}))) as Record<string, any>;
            userIds = parseEntityIds(body.user_ids || body.ids);
        } else {
            const formData = (await c.req.parseBody().catch(() => ({}))) as Record<string, any>;
            userIds = parseEntityIds(formData.user_ids || formData.ids);
        }
        const currentUser = c.get('user');
        const validIds = userIds.filter(id => id && (!currentUser || id !== currentUser.id));
        if (!validIds.length) return c.json({ success: false, error: 'No users selected' }, 400);
        if (validIds.length > 15) return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: 'Maximum 15 items per batch' }, 422);

        await runAdminPipeline(c, 'USER_BATCH_DELETE', { userIds: validIds });
        return c.json({ success: true, count: validIds.length });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Batch delete failed' }, err?.message?.includes('FORBIDDEN') ? 403 : 400);
    }
});

export { usersRouter };
