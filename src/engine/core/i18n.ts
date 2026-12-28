import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { fetchAsset } from './assets';
import { isSecureContext } from './url';
import { replaceBrandInValue } from './utils';

export type AdminTranslationDict = Record<string, any>;

// Loaded dynamically from env.ASSETS to keep locale dictionaries out of the Worker JS bundle.
export const ADMIN_LOCALES: Record<string, AdminTranslationDict> = {
    'zh-CN': {},
    'en-US': {},
};

export const SUPPORTED_LOCALES: Record<string, string> = {
    'zh-CN': '简体中文',
    'en-US': 'English'
};

import { SITE_LOCALE_RULES } from '../../shared/route-path-utils';
import {
    SITE_LOCALE_BY_CODE,
    SITE_LOCALE_BY_LOWER,
    normalizeLocaleCode,
    resolveLocaleFromPathSegment,
    getLocaleShortPrefix,
    getSiteSupportedLocales,
    buildLocalizedRoutePath,
    parseUtcDate,
    isFutureUtcTimestamp
} from './locale-utils';

export interface SiteLocaleMeta {
    code: string;
    nativeLabel: string;
    zhLabel: string;
    enLabel: string;
    prefix: string;
}

const LOCALE_DISPLAY_METADATA: Record<string, { nativeLabel: string; zhLabel: string; enLabel: string }> = {
    'zh-CN': { nativeLabel: '简体中文', zhLabel: '简体中文', enLabel: 'Simplified Chinese' },
    'en-US': { nativeLabel: 'English', zhLabel: '英语', enLabel: 'English' },
    'zh-TW': { nativeLabel: '繁體中文', zhLabel: '繁体中文', enLabel: 'Traditional Chinese' },
    'ja-JP': { nativeLabel: '日本語', zhLabel: '日语', enLabel: 'Japanese' },
    'ko-KR': { nativeLabel: '한국어', zhLabel: '韩语', enLabel: 'Korean' },
    'de-DE': { nativeLabel: 'Deutsch', zhLabel: '德语', enLabel: 'German' },
    'fr-FR': { nativeLabel: 'Français', zhLabel: '法语', enLabel: 'French' },
    'es-ES': { nativeLabel: 'Español', zhLabel: '西班牙语', enLabel: 'Spanish' },
    'pt-BR': { nativeLabel: 'Português', zhLabel: '葡萄牙语', enLabel: 'Portuguese' },
    'ru-RU': { nativeLabel: 'Русский', zhLabel: '俄语', enLabel: 'Russian' },
    'ar-SA': { nativeLabel: 'العربية', zhLabel: '阿拉伯语', enLabel: 'Arabic' }
};

export const SITE_LOCALE_CATALOG: readonly SiteLocaleMeta[] = SITE_LOCALE_RULES.map((r) => ({
    code: r.code,
    prefix: r.prefix,
    ...(LOCALE_DISPLAY_METADATA[r.code] || { nativeLabel: r.code, zhLabel: r.code, enLabel: r.code })
}));

const SITE_LOCALE_META_BY_CODE = new Map<string, SiteLocaleMeta>(
    SITE_LOCALE_CATALOG.map(m => [m.code, m])
);

export {
    normalizeLocaleCode,
    resolveLocaleFromPathSegment,
    getLocaleShortPrefix,
    getSiteSupportedLocales,
    buildLocalizedRoutePath,
    parseUtcDate,
    isFutureUtcTimestamp
};

export function resolveThemeLocaleDict(
    localesObj: Record<string, any> | undefined | null,
    ...preferredLocales: Array<string | undefined | null>
): Record<string, any> {
    if (!localesObj || typeof localesObj !== 'object') return {};
    for (const candidate of preferredLocales) {
        if (!candidate) continue;
        if (localesObj[candidate] && typeof localesObj[candidate] === 'object') return localesObj[candidate];
        const norm = normalizeLocaleCode(candidate);
        if (norm && localesObj[norm] && typeof localesObj[norm] === 'object') return localesObj[norm];
        const lowerNorm = norm.toLowerCase();
        const short = getLocaleShortPrefix(norm).toLowerCase();
        for (const [k, v] of Object.entries(localesObj)) {
            if (!v || typeof v !== 'object') continue;
            const kNorm = normalizeLocaleCode(k).toLowerCase();
            if (kNorm === lowerNorm || (short && k.toLowerCase() === short)) {
                return v;
            }
        }
    }
    return {};
}

