import { renderTemplate } from './template';
import { escapeHtmlAttr } from '../core/utils';
import { buildLocalizedRoutePath } from '../core/i18n';

export interface MarkdownWikiLinkOptions {
    currentLocale?: string;
    defaultLocale?: string;
    targetPathMap?: Record<string, string>;
}

export { escapeHtmlAttr };

// Escape HTML-significant characters so embedded JSON cannot break out of an inline <script> tag.
export function safeJsonStringify(obj: any): string {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\//g, '\\u002f')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

// Reject dangerous URI schemes (including control-char obfuscation) and HTML attribute breakout characters.
export function sanitizeUrlAttr(rawUrl: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '#blocked';
    const trimmed = rawUrl.trim();
    const disarmed = trimmed.replace(/[\x00-\x1f\x7f\s]+/g, '');
    if (/^(?:javascript|vbscript|data|blob):/i.test(disarmed)) {
        return '#blocked';
    }
    if (/["'<>]|\bon[a-z]+\s*=/i.test(trimmed)) {
        return '#blocked';
    }
    return escapeHtmlAttr(trimmed);
}

const GFM_TABLE_SEP_RE = /^\s*(?:\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?|\|\s*:?-{1,}:?\s*\|)\s*$/;
const BLOCK_START_RE = /^(?:#{1,6}\s|(?:-{3,}|\*{3,}|_{3,})$|&gt;(?:$|\s)|[-*+]\s|\d+\.\s|\x00MDSRVCODEBLK\d+\x00$)/;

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
    if (/^\x00MDSRVCODEBLK\d+\x00$/.test(header)) return false;
    return GFM_TABLE_SEP_RE.test(sep);
}

export function renderMarkdownToHtml(md: string, wikiOpts?: MarkdownWikiLinkOptions): string {
    if (!md || typeof md !== 'string') return '';
    // Normalize CRLF/CR upfront so browser textarea submissions match line-anchored block rules.
    const trimmed = md.replace(/\r\n?/g, '\n').trim();
    if (!trimmed || trimmed.startsWith('[{') || trimmed === '[]') return '';

    const resolveWikiHref = (rawTarget: string): string => {
        const cleanRaw = String(rawTarget || '').trim();
        const mapped = wikiOpts?.targetPathMap?.[cleanRaw];
        if (mapped) return sanitizeUrlAttr(mapped);
        const cleanSlug = cleanRaw.replace(/^\/+/, '');
        if (wikiOpts?.currentLocale || wikiOpts?.defaultLocale) {
            return sanitizeUrlAttr(buildLocalizedRoutePath(cleanSlug, wikiOpts.currentLocale || wikiOpts.defaultLocale || 'zh-CN', wikiOpts.defaultLocale || 'zh-CN'));
        }
        return sanitizeUrlAttr('/' + cleanSlug);
    };

    const parseInline = (text: string): string => {
        const inlineCodeTokens: string[] = [];
        let out = text.replace(/`([^`\n]+)`/g, (_, c) => {
            const idx = inlineCodeTokens.length;
            inlineCodeTokens.push(`<code>${c}</code>`);
            return `\x00MDSRVINLCODE${idx}\x00`;
        });
        out = out
            .replace(/!\[([^\[\]\n]*)\]\(([^)\n]+)\)/g, (_, a, s) => `<img src="${sanitizeUrlAttr(s)}" alt="${escapeHtmlAttr(a)}" />`)
            .replace(/\[([^\[\]\n]+)\]\(([^)\n]+)\)/g, (_, t, h) => `<a href="${sanitizeUrlAttr(h)}">${t}</a>`)
            .replace(/\[\[([^\[\]\n|]+)\|([^\[\]\n]+)\]\]/g, (_, target, label) => `<a href="${resolveWikiHref(target)}">${label}</a>`)
            .replace(/\[\[([^\[\]\n]+)\]\]/g, (_, target) => `<a href="${resolveWikiHref(target)}">${target}</a>`)
            .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
            .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
            .replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
        return out.replace(/\x00MDSRVINLCODE(\d+)\x00/g, (_, idx) => inlineCodeTokens[Number(idx)] || '');
    };

    const codeBlockTokens: string[] = [];
    // Escape HTML before extracting fenced code so raw <script> tags inside or outside fences remain neutralized.
    const escaped = trimmed.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/```([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)```/g, (_, l, c) => {
            const idx = codeBlockTokens.length;
            codeBlockTokens.push(`<pre><code class="language-${l || 'text'}">${c.trim()}</code></pre>`);
            return `\n\n\x00MDSRVCODEBLK${idx}\x00\n\n`;
        });

    const lines = escaped.split('\n');
    const htmlParts: string[] = [];
    let i = 0;

    while (i < lines.length) {
        const rawLine = lines[i];
        const lineTrimmed = rawLine.trim();
        if (!lineTrimmed) {
            i++;
            continue;
        }

        const cbMatch = lineTrimmed.match(/^\x00MDSRVCODEBLK(\d+)\x00$/);
        if (cbMatch) {
            htmlParts.push(codeBlockTokens[Number(cbMatch[1])] || '');
            i++;
            continue;
        }

        const headingMatch = lineTrimmed.match(/^(#{1,6})\s+(.+)$/);
        if (headingMatch) {
            const lvl = headingMatch[1].length;
            htmlParts.push(`<h${lvl}>${parseInline(headingMatch[2].trim())}</h${lvl}>`);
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
                if (!rowTrimmed || !rowTrimmed.includes('|') || /^\x00MDSRVCODEBLK\d+\x00$/.test(rowTrimmed)) {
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

        if (/^&gt;(?:$|\s)/.test(lineTrimmed)) {
            const qLines: string[] = [];
            while (i < lines.length && /^\s*&gt;(?:$|\s)/.test(lines[i])) {
                const qText = lines[i].replace(/^\s*&gt;[ \t]?/, '').trim();
                qLines.push(qText ? parseInline(qText) : '');
                i++;
            }
            htmlParts.push(`<blockquote>${qLines.join('<br />')}</blockquote>`);
            continue;
        }

        if (/^[-*+]\s+/.test(lineTrimmed)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                const itemText = lines[i].replace(/^\s*[-*+]\s+/, '').trim();
                items.push(`<li>${parseInline(itemText)}</li>`);
                i++;
            }
            htmlParts.push(`<ul>${items.join('')}</ul>`);
            continue;
        }

        if (/^\d+\.\s+/.test(lineTrimmed)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                const itemText = lines[i].replace(/^\s*\d+\.\s+/, '').trim();
                items.push(`<li>${parseInline(itemText)}</li>`);
                i++;
            }
            htmlParts.push(`<ol>${items.join('')}</ol>`);
            continue;
        }

        const pLines: string[] = [];
        while (i < lines.length) {
            const curTrimmed = lines[i].trim();
            if (pLines.length > 0 && (!curTrimmed || BLOCK_START_RE.test(curTrimmed) || isGfmTableStart(lines, i))) {
                break;
            }
            pLines.push(parseInline(lines[i].trimEnd()));
            i++;
        }
        if (pLines.length > 0) {
            const body = pLines.join('<br />');
            htmlParts.push(pLines.length === 1 && /^<img\b[^>]*>$/i.test(body) ? body : `<p>${body}</p>`);
        }
    }

    return htmlParts.join('\n');
}

export function processThemeMarkdownComponents(contentRaw: string, themeMeta?: any, wikiOpts?: MarkdownWikiLinkOptions): string {
    if (!contentRaw || typeof contentRaw !== 'string') return '';
    const normalizedRaw = contentRaw.replace(/\r\n?/g, '\n');
    const trimmed = normalizedRaw.trim();
    if (trimmed.startsWith('[{') || trimmed === '[]') return '';

    const themeMdComps: Record<string, string> = {
        ...(themeMeta?.md_components || {})
    };

    if (Object.keys(themeMdComps).length === 0) {
        return renderMarkdownToHtml(normalizedRaw, wikiOpts);
    }

    const placeholders: string[] = [];
    const getCompTpl = (k: string) => themeMdComps[k] || themeMdComps[k.toLowerCase()];

    let processed = normalizedRaw;

    const compTagNames = Array.from(new Set(Object.keys(themeMdComps).flatMap(k => [k, k.toLowerCase(), k.replace(/[-_]/g, '')])));
    if (compTagNames.length > 0) {
        const replaceMdComponentMatch = (match: string, tag: string, inner: string) => {
            const tpl = getCompTpl(tag);
            if (!tpl) return match;
            const innerHtml = renderMarkdownToHtml(inner.trim(), wikiOpts).replace(/^<p[^>]*>([\s\S]*)<\/p>$/, '$1');
            const idx = placeholders.length;
            placeholders.push(renderTemplate(tpl, { content: innerHtml }, false));
            return `\n\nWALNUTMDCOMPPLACEHOLDER${idx}TOKEN\n\n`;
        };
        const tagPattern = new RegExp(`<(${compTagNames.join('|')})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi');
        processed = processed.replace(tagPattern, replaceMdComponentMatch);

        const containerPattern = new RegExp(`:::(${compTagNames.join('|')})(?:[ \\t]+[^\\n]*)?\\n([\\s\\S]*?)\\n:::`, 'gi');
        processed = processed.replace(containerPattern, replaceMdComponentMatch);
    }

    // Track bracket depth so nested [[wikilinks]] inside [[tag: ...]] do not close the outer component early.
    const prefixRegex = /\[\[([a-zA-Z0-9_\u4e00-\u9fa5-]+)\s*[:：]\s*/g;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    let result = '';

    while ((match = prefixRegex.exec(processed)) !== null) {
        const tag = match[1];
        const tpl = getCompTpl(tag);
        if (!tpl) {
            continue;
        }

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
            result += processed.slice(lastIndex, startIndex);
            const innerContent = processed.slice(contentStart, closingIndex);
            const innerHtml = renderMarkdownToHtml(innerContent.trim(), wikiOpts).replace(/^<p[^>]*>([\s\S]*)<\/p>$/, '$1');
            const compHtml = renderTemplate(tpl, { content: innerHtml }, false);
            const idx = placeholders.length;
            placeholders.push(compHtml);
            result += `\n\nWALNUTMDCOMPPLACEHOLDER${idx}TOKEN\n\n`;
            lastIndex = closingIndex + 2;
            prefixRegex.lastIndex = lastIndex;
        }
    }
    result += processed.slice(lastIndex);
    processed = result;

    let html = renderMarkdownToHtml(processed, wikiOpts);
    placeholders.forEach((compHtml, idx) => {
        const tokenRegex = new RegExp(`<p[^>]*>\\s*WALNUTMDCOMPPLACEHOLDER${idx}TOKEN\\s*<\\/p>|WALNUTMDCOMPPLACEHOLDER${idx}TOKEN`, 'g');
        html = html.replace(tokenRegex, compHtml);
    });

    return html;
}
