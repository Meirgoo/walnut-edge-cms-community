import type { Site } from '../types';
import { renderTemplate, sweepTemplateVariables } from './template';
import { DEFAULT_DEV_HOST, buildAbsoluteUrl, resolveEffectiveDomain } from '../core/url';
import { resolveSiteBrandInfo, resolveSitePublicName } from '../core/dal/sites.dal';
import { t, formatSafeLocaleDate, buildLocalizedRoutePath } from '../core/i18n';
import { escapeHtmlAttr, parseJson, estimateReadingMinutes } from '../core/utils';
import { sanitizeUrlAttr } from './markdown-parser';

export { renderTemplate, sweepTemplateVariables };

function extractDatasetFieldValue(record: Record<string, any>, sourceKey: string): any {
    if (!record || typeof record !== 'object' || !sourceKey) return undefined;
    if (record[sourceKey] !== undefined && record[sourceKey] !== null) {
        return record[sourceKey];
    }
    if (record.fields && typeof record.fields === 'object' && record.fields[sourceKey] !== undefined && record.fields[sourceKey] !== null) {
        return record.fields[sourceKey];
    }
    const metaObj = typeof record.metadata === 'string'
        ? parseJson<Record<string, any>>(record.metadata, {})
        : (record.metadata && typeof record.metadata === 'object' ? record.metadata : null);
    if (metaObj) {
        if (metaObj.fields && typeof metaObj.fields === 'object' && metaObj.fields[sourceKey] !== undefined && metaObj.fields[sourceKey] !== null) {
            return metaObj.fields[sourceKey];
        }
        if (metaObj[sourceKey] !== undefined && metaObj[sourceKey] !== null) {
            return metaObj[sourceKey];
        }
    }
    return undefined;
}

/** Projects dataset items onto component data_slots while preserving unmapped keys as fallback. */
export function applyBlockFieldMap(items: any[], fieldMap?: Record<string, string>): any[] {
    if (!Array.isArray(items) || items.length === 0) return items;
    if (!fieldMap || typeof fieldMap !== 'object' || Array.isArray(fieldMap)) return items;

    const entries = Object.entries(fieldMap).filter(
        ([slotKey, sourceKey]) => typeof slotKey === 'string' && slotKey.trim().length > 0 && typeof sourceKey === 'string' && sourceKey.trim().length > 0
    );
    if (entries.length === 0) return items;

    return items.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const projected: Record<string, any> = { ...item };
        for (const [slotKey, sourceKey] of entries) {
            const val = extractDatasetFieldValue(item, sourceKey.trim());
            if (val !== undefined) {
                projected[slotKey.trim()] = val;
            }
        }
        return projected;
    });
}

export interface PoweredByInfo {
    enabled: boolean;
    label: string;
    url: string;
}

export interface BuiltinSiteFields {
    name: string;
    home_url?: string;
    slogan: string;
    description: string;
    logo: string;
    favicon: string;
    domain: string;
    copyright: string;
    email: string;
    socials: Array<{ name: string; url: string; icon?: string }>;
    assetsBase?: string;
    default_locale?: string;
    powered_by: PoweredByInfo;
}

export interface BreadcrumbNode {
    title: string;
    slug: string;
    url: string;
    exists: boolean;
    isCurrent: boolean;
    isHome?: boolean;
}

export interface BuiltinPageFields {
    title: string;
    slug: string;
    path: string;
    url: string;
    summary: string;
    content: string;
    content_raw: string;
    published_date: string;
    updated_date: string;
    published_at: string;
    updated_at: string;
    author: string;
    curator_name: string;
    reading_time: string;
    cover_image: string;
    tags: string[];
    category: string;
    locale: string;
    requested_locale: string;
    resolved_locale: string;
    translation_fallback: boolean;
    has_translations: boolean;
    breadcrumbs: BreadcrumbNode[];
    breadcrumbs_json: string;
    year: number;
    type: string;
    status: string;
}

export interface BuiltinRenderContext {
    site: BuiltinSiteFields;
    page: BuiltinPageFields;
}