export function isCatalogLocaleCode(loc?: string | null): boolean {
    const norm = normalizeLocaleCode(loc);
    return Boolean(norm && SITE_LOCALE_BY_CODE.has(norm));
}

export function getLocaleDisplayLabel(code: string, uiLocale: string = 'zh-CN'): string {
    const norm = normalizeLocaleCode(code);
    const meta = SITE_LOCALE_META_BY_CODE.get(norm);
    if (!meta) return code;
    const isZh = String(uiLocale || 'zh-CN').toLowerCase().startsWith('zh');
    if (isZh) {
        return meta.zhLabel === meta.nativeLabel
            ? `${meta.nativeLabel} (${meta.code})`
            : `${meta.zhLabel} · ${meta.nativeLabel} (${meta.code})`;
    }
    return meta.enLabel === meta.nativeLabel
        ? `${meta.nativeLabel} (${meta.code})`
        : `${meta.enLabel} · ${meta.nativeLabel} (${meta.code})`;
}

export function normalizeSupportedLocalesInput(rawInput: unknown, defaultLocale: string = 'zh-CN'): string[] {
    const normDefault = normalizeLocaleCode(defaultLocale) || 'zh-CN';
    if (!SITE_LOCALE_BY_CODE.has(normDefault)) {
        throw new Error(`UNSUPPORTED_LOCALE: "${defaultLocale}" is not a supported locale`);
    }
    let items: string[] = [];
    if (Array.isArray(rawInput)) {
        items = rawInput.map(v => String(v || '').trim());
    } else if (typeof rawInput === 'string') {
        const trimmed = rawInput.trim();
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) items = parsed.map(v => String(v || '').trim());
            } catch {}
        }
        if (items.length === 0 && trimmed) {
            items = trimmed.split(/[,，\s]+/).map(v => v.trim());
        }
    }
    const result: string[] = [];
    for (const item of items) {
        if (!item) continue;
        const norm = normalizeLocaleCode(item);
        if (!SITE_LOCALE_BY_CODE.has(norm)) {
            throw new Error(`UNSUPPORTED_LOCALE: "${item}" is not a supported locale`);
        }
        if (!result.includes(norm)) result.push(norm);
    }
    if (!result.includes(normDefault)) {
        result.unshift(normDefault);
    }
    return result;
}

export function assertLocaleSupportedForSite(
    site: { default_locale?: string | null; settings?: unknown } | null | undefined,
    rawLocale?: string | null
): string {
    const defaultLoc = normalizeLocaleCode(site?.default_locale || 'zh-CN') || 'zh-CN';
    const supported = getSiteSupportedLocales(site);
    const trimmed = String(rawLocale || '').trim();
    const candidate = trimmed ? normalizeLocaleCode(trimmed) : defaultLoc;
    if (!candidate || !supported.includes(candidate)) {
        throw new Error(`UNSUPPORTED_LOCALE: "${trimmed || candidate}" is not enabled for this site (${supported.join(', ')})`);
    }
    return candidate;
}

export function formatSafeLocaleDate(dateInput: Date | string | number, rawLocale?: string | null): string {
    const dateObj = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(dateObj.getTime())) return '';
    const candidate = normalizeLocaleCode(rawLocale) || 'zh-CN';
    try {
        return dateObj.toLocaleDateString(candidate);
    } catch {
        // Invalid BCP-47 tags must not crash SSR; fall back to default locale.
        try {
            return dateObj.toLocaleDateString('zh-CN');
        } catch {
            return dateObj.toISOString().slice(0, 10);
        }
    }
}

export function renderLocaleOptions(selectedLocale: string): string {
    return Object.entries(SUPPORTED_LOCALES)
        .map(([val, label]) => `<option value="${val}" ${val === selectedLocale ? 'selected' : ''}>${label}</option>`)
        .join('');
}

export const ADMIN_LOCALE_COOKIE = 'edge_admin_locale';

