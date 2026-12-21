import { isReservedWikiPrefix } from '../../shared/content-rules';

/**
 * Pure zero-dependency ESM Markdown & HTML-sanitization core shared by the Cloudflare Worker
 * runtime and the browser admin preview (/public/shared/md-core.js).
 * Emits clean semantic HTML only; presentation styles belong in CSS (.md-preview-prose / theme CSS).
 */

export interface MarkdownRenderOptions {
    /** Resolves [[slug]] or [[slug|label]] hrefs per environment (Worker D1 map vs client preview). */
    resolveWikiLink?: (slug: string, label?: string) => string;
    /** Controls when target="_blank" rel="noopener noreferrer" is added on [text](href). Default: 'external'. */
    externalLinkTarget?: 'external' | 'all' | 'none';
    /** Returns empty string for JSON array payloads (e.g. Page Blocks stored in content_raw). Default: false. */
    skipJsonArray?: boolean;
    /** Pre-escaped inline scalar tokens injected after HTML sanitization/escaping to block HTML tag injection without double-encoding. */
    preEscapedTokenPrefix?: string;
    preEscapedTokens?: string[];
}

export interface MarkdownComponentRenderOptions extends MarkdownRenderOptions {
    /** Custom template interpolator (e.g. Worker full renderTemplate); defaults to built-in {{{content}}}/{{{raw_content}}}/{{{title}}} interpolator. */
    renderComponentTemplate?: (tpl: string, data: { content: string; raw_content?: string; title: string }) => string;
    /** Optional post-render sanitizer hook per component block (used by admin preview). */
    onComponentHtml?: (html: string) => string;
}

export function escapeHtmlText(str: string): string {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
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

export function decodeHtmlEntitiesOnce(raw: string): string {
    return String(raw || '').replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, dec, hex, named) => {
        if (dec) {
            const cp = parseInt(dec, 10);
            return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        }
        if (hex) {
            const cp = parseInt(hex, 16);
            return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        }
        const n = String(named || '').toLowerCase();
        if (n === 'amp') return '&';
        if (n === 'lt') return '<';
        if (n === 'gt') return '>';
        if (n === 'quot') return '"';
        if (n === 'apos') return '\'';
        if (n === 'nbsp') return ' ';
        return m;
    });
}