export function resolveBuiltinSiteFields(
    site: Site,
    host: string = DEFAULT_DEV_HOST,
    themeSlug: string = '',
    locale?: string
): BuiltinSiteFields {
    let settings: any = {};
    if (typeof site.settings === 'string') {
        try { settings = JSON.parse(site.settings); } catch {}
    } else if (site.settings) {
        settings = site.settings;
    }

    const brandInfo = resolveSiteBrandInfo(site);
    const whitelabel = brandInfo.effectiveWhitelabel || settings.whitelabel || {};
    const appearance = settings.appearance || {};
    const currentYear = new Date().getFullYear();

    const rawName = resolveSitePublicName(site);
    const name = escapeHtmlAttr(rawName);
    const defaultLocale = site.default_locale || 'zh-CN';
    const home_url = buildLocalizedRoutePath('/', locale || defaultLocale, defaultLocale);
    const slogan = escapeHtmlAttr(settings.subtitle || settings.slogan || '');
    const description = escapeHtmlAttr(settings.description || settings.seo?.description || '');
    const logo = sanitizeUrlAttr(settings.logo_url || whitelabel.logo_url || (brandInfo.isCustomWhitelabel ? '' : '/shared/logo.png'));
    const favicon = sanitizeUrlAttr(settings.favicon_url || whitelabel.favicon_url || '/favicon.ico');
    const domain = escapeHtmlAttr(site.primary_domain || host || DEFAULT_DEV_HOST);

    const defaultCopyright = `© ${currentYear} ${rawName}. All rights reserved.`;
    const copyright = escapeHtmlAttr(settings.copyright || whitelabel.copyright_text || whitelabel.copyright || defaultCopyright);

    const email = escapeHtmlAttr(settings.contact_email || settings.email || settings.admin_email || `contact@${domain}`);

    const socials: Array<{ name: string; url: string; icon?: string }> = [];
    if (Array.isArray(settings.socials) && settings.socials.length > 0) {
        for (const item of settings.socials) {
            if (item && item.url) {
                socials.push({
                    name: escapeHtmlAttr(item.name || 'Link'),
                    url: sanitizeUrlAttr(item.url),
                    icon: item.icon || inferSocialIcon(item.name || item.url)
                });
            }
        }
    } else if (appearance.footer_links && typeof appearance.footer_links === 'string') {
        const lines = appearance.footer_links.split('\n').map((l: string) => l.trim()).filter(Boolean);
        for (const line of lines) {
            const parts = line.split('|').map((p: string) => p.trim());
            if (parts.length >= 2) {
                const label = parts[0];
                const link = parts[1];
                if (isSocialLink(link, label)) {
                    socials.push({
                        name: escapeHtmlAttr(label),
                        url: sanitizeUrlAttr(link),
                        icon: inferSocialIcon(label)
                    });
                }
            }
        }
    }

    const assetsBase = settings.assets_base || `/theme/${themeSlug}`;
    const hidePoweredBy = brandInfo.hidePoweredBy;
    const defaultPoweredBrand = brandInfo.poweredByBrand || t('zh-CN', 'common.powered_by_brand');
    const rawPoweredLabel = brandInfo.customPoweredBy
        ? String(brandInfo.customPoweredBy).replace(/<[^>]*>/g, '').trim()
        : `Powered by ${defaultPoweredBrand}`;
    const isThirdPartyWhitelabel = Boolean(brandInfo.poweredByBrand && !/walnut/i.test(brandInfo.poweredByBrand));
    // Keep canonical walnutcms.com for community/Walnut branding while avoiding brand leakage under third-party white-label.
    const rawPoweredUrl = brandInfo.supportUrl || (isThirdPartyWhitelabel ? '#powered-by' : 'https://walnutcms.com');
    const powered_by: PoweredByInfo = hidePoweredBy
        ? { enabled: false, label: '', url: '' }
        : {
            enabled: true,
            label: escapeHtmlAttr(rawPoweredLabel || `Powered by ${defaultPoweredBrand}`),
            url: sanitizeUrlAttr(rawPoweredUrl)
        };

    return {
        name,
        home_url,
        slogan,
        description,
        logo,
        favicon,
        domain,
        copyright,
        email,
        socials,
        assetsBase,
        default_locale: site.default_locale || 'zh-CN',
        powered_by
    };
}

