import { renderTemplate } from './template';
import { buildLocalizedRoutePath } from '../core/i18n';
import {
    renderMarkdownCore,
    processMarkdownComponentsCore,
    escapeHtmlAttr,
    sanitizeUrlAttr,
    sanitizeSafeUrlRaw,
    type MarkdownRenderOptions
} from './md-core';

export interface MarkdownWikiLinkOptions {
    currentLocale?: string;
    defaultLocale?: string;
    targetPathMap?: Record<string, string>;
    preEscapedTokenPrefix?: string;
    preEscapedTokens?: string[];
}

export { escapeHtmlAttr, sanitizeUrlAttr, sanitizeSafeUrlRaw };

// Escape HTML-significant characters so embedded JSON cannot break out of an inline <script> tag.
export function safeJsonStringify(obj: any): string {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\//g, '\\u002f')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function buildServerRenderOptions(wikiOpts?: MarkdownWikiLinkOptions): MarkdownRenderOptions {
    return {
        skipJsonArray: true,
        externalLinkTarget: 'external',
        ...(wikiOpts?.preEscapedTokenPrefix && wikiOpts?.preEscapedTokens ? {
            preEscapedTokenPrefix: wikiOpts.preEscapedTokenPrefix,
            preEscapedTokens: wikiOpts.preEscapedTokens
        } : {}),
        resolveWikiLink: (rawTarget: string) => {
            const cleanRaw = String(rawTarget || '').trim();
            const mapped = wikiOpts?.targetPathMap?.[cleanRaw];
            if (mapped) return mapped;
            const cleanSlug = cleanRaw.replace(/^\/+/, '');
            if (wikiOpts?.currentLocale || wikiOpts?.defaultLocale) {
                return buildLocalizedRoutePath(
                    cleanSlug,
                    wikiOpts.currentLocale || wikiOpts.defaultLocale || 'zh-CN',
                    wikiOpts.defaultLocale || 'zh-CN'
                );
            }
            return '/' + cleanSlug;
        }
    };
}

export function renderMarkdownToHtml(md: string, wikiOpts?: MarkdownWikiLinkOptions): string {
    return renderMarkdownCore(md, buildServerRenderOptions(wikiOpts));
}

export function processThemeMarkdownComponents(contentRaw: string, themeMeta?: any, wikiOpts?: MarkdownWikiLinkOptions): string {
    return processMarkdownComponentsCore(contentRaw, themeMeta?.md_components, {
        ...buildServerRenderOptions(wikiOpts),
        renderComponentTemplate: (tpl, data) => renderTemplate(tpl, data, false)
    });
}
