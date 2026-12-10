import type { WalnutPlugin, IPluginEngine, Site } from '../types';
import { buildAbsoluteUrl, buildCanonicalUrl, normalizeHostKey, resolveEffectiveDomain } from '../core/url';
import { parseJson, escapeHtml } from '../core/utils';
import { buildLocalizedRoutePath } from '../core/i18n';
import { resolveSitePublicName } from '../core/dal/sites.dal';
import { safeJsonStringify } from '../render/markdown-parser';

const SAFE_GA_ID_RE = /^(?:G|GT|AW|DC)-[A-Z0-9]{4,24}$|^UA-\d{4,12}-\d{1,4}$|^GTM-[A-Z0-9]{4,16}$/;

/** Extracts and strictly validates the site's configured Google Analytics / Tag Manager measurement ID. */
export function resolveValidAnalyticsId(settingsInput: unknown): string {
    const settings = typeof settingsInput === 'string'
        ? parseJson<Record<string, any>>(settingsInput, {})
        : ((settingsInput && typeof settingsInput === 'object') ? settingsInput as Record<string, any> : {});
    const raw = String(settings?.seo?.ga_id || settings?.google_analytics_id || '').trim().toUpperCase();
    return SAFE_GA_ID_RE.test(raw) ? raw : '';
}

export function buildAnalyticsHeadHtml(settingsInput: unknown): string {
    const gaId = resolveValidAnalyticsId(settingsInput);
    if (!gaId) return '';
    if (gaId.startsWith('GTM-')) {
        const jsId = safeJsonStringify(gaId);
        return `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer',${jsId});</script>`;
    }
    const safeUrlId = encodeURIComponent(gaId);
    const jsId = safeJsonStringify(gaId);
    return `<script async src="https://www.googletagmanager.com/gtag/js?id=${safeUrlId}"></script>\n<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config',${jsId});</script>`;
}

export interface SeoTargetEntity {
    title?: string;
    summary?: string;
    metadata?: any;
    slug?: string;
    cover_image_url?: string;
    type?: string;
    published_at?: string;
    created_at?: string;
    updated_at?: string;
}

export interface HreflangLink {
    locale: string;
    url: string;
}

export interface SeoMetadataPayload {
    title: string;
    description: string;
    canonicalUrl: string;
    robots?: string;
    ogImage?: string;
    ogTitle?: string;
    ogDescription?: string;
    ogType?: 'website' | 'article';
    publishedTime?: string;
    modifiedTime?: string;
    authorName?: string;
    keywords?: string[];
    structuredData?: Record<string, any>;
    breadcrumbList?: Record<string, any>;
    customMeta?: Record<string, string>;
}