// Validate URL safety without HTML-escaping so template.ts {{...}} remains the single escaping boundary.
export function sanitizeSafeUrlRaw(rawUrl: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '#blocked';
    const trimmed = rawUrl.trim();
    const decoded = decodeHtmlEntitiesOnce(trimmed);
    const disarmed = decoded.replace(/[\x00-\x1f\x7f\s]+/g, '');
    if (/^(?:javascript|vbscript|data|blob):/i.test(disarmed)) {
        return '#blocked';
    }
    if (/["'<>]|\bon[a-z]+\s*=/i.test(trimmed) || /["'<>]/.test(decoded)) {
        return '#blocked';
    }
    return trimmed;
}

// Reject dangerous URI schemes (including control-char/entity obfuscation) and HTML attribute breakout characters.
export function sanitizeUrlAttr(rawUrl: string): string {
    const safe = sanitizeSafeUrlRaw(rawUrl);
    return safe === '#blocked' ? safe : escapeHtmlAttr(safe);
}

const ALLOWED_HTML_TAGS = new Set([
    'img', 'figure', 'figcaption', 'picture', 'source',
    'div', 'p', 'span', 'a', 'br', 'hr', 'wbr',
    'strong', 'b', 'em', 'i', 'u', 'del', 's', 'small', 'mark', 'sub', 'sup', 'code', 'kbd',
    'details', 'summary', 'blockquote',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'ul', 'ol', 'li',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre'
]);
const VOID_HTML_TAGS = new Set(['img', 'br', 'hr', 'wbr', 'source']);
const BLOCK_HTML_WRAPPER_TAGS = new Set([
    'div', 'p', 'figure', 'picture', 'details', 'blockquote',
    'table', 'ul', 'ol', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
]);
const STRIP_CONTAINER_TAGS = new Set([
    'script', 'style', 'svg', 'math', 'iframe', 'object', 'embed', 'noscript', 'textarea', 'select'
]);
const ALLOWED_ATTRS_COMMON = new Set(['class', 'style', 'title', 'align', 'data-align', 'data-size', 'data-layout']);
const ALLOWED_ATTRS_BY_TAG: Record<string, Set<string>> = {
    img: new Set(['src', 'srcset', 'alt', 'width', 'height', 'loading', 'decoding']),
    source: new Set(['src', 'srcset', 'media', 'type', 'sizes']),
    a: new Set(['href', 'target', 'rel']),
    td: new Set(['colspan', 'rowspan', 'width']),
    th: new Set(['colspan', 'rowspan', 'width', 'scope']),
    table: new Set(['width']),
    details: new Set(['open']),
    ol: new Set(['start', 'type'])
};
const ALLOWED_STYLE_PROPS = new Set([
    'width', 'max-width', 'min-width', 'height', 'max-height', 'min-height',
    'aspect-ratio', 'object-fit', 'object-position',
    'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
    'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
    'float', 'clear', 'display', 'grid-template-columns', 'gap', 'align-items', 'justify-content',
    'text-align', 'vertical-align', 'border-radius'
]);

function sanitizeStyleDeclList(rawStyle: string): string {
    const cleanDecls: string[] = [];
    for (const part of decodeHtmlEntitiesOnce(rawStyle).split(';')) {
        const colonIdx = part.indexOf(':');
        if (colonIdx <= 0) continue;
        const prop = part.slice(0, colonIdx).trim().toLowerCase();
        const val = part.slice(colonIdx + 1).trim();
        if (!ALLOWED_STYLE_PROPS.has(prop) || !val || val.length > 120) continue;
        if (/(?:url\s*\(|expression\s*\(|javascript:|vbscript:|behavior|-moz-binding|[{}<>\\])/i.test(val)) continue;
        cleanDecls.push(`${prop}:${val}`);
    }
    return cleanDecls.join(';');
}

function sanitizeSrcsetAttr(rawSrcset: string): string {
    const parts = String(rawSrcset || '').split(',').map(s => s.trim()).filter(Boolean);
    const safeParts: string[] = [];
    for (const p of parts.slice(0, 10)) {
        const m = p.match(/^(\S+)(?:\s+(\d+(?:\.\d+)?[wx]))?$/i);
        if (!m) continue;
        const safeUrl = sanitizeUrlAttr(m[1]);
        if (safeUrl === '#blocked') continue;
        safeParts.push(m[2] ? `${safeUrl} ${m[2]}` : safeUrl);
    }
    return safeParts.join(', ');
}

function parseRawHtmlTagAttrs(rawAttrText: string): Array<{ name: string; value: string; hasValue: boolean }> {
    const attrs: Array<{ name: string; value: string; hasValue: boolean }> = [];
    let i = 0;
    const n = rawAttrText.length;
    while (i < n) {
        while (i < n && /[\s/]/.test(rawAttrText[i])) i++;
        if (i >= n) break;
        const nameStart = i;
        while (i < n && !/[\s=/>]/.test(rawAttrText[i])) i++;
        const name = rawAttrText.slice(nameStart, i).toLowerCase();
        if (!name || !/^[a-z][a-z0-9:-]*$/.test(name)) {
            if (i === nameStart) i++;
            continue;
        }
        while (i < n && /\s/.test(rawAttrText[i])) i++;
        if (i < n && rawAttrText[i] === '=') {
            i++;
            while (i < n && /\s/.test(rawAttrText[i])) i++;
            let val = '';
            if (i < n && (rawAttrText[i] === '"' || rawAttrText[i] === '\'')) {
                const q = rawAttrText[i++];
                const valStart = i;
                while (i < n && rawAttrText[i] !== q) i++;
                val = rawAttrText.slice(valStart, i);
                if (i < n && rawAttrText[i] === q) i++;
            } else {
                const valStart = i;
                while (i < n && !/[\s>]/.test(rawAttrText[i])) i++;
                val = rawAttrText.slice(valStart, i);
            }
            attrs.push({ name, value: val, hasValue: true });
        } else {
            attrs.push({ name, value: '', hasValue: false });
        }
    }
    return attrs;
}

function buildSanitizedHtmlTag(tagLower: string, isClosing: boolean, rawAttrText: string): string {
    if (isClosing) {
        return VOID_HTML_TAGS.has(tagLower) ? '' : `</${tagLower}>`;
    }
    const allowedSpecific = ALLOWED_ATTRS_BY_TAG[tagLower];
    const rawAttrs = parseRawHtmlTagAttrs(rawAttrText);
    const outAttrs: string[] = [];
    let hasBlankTarget = false;
    let relVal = '';

    for (const { name, value, hasValue } of rawAttrs) {
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') continue;
        if (!ALLOWED_ATTRS_COMMON.has(name) && !(allowedSpecific && allowedSpecific.has(name))) continue;

        const cleanVal = decodeHtmlEntitiesOnce(value).trim();
        if (name === 'src' || name === 'href') {
            outAttrs.push(`${name}="${sanitizeUrlAttr(cleanVal)}"`);
        } else if (name === 'srcset') {
            const safeSrcset = sanitizeSrcsetAttr(cleanVal);
            if (safeSrcset) outAttrs.push(`srcset="${safeSrcset}"`);
        } else if (name === 'width' || name === 'height') {
            if (/^(?:\d+(?:\.\d+)?(?:px|%|rem|em|vw)?|auto)$/i.test(cleanVal)) {
                outAttrs.push(`${name}="${escapeHtmlAttr(cleanVal)}"`);
            }
        } else if (name === 'align') {
            if (/^(?:left|center|right)$/i.test(cleanVal)) {
                outAttrs.push(`align="${escapeHtmlAttr(cleanVal.toLowerCase())}"`);
            }
        } else if (name === 'loading') {
            if (/^(?:lazy|eager)$/i.test(cleanVal)) outAttrs.push(`loading="${cleanVal.toLowerCase()}"`);
        } else if (name === 'decoding') {
            if (/^(?:async|sync|auto)$/i.test(cleanVal)) outAttrs.push(`decoding="${cleanVal.toLowerCase()}"`);
        } else if (name === 'target') {
            if (/^_(?:blank|self)$/i.test(cleanVal)) {
                outAttrs.push(`target="${cleanVal.toLowerCase()}"`);
                if (cleanVal.toLowerCase() === '_blank') hasBlankTarget = true;
            }
        } else if (name === 'rel') {
            relVal = cleanVal.split(/\s+/).filter(tok => /^(?:noopener|noreferrer|nofollow|ugc)$/i.test(tok)).join(' ');
        } else if (name === 'colspan' || name === 'rowspan' || name === 'start') {
            if (/^\d{1,3}$/.test(cleanVal) && Number(cleanVal) > 0) {
                outAttrs.push(`${name}="${cleanVal}"`);
            }
        } else if (name === 'class') {
            const safeCls = cleanVal.replace(/[^a-zA-Z0-9 _:-]/g, '').replace(/\s+/g, ' ').trim();
            if (safeCls) outAttrs.push(`class="${escapeHtmlAttr(safeCls)}"`);
        } else if (name === 'style') {
            const safeStyle = sanitizeStyleDeclList(value);
            if (safeStyle) outAttrs.push(`style="${escapeHtmlAttr(safeStyle)}"`);
        } else if (name.startsWith('data-')) {
            if (/^[a-zA-Z0-9_-]{1,32}$/.test(cleanVal)) outAttrs.push(`${name}="${escapeHtmlAttr(cleanVal)}"`);
        } else if (name === 'open') {
            outAttrs.push('open');
        } else if (name === 'scope') {
            if (/^(?:col|row|colgroup|rowgroup)$/i.test(cleanVal)) outAttrs.push(`scope="${cleanVal.toLowerCase()}"`);
        } else if (name === 'type') {
            if (/^[a-zA-Z0-9/+. -]{1,40}$/.test(cleanVal)) outAttrs.push(`type="${escapeHtmlAttr(cleanVal)}"`);
        } else if (name === 'media' || name === 'sizes') {
            if (/^[a-zA-Z0-9() ,.:/_-]{1,120}$/.test(cleanVal)) outAttrs.push(`${name}="${escapeHtmlAttr(cleanVal)}"`);
        } else if (hasValue) {
            outAttrs.push(`${name}="${escapeHtmlAttr(cleanVal)}"`);
        }
    }

    if (tagLower === 'a' && hasBlankTarget) {
        const relSet = new Set(relVal ? relVal.split(' ') : []);
        relSet.add('noopener');
        relSet.add('noreferrer');
        relVal = Array.from(relSet).join(' ');
    }
    if (relVal) outAttrs.push(`rel="${escapeHtmlAttr(relVal)}"`);

    const attrStr = outAttrs.length > 0 ? ` ${outAttrs.join(' ')}` : '';
    return VOID_HTML_TAGS.has(tagLower) ? `<${tagLower}${attrStr} />` : `<${tagLower}${attrStr}>`;
}

// Single-pass O(n) character scanner extracts allowed HTML tags without backtracking regexes.
function tryScanTagAt(
    src: string,
    startIdx: number,
    allowAnyName = false
): { endIdx: number; tagLower: string; isClosing: boolean; sanitized: string } | null {
    const len = src.length;
    if (src[startIdx] !== '<') return null;
    let j = startIdx + 1;
    let isClosing = false;
    if (j < len && src[j] === '/') {
        isClosing = true;
        j++;
    }
    const nameStart = j;
    while (j < len && /[a-zA-Z0-9-]/.test(src[j])) j++;
    if (j === nameStart || !/[a-zA-Z]/.test(src[nameStart])) return null;
    const tagLower = src.slice(nameStart, j).toLowerCase();
    if (!allowAnyName && !ALLOWED_HTML_TAGS.has(tagLower)) return null;
    if (j >= len || !/[\s/>]/.test(src[j])) return null;

    const attrStart = j;
    let quote = '';
    while (j < len) {
        const ch = src[j];
        if (quote) {
            if (ch === quote) quote = '';
            j++;
            continue;
        }
        if (ch === '"' || ch === '\'') {
            quote = ch;
            j++;
            continue;
        }
        if (ch === '>') {
            return {
                endIdx: j + 1,
                tagLower,
                isClosing,
                sanitized: ALLOWED_HTML_TAGS.has(tagLower)
                    ? buildSanitizedHtmlTag(tagLower, isClosing, src.slice(attrStart, j))
                    : ''
            };
        }
        // Abort early on stray unquoted '<' or blank line so malformed tags stay bounded in O(n) time.
        if (ch === '<' || (ch === '\n' && src[j + 1] === '\n')) return null;
        j++;
    }
    return null;
}

export function sanitizeHtmlFragment(fragment: string, stripDisallowed = false): string {
    let out = '';
    let i = 0;
    const len = fragment.length;
    while (i < len) {
        if (fragment[i] === '<') {
            if (fragment.startsWith('<!--', i)) {
                const closeComment = fragment.indexOf('-->', i + 4);
                if (closeComment !== -1) {
                    i = closeComment + 3;
                    continue;
                }
            }
            const tagInfo = tryScanTagAt(fragment, i, stripDisallowed);
            if (tagInfo) {
                if (ALLOWED_HTML_TAGS.has(tagInfo.tagLower)) {
                    out += tagInfo.sanitized;
                    i = tagInfo.endIdx;
                    continue;
                }
                if (stripDisallowed) {
                    if (!tagInfo.isClosing && STRIP_CONTAINER_TAGS.has(tagInfo.tagLower)) {
                        const closeRe = new RegExp(`</${tagInfo.tagLower}\\b[^>]*>`, 'i');
                        const restMatch = closeRe.exec(fragment.slice(tagInfo.endIdx));
                        if (restMatch) {
                            i = tagInfo.endIdx + restMatch.index + restMatch[0].length;
                            continue;
                        }
                    }
                    i = tagInfo.endIdx;
                    continue;
                }
            }
            out += '&lt;';
            i++;
        } else if (fragment[i] === '>') {
            out += '&gt;';
            i++;
        } else if (fragment[i] === '&') {
            const ent = fragment.slice(i).match(/^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,10});/);
            if (ent) {
                out += ent[0];
                i += ent[0].length;
            } else {
                out += '&amp;';
                i++;
            }
        } else {
            out += fragment[i];
            i++;
        }
    }
    return out;
}

export function sanitizePreviewHtml(html: string): string {
    const raw = String(html || '');
    const doc = (globalThis as { document?: any }).document;
    if (doc && typeof doc.createElement === 'function') {
        const tpl = doc.createElement('template');
        if (tpl && tpl.content && typeof tpl.content.querySelectorAll === 'function') {
            tpl.innerHTML = raw;
            tpl.content
                .querySelectorAll('script,iframe,object,embed,svg,math,form,textarea,button,select,meta,base,link,style')
                .forEach((n: any) => n.remove());
            tpl.content.querySelectorAll('input').forEach((n: any) => {
                const isSafeTaskCheckbox =
                    n.parentElement?.classList?.contains('task-list-item') &&
                    n.getAttribute('type') === 'checkbox' &&
                    n.hasAttribute('disabled');
                if (!isSafeTaskCheckbox) n.remove();
            });
            const urlAttrs = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'poster', 'data']);
            tpl.content.querySelectorAll('*').forEach((n: any) => {
                for (const attr of Array.from(n.attributes || []) as Array<{ name: string; value: string }>) {
                    const k = attr.name.toLowerCase();
                    if (
                        k.startsWith('on') ||
                        k === 'srcdoc' ||
                        (k === 'style' && /(?:expression|javascript|vbscript|behavior|-moz-binding|url\s*\()/i.test(attr.value))
                    ) {
                        n.removeAttribute(attr.name);
                        continue;
                    }
                    if (urlAttrs.has(k)) {
                        const decoded = decodeHtmlEntitiesOnce(attr.value || '');
                        const cleaned = decoded.replace(/[\x00-\x20\x7f]+/g, '');
                        if (/^(?:javascript|vbscript|data|blob):/i.test(cleaned)) {
                            n.setAttribute(attr.name, '#blocked');
                        }
                    }
                }
            });
            return tpl.innerHTML;
        }
    }
    return sanitizeHtmlFragment(raw, true);
}

