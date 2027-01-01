/**
 * Centralized URL & protocol resolution: generated HTML/redirects must use root-relative paths
 * except for sitemap, canonical, og:url/og:image, and hreflang links.
 */

export const DEFAULT_DEV_HOST = 'localhost:8787';

/** Encode non-ASCII sequences for Fetch Location/ETag headers while preserving existing ASCII percent-escapes. */
export function encodeAsciiHeaderValue(raw: string): string {
  if (!raw) return '';
  const cleaned = raw.replace(/[\r\n]/g, '');
  return /[^\x20-\x7e]/.test(cleaned)
    ? cleaned.replace(/[^\x20-\x7e]+/g, (seq) => encodeURI(seq))
    : cleaned;
}

export function isLocalHost(host?: string | null): boolean {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  const cleanHost = trimmed.startsWith('[')
    ? trimmed.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    : (trimmed.split(':').length > 2 ? trimmed : trimmed.split(':')[0]);
  if (!cleanHost) return false;

  return (
    cleanHost === 'localhost' ||
    cleanHost === '127.0.0.1' ||
    cleanHost === '0.0.0.0' ||
    cleanHost === '::1' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost.endsWith('.local') ||
    cleanHost.endsWith('.internal')
  );
}

// Strip/reject control chars and delimiters to prevent Host header, CRLF, XSS, and path-traversal injection.
export function sanitizeHostHeader(host?: string | null): string {
  if (!host) return '';
  const trimmed = host.trim();
  if (!trimmed || trimmed === '*') return '';
  const sanitized = trimmed.replace(/[\r\n\t\s<>"'`\\/]/g, '');
  if (!/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d+)?$/.test(sanitized)) {
    return '';
  }
  return sanitized;
}

export function normalizeHostKey(host?: string | null): string {
  const clean = sanitizeHostHeader(host).toLowerCase().replace(/\.$/, '');
  if (!clean) return '';
  return clean.replace(/:(80|443)$/, '');
}

export function resolveEffectiveDomain(siteDomain?: string | null, reqHost?: string | null): string {
  const cleanSite = (siteDomain || '').trim();
  const cleanReq = sanitizeHostHeader(reqHost);

  if (!cleanSite || cleanSite === '*') {
    return cleanReq || DEFAULT_DEV_HOST;
  }

  // Self-heal newly deployed workers whose DB site domain is still localhost/loopback.
  if (isLocalHost(cleanSite) && cleanReq && !isLocalHost(cleanReq)) {
    return cleanReq;
  }

  const sanitizedSite = sanitizeHostHeader(cleanSite);
  if (sanitizedSite) {
    return sanitizedSite;
  }

  return cleanReq || DEFAULT_DEV_HOST;
}

function hasTrustedProxySignal(context?: { req?: { header?: (name: string) => string | undefined }; env?: Record<string, any> } | null): boolean {
  if (!context) return false;
  if (context.req?.header?.('cf-ray')) return true;
  const flag = context.env?.TRUST_PROXY;
  return flag === true || String(flag || '').trim().toLowerCase() === 'true' || String(flag || '').trim() === '1';
}

export function resolveHostProtocol(
  host?: string | null,
  context?: { req?: { url?: string; header?: (name: string) => string | undefined }; env?: Record<string, any> } | string | null
): 'http' | 'https' {
  const urlStr = typeof context === 'string' ? context : context?.req?.url;
  if (urlStr) {
    if (urlStr.startsWith('https://')) return 'https';
    if (urlStr.startsWith('http://')) {
      if (typeof context === 'object' && context !== null && hasTrustedProxySignal(context)) {
        const forwarded = context.req?.header?.('x-forwarded-proto') || context.req?.header?.('cf-visitor');
        if (forwarded && forwarded.toLowerCase().includes('https')) return 'https';
      }
      return 'http';
    }
  }

  if (typeof context === 'object' && hasTrustedProxySignal(context) && context?.req?.header) {
    const protoHeader = context.req.header('x-forwarded-proto') || context.req.header('cf-visitor');
    if (protoHeader) {
      if (protoHeader.toLowerCase().includes('https')) return 'https';
      if (protoHeader.toLowerCase().includes('http')) return 'http';
    }
  }

  if (isLocalHost(host)) {
    return 'http';
  }

  return 'https';
}

export function resolveBaseUrl(
  host?: string | null,
  context?: { req?: { url?: string; header?: (name: string) => string | undefined } } | string | null
): string {
  const reqHost = typeof context === 'object' && context?.req?.header ? context.req.header('host') : undefined;
  const effectiveHost = resolveEffectiveDomain(host, reqHost);
  
  if (effectiveHost.startsWith('http://') || effectiveHost.startsWith('https://')) {
    return effectiveHost.replace(/\/+$/, '');
  }

  const protocol = resolveHostProtocol(effectiveHost, context);
  return `${protocol}://${effectiveHost}`;
}

export function buildAbsoluteUrl(
  pathOrUrl?: string | null,
  host?: string | null,
  context?: { req?: { url?: string; header?: (name: string) => string | undefined } } | string | null
): string {
  const reqHost = typeof context === 'object' && context?.req?.header ? context.req.header('host') : undefined;
  const effectiveHost = resolveEffectiveDomain(host, reqHost);

  if (!pathOrUrl || pathOrUrl.trim() === '') {
    return resolveBaseUrl(effectiveHost, context);
  }

  const trimmed = pathOrUrl.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }

  const baseUrl = resolveBaseUrl(effectiveHost, context);
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${baseUrl}${normalizedPath}`;
}

/**
 * Normalizes a URL or path into a canonical origin + slashless-pathname form (preserving '/' only for root),
 * stripping query strings and hash fragments so tracking parameters never create duplicate canonicals.
 */
export function buildCanonicalUrl(
  pathOrUrl?: string | null,
  host?: string | null,
  context?: { req?: { url?: string; header?: (name: string) => string | undefined } } | string | null
): string {
  const abs = buildAbsoluteUrl(pathOrUrl, host, context);
  try {
    const parsed = new URL(abs);
    const collapsed = parsed.pathname.replace(/\/+/g, '/');
    const cleanPath = collapsed === '/' ? '/' : (collapsed.replace(/\/+$/, '') || '/');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    const cleanStr = abs.split('#')[0].split('?')[0];
    return cleanStr.length > 1 ? (cleanStr.replace(/\/+$/, '') || '/') : cleanStr;
  }
}

// Neutralize protocol-relative URLs (//evil.com, /\evil.com, \\evil.com) and control chars against open redirects.
export function ensureRelativePath(path?: string | null, fallback: string = '/'): string {
  if (!path) return fallback;
  const trimmed = path.replace(/[\x00-\x1f\x7f]+/g, '').trim();
  if (!trimmed) return fallback;

  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      candidate = `${parsed.pathname}${parsed.search}${parsed.hash}` || fallback;
    } catch {
      return fallback;
    }
  }

  if (candidate.startsWith('//') || candidate.startsWith('/\\') || candidate.startsWith('\\')) {
    const sanitized = '/' + candidate.replace(/^[/\\]+/, '');
    return sanitized || fallback;
  }

  if (candidate.startsWith('/')) {
    return candidate;
  }

  return `/${candidate}`;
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

// Ignore x-forwarded-proto/cf-visitor on direct plaintext HTTP unless backed by a trusted proxy signal (cf-ray / TRUST_PROXY).
export function isSecureContext(c?: { req?: { url?: string; header?: (name: string) => string | undefined }; env?: Record<string, any> } | null): boolean {
  if (!c) return false;
  const url = c.req?.url;
  if (url && url.startsWith('https://')) return true;
  if (!hasTrustedProxySignal(c)) return false;

  const forwardedProto = c.req?.header?.('x-forwarded-proto');
  if (forwardedProto && forwardedProto.toLowerCase().includes('https')) return true;

  const cfVisitor = c.req?.header?.('cf-visitor');
  return !!(cfVisitor && cfVisitor.toLowerCase().includes('https'));
}

export function applyPublicAssetDomain(url: string, publicAssetsDomain?: string | null): string {
  const cleanDomain = String(publicAssetsDomain || '').trim().replace(/\/+$/, '');
  if (!cleanDomain || !url || !url.startsWith('/content/')) return url;
  return `${cleanDomain}${url}`;
}

export function applyPublicAssetDomainToHtml(html: string, publicAssetsDomain?: string | null): string {
  const cleanDomain = String(publicAssetsDomain || '').trim().replace(/\/+$/, '');
  if (!cleanDomain || !html || !html.includes('/content/')) return html;
  return html.replace(/((?:src|href|poster|content|data-src)\s*=\s*["']|url\(\s*["']?)(\/content\/)/gi, `$1${cleanDomain}$2`);
}

const SKIP_VARIANT_EXT_RE = /\.(?:svg|gif|pdf|txt|md|json|xml|mp4|webm|mp3|zip)$/i;

export function resolveMediaVariantR2Key(
  cleanKey: string,
  widthParam?: string | null,
  sizeParam?: string | null
): { tier: 'sm' | 'md'; variantKey: string } | null {
  if (!cleanKey || !cleanKey.startsWith('content/') || SKIP_VARIANT_EXT_RE.test(cleanKey) || /__w(?:480|960)\.webp$/i.test(cleanKey)) {
    return null;
  }
  const sz = String(sizeParam || '').trim().toLowerCase();
  const wNum = Number(widthParam || 0);
  let tier: 'sm' | 'md' | null = null;
  if (sz === 'sm' || sz === 'thumb' || sz === 'thumbnail' || (Number.isFinite(wNum) && wNum > 0 && wNum <= 640)) {
    tier = 'sm';
  } else if (sz === 'md' || sz === 'card' || sz === 'medium' || (Number.isFinite(wNum) && wNum > 640 && wNum <= 1280)) {
    tier = 'md';
  }
  if (!tier) return null;
  const baseKey = cleanKey.replace(/\.[^/.]+$/, '');
  return {
    tier,
    variantKey: `${baseKey}__w${tier === 'sm' ? '480' : '960'}.webp`
  };
}

export function buildContentVariantUrl(
  rawUrl?: string | null,
  size: 'sm' | 'md' = 'sm',
  opts?: { cfImageResizing?: boolean }
): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('/cdn-cgi/image/') || SKIP_VARIANT_EXT_RE.test(trimmed.split('?')[0])) return trimmed;
  let contentPath = '';
  if (trimmed.startsWith('/content/')) {
    contentPath = trimmed;
  } else {
    try {
      const u = new URL(trimmed);
      if (u.pathname.startsWith('/content/')) contentPath = trimmed;
    } catch {}
  }
  if (!contentPath) return trimmed;
  const width = size === 'sm' ? 480 : 960;
  if (opts?.cfImageResizing && trimmed.startsWith('/content/')) {
    return `/cdn-cgi/image/width=${width},quality=82,format=auto${trimmed}`;
  }
  if (/[?&](?:w|size)=/i.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes('?') ? '&' : '?'}w=${width}`;
}

