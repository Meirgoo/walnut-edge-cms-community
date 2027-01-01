import {
    normalizeLocaleCode,
    getLocaleShortPrefix
} from './locale-utils';
import { replaceBrandInValue } from './utils';

export type AdminTranslationDict = Record<string, any>;

// Shared runtime map populated lazily by i18n.ts loadAdminLocales() when admin routes run.
export const ADMIN_LOCALES: Record<string, AdminTranslationDict> = {
    'zh-CN': {},
    'en-US': {},
};

export const VISITOR_COMMON_LOCALES: Record<string, { common: Record<string, string>; editor: Record<string, string> }> = {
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

let adminSyncFallbackLoader: ((locale: string) => void) | null = null;

export function registerAdminLocaleSyncLoader(fn: (locale: string) => void): void {
    adminSyncFallbackLoader = fn;
}

export function getLoadedLocaleDict(locale: string): Record<string, any> {
    if (adminSyncFallbackLoader) {
        if (!ADMIN_LOCALES['zh-CN'] || Object.keys(ADMIN_LOCALES['zh-CN']).length === 0) {
            adminSyncFallbackLoader('zh-CN');
        }
        if (locale && (!ADMIN_LOCALES[locale] || Object.keys(ADMIN_LOCALES[locale]).length === 0)) {
            adminSyncFallbackLoader(locale);
        }
    }
    return ADMIN_LOCALES[locale] || ADMIN_LOCALES['zh-CN'] || {};
}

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
