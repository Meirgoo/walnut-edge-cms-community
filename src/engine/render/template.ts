import { formatSafeLocaleDate, buildLocalizedRoutePath, resolveGlobalLocaleValue } from '../core/i18n';
import { fetchAsset } from '../core/assets';
import { ENGINE_CORE_VERSION } from '../version';

export { fetchAsset };

let globalLocaleResolver: ((locale: string, key: string) => any) | null = resolveGlobalLocaleValue;
export function setGlobalLocaleResolver(fn: ((locale: string, key: string) => any) | null): void {
    globalLocaleResolver = fn || resolveGlobalLocaleValue;
}

export function sweepTemplateVariables(html: string): string {
    if (!html || typeof html !== 'string') return '';
    return html.replace(/\{\{\{?[#/]?[\w@.-]+(?:\s+[\w@.-]+)?\}?\}\}/g, '');
}

function resolvePath(obj: Record<string, any>, path: string): any {
    if (!obj || typeof obj !== 'object') return undefined;
    if (path === '__proto__' || path === 'constructor' || path === 'prototype') return undefined;
    if (Object.hasOwn(obj, path)) return obj[path];
    const parts = path.split('.');
    if (parts.length > 1) {
        let curr: any = obj;
        for (const part of parts) {
            if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
            if (curr && typeof curr === 'object' && Object.hasOwn(curr, part)) {
                curr = curr[part];
            } else {
                return undefined;
            }
        }
        return curr;
    }
    for (const sub of Object.values(obj)) {
        if (sub && typeof sub === 'object' && !Array.isArray(sub) && Object.hasOwn(sub, path)) {
            return sub[path];
        }
    }
    return undefined;
}

function stripProtoKeys(obj: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
            out[k] = v;
        }
    }
    return out;
}

function expandLoopItemScope(parentValues: Record<string, any>, item: any, idx: number): Record<string, any> {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
        let metaObj: Record<string, any> = {};
        if (typeof item.metadata === 'string') {
            try { metaObj = JSON.parse(item.metadata) || {}; } catch {}
        } else if (item.metadata && typeof item.metadata === 'object') {
            metaObj = item.metadata;
        }
        const safeMeta = stripProtoKeys(metaObj);
        const safeFields = (safeMeta.fields && typeof safeMeta.fields === 'object') ? stripProtoKeys(safeMeta.fields) : {};
        const safeItem = stripProtoKeys(item);
        const itemSlug = String(item.slug || '');
        const siteDefaultLocale = String(parentValues.site?.default_locale || parentValues.default_locale || 'zh-CN');
        const targetLocale = String(item.locale || parentValues.locale || parentValues.page?.locale || siteDefaultLocale);
        const isNonRoutedItem = item.type === 'micro' || item.kind === 'micro' || item.type === 'dataset' || item.collection_id !== undefined || item.schema_slug !== undefined;
        const itemUrl = item.url !== undefined
            ? item.url
            : (item.href !== undefined
                ? item.href
                : (isNonRoutedItem ? '' : (itemSlug ? (itemSlug.startsWith('/') ? itemSlug : buildLocalizedRoutePath(itemSlug, targetLocale, siteDefaultLocale)) : '')));
        const itemText = item.text || item.label || item.title || item.name || itemSlug || '';
        const itemLocale = String(parentValues.locale || 'zh-CN');
        const publishedDate = item.published_date || (item.published_at ? formatSafeLocaleDate(item.published_at, itemLocale) : '');
        const rawProg = item.progress !== undefined ? item.progress : (safeMeta.progress !== undefined ? safeMeta.progress : (item.maturity || safeMeta.maturity || ''));
        const itemProgress = (rawProg && rawProg !== 'none') ? String(rawProg).trim() : '';
        const itemFolder = item.folder || safeMeta.folder || safeFields.folder || '';
        const resolvedTitle = item.title !== undefined ? item.title : (item.text || item.label || item.name || '');
        const itemAuthor = item.author || safeMeta.author || safeFields.author || '';
        const itemTags = item.tags ?? safeMeta.tags ?? [];
        const itemCategory = item.category ?? safeMeta.category ?? '';
        return {
            ...parentValues,
            ...safeMeta,
            ...safeFields,
            ...safeItem,
            url: itemUrl,
            href: itemUrl,
            text: itemText,
            label: item.label || itemText,
            title: resolvedTitle,
            description: item.description || item.summary || '',
            summary: item.summary || item.description || '',
            published_date: publishedDate,
            author: itemAuthor,
            tags: itemTags,
            category: itemCategory,
            maturity: item.maturity || safeMeta.maturity || 'none',
            progress: itemProgress,
            folder: itemFolder,
            this: { ...safeMeta, ...safeFields, ...safeItem, url: itemUrl, text: itemText, progress: itemProgress, folder: itemFolder },
            '@index': idx,
            index: idx
        };
    }
    return {
        ...parentValues,
        this: item,
        '@index': idx,
        index: idx
    };
}

function renderBalancedBlocks(
    tpl: string,
    values: Record<string, any>,
    sweep: boolean,
    i18nSlice?: Record<string, any>
): string {
    const IF_OPEN = '{{#if ';
    const IF_CLOSE = '{{/if}}';
    const ELSE_TAG = '{{else}}';
    const EACH_OPEN = '{{#each ';
    const EACH_CLOSE = '{{/each}}';
    if (!tpl.includes(IF_OPEN) && !tpl.includes(EACH_OPEN)) return tpl;

    let result = '';
    let curr = 0;

    while (curr < tpl.length) {
        const nextIf = tpl.indexOf(IF_OPEN, curr);
        const nextEach = tpl.indexOf(EACH_OPEN, curr);
        if (nextIf === -1 && nextEach === -1) {
            result += tpl.slice(curr);
            break;
        }

        const isEach = nextEach !== -1 && (nextIf === -1 || nextEach < nextIf);
        const startIndex = isEach ? nextEach : nextIf;
        result += tpl.slice(curr, startIndex);

        const openTag = isEach ? EACH_OPEN : IF_OPEN;
        const closeTag = isEach ? EACH_CLOSE : IF_CLOSE;
        const tagClose = tpl.indexOf('}}', startIndex);
        if (tagClose === -1) {
            result += tpl.slice(startIndex);
            break;
        }

        const exprKey = tpl.slice(startIndex + openTag.length, tagClose).trim();
        let depth = 1;
        let scan = tagClose + 2;
        let elseIndex = -1;

        while (scan < tpl.length && depth > 0) {
            const innerOpen = tpl.indexOf(openTag, scan);
            const innerClose = tpl.indexOf(closeTag, scan);
            const innerElse = (!isEach && depth === 1) ? tpl.indexOf(ELSE_TAG, scan) : -1;

            let nextEvent = -1;
            let eventType: 'open' | 'close' | 'else' = 'close';
            if (innerClose !== -1) {
                nextEvent = innerClose;
                eventType = 'close';
            }
            if (innerOpen !== -1 && (nextEvent === -1 || innerOpen < nextEvent)) {
                nextEvent = innerOpen;
                eventType = 'open';
            }
            if (innerElse !== -1 && (nextEvent === -1 || innerElse < nextEvent)) {
                nextEvent = innerElse;
                eventType = 'else';
            }
            if (nextEvent === -1) {
                scan = tpl.length;
                break;
            }

            if (eventType === 'open') {
                depth++;
                scan = innerOpen + openTag.length;
            } else if (eventType === 'else') {
                if (elseIndex === -1) elseIndex = innerElse;
                scan = innerElse + ELSE_TAG.length;
            } else {
                depth--;
                if (depth === 0) {
                    if (isEach) {
                        const innerBody = tpl.slice(tagClose + 2, innerClose);
                        let rawList = resolvePath(values, exprKey);
                        if (typeof rawList === 'string' && rawList.trim().startsWith('[')) {
                            try { rawList = JSON.parse(rawList); } catch {}
                        }
                        if (Array.isArray(rawList) && rawList.length > 0) {
                            result += rawList.map((item, idx) => {
                                const itemScope = expandLoopItemScope(values, item, idx);
                                return renderTemplateInternal(innerBody, itemScope, sweep, i18nSlice);
                            }).join('\n');
                        }
                    } else {
                        const condVal = resolvePath(values, exprKey);
                        const isTruthy = Array.isArray(condVal)
                            ? condVal.length > 0
                            : Boolean(condVal !== undefined && condVal !== null && condVal !== '' && condVal !== false && condVal !== 'false' && condVal !== 0 && condVal !== '0');
                        if (elseIndex !== -1) {
                            const thenPart = tpl.slice(tagClose + 2, elseIndex);
                            const elsePart = tpl.slice(elseIndex + ELSE_TAG.length, innerClose);
                            result += isTruthy
                                ? renderTemplateInternal(thenPart, values, sweep, i18nSlice)
                                : renderTemplateInternal(elsePart, values, sweep, i18nSlice);
                        } else {
                            const innerBody = tpl.slice(tagClose + 2, innerClose);
                            result += isTruthy ? renderTemplateInternal(innerBody, values, sweep, i18nSlice) : '';
                        }
                    }
                    curr = innerClose + closeTag.length;
                    break;
                }
                scan = innerClose + closeTag.length;
            }
        }

        if (depth > 0) {
            result += tpl.slice(startIndex);
            break;
        }
    }

    return result;
}

const encodeLiteralBraces = (str: string) => str.replace(/\{\{/g, '\x00WALNUT_TPL_LB\x00').replace(/\}\}/g, '\x00WALNUT_TPL_RB\x00');

function renderTemplateInternal(
    tpl: string,
    values: Record<string, any> = {},
    sweep = true,
    i18nSlice?: Record<string, any>
): string {
    if (!tpl || typeof tpl !== 'string') return '';

    let processedTpl = renderBalancedBlocks(tpl, values, sweep, i18nSlice);

    processedTpl = processedTpl.replace(/\{\{\{([\w@.-]+)\}\}\}/g, (match, key) => {
        let val = resolvePath(values, key);
        if (val === undefined || val === null) {
            return sweep ? '' : match;
        }
        return (typeof val === 'object' || typeof val === 'function') ? '' : encodeLiteralBraces(String(val));
    });

    const escapeI18nHtml = (str: string) => str
        .replace(/&(?!(?:amp|lt|gt|quot|#39);)/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    return processedTpl.replace(/\{\{([\w@.-]+)\}\}/g, (match, key) => {
        let val = resolvePath(values, key);
        if ((val === undefined || val === null) && key === 'engine_version') {
            val = ENGINE_CORE_VERSION;
        }
        let fromI18n = false;
        if (val === undefined || val === null) {
            if (i18nSlice && typeof i18nSlice === 'object') {
                val = resolvePath(i18nSlice, key);
                if (val === undefined || val === null) {
                    for (const ns of Object.keys(i18nSlice)) {
                        const sub = i18nSlice[ns];
                        if (sub && typeof sub === 'object' && key in sub) {
                            val = sub[key];
                            break;
                        }
                    }
                }
                if (val !== undefined && val !== null) {
                    fromI18n = true;
                }
            }
        } else if (
            key.startsWith('i18n.') ||
            (i18nSlice && typeof i18nSlice === 'object' && key in i18nSlice && val === i18nSlice[key])
        ) {
            fromI18n = true;
        }

        if ((val === undefined || val === null) && globalLocaleResolver) {
            const loc = String(values.locale || (i18nSlice && i18nSlice.locale) || 'zh-CN');
            val = globalLocaleResolver(loc, key);
            if (val !== undefined && val !== null) {
                fromI18n = true;
            }
        }

        if (val !== undefined && val !== null) {
            if (typeof val === 'object' || typeof val === 'function') {
                return '';
            }
            const strVal = String(val);
            if (fromI18n && !key.endsWith('preview_prompt')) {
                return encodeLiteralBraces(escapeI18nHtml(strVal));
            }
            return encodeLiteralBraces(strVal);
        }
        return sweep ? '' : match;
    });
}

export function renderTemplate(
    tpl: string,
    values: Record<string, any> = {},
    sweepOrSlice: boolean | Record<string, any> = true,
    maybeSlice?: Record<string, any>
): string {
    if (!tpl || typeof tpl !== 'string') return '';

    let sweep = true;
    let i18nSlice: Record<string, any> | undefined = undefined;

    if (typeof sweepOrSlice === 'boolean') {
        sweep = sweepOrSlice;
        i18nSlice = maybeSlice || values._i18n || values.i18nSlice || values.__i18n;
    } else if (typeof sweepOrSlice === 'object' && sweepOrSlice !== null) {
        sweep = true;
        i18nSlice = sweepOrSlice;
    } else {
        i18nSlice = maybeSlice || values._i18n || values.i18nSlice || values.__i18n;
    }

    let result = renderTemplateInternal(tpl, values, sweep, i18nSlice);
    if (sweep) {
        result = sweepTemplateVariables(result);
    }

    return result
        .replace(/\x00WALNUT_TPL_LB\x00/g, '{{')
        .replace(/\x00WALNUT_TPL_RB\x00/g, '}}');
}
