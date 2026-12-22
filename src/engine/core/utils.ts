import { DEFAULT_DEV_HOST, isLocalHost, normalizeHostKey } from './url';

export function isStrictLocalDevEnv(env?: Record<string, any> | null, host?: string | null): boolean {
    const mode = env?.ENVIRONMENT;
    if (mode !== 'development' && mode !== 'test') return false;
    return isLocalHost(host);
}

export function parseJson<T>(raw: unknown, fallback: T): T {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw !== 'string') return raw as T;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

export function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
    if (!cookieHeader || !name) return null;
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escapedName}=([^;\\s]+)`));
    return match && match[1] ? match[1] : null;
}

function isValidIpString(raw: string | undefined | null): string | null {
    const val = String(raw || '').trim();
    if (!val || val.length > 45 || /[\s"'<>;\\]/.test(val)) return null;
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(val)) {
        const octets = val.split('.').map(Number);
        return octets.every((o) => o >= 0 && o <= 255) ? val : null;
    }
    if (val.includes(':') && /^[0-9a-fA-F:]+$/.test(val)) {
        return val;
    }
    return null;
}

export function extractClientIp(
    c: { req: { header: (k: string) => string | undefined }; env?: Record<string, any> },
    envOverride?: Record<string, any>
): string {
    const cfIp = isValidIpString(c.req.header('cf-connecting-ip'));
    if (cfIp) return cfIp;
    const targetEnv = envOverride ?? c.env ?? (globalThis as any).__CF_ENV__;
    const trustFlag = targetEnv?.TRUST_PROXY;
    const trustProxy = trustFlag === true || trustFlag === 'true' || trustFlag === '1';
    if (trustProxy) {
        const customHeader = typeof targetEnv?.CLIENT_IP_HEADER === 'string' ? targetEnv.CLIENT_IP_HEADER.trim().toLowerCase() : '';
        if (customHeader) {
            const customVal = isValidIpString(c.req.header(customHeader)?.split(',')[0]);
            if (customVal) return customVal;
        }
        const xRealIp = isValidIpString(c.req.header('x-real-ip'));
        if (xRealIp) return xRealIp;
        const xffParts = (c.req.header('x-forwarded-for') || '').split(',').map(s => isValidIpString(s)).filter(Boolean) as string[];
        // Multi-proxy chains append on the right, so rightmost valid IP resists client spoofing.
        if (xffParts.length > 0) return xffParts[xffParts.length - 1];
    }
    const isProd = String(targetEnv?.ENVIRONMENT || '').toLowerCase() === 'production';
    const host = (c.req.header('host') || '').toLowerCase();
    // Only allow localhost synthetic loopback outside production; spoofed Host headers in prod must fail to unverified.
    if (!isProd && !c.req.header('x-forwarded-for') && isLocalHost(host)) {
        return '127.0.0.1';
    }
    return 'unverified';
}

export function isSiteAdminUser(user: any): boolean {
    return Boolean(user && (user.global_role === 'superadmin' || user.site_role === 'admin'));
}

export function escapeHtml(str: string): string {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function escapeHtmlAttr(str: string): string {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\b(on[a-z]+)\s*=/gi, '$1&#61;');
}

// Escape JS string metacharacters before HTML-attribute encoding so decoded quotes never break inline handlers.
export function escapeJsAttr(str: string): string {
    if (!str) return '';
    const jsSafe = String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e');
    return escapeHtmlAttr(jsSafe);
}

export function isForbiddenProtoKey(key: string): boolean {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

export function replaceBrandInValue<T>(val: T, brandReplacement: string): T {
    if (!brandReplacement) return val;
    if (typeof val === 'string') {
        return val.replace(/Walnut Edge CMS|Walnut CMS|Walnut/g, () => brandReplacement) as unknown as T;
    }
    if (Array.isArray(val)) {
        return val.map((item) => replaceBrandInValue(item, brandReplacement)) as unknown as T;
    }
    if (val && typeof val === 'object') {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(val)) {
            if (!isForbiddenProtoKey(k)) {
                out[k] = replaceBrandInValue(v, brandReplacement);
            }
        }
        return out as T;
    }
    return val;
}

export function isValidRedirectTarget(rawUrl: unknown): boolean {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.replace(/[\x00-\x1f\x7f]+/g, '').trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return false;
    if (/^(?:javascript|vbscript|data|blob):/i.test(trimmed)) return false;
    return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed);
}

export function sanitizeRedirectTarget(rawUrl: unknown, fallback = '/'): string {
    if (typeof rawUrl !== 'string') return fallback;
    // Reject ASCII control chars outright because browsers strip them (turning `/\t/evil.com` into `//evil.com`).
    if (/[\x00-\x1f\x7f]/.test(rawUrl)) return fallback;
    const trimmed = rawUrl.trim();
    return isValidRedirectTarget(trimmed) ? trimmed : fallback;
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function sanitizeHexColor(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    return HEX_COLOR_RE.test(trimmed) ? trimmed : '';
}

