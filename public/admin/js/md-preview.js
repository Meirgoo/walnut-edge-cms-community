(function() {
    'use strict';

    const core = window.WalnutMdCore || (typeof WalnutMdCore !== 'undefined' ? WalnutMdCore : null);
    if (!core) {
        return;
    }

    const previewRenderOpts = {
        externalLinkTarget: 'external',
        skipJsonArray: false,
        resolveWikiLink: function(slug) {
            const cleanSlug = String(slug || '').trim().replace(/^\/+/, '');
            return core.sanitizeUrlAttr('/' + cleanSlug);
        }
    };

    window.__EDGE_SANITIZE_PREVIEW_HTML__ = core.sanitizePreviewHtml;
    window.marked = {
        parse: function(raw) {
            return core.renderMarkdownCore(raw, previewRenderOpts);
        },
        parseInline: function(raw) {
            return core.parseInlineCore(raw, previewRenderOpts);
        },
        parseComponents: function(raw, mdComps) {
            return core.processMarkdownComponentsCore(raw, mdComps, {
                ...previewRenderOpts,
                onComponentHtml: core.sanitizePreviewHtml
            });
        },
        renderComponentTemplate: function(tpl, data) {
            return core.interpolateMdComponentTemplate(tpl, data);
        }
    };

    if (typeof window.updatePreview === 'function') {
        window.updatePreview();
    }
})();
