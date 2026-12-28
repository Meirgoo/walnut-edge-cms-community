import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import type { AppHonoEnv } from '../../engine/types';
import type { LoginContextResult } from '../../engine/services/users-auth.plugin';
import { setSessionCookie, clearSessionCookie } from '../../engine/core/auth/session';
import { getAdminLocale, getAdminI18nSlice, t } from '../../engine/core/i18n';
import { resolveSiteBrandInfo, getSystemMetaValue, resolveOemSealKey } from '../../engine/core/dal/sites.dal';
import { extractCFAccessIdentity } from '../../engine/core/auth/cf-access';
import { isCFAccessBuildEnabled } from '../../engine/core/auth/cf-access-flag';
import { findSessionUserWithRole, findAndBindCFAccessUser, findSiteMemberRole, findUserAdminSites } from '../../engine/core/dal/auth.dal';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { checkQueryRateLimit } from '../../engine/core/dal/runtime-cache.dal';
import { extractClientIp } from '../../engine/core/utils';
import { isSecureContext } from '../../engine/core/url';
import { LoginPage } from '../pages/Login';
import { renderStatusMessage } from './common-ui';
import { runAdminPipeline } from './pipeline';

const authRouter = new Hono<AppHonoEnv>();

authRouter.get('/login', async (c) => {
    const cfaEnabled = isCFAccessBuildEnabled();
    const cfEmail = cfaEnabled ? c.get('cfAccessEmail') : undefined;
    const cfConfigured = cfaEnabled && Boolean(cfEmail || c.env?.CF_ACCESS_TEAM_NAME);
    const locale = getAdminLocale(c);
    const cfaErrorCode = (c.req.query('cfa_error') || '').trim();
    const errorMsg = cfaErrorCode === 'missing_header'
        ? t(locale, 'login.cfa_missing_header_hint')
        : (cfaErrorCode === 'user_not_found' ? t(locale, 'login.cfa_user_not_found_hint') : '');
    const reqDb = getRequestDb(c, 'first-primary') ?? c.env?.DB;
    const site = c.get('site');
    let oemSealRaw: string | null = null;
    try {
        if (reqDb) oemSealRaw = await getSystemMetaValue(reqDb, await resolveOemSealKey(reqDb, site?.id));
    } catch {}
    const brandInfo = resolveSiteBrandInfo(site, oemSealRaw);
    return c.html(await LoginPage({
        error: errorMsg,
        cfEmail,
        cfEnabled: cfConfigured,
        locale,
        systemTitle: brandInfo.systemTitle,
        providerName: brandInfo.providerName,
        logoUrl: brandInfo.logoUrl,
        faviconUrl: brandInfo.faviconUrl,
        isCustomWhitelabel: brandInfo.isCustomWhitelabel
    }));
});

authRouter.get('/auth/cf-access', async (c) => {
    if (!isCFAccessBuildEnabled()) {
        return c.redirect('/admin/login');
    }
    deleteCookie(c, 'edge_no_auto_cfa', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
    const reqDb = getRequestDb(c, 'first-primary') ?? c.env?.DB;
    const cfIdentity = await extractCFAccessIdentity(c);
    if (!cfIdentity?.email || !cfIdentity?.sub || !reqDb) {
        return c.redirect('/admin/login?cfa_error=missing_header');
    }
    const userRecord = await findAndBindCFAccessUser(reqDb, { sub: cfIdentity.sub, email: cfIdentity.email }, c.get('siteId'));
    if (!userRecord) {
        return c.redirect('/admin/login?cfa_error=user_not_found');
    }
    await setSessionCookie(c, userRecord.id, 7, undefined, 'cf_access');
    return c.redirect('/admin');
});

authRouter.get('/logout', async (c) => {
    const fetchSite = (c.req.header('sec-fetch-site') || '').toLowerCase();
    if (fetchSite === 'cross-site') {
        return c.text('Forbidden: Cross-site logout rejected', 403);
    }
    const user = c.get('user');
    if (user) {
        try {
            await runAdminPipeline<{ userId: string }, { success: boolean }>(c, 'AUTH_LOGOUT', { userId: user.id });
        } catch {}
    }
    clearSessionCookie(c);
    deleteCookie(c, 'edge_active_site', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
    if (isCFAccessBuildEnabled()) {
        setCookie(c, 'edge_no_auto_cfa', '1', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
    }
    // Clear origin cache only on explicit logout so normal admin navigation preserves immutable static/theme caches.
    c.header('Clear-Site-Data', '"cache"');
    return c.redirect('/admin/login');
});

authRouter.post('/api/login', async (c) => {
    const locale = getAdminLocale(c);
    const i18n = getAdminI18nSlice(locale, 'login');
    if (!checkQueryRateLimit(`admin_login:${extractClientIp(c)}`, 12)) {
        c.header('Retry-After', '60');
        return renderStatusMessage(c, i18n.login.rate_limited, 'error', 429);
    }
    const body = await c.req.parseBody();
    const usernameOrEmail = (body.username as string || '').trim();
    const password = (body.password as string || '').trim();

    let result: LoginContextResult;
    try {
        result = await runAdminPipeline<
            { usernameOrEmail: string; passwordPlain: string },
            LoginContextResult
        >(c, 'AUTH_LOGIN', { usernameOrEmail, passwordPlain: password });
    } catch {
        return renderStatusMessage(c, i18n.login.auth_failed, 'error', 401);
    }

    if (result.success && result.user) {
        deleteCookie(c, 'edge_no_auto_cfa', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
        await setSessionCookie(c, result.user.id);
        const loginSiteId = c.get('siteId') || '';
        const reqDb = getRequestDb(c, 'first-primary') ?? c.env?.DB;
        if (result.user.global_role !== 'superadmin' && reqDb) {
            const role = loginSiteId ? await findSiteMemberRole(reqDb, loginSiteId, result.user.id) : null;
            if (role !== 'admin') {
                const adminSites = await findUserAdminSites(reqDb, result.user.id);
                if (adminSites.length > 0) {
                    setCookie(c, 'edge_active_site', adminSites[0].id, { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
                }
            }
        }
        c.header('HX-Trigger', JSON.stringify({ 'walnut:session-sync': { type: 'login' } }));
        c.header('HX-Redirect', '/admin');
        if (!c.req.header('HX-Request')) {
            return c.redirect('/admin');
        }
        return c.body(null, 200);
    } else {
        return renderStatusMessage(c, i18n.login.auth_failed, 'error', 401);
    }
});

authRouter.get('/api/session', async (c) => {
    const user = c.get('user');
    if (!user) {
        return c.json({ success: false, authenticated: false }, 401);
    }
    return c.json({
        success: true,
        authenticated: true,
        userId: user.id,
        siteId: c.get('siteId') || ''
    });
});

export { authRouter };

