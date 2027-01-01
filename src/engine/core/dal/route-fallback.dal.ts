import { normalizeLocaleCode } from '../locale-utils';
import { escapeXml } from '../utils';
import { getEdgeCache } from '../platform';
import { normalizeRoutePath } from '../../../shared/route-path-utils';

export { normalizeRoutePath };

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
        ? { t: '404 - Not Found', s: 'The requested page could not be found or has been unpublished.', col: '#f59e0b' }
        : statusCode === 503
            ? { t: '503 - Service Unavailable', s: 'The site is currently undergoing scheduled maintenance. Please check back shortly.', col: '#6366f1' }
            : { t: '500 - Internal Server Error', s: 'The server encountered an error while processing your request. Please try again later.', col: '#f43f5e' };
    const safeTitle = escapeXml(customTitle?.trim() || c.t);
    const safeMessage = escapeXml(customMessage?.trim() || c.s);
    const safeSiteName = escapeXml(siteName);
    // Keep fallback error pages 100% self-contained so visitor error paths never depend on admin/shared /shared/app.css.
    return `<!DOCTYPE html><html lang="${escapeXml(locale)}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safeTitle} - ${safeSiteName}</title><style>:root{color-scheme:light dark;--bg:#f8fafc;--card:#fff;--fg:#0f172a;--muted:#64748b;--bd:#e2e8f0;--btn:#0f172a;--btn-fg:#fff;--btn-hv:#1e293b}@media(prefers-color-scheme:dark){:root{--bg:#020617;--card:#0f172a;--fg:#f1f5f9;--muted:#94a3b8;--bd:#1e293b;--btn:#059669;--btn-fg:#fff;--btn-hv:#10b981}}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;text-align:center;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}.card{max-width:28rem;width:100%;background:var(--card);padding:2rem;border-radius:1rem;border:1px solid var(--bd);box-shadow:0 1px 2px rgba(0,0,0,.05)}h1{margin:0 0 .75rem;font-size:3rem;line-height:1;font-weight:900;letter-spacing:-.03em;color:${c.col}}h2{margin:0 0 .75rem;font-size:1.125rem;font-weight:700}p{margin:0 0 1.25rem;font-size:.8125rem;line-height:1.6;color:var(--muted);white-space:pre-line}a{display:inline-block;padding:.625rem 1.25rem;border-radius:.75rem;background:var(--btn);color:var(--btn-fg);font-size:.75rem;font-weight:700;text-decoration:none;transition:background-color .15s}a:hover{background:var(--btn-hv)}</style></head><body><main class="card"><h1>${statusCode}</h1><h2>${safeTitle}</h2><p>${safeMessage}</p><a href="/">&larr; Return Home</a></main></body></html>`;
}