function extractAndSanitizeHtmlTokens(src: string): {
    text: string;
    blockTokens: string[];
    inlineTokens: string[];
} {
    const blockTokens: string[] = [];
    const inlineTokens: string[] = [];
    const outLines: string[] = [];
    const lines = src.split('\n');
    let lineIdx = 0;

    while (lineIdx < lines.length) {
        const line = lines[lineIdx];
        const trimmedLine = line.trim();
        const leadingOpen = trimmedLine.startsWith('<') ? tryScanTagAt(trimmedLine, 0) : null;

        if (leadingOpen && !leadingOpen.isClosing && BLOCK_HTML_WRAPPER_TAGS.has(leadingOpen.tagLower)) {
            const targetTag = leadingOpen.tagLower;
            let depth = 0;
            let endLineIdx = lineIdx;
            let closed = false;
            const collected: string[] = [];

            while (endLineIdx < lines.length) {
                const cur = lines[endLineIdx];
                collected.push(cur);
                let pos = 0;
                while (pos < cur.length) {
                    if (cur[pos] === '<') {
                        const t = tryScanTagAt(cur, pos);
                        if (t) {
                            if (t.tagLower === targetTag) {
                                if (t.isClosing) {
                                    depth--;
                                    if (depth <= 0) {
                                        closed = true;
                                    }
                                } else if (!/\/\s*>$/.test(cur.slice(pos, t.endIdx))) {
                                    depth++;
                                }
                            }
                            pos = t.endIdx;
                            continue;
                        }
                    }
                    pos++;
                }
                if (closed && depth <= 0) break;
                endLineIdx++;
            }

            if (closed) {
                const sanitizedBlock = sanitizeHtmlFragment(collected.join('\n').trim(), false);
                const blkIdx = blockTokens.length;
                blockTokens.push(sanitizedBlock);
                outLines.push(`\x00MDHTMLBLK${blkIdx}\x00`);
                lineIdx = endLineIdx + 1;
                continue;
            }
        }

        // Single-line standalone <img> / <br> / <hr> should render as a clean block instead of wrapping in <p>.
        if (leadingOpen && !leadingOpen.isClosing && VOID_HTML_TAGS.has(leadingOpen.tagLower) && leadingOpen.endIdx === trimmedLine.length) {
            const blkIdx = blockTokens.length;
            blockTokens.push(leadingOpen.sanitized);
            outLines.push(`\x00MDHTMLBLK${blkIdx}\x00`);
            lineIdx++;
            continue;
        }

        // Extract inline allowed HTML tags on this line, leaving raw text + disallowed tags for standard escaping.
        let lineOut = '';
        let pos = 0;
        while (pos < line.length) {
            if (line[pos] === '<') {
                if (line.startsWith('<!--', pos)) {
                    const closeC = line.indexOf('-->', pos + 4);
                    if (closeC !== -1) {
                        pos = closeC + 3;
                        continue;
                    }
                }
                const t = tryScanTagAt(line, pos);
                if (t) {
                    const inlIdx = inlineTokens.length;
                    inlineTokens.push(t.sanitized);
                    lineOut += `\x00MDHTMLINL${inlIdx}\x00`;
                    pos = t.endIdx;
                    continue;
                }
            }
            lineOut += line[pos];
            pos++;
        }
        outLines.push(lineOut);
        lineIdx++;
    }

    return { text: outLines.join('\n'), blockTokens, inlineTokens };
}