const VISITOR_COMMON_LOCALES: Record<string, { common: Record<string, string>; editor: Record<string, string> }> = {
    'zh-CN': {
        common: {
            copy: '复制',
            copied: '已复制',
            copy_clipboard_success: '已复制到剪贴板！',
            loading: '加载中...',
            success: '操作成功',
            error: '操作失败',
            network_error: '网络连接异常',
            theme_switched_toast: '主题已切换为: {mode}',
            theme_system: '跟随系统',
            theme_light: '日间模式',
            theme_dark: '夜间模式',
            close: '关闭',
            confirm: '确定',
            cancel: '取消',
            fill_required: '请填写所有必填字段',
            powered_by_brand: 'Walnut Edge CMS',
            home: '首页'
        },
        editor: {
            password_gate_title: '受保护的内容',
            password_gate_desc: '此页面已开启密码访问保护，请输入访问密码后继续浏览。',
            password_gate_placeholder: '请输入访问密码',
            password_gate_submit: '验证并访问',
            password_gate_error: '访问密码错误，请重新输入。'
        }
    },
    'en-US': {
        common: {
            copy: 'Copy',
            copied: 'Copied',
            copy_clipboard_success: 'Copied to clipboard!',
            loading: 'Loading...',
            success: 'Success',
            error: 'Error',
            network_error: 'Network Connection Error',
            theme_switched_toast: 'Theme switched to: {mode}',
            theme_system: 'System',
            theme_light: 'Light',
            theme_dark: 'Dark',
            close: 'Close',
            confirm: 'Confirm',
            cancel: 'Cancel',
            fill_required: 'Please fill in all required fields',
            powered_by_brand: 'Walnut Edge CMS',
            home: 'Home'
        },
        editor: {
            password_gate_title: 'Protected Content',
            password_gate_desc: 'This page is password protected. Enter the access password to continue.',
            password_gate_placeholder: 'Enter access password',
            password_gate_submit: 'Unlock & View',
            password_gate_error: 'Incorrect password. Please try again.'
        }
    }
};

const localeLoadInFlight = new Map<string, Promise<void>>();

export async function loadAdminLocales(env?: any, targetLocale?: string): Promise<void> {
    const targetEnv = env || (typeof globalThis !== 'undefined' && (globalThis as any).__CF_ENV__);
    const langs: ReadonlyArray<'zh-CN' | 'en-US'> = targetLocale === 'en-US'
        ? ['en-US']
        : (targetLocale === 'zh-CN' ? ['zh-CN'] : ['zh-CN', 'en-US']);
    await Promise.all(langs.map(async (lang) => {
        if (ADMIN_LOCALES[lang] && Object.keys(ADMIN_LOCALES[lang]).length > 0) return;
        let inflight = localeLoadInFlight.get(lang);
        if (!inflight) {
            inflight = (async () => {
                const raw = await fetchAsset(`/locales/${lang}.json`, targetEnv);
                if (raw) {
                    try {
                        ADMIN_LOCALES[lang] = JSON.parse(raw);
                    } catch (e) {
                        console.warn(`[loadAdminLocales] Failed to parse ${lang}.json:`, e);
                    }
                }
            })().finally(() => {
                localeLoadInFlight.delete(lang);
            });
            localeLoadInFlight.set(lang, inflight);
        }
        await inflight;
    }));
}

export function getAdminLocale(c: Context): string {
    const cookieLocale = getCookie(c, ADMIN_LOCALE_COOKIE);
    if (cookieLocale && (cookieLocale === 'zh-CN' || cookieLocale === 'en-US' || Object.hasOwn(ADMIN_LOCALES, cookieLocale))) {
        return cookieLocale;
    }
    return 'zh-CN';
}

export function setAdminLocaleCookie(c: Context, locale: string): void {
    const isHttps = isSecureContext(c);
    setCookie(c, ADMIN_LOCALE_COOKIE, locale, {
        path: '/',
        secure: isHttps,
        sameSite: 'Lax',
        maxAge: 60 * 60 * 24 * 7,
    });
}