export function escapeXml(unsafe: string): string {
    if (!unsafe) return '';
    return String(unsafe)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function isPreviewRequest(c: { req: { query: (k: string) => string | undefined; header: (k: string) => string | undefined } }): boolean {
    const q = c.req.query('edge_preview');
    return Boolean(
        q === '1' ||
        q === 'true' ||
        c.req.query('preview') === '1' ||
        c.req.header('x-edge-preview') === '1' ||
        c.req.header('sec-fetch-dest') === 'iframe' ||
        (c.req.header('referer') || '').includes('edge_preview=1')
    );
}

export function verifySameOriginRequest(
    c: { req: { header: (k: string) => string | undefined }; get?: (k: string) => any },
    fallbackHost: string = DEFAULT_DEV_HOST
): { valid: boolean; error?: string } {
    const secFetchSite = c.req.header('sec-fetch-site');
    if (secFetchSite === 'cross-site') {
        return { valid: false, error: 'Forbidden: Cross-site requests are strictly prohibited' };
    }
    const origin = c.req.header('origin');
    const referer = c.req.header('referer');
    const targetHost = normalizeHostKey((c.get ? c.get('host') : undefined) || c.req.header('host') || fallbackHost);
    if (origin) {
        try {
            const originHost = normalizeHostKey(new URL(origin).host);
            if (originHost !== targetHost) {
                return { valid: false, error: 'Forbidden: Origin mismatch' };
            }
        } catch {
            return { valid: false, error: 'Forbidden: Invalid Origin header' };
        }
    } else if (referer) {
        try {
            const refHost = normalizeHostKey(new URL(referer).host);
            if (refHost !== targetHost) {
                return { valid: false, error: 'Forbidden: Referer origin mismatch' };
            }
        } catch {
            return { valid: false, error: 'Forbidden: Invalid Referer header' };
        }
    } else if (secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
        const authHeader = c.req.header('authorization') || '';
        const hasStatelessAuth = (authHeader.startsWith('Bearer ') || Boolean(c.req.header('x-api-key')))
            && !getCookieValue(c.req.header('cookie') || '', 'edge_session');
        if (!hasStatelessAuth) {
            return { valid: false, error: 'Forbidden: Missing Origin, Referer, or Sec-Fetch-Site header' };
        }
    }
    return { valid: true };
}

export class ServerTimingRecorder {
    private readonly entries: string[] = [];

    public add(name: string, durationMs: number): void {
        const clean = name.replace(/[^a-zA-Z0-9_-]/g, '');
        if (!clean) return;
        this.entries.push(`${clean};dur=${Math.max(0, durationMs).toFixed(2)}`);
    }

    public header(): string {
        return this.entries.join(', ');
    }
}

export const SITEMAP_CHANGEFREQS = ['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never'] as const;

export function normalizeSitemapChangefreq(
    raw: unknown,
    fallback: (typeof SITEMAP_CHANGEFREQS)[number] = 'weekly'
): (typeof SITEMAP_CHANGEFREQS)[number] {
    const val = String(raw || '').trim().toLowerCase();
    return (SITEMAP_CHANGEFREQS as readonly string[]).includes(val)
        ? (val as (typeof SITEMAP_CHANGEFREQS)[number])
        : fallback;
}

export const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

export const FORBIDDEN_UPLOAD_EXTENSIONS = new Set([
    'html', 'htm', 'xhtml', 'shtml', 'js', 'mjs', 'cjs', 'ts', 'tsx',
    'php', 'phtml', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1',
    'exe', 'dll', 'so', 'dylib', 'jsp', 'asp', 'aspx', 'py', 'rb', 'pl', 'cgi'
]);

export const MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024;

export async function validateMediaUploadFile(file: File | null | undefined): Promise<{ ok: true } | { ok: false; code: string; status: 400 | 413; error: string }> {
    if (!file || typeof file.arrayBuffer !== 'function') {
        return { ok: false, code: 'FILE_MISSING', status: 400, error: 'File missing' };
    }
    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
        return { ok: false, code: 'FILE_TOO_LARGE', status: 413, error: 'Payload Too Large: File exceeds 25MB limit' };
    }
    const originalName = (file.name || '').trim();
    if (originalName.includes('/') || originalName.includes('\\') || originalName.includes('..') || originalName.includes('\0')) {
        return {
            ok: false,
            code: 'SECURITY_FORBIDDEN_FILE_TYPE',
            status: 400,
            error: 'Forbidden File Name: Invalid path characters in upload filename'
        };
    }
    const dotIdx = originalName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? originalName.slice(dotIdx + 1).toLowerCase() : '';
    const mime = (file.type || '').toLowerCase();
    if (
        (ext && !/^[a-z0-9]{1,16}$/.test(ext)) ||
        FORBIDDEN_UPLOAD_EXTENSIONS.has(ext) ||
        mime.includes('text/html') ||
        mime.includes('application/javascript') ||
        mime.includes('text/javascript') ||
        mime.includes('application/x-httpd-php')
    ) {
        return {
            ok: false,
            code: 'SECURITY_FORBIDDEN_FILE_TYPE',
            status: 400,
            error: 'Forbidden File Type: Executable or active HTML/script uploads are prohibited'
        };
    }
    if (ext === 'svg' || mime.includes('svg')) {
        const textContent = await file.text();
        if (
            /<\s*script\b/i.test(textContent) ||
            /\bon[a-z]+\s*=/i.test(textContent) ||
            /(?:javascript|vbscript)\s*:/i.test(textContent) ||
            /data\s*:\s*text\/html/i.test(textContent) ||
            /<\s*foreignObject\b/i.test(textContent)
        ) {
            return {
                ok: false,
                code: 'SECURITY_SVG_XSS_BLOCKED',
                status: 400,
                error: 'Security Violation: SVG contains active scripts or event handlers'
            };
        }
    }
    return { ok: true };
}