const GFM_TABLE_SEP_RE = /^\s*(?:\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?|\|\s*:?-{1,}:?\s*\|)\s*$/;

function splitTableRowCells(row: string): string[] {
    let clean = row.trim();
    if (clean.startsWith('|')) clean = clean.slice(1);
    if (clean.endsWith('|') && !clean.endsWith('\\|')) clean = clean.slice(0, -1);

    const cells: string[] = [];
    let buf = '';
    let inBackticks = false;
    let wikiDepth = 0;

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        const next = clean[i + 1];
        if (ch === '\\' && next === '|') {
            buf += '|';
            i++;
            continue;
        }
        if (ch === '`') {
            inBackticks = !inBackticks;
            buf += ch;
            continue;
        }
        if (!inBackticks) {
            if (ch === '[' && next === '[') {
                wikiDepth++;
                buf += '[[';
                i++;
                continue;
            }
            if (ch === ']' && next === ']' && wikiDepth > 0) {
                wikiDepth--;
                buf += ']]';
                i++;
                continue;
            }
            if (ch === '|' && wikiDepth === 0) {
                cells.push(buf.trim());
                buf = '';
                continue;
            }
        }
        buf += ch;
    }
    cells.push(buf.trim());
    return cells;
}

function parseTableAlignments(sepLine: string): Array<'left' | 'center' | 'right' | ''> {
    return splitTableRowCells(sepLine).map((cell) => {
        const s = cell.trim();
        const left = s.startsWith(':');
        const right = s.endsWith(':');
        if (left && right) return 'center';
        if (left) return 'left';
        if (right) return 'right';
        return '';
    });
}

function isGfmTableStart(lines: string[], idx: number): boolean {
    if (idx + 1 >= lines.length) return false;
    const header = lines[idx]?.trim() || '';
    const sep = lines[idx + 1]?.trim() || '';
    if (!header || !header.includes('|')) return false;
    if (/^\x00MD(?:CODE|HTML)BLK\d+\x00$/.test(header)) return false;
    return GFM_TABLE_SEP_RE.test(sep);
}

const decodeBasicEntities = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const stripOptionalMdTitle = (rawHref: string): string => {
    const trimmedHref = String(rawHref || '').trim();
    const titleMatch = trimmedHref.match(/^(\S+?)\s+(?:"[^"]*"|'[^']*')\s*$/);
    return titleMatch ? titleMatch[1] : trimmedHref;
};

export function defaultWikiLinkResolver(rawSlug: string): string {
    const clean = String(rawSlug || '')
        .trim()
        .replace(/^(?:article|page|micro)\s*[:：]\s*/i, '')
        .replace(/^\/+/, '');
    return sanitizeUrlAttr('/' + clean);
}

export interface ParsedWikiRef {
    rawTarget: string;
    targetType?: 'article' | 'page' | 'micro';
    targetKey: string;
    label?: string;
}

export function parseWikiReference(rawTarget: string, rawLabel?: string): ParsedWikiRef | null {
    const raw = String(rawTarget || '').trim();
    if (!raw) return null;
    const prefixMatch = raw.match(/^(article|page|micro)\s*[:：]\s*(.+)$/i);
    if (prefixMatch) {
        const targetType = prefixMatch[1].toLowerCase() as 'article' | 'page' | 'micro';
        const targetKey = prefixMatch[2].trim();
        if (!targetKey) return null;
        return {
            rawTarget: `${targetType}:${targetKey}`,
            targetType,
            targetKey,
            ...(rawLabel !== undefined ? { label: String(rawLabel).trim() } : {})
        };
    }
    if (raw.includes(':') || raw.includes('：')) return null;
    return {
        rawTarget: raw,
        targetKey: raw,
        ...(rawLabel !== undefined ? { label: String(rawLabel).trim() } : {})
    };
}

export function shieldCodeBeforeSyntaxScan(rawInput: string): {
    masked: string;
    restore: (s: string) => string;
} {
    const fencedPreserved: string[] = [];
    const inlinePreserved: string[] = [];
    const withFences = String(rawInput || '').replace(/\r\n?/g, '\n')
        .replace(/(^|\n)[ ]{0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ ]{0,3}\2[ \t]*(?=\n|$)/g, (m) => {
            const idx = fencedPreserved.length;
            fencedPreserved.push(m);
            return `\x00WALNUTFENCE${idx}END\x00`;
        });
    const masked = maskInlineCodeRawSpans(withFences, inlinePreserved);
    const restore = (s: string): string => s
        .replace(/\x00WALNUTINLFENCE(\d+)END\x00/g, (_, idx) => inlinePreserved[Number(idx)] || '')
        .replace(/\x00WALNUTFENCE(\d+)END\x00/g, (_, idx) => fencedPreserved[Number(idx)] || '');
    return { masked, restore };
}

export function extractWikiLinks(markdown: string): ParsedWikiRef[] {
    if (!markdown || typeof markdown !== 'string' || !markdown.includes('[[')) return [];
    const { masked } = shieldCodeBeforeSyntaxScan(markdown);
    const out: ParsedWikiRef[] = [];
    const seen = new Set<string>();
    const wikiRe = /\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(masked)) !== null) {
        const parsed = parseWikiReference(m[1], m[2]);
        if (!parsed || seen.has(parsed.rawTarget)) continue;
        seen.add(parsed.rawTarget);
        out.push(parsed);
    }
    return out;
}

