import type { Site } from '../types';
import { encodeAsciiHeaderValue, isLocalHost, normalizeHostKey, resolveEffectiveDomain } from '../core/url';
import { parseJson } from '../core/utils-core';
import { normalizeRoutePath } from '../../shared/route-path-utils';

export const INDEXNOW_KEY_RE = /^[a-zA-Z0-9-]{8,128}$/;
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/IndexNow';
const INDEXNOW_MAX_URLS_PER_BATCH = 10_000;
const INDEXNOW_TIMEOUT_MS = 4_000;

const IGNORED_SYSTEM_PATHS = new Set([
    '/robots.txt',
    '/sitemap.xml',
    '/feed.xml',
    '/rss.xml',
    '/feed.json',
    '/search-index.json',
    '/llm.txt',
    '/llms.txt',
    '/404'
]);

const PRIVATE_OR_PREVIEW_HOST_RE = /(?:^|\.)(?:local|localhost|internal|test|example|invalid|workers\.dev|pages\.dev)$/i;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function normalizeIndexNowKey(raw: unknown): string {
    const trimmed = String(raw ?? '').trim();
    return INDEXNOW_KEY_RE.test(trimmed) ? trimmed : '';
}

function resolveIndexNowPublicHost(site: Site, fallbackHost?: string): string {
    const settings = parseJson<Record<string, any>>(site?.settings, {});
    const preferredDomain = String(settings?.seo?.sitemap_domain || site?.primary_domain || '').trim();
    const effective = resolveEffectiveDomain(preferredDomain, fallbackHost || '');
    const norm = normalizeHostKey(effective);
    if (!norm || norm === '*' || isLocalHost(norm)) return '';
    const hostnameOnly = norm.includes(':') ? norm.split(':')[0] : norm;
    if (!hostnameOnly || !hostnameOnly.includes('.') || IPV4_HOST_RE.test(hostnameOnly)) return '';
    if (PRIVATE_OR_PREVIEW_HOST_RE.test(hostnameOnly)) return '';
    return norm;
}

/**
 * Notify IndexNow asynchronously in the post-response after() pipeline (always placed after
 * Zone Purge / cache invalidation so it never competes for Workers free-tier subrequests).
 * Silently skips internal/noindex/local/preview sites and never throws on transient errors.
 */
export async function notifyIndexNowUrls(
    site: Site | null | undefined,
    paths: Array<string | null | undefined>,
    opts?: { host?: string; entityRobots?: string | null; isRemoval?: boolean }
): Promise<boolean> {
    if (!site || !Array.isArray(paths) || paths.length === 0) return false;
    const settings = parseJson<Record<string, any>>(site.settings, {});
    const key = normalizeIndexNowKey(settings?.seo?.indexnow_key);
    if (!key) return false;

    const rawMode = String(settings?.site_mode || '').toLowerCase();
    if (rawMode === 'internal' || rawMode === 'maintenance' || Number(settings?.routing?.maintenance_mode) === 1) {
        return false;
    }

    const siteRobots = String(settings?.seo?.robots || '').toLowerCase();
    if (siteRobots.includes('noindex')) return false;

    if (!opts?.isRemoval && opts?.entityRobots && String(opts.entityRobots).toLowerCase().includes('noindex')) {
        return false;
    }

    const cleanHost = resolveIndexNowPublicHost(site, opts?.host);
    if (!cleanHost) return false;

    const urlSet = new Set<string>();
    for (const rawPath of paths) {
        const trimmed = String(rawPath || '').trim();
        if (!trimmed || trimmed.includes(':')) continue;
        const norm = normalizeRoutePath(trimmed);
        const lower = norm.toLowerCase();
        if (IGNORED_SYSTEM_PATHS.has(lower)) continue;
        if (lower.endsWith('/feed.xml') || lower.endsWith('/rss.xml') || lower.endsWith('/feed.json') || lower.endsWith('/404')) {
            continue;
        }
        urlSet.add(`https://${cleanHost}${encodeAsciiHeaderValue(norm)}`);
        if (urlSet.size >= INDEXNOW_MAX_URLS_PER_BATCH) break;
    }

    if (urlSet.size === 0) return false;
    const urlList = Array.from(urlSet);

    try {
        const init: RequestInit = {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=utf-8'
            },
            body: JSON.stringify({
                host: cleanHost,
                key,
                keyLocation: `https://${cleanHost}/${key}.txt`,
                urlList
            })
        };
        if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function') {
            init.signal = (AbortSignal as any).timeout(INDEXNOW_TIMEOUT_MS);
        }
        const res = await fetch(INDEXNOW_ENDPOINT, init);
        await (res.body as any)?.cancel?.().catch?.(() => {});
        return res.status >= 200 && res.status < 300;
    } catch {
        return false;
    }
}