function countTextSegments(text: string): { cjkCount: number; nonCjkWords: number } {
    if (!text || typeof text !== 'string') return { cjkCount: 0, nonCjkWords: 0 };
    const cjkMatches = text.match(CJK_CHAR_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const nonCjk = text.replace(CJK_CHAR_RE, ' ').trim();
    const nonCjkWords = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
    return { cjkCount, nonCjkWords };
}

/** Count CJK characters plus whitespace-separated non-CJK word tokens. */
export function countReadableWords(text: string): number {
    const { cjkCount, nonCjkWords } = countTextSegments(text);
    return cjkCount + nonCjkWords;
}

/** Collapse HTML or Markdown source into a plain summary capped at maxLen characters. */
export function extractPlainSummary(rawText: string, maxLen = 160): string {
    if (!rawText || typeof rawText !== 'string') return '';
    const cleaned = rawText
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/^\s{0,3}(?:#{1,6}|>|-|\*|\+|\d+\.)\s+/gm, '')
        .replace(/[`*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned || cleaned.length <= maxLen) return cleaned;
    return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/** Estimate reading duration using ~300 CJK chars/min and ~200 non-CJK words/min combined. */
export function estimateReadingMinutes(text: string): number {
    if (!text || typeof text !== 'string') return 1;
    const { cjkCount, nonCjkWords } = countTextSegments(text);
    return Math.max(1, Math.ceil(cjkCount / 300 + nonCjkWords / 200));
}

/** Merge robots directives conservatively so noindex/nofollow/noarchive/nosnippet at any layer always wins. */
export function resolveMostRestrictiveRobots(...robotsList: Array<string | undefined>): string {
    let noindex = false;
    let nofollow = false;
    const additionalFlags = new Set<string>();

    for (const r of robotsList) {
        if (!r || typeof r !== 'string') continue;
        const lower = r.toLowerCase();
        if (lower.includes('noindex')) noindex = true;
        if (lower.includes('nofollow')) nofollow = true;
        if (lower.includes('noarchive')) additionalFlags.add('noarchive');
        if (lower.includes('nosnippet')) additionalFlags.add('nosnippet');
    }

    const indexPart = noindex ? 'noindex' : 'index';
    const followPart = nofollow ? 'nofollow' : 'follow';
    return [indexPart, followPart, ...Array.from(additionalFlags)].join(', ');
}

export interface SingleFlightState<T> {
    hasValue: boolean;
    value?: T;
    expiresAt: number;
    inFlight?: { promise: Promise<T>; deadlineAt: number };
}

export function createSingleFlightState<T>(): SingleFlightState<T> {
    return { hasValue: false, expiresAt: 0 };
}

/**
 * Deduplicate concurrent async initialization while caching only resolved values.
 * Because workerd drops continuations when a client aborts mid-await, in-flight locks
 * carry a reclaimable deadline so cancelled requests cannot permanently poison the isolate.
 */
export async function runSingleFlightValue<T>(
    state: SingleFlightState<T>,
    factory: () => Promise<T>,
    opts?: { ttlMs?: number; reclaimMs?: number; waitUntil?: (p: Promise<unknown>) => void; bypassCache?: boolean }
): Promise<T> {
    const now = Date.now();
    if (!opts?.bypassCache && state.hasValue && (state.expiresAt === 0 || now < state.expiresAt)) {
        return state.value as T;
    }

    if (!opts?.bypassCache && state.inFlight && now < state.inFlight.deadlineAt) {
        return state.inFlight.promise;
    }

    const reclaimMs = Math.max(500, opts?.reclaimMs ?? 15_000);
    let attempt!: Promise<T>;
    attempt = (async () => {
        try {
            const val = await factory();
            const ttlMs = opts?.ttlMs ?? 0;
            state.value = val;
            state.hasValue = true;
            state.expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0;
            return val;
        } finally {
            if (state.inFlight && state.inFlight.promise === attempt) {
                state.inFlight = undefined;
            }
        }
    })();

    state.inFlight = { promise: attempt, deadlineAt: now + reclaimMs };
    if (opts?.waitUntil) {
        try {
            opts.waitUntil(attempt.then(() => undefined, () => undefined));
        } catch {}
    }
    return attempt;
}

/** Resolve or initialize a cross-chunk isolate singleton keyed via `Symbol.for`. */
export function getIsolateSingleton<T>(symbolName: string, create: () => T): T {
    const sym = Symbol.for(symbolName);
    const g = globalThis as Record<symbol, unknown>;
    if (!(sym in g)) {
        g[sym] = create();
    }
    return g[sym] as T;
}

// Rejection-sample uniform 6-digit access codes using CSPRNG instead of biased Math.random().
export function generateSecureAccessPassword(): string {
    const maxUnbiased = 0x100000000 - (0x100000000 % 900000);
    const buf = new Uint32Array(1);
    let val = 0;
    do {
        crypto.getRandomValues(buf);
        val = buf[0];
    } while (val >= maxUnbiased);
    return String(100000 + (val % 900000));
}