export function extractSmartTdkFromContent(rawMarkdown: string): {
    extractedTitle?: string;
    extractedSummary?: string;
    extractedKeywords?: string[];
} {
    if (!rawMarkdown || typeof rawMarkdown !== 'string') {
        return {};
    }

    const cleanRaw = rawMarkdown.trim();

    // Cap extraction to the first 4,000 characters to avoid Workers CPU spikes on large articles.
    const sampleText = cleanRaw.slice(0, 4000);

    const headingMatch = sampleText.match(/^#{1,3}\s+(.+)$/m);
    const extractedTitle = headingMatch ? headingMatch[1].replace(/[*`_]/g, '').trim() : undefined;

    const cleanedText = sampleText
        .replace(/^#{1,6}\s+.*$/gm, '')
        .replace(/\[\[(?:[^\[\]\n|]+\|)?([^\[\]\n]+)\]\]/g, '$1')
        .replace(/!\[([^\[\]\n]*)\]\(([^)\n]*)\)/g, '')
        .replace(/\[([^\[\]\n]+)\]\(([^)\n]+)\)/g, '$1')
        .replace(/`{3}[\s\S]*?`{3}/g, '')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/[*_~>#-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const extractedSummary = cleanedText.length > 0
        ? (cleanedText.length > 160 ? cleanedText.slice(0, 160) + '...' : cleanedText)
        : undefined;

    const tagMatches = Array.from(sampleText.matchAll(/#([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g));
    const extractedKeywords = tagMatches.length > 0
        ? Array.from(new Set(tagMatches.map(m => m[1].trim())))
        : undefined;

    return {
        extractedTitle,
        extractedSummary,
        extractedKeywords
    };
}

// Reject raw JSON arrays/objects so unparsed block payloads never leak into meta descriptions.
export function sanitizeDirtySeoText(raw?: string): string {
    if (!raw || typeof raw !== 'string') return '';
    const cleaned = raw.trim();
    if (cleaned.startsWith('[') || cleaned.startsWith('{')) return '';
    return cleaned;
}

function parseMeta(node?: Partial<SeoTargetEntity> | null): Record<string, any> {
    if (!node || !node.metadata) return {};
    try {
        return typeof node.metadata === 'string' ? JSON.parse(node.metadata) : node.metadata;
    } catch {
        return {};
    }
}

// Merge robots directives conservatively: noindex/nofollow at any layer overrides permissive defaults.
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
    const resultParts = [indexPart, followPart, ...Array.from(additionalFlags)];
    return resultParts.join(', ');
}

function extractFirstImageUrl(rawContent?: string): string {
    if (!rawContent || typeof rawContent !== 'string') return '';
    const mdMatch = rawContent.match(/!\[[^\]]*\]\(\s*([^\s)"']+)(?:\s+["'][^"']*["'])?\s*\)/);
    if (mdMatch && mdMatch[1]) {
        const candidate = mdMatch[1].trim();
        if (candidate && !/^(?:data|javascript|vbscript):/i.test(candidate)) return candidate;
    }
    const htmlMatch = rawContent.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i);
    if (htmlMatch && htmlMatch[1]) {
        const candidate = htmlMatch[1].trim();
        if (candidate && !/^(?:data|javascript|vbscript):/i.test(candidate)) return candidate;
    }
    return '';
}

function toIso8601Timestamp(raw?: string | Date | null): string | undefined {
    if (!raw) return undefined;
    if (raw instanceof Date) {
        return Number.isNaN(raw.getTime()) ? undefined : raw.toISOString();
    }
    const trimmed = String(raw).trim();
    if (!trimmed) return undefined;
    // Preserve valid ISO-8601 timestamps that already carry 'T' and a timezone designator without adding .000 ms.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
        return trimmed;
    }
    // Treat timezone-less SQLite timestamps ('YYYY-MM-DD HH:MM:SS') as UTC before converting to ISO-8601.
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
        ? `${trimmed.replace(' ', 'T')}Z`
        : (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed) ? `${trimmed}Z` : trimmed);
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export class SeoPlugin {
    // Precedence rules: content > page > site for TDK/canonical; most-restrictive wins for robots.
    public assembleSeoMetadata(
        site: Site,
        contentNode?: Partial<SeoTargetEntity> | null,
        optionsOrPage?: { currentUrl: string; rawContent?: string; pageNode?: Partial<SeoTargetEntity>; authorName?: string; breadcrumbs?: Array<{ title: string; url: string; exists: boolean; isCurrent?: boolean }> } | Partial<SeoTargetEntity>,
        legacyOptions?: { currentUrl: string; rawContent?: string }
    ): SeoMetadataPayload {
        let pageNode: Partial<SeoTargetEntity> | undefined = undefined;
        let options: { currentUrl: string; rawContent?: string; authorName?: string; breadcrumbs?: Array<{ title: string; url: string; exists: boolean; isCurrent?: boolean }> } | undefined = undefined;

        if (optionsOrPage && 'currentUrl' in optionsOrPage) {
            options = optionsOrPage as { currentUrl: string; rawContent?: string; authorName?: string };
            pageNode = (optionsOrPage as any).pageNode;
        } else if (optionsOrPage) {
            pageNode = optionsOrPage as Partial<SeoTargetEntity>;
            options = legacyOptions;
        }

        const siteName = resolveSitePublicName(site);
        const isArticle = contentNode?.type === 'article';

        const contentMeta = parseMeta(contentNode);
        const pageMeta = parseMeta(pageNode);
        // Treat layout templates (DB page_type=template or theme blueprints) strictly as structural chrome; never inherit their title/summary/OG copy.
        const isTemplatePageNode = Boolean(
            pageNode && (
                pageNode.type === 'template'
                || pageMeta.page_type === 'template'
            )
        );
        const siteSeo = site.settings?.seo || {};

        const rawCandidate = options?.rawContent || (typeof contentNode?.summary === 'string' ? contentNode.summary : '');
        const isJsonPayload = typeof rawCandidate === 'string' && (rawCandidate.trim().startsWith('[') || rawCandidate.trim().startsWith('{'));
        const rawContent = (!isJsonPayload && isArticle) ? rawCandidate : '';
        const autoExtracted = extractSmartTdkFromContent(rawContent);

        const contentTitleCandidate = contentMeta.meta_title || contentMeta.seo_title || contentNode?.title || autoExtracted.extractedTitle;
        const pageTitleCandidate = isTemplatePageNode ? undefined : (pageMeta.meta_title || pageMeta.seo_title || pageNode?.title);
        const baseTitle = contentTitleCandidate || pageTitleCandidate;
        const rawTitleTemplate = String(site.settings?.title_template || '').trim();
        const isAutoLegacySiteTemplate = Boolean(
            rawTitleTemplate
            && site.name
            && siteName !== site.name
            && rawTitleTemplate === `%s - ${site.name}`
        );
        const titleTemplate = (rawTitleTemplate && !isAutoLegacySiteTemplate) ? rawTitleTemplate : `%s - ${siteName}`;

        const trimmedBaseTitle = String(baseTitle || '').trim();
        const trimmedBrandName = String(siteName || '').trim();
        const baseAlreadyHasBrand = Boolean(
            trimmedBaseTitle
            && trimmedBrandName
            && trimmedBaseTitle.toLowerCase().includes(trimmedBrandName.toLowerCase())
        );
        const title = trimmedBaseTitle
            ? (baseAlreadyHasBrand
                ? trimmedBaseTitle
                : (titleTemplate.includes('%s') ? titleTemplate.replace('%s', () => trimmedBaseTitle) : `${trimmedBaseTitle} - ${siteName}`))
            : siteName;

        const contentDescCandidate = sanitizeDirtySeoText(contentMeta.meta_description || contentMeta.seo_description) || sanitizeDirtySeoText(contentNode?.summary) || autoExtracted.extractedSummary;
        const pageDescCandidate = isTemplatePageNode ? '' : (sanitizeDirtySeoText(pageMeta.meta_description || pageMeta.seo_description) || sanitizeDirtySeoText(pageNode?.summary));
        const siteDescCandidate = sanitizeDirtySeoText(site.settings?.description || siteSeo.description) || siteName;
        const description = contentDescCandidate || pageDescCandidate || siteDescCandidate;

        let keywords: string[];
        const parseKeywords = (kw: any): string[] => {
            if (!kw) return [];
            if (Array.isArray(kw)) return kw.map(String).map(s => s.trim()).filter(Boolean);
            if (typeof kw === 'string') return kw.split(',').map(s => s.trim()).filter(Boolean);
            return [];
        };

        const contentKws = parseKeywords(contentMeta.meta_keywords || contentMeta.keywords);
        const pageKws = isTemplatePageNode ? [] : parseKeywords(pageMeta.meta_keywords || pageMeta.keywords);
        const autoKws = autoExtracted.extractedKeywords || [];
        const siteKws = parseKeywords(siteSeo.keywords);

        if (contentKws.length > 0) keywords = contentKws;
        else if (autoKws.length > 0) keywords = autoKws;
        else if (pageKws.length > 0) keywords = pageKws;
        else if (siteKws.length > 0) keywords = siteKws;
        else keywords = [];

        const contentRobots = contentMeta.robots || contentMeta.meta_robots;
        const pageRobots = isTemplatePageNode ? undefined : (pageMeta.robots || pageMeta.meta_robots);
        const siteRobots = siteSeo.robots || site.settings?.robots_control;
        const robots = resolveMostRestrictiveRobots(contentRobots, pageRobots, siteRobots);

        let currentUrlHost: string | undefined;
        if (options?.currentUrl) {
            try { currentUrlHost = new URL(options.currentUrl).host; } catch {}
        }
        const effectiveHost = resolveEffectiveDomain(site.primary_domain, currentUrlHost);
        const contentCanonical = contentMeta.canonical_url || contentMeta.meta_canonical_url;
        const pageCanonical = isTemplatePageNode ? undefined : (pageMeta.canonical_url || pageMeta.meta_canonical_url);
        const defaultCanonical = buildCanonicalUrl(options?.currentUrl || '/', effectiveHost);
        const explicitCanonicalRaw = String(contentCanonical || pageCanonical || '').trim();
        let canonicalUrl = defaultCanonical;
        if (explicitCanonicalRaw) {
            if (!/^https?:\/\//i.test(explicitCanonicalRaw)) {
                canonicalUrl = buildCanonicalUrl(explicitCanonicalRaw, effectiveHost);
            } else {
                try {
                    const parsedExplicit = new URL(explicitCanonicalRaw);
                    const explicitHostKey = normalizeHostKey(parsedExplicit.host);
                    const siteHostKey = normalizeHostKey(effectiveHost);
                    canonicalUrl = explicitHostKey && explicitHostKey === siteHostKey
                        ? buildCanonicalUrl(explicitCanonicalRaw, effectiveHost)
                        : buildAbsoluteUrl(explicitCanonicalRaw, effectiveHost);
                } catch {
                    canonicalUrl = defaultCanonical;
                }
            }
        }

        const useFirstImage = contentMeta.og_use_first_image === true || contentMeta.og_use_first_image === '1'
            ? true
            : (contentMeta.og_use_first_image === false || contentMeta.og_use_first_image === '0'
                ? false
                : Boolean(siteSeo.og_use_first_image));
        const firstContentImage = (isArticle && useFirstImage) ? extractFirstImageUrl(rawContent) : '';
        const rawOgImage = contentMeta.og_image
            || contentNode?.cover_image_url
            || firstContentImage
            || (isTemplatePageNode ? undefined : pageMeta.og_image)
            || siteSeo.og_image
            || site.settings?.logo_url
            || '/shared/og-default.png';
        const ogImage = rawOgImage ? buildAbsoluteUrl(rawOgImage, effectiveHost) : '';
        const ogTitle = contentMeta.og_title || (isTemplatePageNode ? undefined : pageMeta.og_title) || baseTitle || siteName;
        const ogDescription = sanitizeDirtySeoText(contentMeta.og_description || (isTemplatePageNode ? undefined : pageMeta.og_description)) || description;

        const isHome = !contentNode || (contentNode.type === 'page' && (contentNode.slug === '/' || contentNode.slug === 'index'));
        const authorName = options?.authorName || contentMeta.author || (contentNode as any)?.author || siteName;
        const publishedTime = isArticle
            ? toIso8601Timestamp(contentNode?.published_at || contentNode?.created_at || contentNode?.updated_at || new Date())
            : undefined;
        const modifiedTime = toIso8601Timestamp(contentNode?.updated_at);

        const structuredData: Record<string, any> = isArticle
            ? {
                "@context": "https://schema.org",
                "@type": "BlogPosting",
                "headline": baseTitle || title,
                "name": title,
                "description": description,
                "url": canonicalUrl,
                "datePublished": publishedTime,
                ...(modifiedTime ? { "dateModified": modifiedTime } : {}),
                "author": {
                    "@type": "Person",
                    "name": authorName
                },
                "publisher": {
                    "@type": "Organization",
                    "name": siteName,
                    ...(site.settings?.logo_url ? { "logo": { "@type": "ImageObject", "url": buildAbsoluteUrl(site.settings.logo_url, effectiveHost) } } : {})
                },
                ...(ogImage ? { "image": ogImage } : {})
            }
            : {
                "@context": "https://schema.org",
                "@type": isHome ? "WebSite" : "WebPage",
                "name": title,
                "headline": baseTitle || title,
                "description": description,
                "url": canonicalUrl,
                "publisher": {
                    "@type": "Organization",
                    "name": siteName,
                    ...(site.settings?.logo_url ? { "logo": { "@type": "ImageObject", "url": buildAbsoluteUrl(site.settings.logo_url, effectiveHost) } } : {})
                },
                ...(ogImage ? { "image": ogImage } : {})
            };

        const validBreadcrumbs = Array.isArray(options?.breadcrumbs)
            ? options!.breadcrumbs.filter(b => b && b.exists && Boolean(b.url))
            : [];
        const breadcrumbList = validBreadcrumbs.length > 1
            ? {
                "@context": "https://schema.org",
                "@type": "BreadcrumbList",
                "itemListElement": validBreadcrumbs.map((b, idx) => ({
                    "@type": "ListItem",
                    "position": idx + 1,
                    "name": b.title,
                    "item": buildAbsoluteUrl(b.url, effectiveHost)
                }))
            }
            : undefined;

        return {
            title,
            description,
            canonicalUrl,
            robots,
            ogImage,
            ogTitle,
            ogDescription,
            ogType: isArticle ? 'article' : 'website',
            publishedTime,
            modifiedTime,
            keywords,
            structuredData,
            ...(breadcrumbList ? { breadcrumbList } : {})
        };
    }

    public serializeSeoHeaders(
        site: Site,
        seo: SeoMetadataPayload,
        hreflangs?: HreflangLink[],
        locale?: string,
        paginationLinks?: { prevUrl?: string; nextUrl?: string }
    ): string {
        const googleVerification = site.settings?.seo?.google_site_verification || '';

        const hreflangTags = (hreflangs || []).map(link => {
            return `<link rel="alternate" hreflang="${escapeHtml(link.locale || '')}" href="${escapeHtml(link.url || '')}" />`;
        }).join('\n    ');

        const jsonLd = seo.structuredData || {
            "@context": "https://schema.org",
            "@type": seo.ogType === 'article' ? "BlogPosting" : "WebSite",
            "name": seo.title,
            "headline": seo.title,
            "description": seo.description,
            "url": seo.canonicalUrl,
            ...(seo.ogImage ? { "image": seo.ogImage } : {})
        };
        const safeJsonLdStr = safeJsonStringify(jsonLd);
        const safeTitle = escapeHtml(seo.title || '');
        const safeDesc = escapeHtml(seo.description || '');
        const safeCanonical = escapeHtml(seo.canonicalUrl || '');
        const safeRobots = escapeHtml(seo.robots || '');
        const safeSiteName = escapeHtml(resolveSitePublicName(site));
        const safeOgTitle = escapeHtml(seo.ogTitle || seo.title || '');
        const safeOgDesc = escapeHtml(seo.ogDescription || seo.description || '');
        const safeOgType = escapeHtml(seo.ogType || 'website');
        const safeOgImage = escapeHtml(seo.ogImage || '');
        const safePubTime = (seo.ogType === 'article' && seo.publishedTime)
            ? escapeHtml(toIso8601Timestamp(seo.publishedTime) || '')
            : '';
        const safeKeywords = seo.keywords && seo.keywords.length > 0 ? escapeHtml(seo.keywords.join(', ')) : '';
        const safeGoogleVer = escapeHtml(googleVerification || '');

        let effectiveHost: string | undefined;
        try { effectiveHost = new URL(seo.canonicalUrl).host; } catch {}
        const resolvedDomain = resolveEffectiveDomain(site.primary_domain, effectiveHost);
        const siteDefaultLocale = site.default_locale || 'zh-CN';
        const rssPath = buildLocalizedRoutePath('/feed.xml', locale || siteDefaultLocale, siteDefaultLocale);
        const rssUrl = escapeHtml(buildAbsoluteUrl(rssPath, resolvedDomain));

        const safePrevUrl = paginationLinks?.prevUrl ? escapeHtml(paginationLinks.prevUrl) : '';
        const safeNextUrl = paginationLinks?.nextUrl ? escapeHtml(paginationLinks.nextUrl) : '';

        return [
            `<title>${safeTitle}</title>`,
            `<meta name="description" content="${safeDesc}">`,
            `<link rel="canonical" href="${safeCanonical}">`,
            safePrevUrl && `<link rel="prev" href="${safePrevUrl}">`,
            safeNextUrl && `<link rel="next" href="${safeNextUrl}">`,
            `<link rel="alternate" type="application/rss+xml" title="${safeSiteName}" href="${rssUrl}" />`,
            safeRobots && `<meta name="robots" content="${safeRobots}">`,
            safeKeywords && `<meta name="keywords" content="${safeKeywords}">`,
            hreflangTags,
            `<meta property="og:site_name" content="${safeSiteName}">`,
            `<meta property="og:title" content="${safeOgTitle}">`,
            `<meta property="og:description" content="${safeOgDesc}">`,
            `<meta property="og:url" content="${safeCanonical}">`,
            `<meta property="og:type" content="${safeOgType}">`,
            safeOgImage && `<meta property="og:image" content="${safeOgImage}">`,
            safePubTime && `<meta property="article:published_time" content="${safePubTime}">`,
            `<meta name="twitter:card" content="summary_large_image">`,
            `<meta name="twitter:title" content="${safeOgTitle}">`,
            `<meta name="twitter:description" content="${safeOgDesc}">`,
            safeOgImage && `<meta name="twitter:image" content="${safeOgImage}">`,
            safeGoogleVer && `<meta name="google-site-verification" content="${safeGoogleVer}">`,
            `<script type="application/ld+json">${safeJsonLdStr}</script>`,
            seo.breadcrumbList && `<script type="application/ld+json">${safeJsonStringify(seo.breadcrumbList)}</script>`
        ].filter(Boolean).join('\n');
    }
}

export const seoPlugin: WalnutPlugin = {
    name: 'seo:core',
    tier: 'community',
    setup(_engine: IPluginEngine): void {}
};