function ensureNodeSyncFallback(locale: string) {
    const proc = typeof globalThis !== 'undefined' ? (globalThis as any).process : undefined;
    if (proc && proc.versions?.node) {
        try {
            const fs = (globalThis as any).require ? (globalThis as any).require('fs') : undefined;
            const path = (globalThis as any).require ? (globalThis as any).require('path') : undefined;
            if (fs && path) {
                const targetLocale = locale || 'zh-CN';
                if (!ADMIN_LOCALES[targetLocale] || Object.keys(ADMIN_LOCALES[targetLocale]).length === 0) {
                    const filePath = path.resolve(proc.cwd(), `public/locales/${targetLocale}.json`);
                    if (fs.existsSync(filePath)) {
                        ADMIN_LOCALES[targetLocale] = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                    }
                }
            }
        } catch {}
    }
}

function getLoadedLocaleDict(locale: string): Record<string, any> {
    if (!ADMIN_LOCALES['zh-CN'] || Object.keys(ADMIN_LOCALES['zh-CN']).length === 0) {
        ensureNodeSyncFallback('zh-CN');
    }
    if (locale && (!ADMIN_LOCALES[locale] || Object.keys(ADMIN_LOCALES[locale]).length === 0)) {
        ensureNodeSyncFallback(locale);
    }
    return ADMIN_LOCALES[locale] || ADMIN_LOCALES['zh-CN'] || {};
}

export function t(locale: string, path: string, params?: Record<string, any>): string {
    const dict = getLoadedLocaleDict(locale);
    const parts = path.split('.');
    let current: any = dict;

    for (const part of parts) {
        if (current && typeof current === 'object' && part in current) {
            current = current[part];
        } else {
            const visitorFallbackDict = VISITOR_COMMON_LOCALES[locale] || VISITOR_COMMON_LOCALES['zh-CN'];
            let vCur: any = visitorFallbackDict;
            let foundVisitor = true;
            for (const fPart of parts) {
                if (vCur && typeof vCur === 'object' && fPart in vCur) {
                    vCur = vCur[fPart];
                } else {
                    foundVisitor = false;
                    break;
                }
            }
            if (foundVisitor && typeof vCur === 'string') {
                current = vCur;
                break;
            }
            let fallback: any = ADMIN_LOCALES['zh-CN'] || {};
            for (const fPart of parts) {
                if (fallback && typeof fallback === 'object' && fPart in fallback) {
                    fallback = fallback[fPart];
                } else {
                    return path;
                }
            }
            current = fallback;
            break;
        }
    }

    if (typeof current !== 'string') {
        return path;
    }

    if (params !== undefined && params !== null) {
        if (typeof params !== 'object' || Array.isArray(params)) {
            console.warn('[i18n] t() params must be a plain object, ignoring non-object value for key:', path);
        } else {
            return current.replace(/\{(\w+)\}/g, (_, key) => {
                return params[key] !== undefined ? String(params[key]) : `{${key}}`;
            });
        }
    }

    return current;
}