export function resolveBuiltinPageFields(
    targetNodeData: { node?: any; version?: any } | null,
    rawPath: string,
    host: string,
    locale: string,
    site: Site,
    processedContent: string = '',
    localeFlags?: { requestedLocale?: string; translationFallback?: boolean; hasTranslations?: boolean; breadcrumbs?: BreadcrumbNode[] }
): BuiltinPageFields {
    const node = targetNodeData?.node;
    const version = targetNodeData?.version;

    const meta = parseJson<Record<string, any>>(node?.metadata, {});

    const publicSiteName = resolveSitePublicName(site);
    const title = escapeHtmlAttr(node?.title || (rawPath === '/' ? publicSiteName : 'Untitled'));
    const slug = escapeHtmlAttr(node?.slug || rawPath.replace(/^\//, '') || 'home');
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const targetDomain = resolveEffectiveDomain(site.primary_domain, host);
    const url = buildAbsoluteUrl(path, targetDomain);

    const nodeType = node?.type || 'single';
    const isPageNode = nodeType === 'page' || nodeType === 'single' || nodeType === 'template' || nodeType === 'redirect';

    let summary = node?.summary || version?.summary || meta.description || '';
    if (typeof summary === 'string' && (summary.trim().startsWith('[{') || summary.trim() === '[]')) {
        summary = meta.description || '';
    }
    summary = escapeHtmlAttr(summary);

    const rawVerContent = version?.content_raw || '';
    const isJsonBlocks = isPageNode || (typeof rawVerContent === 'string' && (rawVerContent.trim().startsWith('[') || rawVerContent.trim().startsWith('{')));

    const content = isJsonBlocks ? '' : (processedContent || rawVerContent);
    const content_raw = isJsonBlocks ? '' : rawVerContent;

    const now = new Date();
    const publishedAtDate = node?.published_at ? new Date(node.published_at) : (node?.created_at ? new Date(node.created_at) : now);
    const updatedAtDate = node?.updated_at ? new Date(node.updated_at) : now;

    const effectiveLocale = node?.locale || meta.locale || locale || 'zh-CN';
    const published_date = formatSafeLocaleDate(publishedAtDate, effectiveLocale);
    const updated_date = formatSafeLocaleDate(updatedAtDate, effectiveLocale);
    const published_at = publishedAtDate.toISOString();
    const updated_at = updatedAtDate.toISOString();

    const author = escapeHtmlAttr(meta.author || meta.author_name || resolveSitePublicName(site) || 'Editorial Team');
    const curator_name = author;

    // Combine CJK char rate (~300/min) and non-CJK word rate (~200/min); themes append localized units via {{i18n.reading_unit}}.
    const minutes = estimateReadingMinutes(content_raw);
    const reading_time = String(minutes);

    const rawCover = meta.cover_image || meta.og_image || meta.preview_image || '';
    const cover_image = rawCover ? sanitizeUrlAttr(rawCover) : '';
    const tags = Array.isArray(meta.tags)
        ? meta.tags.map((x: any) => escapeHtmlAttr(String(x ?? '').trim())).filter(Boolean)
        : (typeof meta.tags === 'string'
            ? meta.tags.split(',').map((s: string) => escapeHtmlAttr(s.trim())).filter(Boolean)
            : []);
    const category = meta.category ? escapeHtmlAttr(String(meta.category).trim()) : '';

    const type = node?.type || 'single';
    const status = node?.status || 'published';
    const year = now.getFullYear();

    const breadcrumbs = Array.isArray(localeFlags?.breadcrumbs) ? localeFlags!.breadcrumbs : [];
    return {
        title,
        slug,
        path,
        url,
        summary,
        content,
        content_raw,
        published_date,
        updated_date,
        published_at,
        updated_at,
        author,
        curator_name,
        reading_time,
        cover_image,
        tags,
        category,
        locale: effectiveLocale,
        requested_locale: localeFlags?.requestedLocale || locale || effectiveLocale,
        resolved_locale: effectiveLocale,
        translation_fallback: Boolean(localeFlags?.translationFallback),
        has_translations: Boolean(localeFlags?.hasTranslations),
        breadcrumbs,
        breadcrumbs_json: JSON.stringify(breadcrumbs),
        year,
        type,
        status
    };
}

export function buildTemplateScope(
    builtin: BuiltinRenderContext,
    extra: Record<string, any> = {}
): Record<string, any> {
    const { site, page } = builtin;

    return {
        site,
        page,

        site_name: site.name,
        home_url: site.home_url || '/',
        slogan: site.slogan,
        site_slogan: site.slogan,
        site_description: site.description,
        headline: site.name,
        subheadline: site.slogan || site.description,
        brand_name: site.name,
        brand_description: site.description || site.slogan,
        logo: site.logo,
        logo_url: site.logo,
        favicon: site.favicon,
        favicon_url: site.favicon,
        domain: site.domain,
        site_domain: site.domain,
        copyright: site.copyright,
        contact_email: site.email,
        email: site.email,
        socials: site.socials,

        title: page.title,
        page_title: page.title,
        slug: page.slug,
        path: page.path,
        url: page.url,
        summary: page.summary,
        page_summary: page.summary,
        content: page.content,
        content_html: page.content,
        content_raw: page.content_raw,
        published_date: page.published_date,
        updated_date: page.updated_date,
        published_at: page.published_date,
        author: page.author,
        author_name: page.author,
        curator_name: page.curator_name,
        reading_time: page.reading_time,
        cover_image: page.cover_image,
        tags: page.tags,
        category: page.category,
        locale: page.locale,
        requested_locale: page.requested_locale,
        resolved_locale: page.resolved_locale,
        translation_fallback: page.translation_fallback,
        has_translations: page.has_translations,
        breadcrumbs: page.breadcrumbs,
        breadcrumbs_json: page.breadcrumbs_json,
        current_year: page.year,
        year: page.year,

        powered_by: site.powered_by,

        ...extra
    };
}

function isSocialLink(url: string, label: string): boolean {
    const lower = `${url} ${label}`.toLowerCase();
    return ['github', 'twitter', 'x.com', 'discord', 'telegram', 'youtube', 'bilibili', 'weibo', 'linkedin', 'facebook', 'instagram', 'mastodon'].some(k => lower.includes(k));
}

function inferSocialIcon(text: string): string {
    const lower = text.toLowerCase();
    if (lower.includes('github') || lower.includes('code')) return 'code';
    if (lower.includes('twitter') || lower.includes('x.com')) return 'chat';
    if (lower.includes('mail') || lower.includes('@')) return 'mail';
    if (lower.includes('youtube') || lower.includes('video')) return 'play_circle';
    if (lower.includes('doc') || lower.includes('book')) return 'menu_book';
    return 'share';
}
