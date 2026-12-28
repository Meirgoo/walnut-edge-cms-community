import type { Context } from 'hono';
import type { AppHonoEnv } from '../engine/types';
import { getRequestDb } from '../engine/core/dal/d1-session';
import {
    findSiteById,
    resolveSiteWithMemoryCache,
    resolveSiteBrandInfo,
    loadInstanceCommercialMeta
} from '../engine/core/dal/site-fast.dal';
import { isSystemInstalled } from '../engine/core/dal/runtime-cache.dal';
import { getAdminLocale, loadAdminLocales, t } from '../engine/core/i18n';
import { DEFAULT_DEV_HOST, isSecureContext } from '../engine/core/url';
import { getCookieValue, isPreviewRequest } from '../engine/core/utils-core';
import { isCFAccessBuildEnabled } from '../engine/core/auth/cf-access-flag';
import { LoginPage } from './pages/Login';

const installedDbCache = new WeakSet<object>();

function applyLoginSecurityHeaders(c: Context<AppHonoEnv>): void {
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    c.header('Pragma', 'no-cache');
}

function handleExternalHtmxShellRedirect(c: Context<AppHonoEnv>): Response | null {
    if (!c.req.header('HX-Request')) return null;
    const hxCur = c.req.header('HX-Current-URL');
    let isExternalHxUrl = false;
    if (hxCur) {
        try {
            isExternalHxUrl = !new URL(hxCur, 'http://l').pathname.startsWith('/admin');
        } catch {
            isExternalHxUrl = true;
        }
    }
    if (c.req.header('HX-Boosted') === 'true' || isExternalHxUrl) {
        c.header('HX-Redirect', c.req.url);
        return c.body(null, 200);
    }
    return null;
}

async function checkInstalledFast(db: any): Promise<boolean> {
    if (!db) return false;
    if (installedDbCache.has(db)) return true;
    const ok = await isSystemInstalled(db);
    if (ok) installedDbCache.add(db);
    return ok;
}

async function resolveLoginSite(db: any, host: string, activeSiteCookie: string | null) {
    if (!db) return null;
    if (activeSiteCookie) {
        try {
            const byId = await findSiteById(db, activeSiteCookie);
            if (byId && byId.status === 'active') return byId;
        } catch {}
    }
    try {
        const byHost = await resolveSiteWithMemoryCache(db, host);
        if (byHost && byHost.status === 'active') return byHost;
    } catch {}
    return null;
}

export async function handlePublicAdminLoginPage(c: Context<AppHonoEnv>): Promise<Response> {
    if (isPreviewRequest(c)) {
        return c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
    }
    applyLoginSecurityHeaders(c);
    const hxRedir = handleExternalHtmxShellRedirect(c);
    if (hxRedir) return hxRedir;

    const db = getRequestDb(c) ?? c.env?.DB;
    const rawDb = c.env?.DB;
    const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    const locale = getAdminLocale(c);
    const cookieHeader = c.req.header('cookie') || '';
    const activeSiteCookie = getCookieValue(cookieHeader, 'edge_active_site');

    const cfaEnabled = isCFAccessBuildEnabled();
    const hasCfaSignal = cfaEnabled && Boolean(
        c.req.header('cf-access-jwt-assertion')
        || c.req.header('Cf-Access-Jwt-Assertion')
        || c.req.header('x-edge-dev-auth')
        || c.req.query('__edge_dev_auth')
        || (c.env as any)?.ALLOW_INSECURE_DEV_CF_ACCESS
    );

    const [installed, existingSite, , cfIdentity] = await Promise.all([
        checkInstalledFast(rawDb || db),
        c.get('site' as any) ? Promise.resolve(c.get('site' as any)) : resolveLoginSite(db, host, activeSiteCookie),
        loadAdminLocales(c.env, locale),
        hasCfaSignal
            ? import('../engine/core/auth/cf-access').then((m) => m.extractCFAccessIdentity(c)).catch(() => null)
            : Promise.resolve(null)
    ]);

    if (!installed) {
        return c.redirect('/admin/setup');
    }

    const cfEmail = cfaEnabled ? (cfIdentity?.email || c.get('cfAccessEmail')) : undefined;
    const cfConfigured = cfaEnabled && Boolean(cfEmail || c.env?.CF_ACCESS_TEAM_NAME);
    const cfaErrorCode = (c.req.query('cfa_error') || '').trim();
    const errorMsg = cfaErrorCode === 'missing_header'
        ? t(locale, 'login.cfa_missing_header_hint')
        : (cfaErrorCode === 'user_not_found' ? t(locale, 'login.cfa_user_not_found_hint') : '');

    let oemSealObj: Record<string, any> | null = (existingSite as any)?.__oem_seal ?? null;
    if (!existingSite && db) {
        const instMeta = await loadInstanceCommercialMeta(db).catch(() => null);
        oemSealObj = instMeta?.oemSeal ?? null;
    }
    const brandInfo = resolveSiteBrandInfo(existingSite, oemSealObj);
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
}

export async function handlePublicAdminCfAccess(c: Context<AppHonoEnv>): Promise<Response> {
    if (isPreviewRequest(c)) {
        return c.text('Forbidden: Admin workspace cannot be accessed within preview sandbox.', 403);
    }
    applyLoginSecurityHeaders(c);
    const hxRedir = handleExternalHtmxShellRedirect(c);
    if (hxRedir) return hxRedir;

    const readDb = getRequestDb(c) ?? c.env?.DB;
    const installed = await checkInstalledFast(c.env?.DB || readDb);
    if (!installed) {
        return c.redirect('/admin/setup');
    }
    if (!isCFAccessBuildEnabled()) {
        return c.redirect('/admin/login');
    }

    const [{ deleteCookie }, { extractCFAccessIdentity }, { findAndBindCFAccessUser }, { setSessionCookie }] = await Promise.all([
        import('hono/cookie'),
        import('../engine/core/auth/cf-access'),
        import('../engine/core/dal/auth.dal'),
        import('../engine/core/auth/session')
    ]);
    deleteCookie(c, 'edge_no_auto_cfa', { path: '/', httpOnly: true, sameSite: 'Lax', secure: isSecureContext(c) });
    const cfIdentity = await extractCFAccessIdentity(c);
    if (!cfIdentity?.email || !cfIdentity?.sub || !readDb) {
        return c.redirect('/admin/login?cfa_error=missing_header');
    }
    const db = getRequestDb(c, 'first-primary') ?? readDb;
    const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    const site = c.get('site' as any) || await resolveLoginSite(db, host, getCookieValue(c.req.header('cookie') || '', 'edge_active_site'));
    const userRecord = await findAndBindCFAccessUser(db, { sub: cfIdentity.sub, email: cfIdentity.email }, site?.id);
    if (!userRecord) {
        return c.redirect('/admin/login?cfa_error=user_not_found');
    }
    await setSessionCookie(c, userRecord.id, 7, undefined, 'cf_access');
    return c.redirect('/admin');
}