export function getAdminI18nSlice(locale: string = 'zh-CN', sectionOrSections?: string | string[]): Record<string, any> {
    const dict = getLoadedLocaleDict(locale);
    const sanitizeDictObj = (obj: Record<string, any>): Record<string, any> => {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(obj)) {
            if (typeof v === 'string' && (v.includes('<') || v.includes('>') || v.includes('"'))) {
                out[k] = v
                    .replace(/&(?!(?:amp|lt|gt|quot|#39);)/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;')
                    .replace(/"/g, '&quot;');
            } else {
                out[k] = v;
            }
        }
        return out;
    };

    const common = sanitizeDictObj(dict.common || {});
    const nav = sanitizeDictObj(dict.nav || {});

    const slice: Record<string, any> = {
        locale,
        common,
        nav,
        ...common,
        ...nav,
    };

    const sections = Array.isArray(sectionOrSections)
        ? sectionOrSections
        : (sectionOrSections ? [sectionOrSections] : []);

    const namespaceDicts: Record<string, Record<string, any>> = {
        common,
        nav
    };

    for (const sec of sections) {
        const rawSecDict = dict[sec];
        if (rawSecDict && typeof rawSecDict === 'object') {
            const secDict = sanitizeDictObj(rawSecDict);
            namespaceDicts[sec] = secDict;
            for (const [k, v] of Object.entries(secDict)) {
                slice[`${sec}_${k}`] = v;
                // Avoid flattening keys that match top-level namespace names (e.g. nav.pages overwriting pages).
                if (!(k in dict)) {
                    slice[k] = v;
                }
            }
        }
    }

    // Re-bind namespace objects last so flattened string keys cannot overwrite them.
    for (const [sec, sDict] of Object.entries(namespaceDicts)) {
        slice[sec] = sDict;
    }

    slice.t = (path: string, params?: Record<string, any>) => t(locale, path, params);
    slice.format = (str: string, params: Record<string, any>) => {
        return (str || '').replace(/\{(\w+)\}/g, (_, k) => params[k] !== undefined ? String(params[k]) : `{${k}}`);
    };

    return slice;
}

// Omit SSR-only namespaces (like nav) to keep the client HTML payload small.
export function getClientJsI18nSlice(
    locale: string = 'zh-CN',
    extraSections: string[] = []
): Record<string, any> {
    const dict = getLoadedLocaleDict(locale);
    const clientDict: Record<string, any> = {
        common: dict.common || {},
        preview: dict.preview || {},
        quick_actions: dict.quick_actions || {}
    };
    if (dict.settings?.theme_switched_toast) {
        clientDict.settings = { theme_switched_toast: dict.settings.theme_switched_toast };
    }
    for (const sec of extraSections) {
        if (sec && sec !== 'nav' && dict[sec] && typeof dict[sec] === 'object') {
            clientDict[sec] = dict[sec];
        }
    }
    return clientDict;
}

const PUBLIC_VISITOR_COMMON_KEYS = [
    'copy',
    'copied',
    'copy_clipboard_success',
    'loading',
    'success',
    'error',
    'network_error',
    'theme_switched_toast',
    'theme_system',
    'theme_light',
    'theme_dark',
    'close',
    'confirm',
    'cancel'
] as const;

const VISITOR_EXCLUDED_SLICE_KEYS = new Set([
    'nav', 't', 'format', 'editor', 'admin', 'quick_actions',
    'settings', 'setup', 'login', 'dashboard', 'articles', 'pages',
    'micro', 'datasets', 'schemas', 'media', 'themes', 'trash',
    'users', 'audit', 'logs', 'tasks', 'webhooks', 'profile',
    'connect', 'content_transfer'
]);

// Inline JSON script avoids extra network round-trips and prevents FOUC.
export function getInlineI18nScript(
    locale = 'zh-CN',
    clientSlice?: Record<string, any>,
    brandReplacement?: string,
    options?: { visitorOnly?: boolean }
): string {
    const loadedDict = (ADMIN_LOCALES[locale] && Object.keys(ADMIN_LOCALES[locale]).length > 0)
        ? ADMIN_LOCALES[locale]
        : (ADMIN_LOCALES['zh-CN'] && Object.keys(ADMIN_LOCALES['zh-CN']).length > 0 ? ADMIN_LOCALES['zh-CN'] : null);
    const full = options?.visitorOnly
        ? (loadedDict || VISITOR_COMMON_LOCALES[locale] || VISITOR_COMMON_LOCALES['zh-CN'])
        : (loadedDict || {});
    let commonPayload: Record<string, any> = full.common || {};
    if (options?.visitorOnly) {
        const visitorBase = VISITOR_COMMON_LOCALES[locale]?.common || VISITOR_COMMON_LOCALES['zh-CN'].common;
        const filteredCommon: Record<string, string> = {};
        for (const key of PUBLIC_VISITOR_COMMON_KEYS) {
            const val = full.common?.[key] ?? visitorBase[key];
            if (typeof val === 'string' && val) filteredCommon[key] = val;
        }
        const fillReq = full.common?.fill_required ?? (full as Record<string, any>).forms?.fill_required ?? visitorBase.fill_required;
        if (typeof fillReq === 'string' && fillReq) {
            filteredCommon.fill_required = fillReq;
        }
        commonPayload = filteredCommon;
    }

    const base: Record<string, any> = { common: commonPayload };
    if (clientSlice) {
        for (const [k, v] of Object.entries(clientSlice)) {
            if (options?.visitorOnly && VISITOR_EXCLUDED_SLICE_KEYS.has(k)) continue;
            if (v && typeof v === 'object' && !Array.isArray(v) && k !== 'nav' && k !== 't' && k !== 'format') {
                base[k] = v;
            }
        }
    }
    const payload = brandReplacement ? replaceBrandInValue(base, brandReplacement) : base;
    const json = JSON.stringify(payload)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\//g, '\\u002f')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    return `<script id="edge-i18n-dict" type="application/json">${json}</script>`;
}

export function resolveGlobalLocaleValue(loc: string, key: string): any {
    if (key.includes('.')) {
        const val = t(loc, key);
        return val !== key ? val : undefined;
    }
    const dict = ADMIN_LOCALES[loc] || ADMIN_LOCALES['zh-CN'] || {};
    return dict[key] ?? dict.common?.[key] ?? dict.nav?.[key];
}

export interface TimezoneOption {
    value: string;
    labelZh: string;
    labelEn: string;
}

const UTC_HOUR_OFFSETS = [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] as const;

export const SUPPORTED_TIMEZONES: TimezoneOption[] = UTC_HOUR_OFFSETS.map((h) => {
    const sign = h > 0 ? '+' : (h < 0 ? '-' : '');
    const abs = String(Math.abs(h)).padStart(2, '0');
    const value = h === 0 ? 'UTC' : `${sign}${abs}:00`;
    const label = h === 0 ? 'UTC+0' : `UTC${sign}${h}`;
    return { value, labelZh: label, labelEn: label };
});

export function normalizeTimezoneOptionValue(rawTz?: string): string {
    const tz = (rawTz || '').trim();
    if (!tz) return 'UTC';
    if (SUPPORTED_TIMEZONES.some(o => o.value === tz)) return tz;
    const offsetLabel = formatTimezoneOffsetLabel(tz);
    const m = offsetLabel.match(/^UTC([+-])(\d{1,2})(?::(\d{2}))?$/);
    if (m) {
        const hrs = Number(m[2]);
        if (hrs === 0) return 'UTC';
        return `${m[1]}${String(hrs).padStart(2, '0')}:00`;
    }
    return 'UTC';
}

export function getSiteTimezone(site?: any | null): string {
    if (!site) return 'UTC';
    let settings = site.settings;
    if (typeof settings === 'string') {
        try {
            settings = JSON.parse(settings);
        } catch {
            settings = {};
        }
    }
    return (settings && settings.timezone) || 'UTC';
}

export function getUserTimezone(user?: any | null, site?: any | null): string {
    if (user) {
        let meta = user.metadata;
        if (typeof meta === 'string') {
            try {
                meta = JSON.parse(meta);
            } catch {
                meta = {};
            }
        }
        if (meta && typeof meta === 'object' && meta.timezone && meta.timezone !== 'auto') {
            return String(meta.timezone);
        }
    }
    return getSiteTimezone(site);
}

export function formatTimezoneOffsetLabel(timeZone = 'UTC'): string {
    const trimmed = (timeZone || '').trim();
    const fixedMatch = trimmed.match(/^([+-])(\d{2}):(\d{2})$/);
    if (fixedMatch) {
        const sign = fixedMatch[1];
        const hrs = Number(fixedMatch[2]);
        return hrs === 0 ? 'UTC+0' : `UTC${sign}${hrs}`;
    }
    if (trimmed === 'UTC' || trimmed === 'GMT') return 'UTC+0';
    try {
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: trimmed,
            timeZoneName: 'shortOffset'
        }).formatToParts(now);
        const tzPart = parts.find(p => p.type === 'timeZoneName')?.value || '';
        if (tzPart.startsWith('GMT')) {
            const offset = tzPart.slice(3);
            return offset ? `UTC${offset}` : 'UTC+0';
        }
        return tzPart || 'UTC+0';
    } catch {
        return 'UTC+0';
    }
}

export function formatSiteDateTime(
    dateStrOrNum?: string | number | Date | null,
    locale = 'zh-CN',
    timeZone = 'UTC'
): string {
    if (!dateStrOrNum) return '';
    try {
        const d = parseUtcDate(dateStrOrNum);
        if (!d) return String(dateStrOrNum);
        return new Intl.DateTimeFormat(locale, {
            timeZone: timeZone || 'UTC',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        }).format(d);
    } catch {
        const d = parseUtcDate(dateStrOrNum);
        return d ? d.toLocaleString(locale) : String(dateStrOrNum);
    }
}

export function formatRelativeOrShortTime(
    dateStrOrNum?: string | number | Date | null,
    locale = 'zh-CN',
    timeZone = 'UTC'
): { short: string; full: string } {
    if (!dateStrOrNum) return { short: '-', full: '-' };
    const full = formatSiteDateTime(dateStrOrNum, locale, timeZone);
    const parsed = parseUtcDate(dateStrOrNum);
    if (!parsed) return { short: full, full };
    const diffMs = Math.max(0, Date.now() - parsed.getTime());
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return { short: t(locale, 'dashboard.time_just_now'), full };
    if (diffMin < 60) return { short: t(locale, 'dashboard.time_minutes_ago', { count: diffMin }), full };
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return { short: t(locale, 'dashboard.time_hours_ago', { count: diffHr }), full };
    try {
        const fmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: timeZone || 'UTC',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).format(parsed);
        return { short: fmt.replace(',', ''), full };
    } catch {
        return { short: full, full };
    }
}