export function buildForceHttpsRedirectUrl(
  c?: { req?: { url?: string; method?: string; header?: (name: string) => string | undefined }; env?: Record<string, any> } | null,
  site?: { primary_domain?: string | null; settings?: unknown } | null,
  overridePath?: string
): string | null {
  if (!c?.req?.url || !site) return null;
  const method = (c.req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (isSecureContext(c)) return null;

  let parsedSettings: Record<string, any> = {};
  if (site.settings && typeof site.settings === 'object') {
    parsedSettings = site.settings as Record<string, any>;
  } else if (typeof site.settings === 'string' && site.settings.trim()) {
    try { parsedSettings = JSON.parse(site.settings); } catch { parsedSettings = {}; }
  }
  if (parsedSettings?.routing?.force_https === false) return null;

  let reqUrl: URL;
  try {
    reqUrl = new URL(c.req.url);
  } catch {
    return null;
  }
  const rawReqHost = sanitizeHostHeader(c.req.header?.('host')) || sanitizeHostHeader(reqUrl.host);
  if (isLocalHost(reqUrl.hostname) || isLocalHost(rawReqHost)) return null;

  // Require an explicit non-wildcard, non-local primary_domain before emitting a permanent 301 HTTPS redirect.
  const cleanPrimary = sanitizeHostHeader(site.primary_domain);
  if (!cleanPrimary || cleanPrimary === '*' || isLocalHost(cleanPrimary)) return null;

  const targetHost = resolveEffectiveDomain(cleanPrimary, rawReqHost).replace(/:80$/, '');
  if (!targetHost || isLocalHost(targetHost)) return null;

  const rawPath = overridePath || reqUrl.pathname || '/';
  const safePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return `https://${targetHost}${safePath}${reqUrl.search || ''}`;
}
