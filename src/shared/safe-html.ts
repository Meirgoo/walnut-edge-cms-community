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

// Escape HTML-significant characters so embedded JSON cannot break out of an inline <script> tag.
export function safeJsonStringify(obj: any): string {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\//g, '\\u002f')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}
