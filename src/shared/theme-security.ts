import { isReservedWikiPrefix, hasTopLevelArticleContentSlot } from './content-rules';

export type ThemeCodeScanMode = 'html' | 'js' | 'css';

function decodeJsObfuscations(input: string): string {
    return input
        .replace(/\\u\{([0-9a-f]+)\}/gi, (_, hex) => {
            const cp = parseInt(hex, 16);
            return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
        .replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
        .replace(/(['"`])\s*\+\s*(['"`])/g, '');
}

// Defense-in-depth scan: decodes unicode/hex escapes and string concatenation before matching hazardous sinks.
export function scanThemeSecurityCode(content: string, mode: ThemeCodeScanMode = 'html'): { safe: boolean; matched?: string } {
    if (!content || typeof content !== 'string') return { safe: true };
    const base = mode === 'js'
        ? content.trim().replace(/^<script\b[^>]*>/i, '').replace(/<\/script\b[^>]*>\s*$/i, '')
        : content;
    const normalized = mode === 'html'
        ? base
            .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
            .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCharCode(parseInt(dec, 10) || 0))
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&apos;|&#0?39;/gi, "'")
            .replace(/&colon;/gi, ':')
            .replace(/&tab;/gi, '\t')
            .replace(/&newline;/gi, '\n')
        : (mode === 'js' ? decodeJsObfuscations(base) : base);
    const dangerousPatterns = [
        { pattern: /(?:^|[^\w$.])eval\s*\(|\(\s*0\s*,\s*eval\s*\)|(?:window|self|globalThis)\s*(?:\?\.)?\s*\.\s*eval\b/i, name: 'eval()' },
        { pattern: /(?:^|[^\w$.])Function\s*\(|(?:\?\.\s*constructor|\.constructor)\s*(?:\?\.\s*constructor|\.constructor)|Reflect\s*\.\s*construct\s*\(\s*Function/, name: 'Function()' },
        { pattern: /\b(?:setTimeout|setInterval|setImmediate)\s*\(\s*['"`]/i, name: 'string-eval timer' },
        { pattern: /\bdocument\s*(?:\?\.)?\s*\.\s*(?:cookie|domain)\b/i, name: 'document.cookie/domain' },
        { pattern: /\bdocument\s*(?:\?\.)?\s*\.\s*write(?:ln)?\s*\(/i, name: 'document.write()' },
        { pattern: /(?:\?\.)?\s*\.\s*(?:innerHTML|outerHTML)\s*=/i, name: 'innerHTML/outerHTML assignment' },
        { pattern: /(?:\?\.)?\s*\.\s*(?:insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe)\s*\(/i, name: 'unsafe DOM HTML sink' },
        { pattern: /(?:\?\.\s*)?\[\s*['"`](?:eval|Function|constructor|cookie|innerHTML|outerHTML|__proto__|prototype)['"`]\s*\]/i, name: 'computed dangerous property access' },
        ...(mode === 'js' ? [{ pattern: /\b(?:window|self|globalThis|document)\s*(?:\?\.)?\s*\[/i, name: 'computed global property access' }] : []),
        { pattern: /\b(?:import|importScripts)\s*\(/i, name: 'dynamic import()/importScripts()' },
        { pattern: /\bnavigator\.(?:sendBeacon|credentials)\b|\bnavigator\.clipboard\s*(?:\?\.)?\s*(?:\.\s*read(?:Text)?\b|\[\s*['"`]read)/i, name: 'navigator exfiltration/credential API' },
        { pattern: /\b(?:window\.parent|window\.top|self\.parent)\b/i, name: 'window.parent/top' },
        { pattern: /\b__proto__\b|\b(?:Object|Reflect)\.setPrototypeOf\b/i, name: 'prototype pollution' },
        { pattern: /javascript\s*:/i, name: 'javascript: pseudo-protocol' },
        { pattern: /data\s*:\s*(?:text\/html|image\/svg\+xml)/i, name: 'hazardous data: URL' },
        { pattern: /<\s*\/\s*(?:style|script)\b/i, name: 'closing style/script tag breakout' },
        { pattern: /<\s*script\b/i, name: '<script> tag' },
        { pattern: /\bon[a-z]{2,}\s*=/i, name: 'inline on* handler' },
        ...(mode !== 'css' ? [
            { pattern: /<\s*foreignObject\b/i, name: '<foreignObject> tag' },
            { pattern: /<\s*iframe\b/i, name: '<iframe> tag' },
            { pattern: /<\s*object\b/i, name: '<object> tag' },
            { pattern: /<\s*embed\b/i, name: '<embed> tag' },
            { pattern: /<\s*base\b/i, name: '<base> tag' },
            { pattern: /<\s*meta[^>]*http-equiv\s*=\s*['"]?refresh/i, name: '<meta http-equiv="refresh"> tag' }
        ] : [
            { pattern: /@import\b/i, name: 'CSS @import' },
            { pattern: /expression\s*\(/i, name: 'CSS expression()' }
        ])
    ];

    for (const item of dangerousPatterns) {
        if (item.pattern.test(normalized)) {
            return { safe: false, matched: item.name };
        }
    }
    return { safe: true };
}

export function assertThemeSafe(content: string, label: string, mode: ThemeCodeScanMode = 'html'): void {
    const sec = scanThemeSecurityCode(content, mode);
    if (!sec.safe) {
        throw new Error(`SECURITY_THREAT_INTERCEPTED: ${label} contains hazardous code: ${sec.matched}`);
    }
}

export interface ThemeTemplateLintReport {
    errors: string[];
    warnings: string[];
}

// Flag raw HTML slots written with double braces ({{...}} escapes HTML) or unsupported nested #each blocks.
export function inspectThemeTemplateWarnings(meta: Record<string, any> | null | undefined): ThemeTemplateLintReport {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!meta || typeof meta !== 'object') return { errors, warnings };

    const checkTemplate = (tpl: string, label: string, isMdComponent = false) => {
        if (!tpl) return;
        const htmlSlotPat = isMdComponent
            ? /(?<!\{)\{\{(?!\{)\s*(content|raw_content)\s*\}\}(?!\})/g
            : /(?<!\{)\{\{(?!\{)\s*(content_html|page\.content|raw_content)\s*\}\}(?!\})/g;
        for (const m of tpl.matchAll(htmlSlotPat)) {
            errors.push(`${label} uses double braces {{${m[1]}}} for raw HTML slot; use {{{${m[1]}}}} instead`);
        }
        for (const m of tpl.matchAll(/(?<!\{)\{\{(?!\{)\s*(edge_head|edge_foot)\s*\}\}(?!\})/g)) {
            warnings.push(`${label} uses {{${m[1]}}}; prefer {{{${m[1]}}}} for raw document anchors`);
        }
        const eachStack: string[] = [];
        let warnedDepth = false;
        let warnedSameKey = false;
        for (const tok of tpl.matchAll(/\{\{\s*(#each\b\s*([^}]*)|\/each\b)\s*\}\}/g)) {
            if (tok[1].startsWith('#each')) {
                const expr = String(tok[2] || '').trim();
                if (eachStack.length >= 1 && expr && eachStack.includes(expr) && !warnedSameKey) {
                    warnedSameKey = true;
                    warnings.push(`${label} nests {{#each ${expr}}} inside an outer loop with the same key; use this.<field> on the inner loop`);
                }
                eachStack.push(expr);
                if (eachStack.length > 2 && !warnedDepth) {
                    warnedDepth = true;
                    warnings.push(`${label} nests {{#each}} more than 2 levels deep; runtime caps nesting at 2 levels`);
                }
            } else if (eachStack.length > 0) {
                eachStack.pop();
            }
        }
        if (/\{\{\s*(?:>\s*[\w./-]+|#with\b)/i.test(tpl)) {
            warnings.push(`${label} uses unsupported Handlebars syntax ({{> partial}} or {{#with}})`);
        }
        for (const m of tpl.matchAll(/\{\{\s*(?:#if|#unless|else\s+if)\s+([^}]+)\}\}/g)) {
            const cond = String(m[1] || '').trim();
            if (/(?:&&|\|\||[()<>]|===|!==)/.test(cond)) {
                warnings.push(`${label} uses unsupported complex condition "${cond}"; only single == / != literal comparisons are supported`);
                break;
            }
        }
    };

    if (meta.layout_html) checkTemplate(String(meta.layout_html), 'Theme layout_html');
    if (meta.layoutHtml) checkTemplate(String(meta.layoutHtml), 'Theme layout_html');
    if (meta.md_components && typeof meta.md_components === 'object') {
        for (const [k, tpl] of Object.entries(meta.md_components)) {
            if (typeof tpl === 'string' && tpl) checkTemplate(tpl, `Markdown component [${k}]`, true);
        }
    }
    for (const tpl of (Array.isArray(meta.templates) ? meta.templates : [])) {
        const html = tpl?.template_html || tpl?.templateHtml || '';
        if (html) checkTemplate(String(html), `Template [${tpl?.slug || tpl?.key || 'unknown'}]`);
    }
    for (const comp of (Array.isArray(meta.components) ? meta.components : [])) {
        const html = comp?.template_html || comp?.template || '';
        if (html) checkTemplate(String(html), `Component [${comp?.slug || comp?.name || 'unknown'}]`);
    }

    return { errors, warnings };
}

export function assertThemeManifestSafe(meta: Record<string, any> | null | undefined): void {
    if (!meta || typeof meta !== 'object') return;
    if (meta.layout_html) assertThemeSafe(String(meta.layout_html), 'Theme layout_html', 'html');
    if (meta.layoutHtml) assertThemeSafe(String(meta.layoutHtml), 'Theme layout_html', 'html');
    if (meta.custom_css) assertThemeSafe(String(meta.custom_css), 'Theme custom_css', 'css');
    if (meta.custom_js) assertThemeSafe(String(meta.custom_js), 'Theme custom_js', 'js');
    if (meta.md_components && typeof meta.md_components === 'object') {
        for (const [k, tpl] of Object.entries(meta.md_components)) {
            if (isReservedWikiPrefix(k)) {
                throw new Error(`RESERVED_WIKI_PREFIX: md_components cannot redefine reserved prefix "${k}" (article/page/micro)`);
            }
            if (typeof tpl === 'string' && tpl) assertThemeSafe(tpl, `Markdown component [${k}]`, 'html');
        }
    }
    for (const tpl of (Array.isArray(meta.templates) ? meta.templates : [])) {
        const html = tpl?.template_html || tpl?.templateHtml || '';
        if (html) assertThemeSafe(String(html), `Template [${tpl?.slug || tpl?.key || 'unknown'}]`, 'html');
        const metaHtml = tpl?.metadata?.html;
        if (metaHtml) assertThemeSafe(String(metaHtml), `Template [${tpl?.slug || tpl?.key || 'unknown'}] metadata.html`, 'html');
        if (Array.isArray(tpl?.blocks)) {
            for (const blk of tpl.blocks) {
                const blkJs = blk?.props?.custom_js ?? blk?.custom_js;
                if (typeof blkJs === 'string' && blkJs) {
                    assertThemeSafe(blkJs, `Template [${tpl?.slug || tpl?.key || 'unknown'}] block [${blk?.component || 'block'}] custom_js`, 'js');
                }
            }
        }
    }
    for (const layout of (Array.isArray(meta.layouts) ? meta.layouts : [])) {
        const lHtml = layout?.template_html || layout?.templateHtml || layout?.metadata?.html || layout?.html || '';
        if (lHtml) assertThemeSafe(String(lHtml), `Layout [${layout?.slug || layout?.key || 'unknown'}]`, 'html');
    }
    for (const comp of (Array.isArray(meta.components) ? meta.components : [])) {
        const html = comp?.template_html || comp?.template || '';
        if (html) assertThemeSafe(String(html), `Component [${comp?.slug || comp?.name || 'unknown'}]`, 'html');
        const defaultJs = comp?.default_props?.custom_js;
        if (typeof defaultJs === 'string' && defaultJs) {
            assertThemeSafe(defaultJs, `Component [${comp?.slug || comp?.name || 'unknown'}] custom_js`, 'js');
        }
    }
    const lint = inspectThemeTemplateWarnings(meta);
    if (lint.errors.length > 0) {
        throw new Error(`THEME_TEMPLATE_LINT_ERROR: ${lint.errors[0]}`);
    }
}

export { hasTopLevelArticleContentSlot };
