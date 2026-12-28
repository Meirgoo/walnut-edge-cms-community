import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppHonoEnv } from '../../engine/types';
import { getUserPasswordHash, findUserMetadataById } from '../../engine/core/dal/auth.dal';
import { findRecentUserAuditLogs } from '../../engine/core/dal/audit.dal';
import { getAdminLocale, getAdminI18nSlice, t } from '../../engine/core/i18n';
import { hashPassword, verifyPassword } from '../../engine/core/auth/crypto';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { setSessionCookie } from '../../engine/core/auth/session';
import { isCFAccessBuildEnabled } from '../../engine/core/auth/cf-access-flag';
import { isSecureContext } from '../../engine/core/url';
import { UserProfilePage } from '../pages/UserProfile';
import { getAdminRouteContext, runAdminPipeline, renderStatusMessage } from './common';
import { verifyRootAccess } from './root';

export const profileRouter = new Hono<AppHonoEnv>();

profileRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const cfAccessEmail = c.get('cfAccessEmail');
    const cfAccessSub = c.get('cfAccessSub');

    if (!ctx.user) {
        return c.redirect('/admin/login');
    }

    const isCommercial = ctx.canUseFeature ? ctx.canUseFeature('cms:*') : false;
    const [userMeta, recentLogs] = await Promise.all([
        findUserMetadataById(ctx.db, ctx.user.id),
        isCommercial
            ? findRecentUserAuditLogs(ctx.db, ctx.activeSiteId, ctx.user.id, 5).catch(() => [])
            : Promise.resolve([])
    ]);

    return c.html(
        <UserProfilePage
            {...ctx}
            cfAccessEmail={cfAccessEmail}
            cfAccessSub={cfAccessSub}
            userMeta={userMeta}
            recentLogs={recentLogs}
        />
    );
});

profileRouter.post('/api/change-password', async (c) => {
    const formData = await c.req.parseBody();
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const currentUser = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin') || currentUser?.global_role === 'superadmin';
    const cfAccessEmail = c.get('cfAccessEmail');
    const locale = getAdminLocale(c);

    if (!currentUser) {
        return renderStatusMessage(c, t(locale, 'profile.unauthenticated'), 'error', 401);
    }

    const authMode = (formData.auth_mode as string || 'password');
    const oldPassword = (formData.old_password as string || '').trim();
    const newPassword = (formData.new_password as string || '').trim();
    const confirmPassword = (formData.confirm_password as string || '').trim();

    if (!newPassword || newPassword.length < 6) {
        return renderStatusMessage(c, t(locale, 'profile.password_min_length'), 'error', 400);
    }

    if (newPassword !== confirmPassword) {
        return renderStatusMessage(c, t(locale, 'profile.passwords_mismatch'), 'error', 400);
    }

    if (authMode === 'cf_access') {
        const rootCheck = await verifyRootAccess(c);
        const isCfVerified = rootCheck.allowed && currentUser.auth_provider === 'cf_access';
        if (!isCfVerified) {
            return renderStatusMessage(c, t(locale, 'profile.cf_access_only_superadmin'), 'error', 403);
        }
    } else {
        if (!oldPassword) {
            return renderStatusMessage(c, t(locale, 'profile.input_old_password'), 'error', 400);
        }

        const hash = await getUserPasswordHash(db, currentUser.id);
        if (!hash) {
            return renderStatusMessage(c, t(locale, 'profile.user_identity_invalid'), 'error', 400);
        }

        const isValid = await verifyPassword(oldPassword, hash);
        if (!isValid) {
            return renderStatusMessage(c, t(locale, 'profile.old_password_incorrect'), 'error', 400);
        }
    }

    try {
        const newPasswordHash = await hashPassword(newPassword);
        await runAdminPipeline<{ userId: string; newPasswordHash: string }, { success: boolean }>(
            c, 'USER_PASSWORD_CHANGE', { userId: currentUser.id, newPasswordHash }
        );
        await setSessionCookie(c, currentUser.id, 7, undefined, currentUser.auth_provider === 'cf_access' ? 'cf_access' : 'session');
        if (c.req.header('HX-Request')) {
            c.header('HX-Trigger', JSON.stringify({ 'walnut:session-sync': { type: 'session-updated', reason: 'password-changed' } }));
        }

        const i18n = getAdminI18nSlice(locale, 'profile');
        return renderStatusMessage(c, i18n.profile.password_update_success, 'success');
    } catch (err: any) {
        return renderStatusMessage(c, t(locale, 'profile.password_update_failed', { reason: err.message }), 'error', 400);
    }
});

profileRouter.post('/api/preferences', async (c) => {
    const formData = await c.req.parseBody();
    const currentUser = c.get('user');
    const locale = getAdminLocale(c);

    if (!currentUser) {
        return renderStatusMessage(c, t(locale, 'profile.unauthenticated'), 'error', 401);
    }

    const timezone = String(formData.timezone || 'auto').trim() || 'auto';
    const editorSplitMode = String(formData.editor_split_mode || 'split').trim();
    const listPageSize = Math.max(10, Math.min(200, Number(formData.list_page_size || 20) || 20));
    const quickActionShortcut = String(formData.quick_action_shortcut || '').trim() || 'alt+k,cmd+k';

    try {
        await runAdminPipeline(c, 'USER_PREFERENCES_SAVE', {
            userId: currentUser.id,
            timezone,
            editor_split_mode: editorSplitMode,
            list_page_size: listPageSize,
            quick_action_shortcut: quickActionShortcut
        });
        return renderStatusMessage(c, t(locale, 'profile.preferences_saved'), 'success');
    } catch (err: any) {
        return renderStatusMessage(c, t(locale, 'profile.preferences_save_failed', { reason: err.message }), 'error', 400);
    }
});

profileRouter.post('/api/unbind-cfa', async (c) => {
    const currentUser = c.get('user');
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);

    if (!currentUser) {
        return c.json({ success: false, error: t(locale, 'profile.unauthenticated') }, 401);
    }

    try {
        await runAdminPipeline(c, 'USER_UNBIND_CF_ACCESS', { userId: currentUser.id, siteId }, siteId);
        // Prevent immediate auto-rebind by CFA email on HX-Refresh while issuing a fresh password session cookie.
        if (isCFAccessBuildEnabled()) {
            setCookie(c, 'edge_no_auto_cfa', '1', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
        }
        await setSessionCookie(c, currentUser.id, 7, undefined, 'session');
        if (c.req.header('HX-Request')) {
            c.header('HX-Refresh', 'true');
            return c.body(null, 200);
        }
        return c.json({ success: true, message: t(locale, 'users.unbind_cfa_success') });
    } catch (err: any) {
        const msg = String(err?.message || 'Unbind failed');
        const status = msg.includes('FORBIDDEN') ? 403 : 400;
        if (c.req.header('HX-Request')) {
            return renderStatusMessage(c, t(locale, 'users.unbind_cfa_failed', { reason: msg }), 'error', status);
        }
        return c.json({ success: false, error: t(locale, 'users.unbind_cfa_failed', { reason: msg }) }, status);
    }
});