function getZoneParts(d: Date, timeZone = 'UTC'): { year: string; month: string; day: string; hour: string; minute: string; second: string } {
    const tz = (timeZone || 'UTC').trim() || 'UTC';
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(d);
        const pick = (type: string) => parts.find((p) => p.type === type)?.value || '';
        const hourRaw = pick('hour');
        return {
            year: pick('year'),
            month: pick('month'),
            day: pick('day'),
            hour: hourRaw === '24' ? '00' : hourRaw,
            minute: pick('minute'),
            second: pick('second')
        };
    } catch {
        const iso = d.toISOString();
        return {
            year: iso.slice(0, 4),
            month: iso.slice(5, 7),
            day: iso.slice(8, 10),
            hour: iso.slice(11, 13),
            minute: iso.slice(14, 16),
            second: iso.slice(17, 19)
        };
    }
}

/** Format a stored timestamp as YYYY-MM-DDTHH:mm in the user/site timezone for <input type="datetime-local">. */
export function formatDateTimeLocalInZone(raw: unknown, timeZone = 'UTC'): string {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return s;
    const parsed = parseUtcDate(s);
    if (!parsed) return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) ? s.slice(0, 16) : '';
    const p = getZoneParts(parsed, timeZone);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Format a stored timestamp into a YYYY-MM-DD HH hour bucket in the user/site timezone. */
