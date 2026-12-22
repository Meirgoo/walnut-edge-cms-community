import { t, normalizeLocaleCode } from '../i18n';
import { escapeXml } from '../utils';
import { getEdgeCache } from '../platform';
import { ENGINE_CORE_VERSION } from '../../version';
import { normalizeRoutePath, inspectSpecialRouteRule } from '../../../shared/content-rules';
import { withStaticAssetVersion } from '../../../shared/asset-versions';

export { normalizeRoutePath };

export interface SpecialRouteCheckResult {
    normPath: string;
    level: 'none' | 'warning' | 'forbidden';
    code?: 'HOME_INDEX' | 'CUSTOM_404' | 'CUSTOM_500' | 'CUSTOM_503' | 'RESERVED_SYSTEM';
    message?: string;
}

export function inspectSpecialRoute(
    rawSlugOrPath?: string | null,
    parentSlugOrPath?: string | null,
    locale: string = 'zh-CN',
    extraLocaleCodes?: readonly string[]
): SpecialRouteCheckResult {
    const res = inspectSpecialRouteRule(rawSlugOrPath, parentSlugOrPath, extraLocaleCodes);
    return {
        normPath: res.normPath,
        level: res.level,
        ...(res.code ? { code: res.code } : {}),
        ...(res.i18nKey ? { message: t(locale, res.i18nKey, res.i18nParams) } : {})
    };
}

export function buildSpecialRouteCacheRequest(siteId: string, routeKey: '404' | '500' | '503', locale?: string): Request {
    const locKey = encodeURIComponent(normalizeLocaleCode(locale || '').toLowerCase() || 'default');
    return new Request(`https://walnut-special-cache.internal/${siteId}/${routeKey}/${locKey}`, { method: 'GET' });
}

export async function putSpecialRouteToEdgeCache(
    siteId: string,
    routeKey: '404' | '500' | '503',
    html: string,
    statusCode: number,
    executionCtx?: any,
    env?: Record<string, any>,
    locale?: string
): Promise<void> {
    const edgeCache = getEdgeCache(env);
    if (!edgeCache || !html) return;

    const cacheReq = buildSpecialRouteCacheRequest(siteId, routeKey, locale);
    const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        // Single-POP caches.default lacks cross-POP invalidation without Zone Purge; keep unversioned error fallback TTL short.
        'Cache-Control': 'public, max-age=300, s-maxage=300',
        'X-Edge-Special-Cache': 'HIT',
        'X-Edge-Status': String(statusCode)
    });
    const putPromise = edgeCache.put(cacheReq, new Response(html, { status: statusCode, headers })).catch(() => {});
    if (executionCtx && typeof executionCtx.waitUntil === 'function') {
        executionCtx.waitUntil(putPromise);
    } else {
        await putPromise;
    }
}

export async function matchSpecialRouteFromEdgeCache(
    siteId: string,
    routeKey: '404' | '500' | '503',
    env?: Record<string, any>,
    locale?: string
): Promise<{ html: string; status: number } | null> {
    const edgeCache = getEdgeCache(env);
    if (!edgeCache || !siteId) return null;
    try {
        const hit = await edgeCache.match(buildSpecialRouteCacheRequest(siteId, routeKey, locale));
        if (hit) {
            const html = await hit.text();
            if (html && html.length > 20) {
                return { html, status: hit.status || Number(routeKey) };
            }
        }
    } catch {}
    return null;
}

export function renderFallbackErrorHtml(
    statusCode: 404 | 500 | 503,
    siteName = 'Content Management System',
    locale = 'zh-CN',
    customTitle?: string,
    customMessage?: string
): string {
    const c = statusCode === 404
        ? { t: '404 - Not Found', s: 'The requested page could not be found or has been unpublished.', col: 'text-amber-500' }
        : statusCode === 503
            ? { t: '503 - Service Unavailable', s: 'The site is currently undergoing scheduled maintenance. Please check back shortly.', col: 'text-indigo-500' }
            : { t: '500 - Internal Server Error', s: 'The server encountered an error while processing your request. Please try again later.', col: 'text-rose-500' };
    const safeTitle = escapeXml(customTitle?.trim() || c.t);
    const safeMessage = escapeXml(customMessage?.trim() || c.s);
    const safeSiteName = escapeXml(siteName);
    const appCssUrl = escapeXml(withStaticAssetVersion('/shared/app.css', encodeURIComponent(ENGINE_CORE_VERSION)));
    return `<!DOCTYPE html><html lang="${escapeXml(locale)}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safeTitle} - ${safeSiteName}</title><link rel="stylesheet" href="${appCssUrl}" /></head><body class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen flex items-center justify-center p-6 text-center font-sans antialiased"><div class="max-w-md w-full space-y-4 bg-white dark:bg-slate-900 p-8 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm"><h1 class="text-5xl font-black ${c.col} tracking-tight">${statusCode}</h1><h2 class="text-lg font-bold text-slate-900 dark:text-white">${safeTitle}</h2><p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed whitespace-pre-line">${safeMessage}</p><div class="pt-3"><a href="/" class="inline-block bg-slate-900 hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white px-5 py-2.5 rounded-xl text-xs font-bold shadow-sm transition">&larr; Return Home</a></div></div></body></html>`;
}