export function extractWikiSlugs(markdown: string): string[] {
    return extractWikiLinks(markdown).map((r) => r.rawTarget);
}

const mdBlockStartRe = /^(?:#{1,6}\s|(?:-{3,}|\*{3,}|_{3,})$|&gt;(?:$|\s|&gt;)|[-*+]\s|\d+\.\s|\x00MD(?:CODE|HTML)BLK\d+\x00$)/;
const ESCAPABLE_MD_PUNCT_RE = /^[!"#$%'()*+,\-./:;=?@[\\\]^_`{|}~]$/;

function scanInlineCodeSpans(
    src: string,
    skipPrefix: string,
    onMatch: (rawSlice: string, innerSlice: string) => string
): string {
    let out = '';
    const n = src.length;
    let i = 0;
    while (i < n) {
        if (src[i] === '\x00' && src.startsWith(skipPrefix, i)) {
            const endTok = src.indexOf('\x00', i + 1);
            if (endTok !== -1) {
                out += src.slice(i, endTok + 1);
                i = endTok + 1;
                continue;
            }
        }
        // Preserve backslash pairs (\\`) and skip escaped backticks (\`) before matching code spans.
        if (src[i] === '\\' && i + 1 < n) {
            out += src[i] + src[i + 1];
            i += 2;
            continue;
        }
        if (src[i] === '`') {
            let openEnd = i;
            while (openEnd < n && src[openEnd] === '`') openEnd++;
            const openLen = openEnd - i;
            let matchStart = -1;
            let matchEnd = -1;
            let j = openEnd;
            while (j < n && src[j] !== '\n') {
                if (src[j] === '`') {
                    let closeEnd = j;
                    while (closeEnd < n && src[closeEnd] === '`') closeEnd++;
                    if (closeEnd - j === openLen) {
                        matchStart = j;
                        matchEnd = closeEnd;
                        break;
                    }
                    j = closeEnd;
                    continue;
                }
                j++;
            }
            if (matchStart !== -1 && matchStart > openEnd) {
                out += onMatch(src.slice(i, matchEnd), src.slice(openEnd, matchStart));
                i = matchEnd;
                continue;
            }
            out += src.slice(i, openEnd);
            i = openEnd;
            continue;
        }
        out += src[i];
        i++;
    }
    return out;
}

function extractInlineCodeSpans(src: string, codeTokens: string[]): string {
    return scanInlineCodeSpans(src, '\x00MDCODEBLK', (_, inner) => {
        const idx = codeTokens.length;
        codeTokens.push(`<code>${escapeHtmlText(inner)}</code>`);
        return `\x00MDINLCODE${idx}\x00`;
    });
}

function maskMarkdownEscapes(src: string, escTokens: string[]): string {
    let out = '';
    const n = src.length;
    let i = 0;
    while (i < n) {
        if (src[i] === '\x00') {
            const endTok = src.indexOf('\x00', i + 1);
            if (endTok !== -1) {
                out += src.slice(i, endTok + 1);
                i = endTok + 1;
                continue;
            }
        }
        if (src[i] === '\\' && i + 1 < n) {
            let resolved: string | null = null;
            let step = 0;
            if (src.startsWith('&lt;', i + 1)) {
                resolved = '&lt;';
                step = 5;
            } else if (src.startsWith('&gt;', i + 1)) {
                resolved = '&gt;';
                step = 5;
            } else if (src.startsWith('&amp;', i + 1)) {
                resolved = '&amp;';
                step = 6;
            } else if (ESCAPABLE_MD_PUNCT_RE.test(src[i + 1])) {
                resolved = src[i + 1];
                step = 2;
            }
            if (resolved !== null) {
                const idx = escTokens.length;
                escTokens.push(resolved);
                out += `\x00MDESC${idx}\x00`;
                i += step;
                continue;
            }
        }
        out += src[i];
        i++;
    }
    return out;
}

function restorePreEscapedTokens(text: string, opts?: MarkdownRenderOptions): string {
    const prefix = opts?.preEscapedTokenPrefix;
    const tokens = opts?.preEscapedTokens;
    if (!prefix || !tokens || tokens.length === 0 || !text.includes(prefix)) return text;
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escapedPrefix}(\\d+)_END`, 'g');
    return text.replace(re, (m, idxStr) => {
        const idx = Number(idxStr);
        return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : m;
    });
}

function renderInlineInternal(
    text: string,
    opts: MarkdownRenderOptions,
    preInlineCodeTokens?: string[],
    htmlInlineTokens?: string[]
): string {
    let src = String(text || '');
    const codeTokens = preInlineCodeTokens ? preInlineCodeTokens.slice() : [];
    if (!preInlineCodeTokens) {
        src = restorePreEscapedTokens(escapeHtmlText(extractInlineCodeSpans(src, codeTokens)), opts);
    }

    const escTokens: string[] = [];
    const restoreEscapes = (s: string) => s.replace(/\x00MDESC(\d+)\x00/g, (_, idx) => escTokens[Number(idx)] || '');
    src = maskMarkdownEscapes(src, escTokens);

    const renderWikiNode = (rawTarget: string, rawLabel?: string): string => {
        const target = decodeBasicEntities(restoreEscapes(rawTarget)).trim();
        const parsed = parseWikiReference(target);
        const canonicalTarget = parsed ? parsed.rawTarget : target;
        const displayLabel = rawLabel !== undefined
            ? rawLabel
            : escapeHtmlText(parsed ? parsed.targetKey : target);

        if (parsed?.targetType === 'micro') {
            return maskMediaHtml(`<span class="walnut-wiki-micro" data-wiki-micro="${escapeHtmlAttr(parsed.targetKey)}">${displayLabel}</span>`);
        }

        const labelText = rawLabel !== undefined ? decodeBasicEntities(restoreEscapes(rawLabel)).trim() : undefined;
        const resolved = opts.resolveWikiLink ? opts.resolveWikiLink(canonicalTarget, labelText) : defaultWikiLinkResolver(canonicalTarget);
        const safeHref = sanitizeUrlAttr(resolved || '#');
        return maskMediaHtml(`<a href="${safeHref}">${displayLabel}</a>`);
    };

    const linkTargetMode = opts.externalLinkTarget || 'external';
    const mediaTokens: string[] = [];
    const maskMediaHtml = (rawHtml: string) => {
        const idx = mediaTokens.length;
        mediaTokens.push(rawHtml);
        return `\x00MDINLMEDIA${idx}\x00`;
    };

    let out = src
        .replace(/!\[([^\[\]\n]*)\]\(([^)\n]+)\)/g, (_, alt, url) =>
            maskMediaHtml(`<img src="${sanitizeUrlAttr(stripOptionalMdTitle(decodeBasicEntities(restoreEscapes(url))))}" alt="${escapeHtmlAttr(decodeBasicEntities(restoreEscapes(alt)))}" />`)
        )
        .replace(/\[([^\[\]\n]+)\]\(([^)\n]+)\)/g, (_, label, rawHref) => {
            const href = sanitizeUrlAttr(stripOptionalMdTitle(decodeBasicEntities(restoreEscapes(rawHref))));
            const isExt = linkTargetMode === 'all' || (linkTargetMode === 'external' && /^https?:\/\//i.test(href));
            const extAttr = isExt ? ' target="_blank" rel="noopener noreferrer"' : '';
            return maskMediaHtml(`<a href="${href}"${extAttr}>${label}</a>`);
        })
        .replace(/\[\[([^\[\]\n|]+)\|([^\[\]\n]+)\]\]/g, (_, target, label) => renderWikiNode(target, label))
        .replace(/\[\[([^\[\]\n]+)\]\]/g, (_, target) => renderWikiNode(target))
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
        .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
        .replace(/\x00MDINLMEDIA(\d+)\x00/g, (_, idx) => mediaTokens[Number(idx)] || '');

    out = restoreEscapes(out);
    if (htmlInlineTokens) {
        out = out.replace(/\x00MDHTMLINL(\d+)\x00/g, (_, idx) => htmlInlineTokens[Number(idx)] || '');
    }
    return out.replace(/\x00MDINLCODE(\d+)\x00/g, (_, idx) => codeTokens[Number(idx)] || '');
}

export function parseInlineCore(text: string, opts: MarkdownRenderOptions = {}): string {
    return renderInlineInternal(text, opts);
}

interface ParsedListItem {
    indent: number;
    tag: 'ul' | 'ol';
    isTask: boolean;
    checked: boolean;
    text: string;
}

function parseListLine(rawLine: string): ParsedListItem | null {
    const m = rawLine.match(/^([ \t]*)(?:([-*+])|(\d+)\.)[ \t]+(.*)$/);
    if (!m) return null;
    let indent = 0;
    for (let k = 0; k < m[1].length; k++) {
        indent += m[1][k] === '\t' ? 2 : 1;
    }
    const tag: 'ul' | 'ol' = m[2] ? 'ul' : 'ol';
    const body = m[4].trim();
    if (tag === 'ul') {
        const taskM = body.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskM) {
            return { indent, tag, isTask: true, checked: taskM[1].toLowerCase() === 'x', text: taskM[2] };
        }
    }
    return { indent, tag, isTask: false, checked: false, text: body };
}

function renderListBlock(
    lines: string[],
    startIdx: number,
    parseInline: (s: string) => string
): { html: string; nextIdx: number } {
    const stack: Array<{ indent: number; tag: 'ul' | 'ol'; hasOpenLi: boolean }> = [];
    let html = '';
    let i = startIdx;

    while (i < lines.length) {
        const item = parseListLine(lines[i]);
        if (!item) break;
        const liOpen = item.isTask ? '<li class="task-list-item">' : '<li>';
        const liContent = item.isTask
            ? `<input type="checkbox" disabled${item.checked ? ' checked' : ''} /> <span>${parseInline(item.text)}</span>`
            : parseInline(item.text);

        while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
            const popped = stack.pop()!;
            html += (popped.hasOpenLi ? '</li>' : '') + `</${popped.tag}>`;
        }

        const top = stack[stack.length - 1];
        if (!top) {
            stack.push({ indent: item.indent, tag: item.tag, hasOpenLi: true });
            html += `<${item.tag}>${liOpen}${liContent}`;
        } else if (item.indent > top.indent) {
            if (!top.hasOpenLi) {
                html += '<li>';
                top.hasOpenLi = true;
            }
            stack.push({ indent: item.indent, tag: item.tag, hasOpenLi: true });
            html += `<${item.tag}>${liOpen}${liContent}`;
        } else if (item.tag !== top.tag) {
            html += (top.hasOpenLi ? '</li>' : '') + `</${top.tag}>`;
            stack[stack.length - 1] = { indent: item.indent, tag: item.tag, hasOpenLi: true };
            html += `<${item.tag}>${liOpen}${liContent}`;
        } else {
            if (top.hasOpenLi) html += '</li>';
            html += `${liOpen}${liContent}`;
            top.hasOpenLi = true;
        }
        i++;
    }

    while (stack.length > 0) {
        const frame = stack.pop()!;
        html += (frame.hasOpenLi ? '</li>' : '') + `</${frame.tag}>`;
    }
    return { html, nextIdx: i };
}

const MAX_QUOTE_DEPTH = 10;

function slugifyHeadingText(headingHtml: string, usedHeadingIds: Set<string>): string {
    const plain = decodeHtmlEntitiesOnce(String(headingHtml || '').replace(/<[^>]*>/g, ''))
        .trim()
        .toLowerCase();
    let base = plain
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (!base) base = 'section';
    let candidate = base;
    let suffix = 1;
    while (usedHeadingIds.has(candidate)) {
        candidate = `${base}-${suffix++}`;
    }
    usedHeadingIds.add(candidate);
    return candidate;
}

function renderBlockLines(
    lines: string[],
    parseInline: (s: string) => string,
    codeBlockTokens: string[],
    htmlBlockTokens: string[],
    quoteDepth = 0,
    usedHeadingIds: Set<string> = new Set()
): string {
    const htmlParts: string[] = [];
    let i = 0;

    while (i < lines.length) {
        const loopStartIdx = i;
        const rawLine = lines[i];
        const lineTrimmed = rawLine.trim();
        if (!lineTrimmed) {
            i++;
            continue;
        }

        const cbMatch = lineTrimmed.match(/^\x00MDCODEBLK(\d+)\x00$/);
        if (cbMatch) {
            htmlParts.push(codeBlockTokens[Number(cbMatch[1])] || '');
            i++;
            continue;
        }

        const hbMatch = lineTrimmed.match(/^\x00MDHTMLBLK(\d+)\x00$/);
        if (hbMatch) {
            htmlParts.push(htmlBlockTokens[Number(hbMatch[1])] || '');
            i++;
            continue;
        }

        const headingMatch = lineTrimmed.match(/^(#{1,6})\s+(.+)$/);
        if (headingMatch) {
            const lvl = headingMatch[1].length;
            const headingHtml = parseInline(headingMatch[2].trim());
            const headingId = slugifyHeadingText(headingHtml, usedHeadingIds);
            htmlParts.push(`<h${lvl} id="${escapeHtmlAttr(headingId)}">${headingHtml}</h${lvl}>`);
            i++;
            continue;
        }

        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(lineTrimmed)) {
            htmlParts.push('<hr />');
            i++;
            continue;
        }

        if (isGfmTableStart(lines, i)) {
            const headers = splitTableRowCells(lines[i]);
            const aligns = parseTableAlignments(lines[i + 1]);
            i += 2;
            const bodyRows: string[][] = [];
            while (i < lines.length) {
                const rowTrimmed = lines[i].trim();
                if (!rowTrimmed || !rowTrimmed.includes('|') || /^\x00MD(?:CODE|HTML)BLK\d+\x00$/.test(rowTrimmed)) {
                    break;
                }
                bodyRows.push(splitTableRowCells(lines[i]));
                i++;
            }
            const colCount = Math.max(headers.length, aligns.length);
            const alignAttr = (idx: number) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '');
            const headHtml = Array.from({ length: colCount }, (_, idx) => `<th${alignAttr(idx)}>${parseInline(headers[idx] || '')}</th>`).join('');
            const bodyHtml = bodyRows
                .map((row) => `<tr>${Array.from({ length: colCount }, (_, idx) => `<td${alignAttr(idx)}>${parseInline(row[idx] || '')}</td>`).join('')}</tr>`)
                .join('');
            htmlParts.push(`<table><thead><tr>${headHtml}</tr></thead>${bodyHtml ? `<tbody>${bodyHtml}</tbody>` : ''}</table>`);
            continue;
        }

        if (quoteDepth < MAX_QUOTE_DEPTH && /^&gt;(?:$|\s|&gt;)/.test(lineTrimmed)) {
            const innerLines: string[] = [];
            while (i < lines.length && /^\s*&gt;(?:$|\s|&gt;)/.test(lines[i])) {
                innerLines.push(lines[i].replace(/^\s*&gt;[ \t]?/, ''));
                i++;
            }
            const hasNestedBlock = innerLines.some((l, idx) => {
                const t = l.trim();
                return !t || mdBlockStartRe.test(t) || isGfmTableStart(innerLines, idx);
            });
            if (hasNestedBlock) {
                htmlParts.push(`<blockquote>${renderBlockLines(innerLines, parseInline, codeBlockTokens, htmlBlockTokens, quoteDepth + 1, usedHeadingIds)}</blockquote>`);
            } else {
                htmlParts.push(`<blockquote>${innerLines.map((l) => parseInline(l.trim())).join('<br />')}</blockquote>`);
            }
            continue;
        }

        if (parseListLine(rawLine)) {
            const listRes = renderListBlock(lines, i, parseInline);
            htmlParts.push(listRes.html);
            i = listRes.nextIdx;
            continue;
        }

        const pLines: string[] = [];
        while (i < lines.length) {
            const curTrimmed = lines[i].trim();
            if (pLines.length > 0 && (!curTrimmed || mdBlockStartRe.test(curTrimmed) || isGfmTableStart(lines, i))) {
                break;
            }
            pLines.push(parseInline(lines[i].trimEnd()));
            i++;
        }
        if (pLines.length > 0) {
            const body = pLines.join('<br />');
            htmlParts.push(pLines.length === 1 && /^<img\b[^>]*>$/i.test(body) ? body : `<p>${body}</p>`);
        }

        if (i <= loopStartIdx) {
            htmlParts.push(`<p>${parseInline(lines[loopStartIdx])}</p>`);
            i = loopStartIdx + 1;
        }
    }

    return htmlParts.join('\n');
}

function renderMarkdownInternal(
    md: string,
    opts: MarkdownRenderOptions = {},
    usedHeadingIds: Set<string> = new Set()
): string {
    if (!md || typeof md !== 'string') return '';
    // Normalize CRLF/CR upfront so browser textarea submissions match line-anchored block rules.
    const trimmed = md.replace(/\r\n?/g, '\n').trim();
    if (!trimmed) return '';
    if (opts.skipJsonArray && (trimmed.startsWith('[{') || trimmed === '[]')) return '';

    const codeBlockTokens: string[] = [];
    const preInlineCodeTokens: string[] = [];
    // Extract fenced and inline code first so HTML/script examples inside code spans are never interpreted.
    const withFencesExtracted = trimmed.replace(/```([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)```/g, (_, lang, code) => {
        const idx = codeBlockTokens.length;
        codeBlockTokens.push(`<pre><code class="language-${escapeHtmlAttr(lang || 'text')}">${escapeHtmlText(code.trim())}</code></pre>`);
        return `\n\n\x00MDCODEBLK${idx}\x00\n\n`;
    });
    const withCodeExtracted = extractInlineCodeSpans(withFencesExtracted, preInlineCodeTokens);

    const { text: htmlMasked, blockTokens: htmlBlockTokens, inlineTokens: htmlInlineTokens } = extractAndSanitizeHtmlTokens(withCodeExtracted);
    // Restore already-escaped external scalars right after HTML extraction/escaping so allowed tags cannot be smuggled in and entities are not double-encoded.
    const escaped = restorePreEscapedTokens(escapeHtmlText(htmlMasked), opts);
    const parseInline = (lineText: string) => renderInlineInternal(lineText, opts, preInlineCodeTokens, htmlInlineTokens);

    return renderBlockLines(escaped.split('\n'), parseInline, codeBlockTokens, htmlBlockTokens, 0, usedHeadingIds);
}

export function renderMarkdownCore(md: string, opts: MarkdownRenderOptions = {}): string {
    return renderMarkdownInternal(md, opts, new Set());
}

function maskInlineCodeRawSpans(src: string, tokens: string[]): string {
    return scanInlineCodeSpans(src, '\x00WALNUTFENCE', (raw) => {
        const idx = tokens.length;
        tokens.push(raw);
        return `\x00WALNUTINLFENCE${idx}END\x00`;
    });
}

export function interpolateMdComponentTemplate(tpl: string, data: { content: string; raw_content?: string; title?: string }): string {
    if (!tpl || typeof tpl !== 'string') return '';
    const encodeBraces = (s: unknown) => String(s ?? '')
        .replace(/\{\{/g, '\x00MDTPLLB\x00')
        .replace(/\}\}/g, '\x00MDTPLRB\x00');
    const safeContent = encodeBraces(data.content);
    const safeRawContent = encodeBraces(data.raw_content);
    const encodedTitle = encodeBraces(data.title);

    const resolveCond = (key: string) => {
        if (key === 'title') return encodedTitle.trim().length > 0;
        if (key === 'content') return safeContent.trim().length > 0;
        if (key === 'raw_content') return safeRawContent.trim().length > 0;
        return false;
    };

    let out = tpl.replace(/\{\{#if\s+([\w.-]+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g, (_, key, truthy, falsy = '') =>
        resolveCond(key) ? truthy : falsy
    );
    out = out
        .replace(/\{\{\{?\s*title\s*\}?\}\}/g, () => encodedTitle)
        .replace(/\{\{\{?\s*raw_content\s*\}?\}\}/g, () => safeRawContent)
        .replace(/\{\{\{?\s*content\s*\}?\}\}/g, () => safeContent);
    return out.replace(/\x00MDTPLLB\x00/g, '{{').replace(/\x00MDTPLRB\x00/g, '}}');
}

function extractAttrTitle(rawAttrs: string): string {
    if (!rawAttrs) return '';
    const m = rawAttrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return m ? (m[1] ?? m[2] ?? '') : '';
}

export function processMarkdownComponentsCore(
    contentRaw: string,
    themeMdComps?: Record<string, string> | null,
    opts: MarkdownComponentRenderOptions = {}
): string {
    if (!contentRaw || typeof contentRaw !== 'string') return '';
    const normalizedRaw = contentRaw.replace(/\r\n?/g, '\n');
    const trimmed = normalizedRaw.trim();
    if (!trimmed) return '';
    if (opts.skipJsonArray && (trimmed.startsWith('[{') || trimmed === '[]')) return '';

    const comps = themeMdComps && typeof themeMdComps === 'object' ? themeMdComps : {};
    const compKeys = Object.keys(comps).filter((k) => !isReservedWikiPrefix(k));
    if (compKeys.length === 0) {
        return renderMarkdownCore(normalizedRaw, opts);
    }

    const compLowerMap: Record<string, string> = {};
    for (const k of compKeys) {
        compLowerMap[k.toLowerCase()] = comps[k];
    }
    const getCompTpl = (tag: string) => {
        if (isReservedWikiPrefix(tag)) return '';
        return comps[tag] || compLowerMap[String(tag || '').toLowerCase()] || '';
    };

    // Shield fenced code blocks and inline backticks BEFORE custom component matching so syntax examples stay literal.
    const { masked: initialMasked, restore: restoreShieldedCode } = shieldCodeBeforeSyntaxScan(normalizedRaw);
    let processed = initialMasked;

    const docUsedHeadingIds = new Set<string>();
    const placeholders: string[] = [];
    const renderTpl = opts.renderComponentTemplate || interpolateMdComponentTemplate;

    const buildCompPlaceholder = (tag: string, rawInner: string, rawTitle = ''): string | null => {
        const tpl = getCompTpl(tag);
        if (!tpl) return null;
        const plainRawText = restoreShieldedCode(rawInner).trim();
        const rawContent = restorePreEscapedTokens(escapeHtmlText(plainRawText), opts);
        // Skip Markdown compilation when template consumes raw_content only (e.g. :::math / KaTeX) so \\, *, and { stay intact.
        const needsCompiled = /\{\{\{?\s*content\s*\}?\}\}|\{\{#if\s+content\s*\}\}/i.test(tpl);
        const innerHtml = needsCompiled
            ? renderMarkdownInternal(plainRawText, opts, docUsedHeadingIds).replace(/^<p[^>]*>([\s\S]*)<\/p>$/, '$1')
            : '';
        const restoredTitle = restoreShieldedCode(rawTitle).trim();
        const compiledTitle = restoredTitle
            ? parseInlineCore(restoredTitle, opts).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
            : '';
        let rendered = renderTpl(tpl, { content: innerHtml, raw_content: rawContent, title: compiledTitle });
        if (opts.onComponentHtml) {
            rendered = opts.onComponentHtml(rendered);
        }
        const idx = placeholders.length;
        placeholders.push(rendered);
        return `\n\nWALNUTMDCOMPPLACEHOLDER${idx}TOKEN\n\n`;
    };

    const compTagNames = Array.from(new Set(compKeys.flatMap((k) => [k, k.toLowerCase(), k.replace(/[-_]/g, '')])))
        .filter(Boolean)
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    if (compTagNames.length > 0) {
        const joined = compTagNames.join('|');
        const htmlTagRe = new RegExp(`<(${joined})(?:\\s+([^>]*))?>([\\s\\S]*?)<\\/\\1>`, 'gi');
        processed = processed.replace(htmlTagRe, (match, tag, rawAttrs = '', inner) => {
            return buildCompPlaceholder(tag, inner, extractAttrTitle(rawAttrs)) ?? match;
        });

        const fenceCompRe = new RegExp(`(^|\\n):::(${joined})(?:[ \\t]+([^\\n]*))?\\n([\\s\\S]*?)\\n:::[ \\t]*(?=\\n|$)`, 'gi');
        processed = processed.replace(fenceCompRe, (match, leadNl, tag, rawTitle = '', inner) => {
            const ph = buildCompPlaceholder(tag, inner, rawTitle);
            return ph ? `${leadNl}${ph}` : match;
        });
    }

    // Track bracket depth so nested [[wikilinks]] inside [[tag: ...]] do not close the outer component early.
    const prefixRegex = /\[\[([a-zA-Z0-9_\u4e00-\u9fa5-]+)\s*[:：]\s*/g;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    let out = '';

    while ((match = prefixRegex.exec(processed)) !== null) {
        const tag = match[1];
        if (!getCompTpl(tag)) continue;

        const startIndex = match.index;
        const contentStart = startIndex + match[0].length;
        let depth = 0;
        let closingIndex = -1;

        for (let i = contentStart; i < processed.length - 1; i++) {
            if (processed[i] === '[' && processed[i + 1] === '[') {
                depth++;
                i++;
            } else if (processed[i] === ']' && processed[i + 1] === ']') {
                if (depth > 0) {
                    depth--;
                    i++;
                } else {
                    closingIndex = i;
                    break;
                }
            }
        }

        if (closingIndex !== -1) {
            out += processed.slice(lastIndex, startIndex);
            const ph = buildCompPlaceholder(tag, processed.slice(contentStart, closingIndex), '');
            out += ph ?? processed.slice(startIndex, closingIndex + 2);
            lastIndex = closingIndex + 2;
            prefixRegex.lastIndex = lastIndex;
        }
    }
    out += processed.slice(lastIndex);
    processed = restoreShieldedCode(out);

    let html = renderMarkdownInternal(processed, opts, docUsedHeadingIds);
    placeholders.forEach((compHtml, idx) => {
        const tokenRegex = new RegExp(`<p[^>]*>\\s*WALNUTMDCOMPPLACEHOLDER${idx}TOKEN\\s*<\\/p>|WALNUTMDCOMPPLACEHOLDER${idx}TOKEN`, 'g');
        html = html.replace(tokenRegex, () => compHtml);
    });

    return html;
}