export function formatHourBucketInZone(raw: unknown, timeZone = 'UTC'): string {
    const s = String(raw || '').trim();
    if (!s) return '';
    const parsed = parseUtcDate(s);
    if (!parsed) return s.slice(0, 13).replace('T', ' ');
    const p = getZoneParts(parsed, timeZone);
    return `${p.year}-${p.month}-${p.day} ${p.hour}`;
}

function parseOffsetMinutes(timeZone: string): number | null {
    const tz = timeZone.trim();
    if (tz === 'UTC' || tz === 'GMT' || tz === 'Z') return 0;
    const m = tz.match(/^([+-])(\d{2}):(\d{2})$/);
    if (!m) return null;
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/** Convert naive datetime-local wall clock strings (interpreted in timeZone) or ISO timestamps into UTC ISO strings. */
export function parseDateTimeLocalInZoneToUtcIso(raw: unknown, timeZone = 'UTC'): string | undefined {
    const s = String(raw || '').trim();
    if (!s) return undefined;
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
        const ts = Date.parse(s);
        return Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
    }
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
    if (!m) {
        const ts = Date.parse(s);
        return Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
    }
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6] || 0);
    const ms = Number((m[7] || '0').padEnd(3, '0'));
    const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);

    const tz = (timeZone || 'UTC').trim() || 'UTC';
    const fixedOffsetMin = parseOffsetMinutes(tz);
    if (fixedOffsetMin !== null) {
        return new Date(wallUtcMs - fixedOffsetMin * 60_000).toISOString();
    }

    try {
        const readWallAsUtc = (utcMs: number): number => {
            const p = getZoneParts(new Date(utcMs), tz);
            return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second), ms);
        };
        const guess1 = wallUtcMs - (readWallAsUtc(wallUtcMs) - wallUtcMs);
        const guess2 = guess1 - (readWallAsUtc(guess1) - wallUtcMs);
        return new Date(guess2).toISOString();
    } catch {
        return new Date(wallUtcMs).toISOString();
    }
}

