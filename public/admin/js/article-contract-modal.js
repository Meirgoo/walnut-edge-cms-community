(function() {
    'use strict';

    const t = (key, params) => {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    const GRANT_DOMAIN_KEYS = ['meta', 'seo', 'content'];
    const FORBIDDEN_AI_KEYS = new Set([
        'status', 'visibility', 'access_permission', 'access_password',
        'site_id', 'siteId', 'robots', 'id', 'author_id',
        '__proto__', 'constructor', 'prototype'
    ]);

    function readJsonScript(id, fallback) {
        try {
            const el = document.getElementById(id);
            return el && el.textContent ? JSON.parse(el.textContent) : fallback;
        } catch {
            return fallback;
        }
    }

    const escapeHtml = (window.__WALNUT_UTILS__ && window.__WALNUT_UTILS__.escapeHtml) || function(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };

    function sanitizeImagePreviewUrl(raw) {
        const val = String(raw || '').trim();
        if (!val) return '';
        if (val.startsWith('/') && !val.startsWith('//')) return val;
        if (/^https?:\/\//i.test(val)) return val;
        return '';
    }

    function stripForbiddenAiFields(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
        const clean = {};
        Object.keys(obj).forEach(function(k) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
            if (!FORBIDDEN_AI_KEYS.has(k)) clean[k] = obj[k];
        });
        return clean;
    }

    function readGrantDomains(ctxModeOverride, overrideObj) {
        if (overrideObj && typeof overrideObj === 'object') {
            return {
                meta: Boolean(overrideObj.meta),
                seo: Boolean(overrideObj.seo),
                content: Boolean(overrideObj.content)
            };
        }
        const metaEl = document.getElementById('article-contract-grant-meta');
        const seoEl = document.getElementById('article-contract-grant-seo');
        const contentEl = document.getElementById('article-contract-grant-content');
        if (metaEl || seoEl || contentEl) {
            return {
                meta: Boolean(metaEl && metaEl.checked),
                seo: Boolean(seoEl && seoEl.checked),
                content: Boolean(contentEl && contentEl.checked)
            };
        }
        const isList = ctxModeOverride === 'list';
        return { meta: isList, seo: isList, content: true };
    }

    function applyGrantDomainDefaults(ctxMode) {
        const isList = ctxMode === 'list';
        const defaults = { meta: isList, seo: isList, content: true };
        GRANT_DOMAIN_KEYS.forEach(function(key) {
            const el = document.getElementById('article-contract-grant-' + key);
            if (!el) return;
            el.checked = defaults[key];
            if (!el._contractBound) {
                el._contractBound = true;
                el.addEventListener('change', function() {
                    syncExportPreview();
                    if (typeof window.syncContentTransferPreviews === 'function') window.syncContentTransferPreviews();
                });
            }
        });
    }

    function buildOutputSchemaSpec(grants) {
        const schema = {};
        if (grants.meta) {
            schema.meta = {
                title: 'Article Title',
                slug: 'article-slug-or-essays/topic',
                locale: 'zh-CN',
                folder: 'essays',
                category: 'Guides',
                tags: ['edge', 'notes'],
                template_slug: '<optional slug from available_templates>',
                translation_group: '<optional key e.g. "post-intro" or from existing_routes[].translation_group>',
                cover_image_url: '<optional url from recent_media>',
                published_at: '<optional ISO8601 timestamp>'
            };
        }
        if (grants.seo) {
            schema.seo = {
                description: 'Concise SEO summary / description',
                keywords: ['keyword1', 'keyword2'],
                og_image: '<optional verified media url>',
                canonical_url: '<optional canonical url>',
                aliases: ['/optional-old-slug']
            };
        }
        if (grants.content) {
            schema.content_markdown = '# Heading\n\nLong-form Markdown body...';
        }
        return JSON.stringify(schema);
    }

    function readCurrentArticleEditorContent() {
        const editorEl = document.getElementById('editor-core');
        return editorEl ? String(editorEl.value || '') : '';
    }

    function getActiveModalEl() {
        return document.getElementById('content-transfer-modal') || document.getElementById('article-contract-modal');
    }

    function getTransferEl(unifiedId, legacyId) {
        return document.getElementById(unifiedId) || document.getElementById(legacyId);
    }

    window.buildArticleAiContextPayload = function(options) {
        const opts = options && typeof options === 'object' ? options : {};
        const contractData = readJsonScript('article-contract-data', {});
        const modalCtxAttr = getActiveModalEl()?.getAttribute('data-context');
        const isListModal = opts.context ? opts.context === 'list' : (modalCtxAttr ? modalCtxAttr === 'list' : !document.getElementById('article-edit-form'));
        const grants = readGrantDomains(isListModal ? 'list' : 'editor', opts.grantDomains);

        const currentArticle = {
            import_mode: isListModal ? 'create_only' : 'edit_existing',
            write_policy: isListModal ? 'no_overwrite' : 'replace_content_merge_fields'
        };
        const titleInput = document.getElementById('article-title-input');
        const slugInput = document.getElementById('slug-input');
        const localeInput = document.getElementById('form-locale-input');
        if (titleInput && titleInput.value.trim()) currentArticle.title = titleInput.value.trim();
        if (slugInput && slugInput.value.trim()) currentArticle.slug = slugInput.value.trim();
        if (localeInput && localeInput.value.trim()) currentArticle.locale = localeInput.value.trim();

        const includeCheckbox = getTransferEl('transfer-ai-include-payload', 'article-contract-include-payload');
        const includePayload = typeof opts.includePayload === 'boolean'
            ? opts.includePayload
            : (!isListModal && Boolean(includeCheckbox && includeCheckbox.checked));

        const templates = Array.isArray(contractData.availableTemplates) ? contractData.availableTemplates : [];
        const existingRoutes = Array.isArray(contractData.existingRoutes) ? contractData.existingRoutes.slice(0, 80) : [];
        const tax = contractData.siteTaxonomy || {};
        const mdComponents = Array.isArray(contractData.mdComponents) ? contractData.mdComponents : [];
        const recentMedia = Array.isArray(contractData.recentMedia) ? contractData.recentMedia.slice(0, 8) : [];

        const supportedLocales = Array.isArray(contractData.supportedLocales) && contractData.supportedLocales.length > 0
            ? contractData.supportedLocales
            : ['zh-CN', 'en-US'];

        const payload = {
            grant_domains: grants,
            hard_locked_fields: Array.from(FORBIDDEN_AI_KEYS),
            supported_locales: supportedLocales,
            current_article: currentArticle,
            available_templates: templates.map(function(tp) {
                return {
                    slug: tp.slug,
                    title: tp.title,
                    ...(tp.locale ? { locale: tp.locale } : {})
                };
            }),
            existing_routes: existingRoutes,
            site_taxonomy: {
                folders: Array.isArray(tax.folders) ? tax.folders.slice(0, 30) : [],
                tags: Array.isArray(tax.tags) ? tax.tags.slice(0, 30) : [],
                categories: Array.isArray(tax.categories) ? tax.categories.slice(0, 30) : []
            },
            theme_md_components: mdComponents,
            recent_media: recentMedia
        };
        if (includePayload) {
            payload.content_markdown = readCurrentArticleEditorContent();
        }
        return payload;
    };

    window.buildArticleAiContextMarkdown = function(options) {
        const ctxPayload = window.buildArticleAiContextPayload(options);
        const ca = ctxPayload.current_article || { import_mode: 'create_only', write_policy: 'no_overwrite' };
        const grants = ctxPayload.grant_domains || { meta: true, seo: true, content: true };
        const enabledDomains = GRANT_DOMAIN_KEYS.filter(function(k) { return grants[k]; });
        const outputSchema = buildOutputSchemaSpec(grants);
        const rules = [
            'Output a single valid JSON object permitting grant_domains [' + (enabledDomains.join(', ') || 'none') + ']: `' + outputSchema + '` (omit ungranted domains; ungranted keys are stripped automatically on import).',
            'Hard-locked forbidden fields: NEVER emit `status` (newly created articles are always forced to `draft`), `visibility` (always forced to `public`), `access_permission`, `access_password`, `site_id`, or `robots`.',
            'Entry write semantics (`current_article.import_mode` = `' + ca.import_mode + '`, `write_policy` = `' + ca.write_policy + '`): ' +
                (ca.import_mode === 'create_only'
                    ? 'Articles List `Create Article from JSON` (`ARTICLE_CREATE_FROM_JSON`) is STRICTLY `create_only` / `no_overwrite`: it ALWAYS creates a brand-new `draft` article and rejects same-locale `meta.slug` collisions against `existing_routes` with HTTP 409 (never overwrites existing articles).'
                    : 'Article Editor import is `edit_existing` / `replace_content_merge_fields`: when `content` is granted, `content_markdown` replaces the Markdown editor buffer cleanly; when `meta`/`seo` are granted, explicitly present non-forbidden keys merge onto editor form inputs and remain unsaved until you click Save.'),
            'Markdown formatting: Put well-structured Markdown inside `content_markdown`. Supported syntax: `#`–`######` headings (auto-generate deterministic `#anchor` IDs), single line breaks -> `<br />`, `*italic*` / `**bold**` (do NOT use `_` / `__` for emphasis; underscores stay literal for identifiers), `~~strike~~`, nested lists, `- [ ]`/`- [x]` task lists, GFM tables, fenced code blocks (```lang including ```mermaid / ```math), ASCII backslash escapes (`\\*`, `\\#`), `[[slug]]` / `[[slug|label]]` wiki-links referencing real slugs in `existing_routes`, and custom `:::<name> [optional title] ... :::` containers ONLY when `<name>` appears in `theme_md_components`. Unsupported (avoid): Setext `===` headings, 4-space indented code blocks, `[a][1]` reference links, footnotes (`[^1]`), `==highlight==`, and `> [!NOTE]`.',
            'Templates & translations: Pick `meta.template_slug` ONLY from `available_templates[].slug` (or omit to use the site default / theme article prototype). To associate multi-locale versions, set the same flat lowercase `[a-z0-9_-]` key (max 64 chars) on `meta.translation_group` across siblings (or reuse `existing_routes[].translation_group`) with no import order requirement (HTTP 409 if same-site `(translation_group, locale)` collides); omit `meta.translation_group` for standalone articles.',
            'Media redline: Only assign `meta.cover_image_url` or `seo.og_image` from matching entries in `recent_media` (`{ url, filename, alt }`), or omit them—never guess image URLs.',
            'Taxonomy alignment: Prefer reusing existing entries from `site_taxonomy.folders` / `tags` / `categories` when topically appropriate.'
        ];

        return '# Walnut Article Authoring Context\n\n## Authoring & Output Rules\n' +
            rules.map(function(r) { return '- ' + r; }).join('\n') +
            '\n\n```json\n' + JSON.stringify(ctxPayload, null, 2) + '\n```\n';
    };

    function syncExportPreview() {
        const previewEl = document.getElementById('article-contract-export-preview');
        if (!previewEl) return;
        previewEl.value = window.buildArticleAiContextMarkdown();
    }

    window.switchArticleContractTab = function(tab) {
        const isImport = tab === 'import';
        const exportBtn = document.getElementById('btn-article-contract-tab-export');
        const importBtn = document.getElementById('btn-article-contract-tab-import');
        const exportPane = document.getElementById('article-contract-pane-export');
        const importPane = document.getElementById('article-contract-pane-import');
        const activeCls = 'px-4 py-2.5 border-b-2 border-[var(--admin-accent)] text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        const idleCls = 'px-4 py-2.5 border-b-2 border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        if (exportBtn) exportBtn.className = isImport ? idleCls : activeCls;
        if (importBtn) importBtn.className = isImport ? activeCls : idleCls;
        if (exportPane) exportPane.classList.toggle('hidden', isImport);
        if (importPane) importPane.classList.toggle('hidden', !isImport);
        if (!isImport) syncExportPreview();
    };

    window.openArticleContractModal = function(ctxOverride, initialTab) {
        if (document.getElementById('content-transfer-modal') && typeof window.openContentTransferModal === 'function') {
            const mappedTab = initialTab === 'export' ? 'ai' : (initialTab || 'ai');
            window.openContentTransferModal('article', ctxOverride, mappedTab);
            return;
        }
        const modal = document.getElementById('article-contract-modal');
        if (!modal) return;
        const ctxMode = ctxOverride || modal.getAttribute('data-context') || (document.getElementById('article-edit-form') ? 'editor' : 'list');
        modal.setAttribute('data-context', ctxMode);
        applyGrantDomainDefaults(ctxMode);

        const includeRow = document.getElementById('article-contract-include-payload-row');
        const includeEl = document.getElementById('article-contract-include-payload');
        const exportPayloadBtn = document.getElementById('btn-export-article-payload-json');
        if (includeRow) includeRow.classList.toggle('hidden', ctxMode === 'list');
        if (exportPayloadBtn) exportPayloadBtn.classList.toggle('hidden', ctxMode === 'list');
        if (includeEl) {
            includeEl.checked = ctxMode === 'editor';
            if (!includeEl._contractBound) {
                includeEl._contractBound = true;
                includeEl.addEventListener('change', syncExportPreview);
            }
        }
        const metaRow = document.getElementById('article-contract-import-meta');
        if (metaRow) metaRow.classList.toggle('hidden', ctxMode !== 'list');

        const fileInput = document.getElementById('article-contract-import-file');
        const textArea = document.getElementById('article-contract-import-textarea');
        const feedback = document.getElementById('article-contract-import-feedback');
        if (fileInput && !fileInput._contractBound) {
            fileInput._contractBound = true;
            if (window.walnutReadFileInput) {
                window.walnutReadFileInput(fileInput, function(content) {
                    if (textArea) textArea.value = content;
                });
            }
        }
        if (feedback) feedback.textContent = '';

        window.switchArticleContractTab(initialTab || 'export');
        modal.classList.remove('hidden');
    };

    window.closeArticleContractModal = function() {
        if (document.getElementById('content-transfer-modal') && typeof window.closeContentTransferModal === 'function') {
            window.closeContentTransferModal();
            return;
        }
        const modal = document.getElementById('article-contract-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.copyArticleAiContext = async function() {
        const text = window.buildArticleAiContextMarkdown();
        if (window.walnutCopyText) {
            await window.walnutCopyText(text, t('articles.ai_context_copied'), t('articles.copy_failed'));
        }
    };

    window.downloadArticleAiContext = function() {
        const text = window.buildArticleAiContextMarkdown();
        const slugInput = document.getElementById('slug-input');
        const slugName = ((slugInput && slugInput.value) || 'article').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'article';
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(slugName + '-ai-context.md', text, 'text/markdown;charset=utf-8');
        }
    };

    window.exportArticlePayloadJson = function() {
        const titleInput = document.getElementById('article-title-input');
        const slugInput = document.getElementById('slug-input');
        const localeInput = document.getElementById('form-locale-input');
        const folderInput = document.getElementById('article-folder-input');
        const tagsInput = document.getElementById('form-tags-input');
        const summaryInput = document.getElementById('summary-input');
        const ogInput = document.getElementById('article-og-image-input');
        const slugName = ((slugInput && slugInput.value) || 'article').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'article';
        const tags = tagsInput && tagsInput.value ? tagsInput.value.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [];
        const obj = {
            meta: {
                title: titleInput ? titleInput.value.trim() : '',
                slug: slugInput ? slugInput.value.trim() : '',
                locale: localeInput ? localeInput.value.trim() : 'zh-CN',
                ...(folderInput && folderInput.value.trim() ? { folder: folderInput.value.trim() } : {}),
                ...(tags.length > 0 ? { tags: tags } : {})
            },
            seo: {
                ...(summaryInput && summaryInput.value.trim() ? { description: summaryInput.value.trim() } : {}),
                ...(ogInput && ogInput.value.trim() ? { og_image: ogInput.value.trim() } : {})
            },
            content_markdown: readCurrentArticleEditorContent()
        };
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(slugName + '-article.json', JSON.stringify(obj, null, 2), 'application/json');
        }
        if (window.showToast) window.showToast(t('articles.payload_exported'), 'success');
    };

    function parseArticleContractImportInput(parsed) {
        if (Array.isArray(parsed)) {
            return { isBatch: true, items: parsed };
        }
        if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.items)) {
                return { isBatch: true, items: parsed.items };
            }
            return { isBatch: false, article: parsed };
        }
        return null;
    }
    window.parseArticleContractImportPayload = parseArticleContractImportInput;

    function applyGrantedEditorFields(parsed, grants, writeMode) {
        let appliedCount = 0;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
        const isAppend = writeMode === 'append';
        const contractData = readJsonScript('article-contract-data', {});
        const templates = Array.isArray(contractData.availableTemplates) ? contractData.availableTemplates : [];

        if (grants.meta) {
            const rawMeta = Object.assign(
                {},
                stripForbiddenAiFields(parsed),
                stripForbiddenAiFields(parsed.metadata),
                stripForbiddenAiFields(parsed.meta)
            );
            const titleIn = document.getElementById('article-title-input');
            const slugIn = document.getElementById('slug-input');
            const folderIn = document.getElementById('article-folder-input');
            const pubAtIn = document.querySelector('#article-edit-form input[name="published_at"]');
            const progressIn = document.getElementById('progress-input-field');

            if (rawMeta.title && titleIn && (!isAppend || !titleIn.value.trim())) {
                titleIn.value = String(rawMeta.title);
                titleIn.dispatchEvent(new Event('input', { bubbles: true }));
                appliedCount++;
            }
            if (rawMeta.slug && slugIn && (!isAppend || !slugIn.value.trim())) {
                slugIn.value = String(rawMeta.slug);
                slugIn.dispatchEvent(new Event('input', { bubbles: true }));
                appliedCount++;
            }
            if (rawMeta.folder !== undefined && folderIn && (!isAppend || !folderIn.value.trim())) {
                folderIn.value = String(rawMeta.folder || '');
                appliedCount++;
            }
            if ((rawMeta.progress !== undefined || rawMeta.maturity !== undefined) && (!isAppend || !(progressIn && progressIn.value.trim()))) {
                const pVal = String(rawMeta.progress ?? rawMeta.maturity ?? '').trim();
                if (progressIn) progressIn.value = pVal;
                const matIn = document.getElementById('form-maturity-input');
                const progHidden = document.getElementById('form-progress-input');
                if (matIn) matIn.value = pVal;
                if (progHidden) progHidden.value = pVal;
                appliedCount++;
            }
            if (rawMeta.published_at && pubAtIn && (!isAppend || !pubAtIn.value)) {
                const formattedLocal = typeof window.formatDateTimeLocal === 'function'
                    ? window.formatDateTimeLocal(rawMeta.published_at)
                    : (function() {
                        const d = new Date(String(rawMeta.published_at));
                        return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16);
                    })();
                if (formattedLocal) {
                    pubAtIn.value = formattedLocal;
                    appliedCount++;
                }
            }
            if (rawMeta.locale && !isAppend && typeof window.selectLocaleOption === 'function') {
                const locVal = String(rawMeta.locale);
                const locItem = typeof CSS !== 'undefined' && CSS.escape
                    ? document.querySelector('#dropdown-menu-locale [data-value="' + CSS.escape(locVal) + '"]')
                    : null;
                if (locItem) {
                    window.selectLocaleOption(locVal, locItem.getAttribute('data-label') || locVal);
                    appliedCount++;
                }
            }
            const rawTg = rawMeta.translation_group !== undefined
                ? rawMeta.translation_group
                : (rawMeta.translationGroup !== undefined ? rawMeta.translationGroup : rawMeta.translation_group_id);
            if (rawTg !== undefined && rawTg !== null && !isAppend) {
                const cleanTg = String(rawTg).trim().toLowerCase();
                if (!cleanTg && typeof window.leaveTransGroup === 'function') {
                    window.leaveTransGroup();
                    appliedCount++;
                } else if (/^[a-z0-9_-]{1,64}$/.test(cleanTg) && typeof window.selectTransGroup === 'function') {
                    window.selectTransGroup(cleanTg, cleanTg);
                    appliedCount++;
                }
            }
            const tplRef = rawMeta.template_slug || rawMeta.templateSlug || rawMeta.template_id || rawMeta.template_page_id;
            if (tplRef && !isAppend && typeof window.selectTemplateOption === 'function') {
                const tpl = templates.find(function(tp) { return tp.slug === tplRef || tp.id === tplRef; });
                if (tpl) {
                    window.selectTemplateOption(tpl.id, tpl.slug, tpl.title);
                    appliedCount++;
                }
            }
            const tagSrc = rawMeta.tags;
            const nextTags = Array.isArray(tagSrc)
                ? tagSrc.map(function(v) { return String(v || '').trim(); }).filter(Boolean)
                : (typeof tagSrc === 'string' ? tagSrc.split(',').map(function(v) { return v.trim(); }).filter(Boolean) : null);
            if (nextTags !== null) {
                const existingTagsList = (document.getElementById('form-tags-input')?.value || '').split(',').map(function(v) { return v.trim(); }).filter(Boolean);
                const mergedTags = isAppend ? Array.from(new Set(existingTagsList.concat(nextTags))) : nextTags;
                if (typeof window.__walnutSetArticleEditorTags === 'function') {
                    window.__walnutSetArticleEditorTags(mergedTags);
                } else {
                    const tagsHidden = document.getElementById('form-tags-input');
                    if (tagsHidden) tagsHidden.value = mergedTags.join(',');
                }
                appliedCount++;
            }
        }

        if (grants.seo) {
            const rawSeo = Object.assign(
                {},
                stripForbiddenAiFields(parsed.metadata),
                stripForbiddenAiFields(parsed.seo)
            );
            const desc = rawSeo.description ?? rawSeo.summary ?? (parsed.summary !== undefined ? parsed.summary : undefined);
            const summaryIn = document.getElementById('summary-input');
            if (desc !== undefined && summaryIn && (!isAppend || !summaryIn.value.trim())) {
                summaryIn.value = String(desc || '');
                appliedCount++;
            }
            const kwIn = document.querySelector('#article-edit-form input[name="meta_keywords"]');
            if (rawSeo.keywords !== undefined && kwIn && (!isAppend || !kwIn.value.trim())) {
                kwIn.value = Array.isArray(rawSeo.keywords) ? rawSeo.keywords.join(', ') : String(rawSeo.keywords || '');
                appliedCount++;
            }
            const ogIn = document.getElementById('article-og-image-input');
            const ogPreview = document.getElementById('article-og-image-preview');
            if (rawSeo.og_image !== undefined && ogIn && (!isAppend || !ogIn.value.trim())) {
                ogIn.value = String(rawSeo.og_image || '');
                if (ogPreview) {
                    const safeSrc = sanitizeImagePreviewUrl(ogIn.value);
                    if (safeSrc) {
                        ogPreview.src = safeSrc;
                        ogPreview.classList.remove('hidden');
                    } else {
                        ogPreview.removeAttribute('src');
                        ogPreview.classList.add('hidden');
                    }
                }
                appliedCount++;
            }
            const aliasesIn = document.querySelector('#article-edit-form textarea[name="meta_aliases"]');
            if (Array.isArray(rawSeo.aliases) && aliasesIn && (!isAppend || !aliasesIn.value.trim())) {
                aliasesIn.value = rawSeo.aliases.join('\n');
                appliedCount++;
            }
        }

        if (grants.content) {
            const rawContent = parsed.content_markdown ?? parsed.content_raw ?? parsed.content ?? parsed.markdown;
            if (typeof rawContent === 'string') {
                const editorEl = document.getElementById('editor-core');
                if (editorEl) {
                    if (isAppend) {
                        const existing = String(editorEl.value || '').replace(/\s+$/, '');
                        editorEl.value = existing ? (existing + '\n\n' + rawContent) : rawContent;
                    } else {
                        editorEl.value = rawContent;
                    }
                    editorEl.dispatchEvent(new Event('input', { bubbles: true }));
                    appliedCount++;
                }
            }
        }

        return appliedCount;
    }

    window.submitArticleContractImport = async function(writeModeOverride) {
        const modal = getActiveModalEl();
        const textArea = getTransferEl('transfer-import-textarea', 'article-contract-import-textarea');
        const feedback = getTransferEl('transfer-import-feedback', 'article-contract-import-feedback');
        const rawText = (textArea && textArea.value || '').trim();
        if (feedback) feedback.textContent = '';
        if (!rawText) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_empty_error')) + '</span>';
            return;
        }
        const ctxMode = modal?.getAttribute('data-context') || (document.getElementById('article-edit-form') ? 'editor' : 'list');
        const writeMode = writeModeOverride || (typeof window.getContentTransferWriteMode === 'function' ? window.getContentTransferWriteMode() : 'overwrite');
        let parsed;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            if (ctxMode === 'editor') {
                parsed = { content_markdown: rawText };
            } else {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_invalid_json')) + '</span>';
                return;
            }
        }

        const bundle = parseArticleContractImportInput(parsed);
        if (!bundle) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_invalid_json')) + '</span>';
            return;
        }

        const grants = readGrantDomains(ctxMode);

        if (ctxMode === 'editor') {
            let targetObj = bundle.article;
            if (bundle.isBatch) {
                const items = Array.isArray(bundle.items) ? bundle.items : [];
                if (items.length === 0) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_invalid_content')) + '</span>';
                    return;
                }
                const combinedMd = items.map(function(it) {
                    return String(it?.content_markdown ?? it?.content_raw ?? it?.content ?? it?.markdown ?? '');
                }).filter(Boolean).join('\n\n---\n\n');
                targetObj = Object.assign({}, items[0], { content_markdown: combinedMd });
            }
            const appliedCount = applyGrantedEditorFields(targetObj, grants, writeMode);
            if (appliedCount === 0) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_grant_domain_empty_error')) + '</span>';
                return;
            }
            window.closeArticleContractModal();
            if (window.showToast) {
                window.showToast(t(writeMode === 'append' ? 'content_transfer.append_success' : 'articles.import_editor_applied'), 'success');
            }
            return;
        }

        const titleIn = getTransferEl('transfer-import-title', 'article-contract-import-title')?.value?.trim() || '';
        const slugIn = getTransferEl('transfer-import-slug', 'article-contract-import-slug')?.value?.trim() || '';

        if (!bundle.isBatch) {
            const obj = bundle.article;
            const rawContent = obj.content_markdown ?? obj.content_raw ?? obj.content ?? obj.markdown;
            const hasAnyValid = Boolean(
                (grants.content && typeof rawContent === 'string' && rawContent.length > 0) ||
                (grants.meta && (obj.meta || obj.title || obj.slug || titleIn || slugIn)) ||
                (grants.seo && (obj.seo || obj.summary)) ||
                titleIn || slugIn
            );
            if (!hasAnyValid) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_grant_domain_empty_error')) + '</span>';
                return;
            }

            const cleanMeta = grants.meta
                ? Object.assign(
                    {},
                    stripForbiddenAiFields(obj.metadata),
                    stripForbiddenAiFields(obj.meta),
                    {
                        ...(titleIn ? { title: titleIn } : (obj.title && !obj.meta?.title ? { title: obj.title } : {})),
                        ...(slugIn ? { slug: slugIn } : (obj.slug && !obj.meta?.slug ? { slug: obj.slug } : {})),
                        ...(obj.locale && !obj.meta?.locale ? { locale: obj.locale } : {}),
                        ...(obj.tags && !obj.meta?.tags ? { tags: obj.tags } : {}),
                        ...(obj.folder && !obj.meta?.folder ? { folder: obj.folder } : {})
                    }
                )
                : {
                    ...(titleIn ? { title: titleIn } : {}),
                    ...(slugIn ? { slug: slugIn } : {})
                };

            const cleanSeo = grants.seo
                ? Object.assign(
                    {},
                    stripForbiddenAiFields(obj.seo),
                    (!obj.seo?.description && obj.summary ? { description: obj.summary } : {})
                )
                : undefined;

            const grantedList = GRANT_DOMAIN_KEYS.filter(function(k) { return grants[k]; });
            try {
                const r = await window.walnutFetchJson('/admin/articles/api/create-from-json', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        grantedDomains: grantedList.length > 0 ? grantedList : (titleIn || slugIn ? ['meta'] : []),
                        payload: {
                            ...(Object.keys(cleanMeta).length ? { meta: cleanMeta } : {}),
                            ...(cleanSeo && Object.keys(cleanSeo).length ? { seo: cleanSeo } : {}),
                            ...(grants.content && typeof rawContent === 'string' ? { content_markdown: rawContent } : {})
                        }
                    })
                }, t('common.error'));
                const data = r.data || {};
                if (!r.ok) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(r.error || t('common.error')) + '</span>';
                    return;
                }
                window.closeArticleContractModal();
                if (window.showToast) {
                    window.showToast(t('articles.import_create_from_json_success', { title: data.title || '' }), 'success');
                }
                const nextUrl = data.editUrl || (data.articleId ? '/admin/articles/edit/' + data.articleId : '');
                setTimeout(function() {
                    if (nextUrl) window.location.href = nextUrl;
                    else if (window.refreshAdminListView) window.refreshAdminListView();
                    else window.location.reload();
                }, 350);
            } catch {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('common.network_error')) + '</span>';
            }
            return;
        }

        const statusMode = typeof window.getContentTransferStatusMode === 'function' ? window.getContentTransferStatusMode() : 'draft';
        const batchItems = (bundle.items || []).map(function(it, idx) {
            const m = grants.meta ? stripForbiddenAiFields(it?.meta || it?.metadata) : {};
            const s = String((grants.meta && (m.slug || it?.slug)) || (idx === 0 ? slugIn : '') || ('article-' + Date.now().toString(36) + '-' + idx)).trim();
            const tl = String((grants.meta && (m.title || it?.title)) || (idx === 0 ? titleIn : '') || s).trim();
            const md = grants.content ? String(it?.content_markdown ?? it?.content_raw ?? it?.content ?? it?.markdown ?? '') : '';
            const seoObj = grants.seo ? stripForbiddenAiFields(it?.seo) : {};
            const metaMerged = Object.assign({}, m, {
                ...(seoObj.keywords ? { keywords: seoObj.keywords } : {}),
                ...(seoObj.og_image ? { og_image: seoObj.og_image } : {}),
                ...(seoObj.canonical_url ? { canonical_url: seoObj.canonical_url } : {}),
                ...(seoObj.aliases ? { aliases: seoObj.aliases } : {})
            });
            const rawStatus = it?.status || m.status;
            const resolvedStatus = statusMode === 'draft'
                ? 'draft'
                : ((rawStatus === 'draft' || rawStatus === 'scheduled' || rawStatus === 'published') ? rawStatus : 'draft');
            return {
                title: tl,
                slug: s,
                locale: (grants.meta && (m.locale || it?.locale)) || undefined,
                summary: grants.seo ? String(seoObj.description ?? it?.summary ?? '') : '',
                content_raw: md,
                status: resolvedStatus,
                visibility: it?.visibility || m.visibility || 'public',
                ...(it?.published_at !== undefined ? { published_at: it.published_at } : {}),
                metadata: metaMerged
            };
        });
        if (!batchItems.length) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('articles.import_invalid_content')) + '</span>';
            return;
        }

        try {
            let totalCreated = 0;
            const runFn = window.runChunkedBatchRequest;
            if (typeof runFn === 'function') {
                const runRes = await runFn({
                    items: batchItems,
                    chunkSize: 15,
                    fallbackError: t('common.error'),
                    sendChunk: async function(chunk) {
                        const r = await window.walnutFetchJson('/admin/articles/api/batch-import', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ items: chunk, conflict_strategy: 'skip', status_mode: statusMode })
                        }, t('common.error'));
                        return { ok: r.ok, error: r.error, data: r.data };
                    }
                });
                if (!runRes.ok) {
                    window.closeArticleContractModal();
                    return;
                }
                (runRes.results || []).forEach(function(d) { totalCreated += Number(d.count || 0); });
            } else {
                for (let i = 0; i < batchItems.length; i += 15) {
                    const r = await window.walnutFetchJson('/admin/articles/api/batch-import', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ items: batchItems.slice(i, i + 15), conflict_strategy: 'skip', status_mode: statusMode })
                    }, t('common.error'));
                    if (!r.ok) {
                        if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(r.error || t('common.error')) + '</span>';
                        return;
                    }
                    totalCreated += Number(r.data.count || 0);
                }
            }
            window.closeArticleContractModal();
            if (window.showToast) {
                window.showToast(t('articles.import_batch_success', { count: totalCreated }), 'success');
            }
            if (typeof window.refreshAdminListView === 'function') {
                window.refreshAdminListView();
            } else {
                window.location.reload();
            }
        } catch {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('common.network_error')) + '</span>';
        }
    };

    function buildEditorArticleExportObj() {
        const titleInput = document.getElementById('article-title-input');
        const slugInput = document.getElementById('slug-input');
        const localeInput = document.getElementById('form-locale-input');
        const folderInput = document.getElementById('article-folder-input');
        const tagsInput = document.getElementById('form-tags-input');
        const summaryInput = document.getElementById('summary-input');
        const ogInput = document.getElementById('article-og-image-input');
        const slugName = ((slugInput && slugInput.value) || 'article').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'article';
        const tags = tagsInput && tagsInput.value ? tagsInput.value.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [];
        return {
            filename: slugName + '-article.json',
            data: {
                meta: {
                    title: titleInput ? titleInput.value.trim() : '',
                    slug: slugInput ? slugInput.value.trim() : '',
                    locale: localeInput ? localeInput.value.trim() : 'zh-CN',
                    ...(folderInput && folderInput.value.trim() ? { folder: folderInput.value.trim() } : {}),
                    ...(tags.length > 0 ? { tags: tags } : {})
                },
                seo: {
                    ...(summaryInput && summaryInput.value.trim() ? { description: summaryInput.value.trim() } : {}),
                    ...(ogInput && ogInput.value.trim() ? { og_image: ogInput.value.trim() } : {})
                },
                content_markdown: readCurrentArticleEditorContent()
            }
        };
    }

    window.__WALNUT_TRANSFER_ADAPTERS__ = window.__WALNUT_TRANSFER_ADAPTERS__ || {};
    window.__WALNUT_TRANSFER_ADAPTERS__.article = {
        onOpen: function(ctxMode) {
            applyGrantDomainDefaults(ctxMode);
        },
        buildEditorExportPayload: buildEditorArticleExportObj,
        buildAiContext: function(ctxMode) {
            const slugInput = document.getElementById('slug-input');
            const slugName = ((slugInput && slugInput.value) || 'article').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'article';
            return {
                filename: (ctxMode === 'editor' ? slugName : 'articles-list') + '-ai-context.md',
                markdown: window.buildArticleAiContextMarkdown({ context: ctxMode })
            };
        },
        submitImport: async function(_rawText, _ctxMode, writeMode) {
            await window.submitArticleContractImport(writeMode);
        }
    };
})();
