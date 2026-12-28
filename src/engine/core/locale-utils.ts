import { SITE_LOCALE_RULES, resolveLocaleFromPathSegment, type SiteLocaleRule } from '../../shared/route-path-utils';

export const SITE_LOCALE_BY_CODE = new Map<string, SiteLocaleRule>(
    SITE_LOCALE_RULES.map(r => [r.code, r])
);
export const SITE_LOCALE_BY_LOWER = new Map<string, SiteLocaleRule>();
for (const rule of SITE_LOCALE_RULES) {
    SITE_LOCALE_BY_LOWER.set(rule.code.toLowerCase(), rule);
    if (!SITE_LOCALE_BY_LOWER.has(rule.prefix)) {
        SITE_LOCALE_BY_LOWER.set(rule.prefix, rule);
    }
}

export { resolveLocaleFromPathSegment };

export function normalizeLocaleCode(loc?: string | null): string {
    const raw = String(loc || '').trim();
    if (!raw) return '';
    const hyphenated = raw.replace(/_/g, '-');
    const matched = SITE_LOCALE_BY_LOWER.get(hyphenated.toLowerCase());
    if (matched) return matched.code;
    return hyphenated;
}

export function getLocaleShortPrefix(locale?: string | null): string {
    const norm = normalizeLocaleCode(locale);
    if (!norm) return '';
    const rule = SITE_LOCALE_BY_CODE.get(norm);
    if (rule) return rule.prefix;
    return norm.split('-')[0].toLowerCase();
}

export function getSiteSupportedLocales(site?: { default_locale?: string | null; settings?: unknown } | null): string[] {
    const defaultLoc = normalizeLocaleCode(site?.default_locale || 'zh-CN') || 'zh-CN';
    let settingsObj: Record<string, any> = {};
    if (site?.settings) {
        if (typeof site.settings === 'string') {
            try { settingsObj = JSON.parse(site.settings) || {}; } catch { settingsObj = {}; }
        } else if (typeof site.settings === 'object') {
            settingsObj = site.settings as Record<string, any>;
        }
    }
    const rawList = settingsObj.supported_locales;
    if (Array.isArray(rawList) && rawList.length > 0) {
        const cleaned: string[] = [];
        for (const item of rawList) {
            const norm = normalizeLocaleCode(String(item || ''));
            if (norm && (SITE_LOCALE_BY_CODE.has(norm) || norm === defaultLoc) && !cleaned.includes(norm)) {
                cleaned.push(norm);
            }
        }
        if (cleaned.length > 0) {
            if (!cleaned.includes(defaultLoc)) cleaned.unshift(defaultLoc);
            return cleaned;
        }
    }
    return Array.from(new Set([defaultLoc, 'zh-CN', 'en-US']));
}

export function buildLocalizedRoutePath(
    rawSlug: string,
    targetLocale: string,
    siteDefaultLocale: string = 'zh-CN'
): string {
    const cleanSlug = String(rawSlug || '').trim().replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
    const effectiveSlug = cleanSlug === 'index' ? '' : cleanSlug;
    const effectiveTarget = targetLocale || siteDefaultLocale;
    const isDefault = normalizeLocaleCode(effectiveTarget) === normalizeLocaleCode(siteDefaultLocale);
    if (isDefault) {
        return effectiveSlug === '' ? '/' : `/${effectiveSlug}`;
    }
    const prefix = getLocaleShortPrefix(effectiveTarget);
    if (!prefix) return effectiveSlug === '' ? '/' : `/${effectiveSlug}`;
    return effectiveSlug === '' ? `/${prefix}` : `/${prefix}/${effectiveSlug}`;
}

export function parseUtcDate(dateStrOrNum?: string | number | Date | null): Date | null {
    if (!dateStrOrNum) return null;
    if (dateStrOrNum instanceof Date) return isNaN(dateStrOrNum.getTime()) ? null : dateStrOrNum;
    if (typeof dateStrOrNum === 'number') {
        const d = new Date(dateStrOrNum);
        return isNaN(d.getTime()) ? null : d;
    }
    const raw = String(dateStrOrNum).trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(?:\.\d+)?)?$/.test(raw)) {
        const d = new Date(raw.replace(' ', 'T') + 'Z');
        if (!isNaN(d.getTime())) return d;
    }
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
}

export function isFutureUtcTimestamp(
    raw?: string | number | Date | null,
    refNow?: string | number | Date
): boolean {
    const dt = parseUtcDate(raw);
    if (!dt) return false;
    const refMs = refNow !== undefined ? (parseUtcDate(refNow)?.getTime() ?? Date.now()) : Date.now();
    return dt.getTime() > refMs;
}
