import { checkQueryRateLimitWithRetry } from './core/dal/runtime-cache.dal';
import { resolveSiteWithMemoryCache } from './core/dal/site-fast.dal';
import { getRequestDb } from './core/dal/d1-session';
import { ENGINE_CORE_VERSION } from './version';
import { DEFAULT_DEV_HOST, sanitizeHostHeader, isSecureContext } from './core/url';
import { extractClientIp } from './core/utils-core';

const GRAIN_CODE_PATTERN = /^wn_code_[a-zA-Z0-9_-]{8,128}$/;

function enforceConnectHandoffRateLimit(c: any): Response | null {
    const clientIp = extractClientIp(c);
    const rl = checkQueryRateLimitWithRetry(`connect_handoff:${clientIp}`, 30);
    if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSeconds));
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        c.header('X-Robots-Tag', 'noindex, nofollow');
        return c.text('Too Many Requests: Pairing handoff rate limit exceeded', 429);
    }
    return null;
}

export function handleConnectGrainSlash(c: any): Response {
    const limited = enforceConnectHandoffRateLimit(c);
    if (limited) return limited;
    const reqUrl = new URL(c.req.url);
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.redirect(`/connect/grain${reqUrl.search}`, 302);
}

export async function handleConnectGrain(c: any): Promise<Response> {
    const limited = enforceConnectHandoffRateLimit(c);
    if (limited) return limited;

    const reqUrl = new URL(c.req.url);
    const host = (c.get('host') as string | undefined) || sanitizeHostHeader(c.req.header('host')) || reqUrl.host || DEFAULT_DEV_HOST;
    const scheme = isSecureContext(c) ? 'https:' : reqUrl.protocol;
    const currentOrigin = `${scheme}//${host}`;

    const rawCode = (c.req.query('code') || '').trim();
    const validCode = GRAIN_CODE_PATTERN.test(rawCode) ? rawCode : '';
    const isValid = Boolean(validCode);

    // Reject explicit JSON bot probes with missing/invalid code before loading i18n/template assets.
    const acceptHdr = (c.req.header('accept') || '').toLowerCase();
    if (!isValid && acceptHdr.includes('application/json') && !acceptHdr.includes('text/html')) {
        c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
        c.header('X-Robots-Tag', 'noindex, nofollow');
        c.header('Referrer-Policy', 'no-referrer');
        c.header('X-Content-Type-Options', 'nosniff');
        return c.json({ success: false, error: 'Invalid or missing pairing code' }, 400);
    }

    // Skip D1 entirely on invalid/missing code scans so arbitrary probing cannot touch SQLite.
    const db = isValid ? getRequestDb(c) : null;
    const site = (isValid && db) ? await resolveSiteWithMemoryCache(db, host).catch(() => null) : null;
    const acceptLang = c.req.header('accept-language') || '';
    const langQuery = (c.req.query('lang') || '').trim();
    const resolvedLocale = langQuery === 'en-US' || langQuery === 'zh-CN'
        ? langQuery
        : (/^en\b/i.test(acceptLang) ? 'en-US' : (/^zh\b/i.test(acceptLang) ? 'zh-CN' : (site?.default_locale || 'zh-CN')));
    const { loadAdminLocales, t } = await import('./core/i18n');
    await loadAdminLocales(c.env, resolvedLocale);

    const rawVersion = Number.parseInt((c.req.query('v') || '1').trim(), 10);
    const protocolVersion = Number.isFinite(rawVersion) && rawVersion > 0 ? rawVersion : 1;

    // Bind origin strictly to the verified request origin to prevent open-redirect phishing via spoofed ?origin=.
    const rawOriginQuery = (c.req.query('origin') || '').trim();
    let effectiveOrigin = currentOrigin;
    if (rawOriginQuery) {
        try {
            const parsedOrigin = new URL(rawOriginQuery);
            if (parsedOrigin.origin === currentOrigin) {
                effectiveOrigin = parsedOrigin.origin;
            }
        } catch {}
    }

    const cbParams = new URLSearchParams();
    if (validCode) cbParams.set('code', validCode);
    cbParams.set('v', String(protocolVersion));
    cbParams.set('origin', effectiveOrigin);
    const qs = cbParams.toString();
    const grainUrl = validCode ? `grain://connect/callback?${qs}` : '';
    const intentUrl = validCode
        ? `intent://connect/callback?${qs}#Intent;scheme=grain;package=net.meirgoo.reader;end`
        : '';

    const [{ fetchAsset }, { renderTemplate }] = await Promise.all([
        import('./core/assets'),
        import('./render/template')
    ]);
    const tpl = await fetchAsset('/shared/connect-grain.html', c.env);
    const siteName = site?.name || 'Walnut Edge CMS';
    const html = renderTemplate(tpl, {
        lang: resolvedLocale === 'en-US' ? 'en' : 'zh-CN',
        engine_version: ENGINE_CORE_VERSION,
        title: t(resolvedLocale, isValid ? 'connect.handoff_title' : 'connect.handoff_invalid_title'),
        site_name: siteName,
        heading: t(resolvedLocale, isValid ? 'connect.handoff_title' : 'connect.handoff_invalid_title'),
        description: t(resolvedLocale, isValid ? 'connect.handoff_desc' : 'connect.handoff_invalid_desc'),
        is_valid: isValid ? '1' : '0',
        grain_url: grainUrl,
        intent_url: intentUrl,
        valid_section_class: isValid ? '' : 'hidden',
        invalid_section_class: isValid ? 'hidden' : '',
        open_btn_label: t(resolvedLocale, 'connect.handoff_open_btn'),
        scheme_fallback_label: t(resolvedLocale, 'connect.handoff_scheme_fallback'),
        origin_label: t(resolvedLocale, 'connect.epub_origin_label'),
        code_label: t(resolvedLocale, 'connect.epub_code_label'),
        copy_btn_label: t(resolvedLocale, 'connect.handoff_copy_btn'),
        copy_done_label: t(resolvedLocale, 'connect.handoff_copied'),
        display_origin: effectiveOrigin,
        display_code: validCode,
        invalid_desc: t(resolvedLocale, 'connect.handoff_invalid_desc')
    });

    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    return c.html(html, isValid ? 200 : 400);
}
