import { formatSafeLocaleDate, buildLocalizedRoutePath, resolveGlobalLocaleValue } from '../core/i18n';
import { fetchAsset } from '../core/assets';
import { ENGINE_CORE_VERSION } from '../version';
import { COMMERCIAL_BUNDLE_SRC_HASH } from '../core/crypto/commercial-bundle.enc';
import { rewriteStaticAssetVersions } from '../../shared/asset-versions';

export { fetchAsset };

let globalLocaleResolver: ((locale: string, key: string) => any) | null = resolveGlobalLocaleValue;
export function setGlobalLocaleResolver(fn: ((locale: string, key: string) => any) | null): void {
    globalLocaleResolver = fn || resolveGlobalLocaleValue;
}

export function sweepTemplateVariables(html: string): string {
    if (!html || typeof html !== 'string') return '';
    return html.replace(/\{\{\{?[#/]?[\w@.-]+(?:\s+[\w@.-]+)?\}?\}\}/g, '');
}

const MAX_EACH_DEPTH = 2;
const MAX_INNER_LOOP_ITEMS = 50;
const MAX_TOTAL_LOOP_ITERATIONS = 1000;

interface RenderLoopState {
    eachDepth: number;
    budget: { totalLoopIterations: number };
}

function isPlainRecord(val: unknown): val is Record<string, any> {
    return !!val && typeof val === 'object' && !Array.isArray(val);
}

function resolvePathStrict(obj: Record<string, any>, path: string): any {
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
    return undefined;
}

function resolvePath(obj: Record<string, any>, path: string): any {
    const direct = resolvePathStrict(obj, path);
    if (direct !== undefined || path.includes('.') || !obj || typeof obj !== 'object' || Object.hasOwn(obj, path)) {
        return direct;
    }
    for (const sub of Object.values(obj)) {
        if (sub && typeof sub === 'object' && !Array.isArray(sub) && Object.hasOwn(sub, path)) {
            return sub[path];
        }
    }
    return undefined;
}

// Restrict nested {{#each}} source lookups strictly to the current item's own flattened scope so missing fields never bleed into outer lists.
function resolveLoopSourcePath(values: Record<string, any>, exprKey: string, eachDepth: number): any {
    if (eachDepth <= 0) {
        return resolvePath(values, exprKey);
    }
    const ownScope = values._ownLoopScope;
    if (Array.isArray(ownScope) && exprKey === 'this') {
        return ownScope;
    }
    if (!isPlainRecord(ownScope)) return undefined;
    const cleanKey = exprKey.startsWith('this.') ? exprKey.slice(5) : exprKey;
    if (!cleanKey || cleanKey === 'this') return undefined;
    return resolvePathStrict(ownScope, cleanKey);
}

const SINGLE_COMPARISON_RE = /^\s*([\w@.-]+)\s*(==|!=)\s*(?:"([^"]*)"|'([^']*)'|(true|false)|(-?\d+(?:\.\d+)?))\s*$/;
const SIMPLE_PATH_RE = /^[\w@.-]+$/;

function evaluateTemplateCondition(expr: string, values: Record<string, any>): { valid: boolean; result: boolean } {
    const trimmed = expr.trim();
    const cmpMatch = trimmed.match(SINGLE_COMPARISON_RE);
    if (cmpMatch) {
        const leftRaw = resolvePath(values, cmpMatch[1]);
        const leftStr = (leftRaw === undefined || leftRaw === null || typeof leftRaw === 'object' || typeof leftRaw === 'function')
            ? ''
            : String(leftRaw);
        const lit = cmpMatch[3] ?? cmpMatch[4] ?? cmpMatch[5] ?? cmpMatch[6] ?? '';
        const matched = cmpMatch[2] === '==' ? leftStr === lit : leftStr !== lit;
        return { valid: true, result: matched };
    }
    if (!SIMPLE_PATH_RE.test(trimmed)) {
        return { valid: false, result: false };
    }
    const condVal = resolvePath(values, trimmed);
    const isTruthy = Array.isArray(condVal)
        ? condVal.length > 0
        : Boolean(condVal !== undefined && condVal !== null && condVal !== '' && condVal !== false && condVal !== 'false' && condVal !== 0 && condVal !== '0');
    return { valid: true, result: isTruthy };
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

const SCALAR_ITEM_SHADOW_KEYS = [
    'url', 'href', 'title', 'text', 'label', 'summary', 'description',
    'slug', 'category', 'progress', 'published_date', 'published_at',
    'author', 'tags', 'id', 'cover_image', 'badge', 'locale'
];

function expandLoopItemScope(parentValues: Record<string, any>, item: any, idx: number, len: number): Record<string, any> {
    const loopMeta = {
        '@index': idx,
        index: idx,
        '@first': idx === 0,
        '@last': idx === len - 1
    };
    if (isPlainRecord(item)) {
        let metaObj: Record<string, any> = {};
        if (typeof item.metadata === 'string') {
            try { metaObj = JSON.parse(item.metadata) || {}; } catch {}
        } else if (isPlainRecord(item.metadata)) {
            metaObj = item.metadata;
        }
        const safeMeta = stripProtoKeys(metaObj);
        const safeFields = isPlainRecord(safeMeta.fields) ? stripProtoKeys(safeMeta.fields) : {};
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
        const rawProg = item.progress !== undefined ? item.progress : (safeMeta.progress !== undefined ? safeMeta.progress : '');
        const itemProgress = (rawProg && rawProg !== 'none') ? String(rawProg).trim() : '';
        const resolvedTitle = item.title !== undefined ? item.title : (item.text || item.label || item.name || '');
        const itemAuthor = item.author || safeMeta.author || safeFields.author || '';
        const itemTags = item.tags ?? safeMeta.tags ?? [];
        const itemCategory = item.category ?? safeMeta.category ?? '';
        const ownItemScope: Record<string, any> = {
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
            published_at: item.published_at || safeItem.published_at || safeMeta.published_at || '',
            author: itemAuthor,
            tags: itemTags,
            category: itemCategory,
            progress: itemProgress
        };
        const shadowedParentKeys: Record<string, undefined> = {};
        if (isPlainRecord(parentValues._ownLoopScope)) {
            for (const k of SCALAR_ITEM_SHADOW_KEYS) {
                shadowedParentKeys[k] = undefined;
            }
            for (const k of Object.keys(parentValues._ownLoopScope)) {
                if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
                    shadowedParentKeys[k] = undefined;
                }
            }
        }
        return {
            ...parentValues,
            ...shadowedParentKeys,
            ...ownItemScope,
            this: ownItemScope,
            _ownLoopScope: ownItemScope,
            ...loopMeta
        };
    }

    // Shadow outer item keys on scalar elements so inner {{title}}/{{url}} stays empty instead of impersonating the parent row, while keeping site/page/i18n readable.
    const shadowedKeys: Record<string, undefined> = {};
    for (const k of SCALAR_ITEM_SHADOW_KEYS) {
        shadowedKeys[k] = undefined;
    }
    if (isPlainRecord(parentValues._ownLoopScope)) {
        for (const k of Object.keys(parentValues._ownLoopScope)) {
            if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
                shadowedKeys[k] = undefined;
            }
        }
    }
    return {
        ...parentValues,
        ...shadowedKeys,
        this: item,
        _ownLoopScope: Array.isArray(item) ? item : null,
        ...loopMeta
    };
}

function renderBalancedBlocks(
    tpl: string,
    values: Record<string, any>,
    sweep: boolean,
    i18nSlice: Record<string, any> | undefined,
    state: RenderLoopState
): string {
    const IF_OPEN = '{{#if ';
    const IF_CLOSE = '{{/if}}';
    const UNLESS_OPEN = '{{#unless ';
    const UNLESS_CLOSE = '{{/unless}}';
    const ELSE_TAG = '{{else}}';
    const ELSE_IF_OPEN = '{{else if ';
    const EACH_OPEN = '{{#each ';
    const EACH_CLOSE = '{{/each}}';
    if (!tpl.includes(IF_OPEN) && !tpl.includes(UNLESS_OPEN) && !tpl.includes(EACH_OPEN)) return tpl;

    let result = '';
    let curr = 0;

    while (curr < tpl.length) {
        const nextIf = tpl.indexOf(IF_OPEN, curr);
        const nextUnless = tpl.indexOf(UNLESS_OPEN, curr);
        const nextEach = tpl.indexOf(EACH_OPEN, curr);
        if (nextIf === -1 && nextUnless === -1 && nextEach === -1) {
            result += tpl.slice(curr);
            break;
        }

        let blockKind: 'if' | 'unless' | 'each' = 'if';
        let startIndex = nextIf;
        if (nextUnless !== -1 && (startIndex === -1 || nextUnless < startIndex)) {
            blockKind = 'unless';
            startIndex = nextUnless;
        }
        if (nextEach !== -1 && (startIndex === -1 || nextEach < startIndex)) {
            blockKind = 'each';
            startIndex = nextEach;
        }
        result += tpl.slice(curr, startIndex);

        const openTag = blockKind === 'each' ? EACH_OPEN : (blockKind === 'unless' ? UNLESS_OPEN : IF_OPEN);
        const closeTag = blockKind === 'each' ? EACH_CLOSE : (blockKind === 'unless' ? UNLESS_CLOSE : IF_CLOSE);
        const tagClose = tpl.indexOf('}}', startIndex);
        if (tagClose === -1) {
            result += tpl.slice(startIndex);
            break;
        }

        const exprKey = tpl.slice(startIndex + openTag.length, tagClose).trim();
        const blockStack: Array<'if' | 'unless' | 'each'> = [blockKind];
        let scan = tagClose + 2;
        let elseIndex = -1;
        let matchedOuterClose = -1;
        const ifBranches: Array<{ condExpr: string; bodyStart: number; condTagStart: number }> = blockKind === 'if'
            ? [{ condExpr: exprKey, bodyStart: tagClose + 2, condTagStart: startIndex }]
            : [];

        while (scan < tpl.length && blockStack.length > 0) {
            const topKind = blockStack[blockStack.length - 1];
            const candEvents: Array<{ pos: number; type: 'open_if' | 'open_unless' | 'open_each' | 'close_if' | 'close_unless' | 'close_each' | 'else' | 'else_if' }> = [];
            const pushIfFound = (pos: number, type: (typeof candEvents)[number]['type']) => {
                if (pos !== -1) candEvents.push({ pos, type });
            };
            pushIfFound(tpl.indexOf(IF_OPEN, scan), 'open_if');
            pushIfFound(tpl.indexOf(UNLESS_OPEN, scan), 'open_unless');
            pushIfFound(tpl.indexOf(EACH_OPEN, scan), 'open_each');
            pushIfFound(tpl.indexOf(IF_CLOSE, scan), 'close_if');
            pushIfFound(tpl.indexOf(UNLESS_CLOSE, scan), 'close_unless');
            pushIfFound(tpl.indexOf(EACH_CLOSE, scan), 'close_each');
            if (blockKind !== 'each' && blockStack.length === 1 && elseIndex === -1) {
                pushIfFound(tpl.indexOf(ELSE_TAG, scan), 'else');
                if (blockKind === 'if') {
                    pushIfFound(tpl.indexOf(ELSE_IF_OPEN, scan), 'else_if');
                }
            }
            if (candEvents.length === 0) {
                scan = tpl.length;
                break;
            }
            candEvents.sort((a, b) => a.pos - b.pos);
            const ev = candEvents[0];

            if (ev.type === 'open_if') {
                blockStack.push('if');
                scan = ev.pos + IF_OPEN.length;
            } else if (ev.type === 'open_unless') {
                blockStack.push('unless');
                scan = ev.pos + UNLESS_OPEN.length;
            } else if (ev.type === 'open_each') {
                blockStack.push('each');
                scan = ev.pos + EACH_OPEN.length;
            } else if (ev.type === 'else_if') {
                const elseIfEnd = tpl.indexOf('}}', ev.pos);
                if (elseIfEnd === -1) {
                    scan = tpl.length;
                    break;
                }
                ifBranches.push({
                    condExpr: tpl.slice(ev.pos + ELSE_IF_OPEN.length, elseIfEnd).trim(),
                    bodyStart: elseIfEnd + 2,
                    condTagStart: ev.pos
                });
                scan = elseIfEnd + 2;
            } else if (ev.type === 'else') {
                elseIndex = ev.pos;
                scan = ev.pos + ELSE_TAG.length;
            } else {
                const evCloseKind = ev.type === 'close_if' ? 'if' : (ev.type === 'close_unless' ? 'unless' : 'each');
                const evCloseLen = evCloseKind === 'each' ? EACH_CLOSE.length : (evCloseKind === 'unless' ? UNLESS_CLOSE.length : IF_CLOSE.length);
                if (evCloseKind === topKind) {
                    blockStack.pop();
                    if (blockStack.length === 0) {
                        matchedOuterClose = ev.pos;
                        break;
                    }
                }
                scan = ev.pos + evCloseLen;
            }
        }

        if (matchedOuterClose !== -1) {
            const innerClose = matchedOuterClose;
            if (blockKind === 'each') {
                if (state.eachDepth < MAX_EACH_DEPTH) {
                    let rawList = resolveLoopSourcePath(values, exprKey, state.eachDepth);
                    if (typeof rawList === 'string' && rawList.trim().startsWith('[')) {
                        try { rawList = JSON.parse(rawList); } catch {}
                    }
                    if (Array.isArray(rawList) && rawList.length > 0) {
                        const innerBody = tpl.slice(tagClose + 2, innerClose);
                        const remainingBudget = Math.max(0, MAX_TOTAL_LOOP_ITERATIONS - state.budget.totalLoopIterations);
                        const perLoopCap = state.eachDepth >= 1 ? Math.min(MAX_INNER_LOOP_ITEMS, remainingBudget) : remainingBudget;
                        const boundedList = rawList.slice(0, perLoopCap);
                        const childState: RenderLoopState = { eachDepth: state.eachDepth + 1, budget: state.budget };
                        const parts: string[] = [];
                        for (let idx = 0; idx < boundedList.length; idx++) {
                            if (state.budget.totalLoopIterations >= MAX_TOTAL_LOOP_ITERATIONS) break;
                            state.budget.totalLoopIterations++;
                            const itemScope = expandLoopItemScope(values, boundedList[idx], idx, boundedList.length);
                            parts.push(renderTemplateInternal(innerBody, itemScope, sweep, i18nSlice, childState));
                        }
                        result += parts.join('\n');
                    }
                }
            } else if (blockKind === 'unless') {
                const evalRes = evaluateTemplateCondition(exprKey, values);
                const shouldRenderMain = evalRes.valid && !evalRes.result;
                if (elseIndex !== -1) {
                    const mainPart = tpl.slice(tagClose + 2, elseIndex);
                    const elsePart = tpl.slice(elseIndex + ELSE_TAG.length, innerClose);
                    result += shouldRenderMain
                        ? renderTemplateInternal(mainPart, values, sweep, i18nSlice, state)
                        : (evalRes.valid ? renderTemplateInternal(elsePart, values, sweep, i18nSlice, state) : '');
                } else {
                    const innerBody = tpl.slice(tagClose + 2, innerClose);
                    result += shouldRenderMain ? renderTemplateInternal(innerBody, values, sweep, i18nSlice, state) : '';
                }
            } else {
                let matchedBody: string | null = null;
                for (let b = 0; b < ifBranches.length; b++) {
                    const br = ifBranches[b];
                    const evalRes = evaluateTemplateCondition(br.condExpr, values);
                    if (evalRes.valid && evalRes.result) {
                        const nextStart = (b + 1 < ifBranches.length)
                            ? ifBranches[b + 1].condTagStart
                            : (elseIndex !== -1 ? elseIndex : innerClose);
                        matchedBody = tpl.slice(br.bodyStart, nextStart);
                        break;
                    }
                }
                if (matchedBody !== null) {
                    result += renderTemplateInternal(matchedBody, values, sweep, i18nSlice, state);
                } else if (elseIndex !== -1) {
                    const elsePart = tpl.slice(elseIndex + ELSE_TAG.length, innerClose);
                    result += renderTemplateInternal(elsePart, values, sweep, i18nSlice, state);
                }
            }
            curr = innerClose + closeTag.length;
        } else {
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
    i18nSlice?: Record<string, any>,
    state: RenderLoopState = { eachDepth: 0, budget: { totalLoopIterations: 0 } }
): string {
    if (!tpl || typeof tpl !== 'string') return '';

    let processedTpl = renderBalancedBlocks(tpl, values, sweep, i18nSlice, state);

    processedTpl = processedTpl.replace(/\{\{\{([\w@.-]+)\}\}\}/g, (match, key) => {
        let val = resolvePath(values, key);
        if (val === undefined || val === null) {
            return sweep ? '' : match;
        }
        return (typeof val === 'object' || typeof val === 'function') ? '' : encodeLiteralBraces(String(val));
    });

    const escapeTemplateHtml = (str: string) => str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    return processedTpl.replace(/\{\{([\w@.-]+)\}\}/g, (match, key) => {
        if (values._ownLoopScope === null && Object.hasOwn(values, key) && values[key] === undefined) {
            return sweep ? '' : match;
        }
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
            return encodeLiteralBraces(escapeTemplateHtml(strVal));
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

    const restored = result
        .replace(/\x00WALNUT_TPL_LB\x00/g, '{{')
        .replace(/\x00WALNUT_TPL_RB\x00/g, '}}');
    const commShortVer = COMMERCIAL_BUNDLE_SRC_HASH ? COMMERCIAL_BUNDLE_SRC_HASH.slice(0, 8) : '';
    return rewriteStaticAssetVersions(restored, commShortVer);
}
