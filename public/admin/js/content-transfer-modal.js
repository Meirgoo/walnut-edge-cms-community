(function() {
    'use strict';

    const t = function(key, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    const escapeHtml = function(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    };

    const readJsonScript = function(id, fallback) {
        try {
            const el = document.getElementById(id);
            return el && el.textContent ? JSON.parse(el.textContent) : fallback;
        } catch {
            return fallback;
        }
    };

    window.__WALNUT_TRANSFER_ADAPTERS__ = window.__WALNUT_TRANSFER_ADAPTERS__ || {};

    let activeModule = '';
    let activeContext = '';
    let activeTab = 'import';
    let lastExportFilename = 'export.json';
    let lastAiFilename = 'ai-context.md';

    function getModalEl() {
        return document.getElementById('content-transfer-modal');
    }

    function resolveModuleAndContext(moduleOverride, ctxOverride) {
        const modal = getModalEl();
        const mod = moduleOverride || (modal && modal.getAttribute('data-module')) || activeModule || 'article';
        const ctx = ctxOverride || (modal && modal.getAttribute('data-context')) || activeContext || 'list';
        return { mod: mod, ctx: ctx };
    }

    window.getContentTransferWriteMode = function() {
        const appendEl = document.getElementById('transfer-write-mode-append');
        return appendEl && appendEl.checked ? 'append' : 'overwrite';
    };

    window.getContentTransferStatusMode = function() {
        const preserveEl = document.getElementById('transfer-import-status-preserve');
        return preserveEl && preserveEl.checked ? 'preserve' : 'draft';
    };

    window.getSelectedContentRowIds = function(moduleName) {
        const mod = moduleName || resolveModuleAndContext().mod;
        const selector = mod === 'dataset'
            ? '.dataset-select-box:checked'
            : '.row-select-box:checked, .article-select-box:checked';
        return Array.from(document.querySelectorAll(selector))
            .map(function(el) { return el.getAttribute('data-id'); })
            .filter(Boolean);
    };

    function parseMarkdownFrontmatter(rawText, fileName) {
        const text = String(rawText || '').replace(/\r\n/g, '\n');
        const baseName = String(fileName || 'note.md').replace(/\.[^/.]+$/, '').trim() || 'note';
        const meta = {};
        let body = text;

        const fmMatch = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
        if (fmMatch) {
            body = fmMatch[2] || '';
            fmMatch[1].split('\n').forEach(function(line) {
                const idx = line.indexOf(':');
                if (idx <= 0) return;
                const k = line.slice(0, idx).trim();
                let v = line.slice(idx + 1).trim();
                if (!k) return;
                if (v.startsWith('[') && v.endsWith(']')) {
                    meta[k] = v.slice(1, -1).split(',').map(function(s) {
                        return s.trim().replace(/^['"]|['"]$/g, '');
                    }).filter(Boolean);
                } else {
                    meta[k] = v.replace(/^['"]|['"]$/g, '');
                }
            });
        }

        if (!meta.title) {
            const firstH1 = body.split('\n').find(function(l) { return l.trim().startsWith('# '); });
            meta.title = firstH1 ? firstH1.replace(/^#\s+/, '').trim() : baseName;
        }
        if (!meta.slug) {
            meta.slug = (window.WalnutContentRules && window.WalnutContentRules.normalizeContentSlug
                ? window.WalnutContentRules.normalizeContentSlug(baseName, 'article')
                : baseName.toLowerCase().replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '')) || ('item-' + Date.now().toString(36));
        }
        return { meta: meta, body: body };
    }

    function readFileAsText(file) {
        return new Promise(function(resolve, reject) {
            const reader = new FileReader();
            reader.onload = function(ev) {
                resolve({ name: file.name || '', text: String(ev.target && ev.target.result || '') });
            };
            reader.onerror = function() {
                reject(new Error('FILE_READ_FAILED'));
            };
            reader.readAsText(file);
        });
    }

    function mergeParsedFilesForModule(entries, mod, ctx) {
        if (!entries || !entries.length) return '';
        const mergedItems = [];
        const mergedDatasets = [];

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const name = String(entry.name || '').toLowerCase();
            const raw = String(entry.text || '').trim();
            if (!raw) continue;

            const isMd = name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.txt');
            if (isMd && (mod === 'article' || mod === 'micro')) {
                const parsedMd = parseMarkdownFrontmatter(raw, entry.name);
                if (entries.length === 1 && ctx === 'editor' && !name.endsWith('.json')) {
                    mergedItems.push({
                        meta: parsedMd.meta,
                        content_markdown: parsedMd.body
                    });
                } else {
                    mergedItems.push({
                        title: parsedMd.meta.title,
                        slug: parsedMd.meta.slug,
                        locale: parsedMd.meta.locale || undefined,
                        folder: parsedMd.meta.folder || undefined,
                        tags: parsedMd.meta.tags || undefined,
                        summary: parsedMd.meta.summary || '',
                        content_markdown: parsedMd.body,
                        metadata: parsedMd.meta
                    });
                }
                continue;
            }

            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    parsed.forEach(function(item) { mergedItems.push(item); });
                } else if (parsed && typeof parsed === 'object') {
                    if (Array.isArray(parsed.datasets)) {
                        parsed.datasets.forEach(function(ds) { mergedDatasets.push(ds); });
                    }
                    if (Array.isArray(parsed.items)) {
                        parsed.items.forEach(function(it) { mergedItems.push(it); });
                    } else if (parsed.page && typeof parsed.page === 'object') {
                        mergedItems.push(parsed.page);
                    } else {
                        mergedItems.push(parsed);
                    }
                }
            } catch {
                if (mod === 'article' || mod === 'micro') {
                    const parsedMd = parseMarkdownFrontmatter(raw, entry.name);
                    mergedItems.push({
                        title: parsedMd.meta.title,
                        slug: parsedMd.meta.slug,
                        content_markdown: parsedMd.body,
                        metadata: parsedMd.meta
                    });
                } else {
                    throw new Error(t('common.error'));
                }
            }
        }

        if (entries.length === 1 && mergedItems.length === 1 && mergedDatasets.length === 0) {
            return JSON.stringify(mergedItems[0], null, 2);
        }
        if (mod === 'page' && mergedDatasets.length > 0 && mergedItems.length === 1) {
            return JSON.stringify(Object.assign({}, mergedItems[0], { datasets: mergedDatasets }), null, 2);
        }
        if (mergedDatasets.length > 0) {
            return JSON.stringify({ items: mergedItems, datasets: mergedDatasets }, null, 2);
        }
        return JSON.stringify(mergedItems, null, 2);
    }

    function bindFileInput() {
        const fileInput = document.getElementById('transfer-import-file');
        const textArea = document.getElementById('transfer-import-textarea');
        const summaryEl = document.getElementById('transfer-import-files-summary');
        const feedback = document.getElementById('transfer-import-feedback');
        if (!fileInput || fileInput._transferBound) return;
        fileInput._transferBound = true;
        fileInput.addEventListener('change', async function() {
            const files = fileInput.files ? Array.from(fileInput.files) : [];
            if (!files.length) {
                if (summaryEl) {
                    summaryEl.textContent = '';
                    summaryEl.classList.add('hidden');
                }
                return;
            }
            if (feedback) feedback.innerHTML = '';
            try {
                const loaded = await Promise.all(files.map(readFileAsText));
                const { mod, ctx } = resolveModuleAndContext();
                const mergedText = mergeParsedFilesForModule(loaded, mod, ctx);
                if (textArea) {
                    textArea.value = mergedText;
                    textArea.dispatchEvent(new Event('input', { bubbles: true }));
                }
                if (summaryEl) {
                    summaryEl.textContent = t('content_transfer.files_selected', { count: files.length });
                    summaryEl.classList.remove('hidden');
                }
            } catch {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('content_transfer.file_read_error')) + '</span>';
            }
        });
    }

    function setExportActionButtonsDisabled(disabled) {
        const copyBtn = document.getElementById('btn-transfer-export-copy');
        const dlBtn = document.getElementById('btn-transfer-export-download');
        if (copyBtn) copyBtn.disabled = Boolean(disabled);
        if (dlBtn) dlBtn.disabled = Boolean(disabled);
    }

    async function refreshExportTab() {
        const { mod, ctx } = resolveModuleAndContext();
        const hintEl = document.getElementById('transfer-export-hint');
        const statusEl = document.getElementById('transfer-export-status');
        const emptyEl = document.getElementById('transfer-export-empty-state');
        const previewEl = document.getElementById('transfer-export-preview');
        const adapter = window.__WALNUT_TRANSFER_ADAPTERS__[mod];

        if (statusEl) statusEl.textContent = '';
        if (ctx === 'editor') {
            if (emptyEl) emptyEl.classList.add('hidden');
            if (previewEl) previewEl.classList.remove('hidden');
            if (hintEl) hintEl.textContent = t('content_transfer.export_editor_hint');
            let payloadObj = null;
            if (adapter && typeof adapter.buildEditorExportPayload === 'function') {
                const res = adapter.buildEditorExportPayload();
                payloadObj = res && res.data !== undefined ? res.data : res;
                if (res && res.filename) lastExportFilename = res.filename;
            } else {
                lastExportFilename = mod + '-export.json';
            }
            if (previewEl) {
                previewEl.value = typeof payloadObj === 'string'
                    ? payloadObj
                    : JSON.stringify(payloadObj || {}, null, 2);
            }
            setExportActionButtonsDisabled(false);
            return;
        }

        // List pages never export anything unless at least one row is checked.
        const selectedIds = window.getSelectedContentRowIds(mod);
        if (selectedIds.length === 0) {
            if (hintEl) hintEl.textContent = '';
            if (previewEl) {
                previewEl.value = '';
                previewEl.classList.add('hidden');
            }
            if (emptyEl) emptyEl.classList.remove('hidden');
            setExportActionButtonsDisabled(true);
            return;
        }

        if (emptyEl) emptyEl.classList.add('hidden');
        if (previewEl) previewEl.classList.remove('hidden');
        if (hintEl) hintEl.textContent = t('content_transfer.export_selected_hint', { count: selectedIds.length });
        if (statusEl) statusEl.textContent = t('content_transfer.export_loading');
        setExportActionButtonsDisabled(true);

        const endpointMap = {
            article: '/admin/articles/api/export-selected?ids=',
            micro: '/admin/micros/api/export-selected?ids=',
            page: '/admin/pages/api/export-selected?ids=',
            dataset: '/admin/datasets/api/collections/export-selected?ids='
        };
        lastExportFilename = (mod === 'dataset' ? 'dataset-collections' : mod + 's') + '-export-' + Date.now() + '.json';
        try {
            const url = (endpointMap[mod] || '/admin/articles/api/export-selected?ids=') + encodeURIComponent(selectedIds.join(','));
            const res = await fetch(url);
            const text = await res.text();
            if (!res.ok) {
                if (statusEl) statusEl.textContent = text || t('common.error');
                if (previewEl) previewEl.value = '';
                return;
            }
            let formatted = text;
            try {
                formatted = JSON.stringify(JSON.parse(text), null, 2);
            } catch {}
            if (previewEl) previewEl.value = formatted;
            if (statusEl) statusEl.textContent = '';
            setExportActionButtonsDisabled(false);
        } catch {
            if (statusEl) statusEl.textContent = t('common.network_error');
            if (previewEl) previewEl.value = '';
        }
    }

    function refreshAiTab() {
        const { mod, ctx } = resolveModuleAndContext();
        const hintEl = document.getElementById('transfer-ai-ctx-hint');
        const includeRow = document.getElementById('transfer-ai-include-payload-row');
        const includeEl = document.getElementById('transfer-ai-include-payload');
        const previewEl = document.getElementById('transfer-ai-preview');
        const adapter = window.__WALNUT_TRANSFER_ADAPTERS__[mod];

        if (hintEl) {
            hintEl.textContent = ctx === 'editor'
                ? t('content_transfer.ai_editor_hint')
                : t('content_transfer.ai_list_hint');
        }
        if (includeRow) {
            includeRow.classList.toggle('hidden', ctx !== 'editor' || mod === 'dataset');
        }
        if (includeEl && ctx === 'list') {
            includeEl.checked = false;
        }
        if (adapter && typeof adapter.buildAiContext === 'function') {
            const out = adapter.buildAiContext(ctx);
            const md = (out && typeof out === 'object') ? out.markdown : out;
            if (out && out.filename) lastAiFilename = out.filename;
            if (previewEl) previewEl.value = String(md || '');
        }
    }

    window.syncContentTransferPreviews = function() {
        if (activeTab === 'ai') refreshAiTab();
        else if (activeTab === 'export') refreshExportTab();
    };

    window.switchContentTransferTab = function(tab) {
        const normalized = (tab === 'export' || tab === 'ai') ? tab : 'import';
        activeTab = normalized;
        const { mod } = resolveModuleAndContext();

        const tabs = ['import', 'export', 'ai'];
        const activeCls = 'px-4 py-2.5 border-b-2 border-[var(--admin-accent)] text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        const idleCls = 'px-4 py-2.5 border-b-2 border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        tabs.forEach(function(k) {
            const btn = document.getElementById('btn-transfer-tab-' + k);
            const pane = document.getElementById('transfer-pane-' + k);
            if (btn) btn.className = k === normalized ? activeCls : idleCls;
            if (pane) pane.classList.toggle('hidden', k !== normalized);
        });

        const grantsBar = document.getElementById('transfer-grant-domains-bar');
        if (grantsBar) {
            const showGrants = (mod === 'article' || mod === 'page') && (normalized === 'import' || normalized === 'ai');
            grantsBar.classList.toggle('hidden', !showGrants);
        }

        if (normalized === 'export') refreshExportTab();
        if (normalized === 'ai') refreshAiTab();
    };

    window.openContentTransferModal = function(moduleOverride, ctxOverride, initialTab) {
        const modal = getModalEl();
        if (!modal) return;
        const resolved = resolveModuleAndContext(moduleOverride, ctxOverride);
        activeModule = resolved.mod;
        activeContext = resolved.ctx;
        modal.setAttribute('data-module', activeModule);
        modal.setAttribute('data-context', activeContext);

        const listHint = document.getElementById('transfer-list-import-hint');
        const listStatusBox = document.getElementById('transfer-list-status-mode-box');
        const writeModeBox = document.getElementById('transfer-editor-write-mode-box');
        const datasetTargetWrap = document.getElementById('transfer-dataset-target-wrap');
        const pageOptsBox = document.getElementById('transfer-page-options-box');
        const datasetOptsBox = document.getElementById('transfer-dataset-options-box');
        const singleMetaRow = document.getElementById('transfer-single-meta-row');
        const aiPageCtrls = document.getElementById('transfer-ai-page-controls');
        const includeEl = document.getElementById('transfer-ai-include-payload');
        const fileInput = document.getElementById('transfer-import-file');
        const summaryEl = document.getElementById('transfer-import-files-summary');
        const feedback = document.getElementById('transfer-import-feedback');
        const overwriteRadio = document.getElementById('transfer-write-mode-overwrite');
        const draftStatusRadio = document.getElementById('transfer-import-status-draft');

        if (listHint) listHint.classList.toggle('hidden', activeContext !== 'list');
        if (listStatusBox) listStatusBox.classList.toggle('hidden', activeContext !== 'list');
        if (writeModeBox) writeModeBox.classList.toggle('hidden', activeContext !== 'editor');
        if (datasetTargetWrap) datasetTargetWrap.classList.toggle('hidden', !(activeModule === 'dataset' && activeContext === 'list'));
        if (pageOptsBox) pageOptsBox.classList.toggle('hidden', activeModule !== 'page');
        if (datasetOptsBox) datasetOptsBox.classList.toggle('hidden', activeModule !== 'dataset');
        if (singleMetaRow) singleMetaRow.classList.toggle('hidden', !(activeContext === 'list' && (activeModule === 'article' || activeModule === 'page')));
        if (aiPageCtrls) aiPageCtrls.classList.toggle('hidden', activeModule !== 'page');
        if (overwriteRadio) overwriteRadio.checked = true;
        if (draftStatusRadio) draftStatusRadio.checked = true;

        if (includeEl) {
            includeEl.checked = activeContext === 'editor';
            if (!includeEl._transferBound) {
                includeEl._transferBound = true;
                includeEl.addEventListener('change', refreshAiTab);
            }
        }
        if (fileInput) fileInput.value = '';
        if (summaryEl) {
            summaryEl.textContent = '';
            summaryEl.classList.add('hidden');
        }
        if (feedback) feedback.innerHTML = '';

        bindFileInput();

        const adapter = window.__WALNUT_TRANSFER_ADAPTERS__[activeModule];
        if (adapter && typeof adapter.onOpen === 'function') {
            adapter.onOpen(activeContext, initialTab);
        }

        window.switchContentTransferTab(initialTab || 'import');
        modal.classList.remove('hidden');
    };

    window.closeContentTransferModal = function() {
        const modal = getModalEl();
        if (modal) modal.classList.add('hidden');
    };

    window.copyContentTransferExport = async function() {
        const previewEl = document.getElementById('transfer-export-preview');
        const text = previewEl ? previewEl.value : '';
        if (!text) return;
        if (window.walnutCopyText) {
            await window.walnutCopyText(text, t('content_transfer.export_copied'), t('content_transfer.copy_failed'));
        }
    };

    window.downloadContentTransferExport = function() {
        const previewEl = document.getElementById('transfer-export-preview');
        const text = previewEl ? previewEl.value : '';
        if (!text) return;
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(lastExportFilename || 'export.json', text, 'application/json');
        }
    };

    window.copyContentTransferAiContext = async function() {
        const previewEl = document.getElementById('transfer-ai-preview');
        const text = previewEl ? previewEl.value : '';
        if (!text) return;
        if (window.walnutCopyText) {
            await window.walnutCopyText(text, t('content_transfer.ai_copied'), t('content_transfer.copy_failed'));
        }
    };

    window.downloadContentTransferAiContext = function() {
        const previewEl = document.getElementById('transfer-ai-preview');
        const text = previewEl ? previewEl.value : '';
        if (!text) return;
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(lastAiFilename || 'ai-context.md', text, 'text/markdown;charset=utf-8');
        }
    };

    window.submitContentTransferImport = async function() {
        const { mod, ctx } = resolveModuleAndContext();
        const textArea = document.getElementById('transfer-import-textarea');
        const feedback = document.getElementById('transfer-import-feedback');
        const rawText = String(textArea && textArea.value || '').trim();
        if (feedback) feedback.innerHTML = '';
        if (!rawText) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('content_transfer.import_empty_error')) + '</span>';
            return;
        }
        const adapter = window.__WALNUT_TRANSFER_ADAPTERS__[mod];
        if (adapter && typeof adapter.submitImport === 'function') {
            await adapter.submitImport(rawText, ctx, window.getContentTransferWriteMode());
        }
    };

    // Built-in Micro content adapter (supports list & editor, overwrite/append, batch JSON/Markdown)
    function parseMicroImportItems(rawText) {
        try {
            const parsed = JSON.parse(rawText);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && typeof parsed === 'object') {
                if (Array.isArray(parsed.items)) return parsed.items;
                return [parsed];
            }
        } catch {}
        const parsedMd = parseMarkdownFrontmatter(rawText, 'micro.md');
        return [{
            title: parsedMd.meta.title || '',
            slug: parsedMd.meta.slug || '',
            folder: parsedMd.meta.folder || '',
            tags: parsedMd.meta.tags || [],
            content_markdown: parsedMd.body
        }];
    }

    function readCurrentMicroEditorState() {
        const titleEl = document.getElementById('article-title-input');
        const localeEl = document.getElementById('form-locale-input');
        const folderEl = document.getElementById('micro-folder-input');
        const tagsEl = document.getElementById('form-tags-input');
        const progressEl = document.getElementById('progress-input-field');
        const editorEl = document.getElementById('editor-core');
        const tags = tagsEl && tagsEl.value
            ? tagsEl.value.split(',').map(function(s) { return s.trim(); }).filter(Boolean)
            : [];
        return {
            type: 'micro',
            title: titleEl ? titleEl.value.trim() : '',
            locale: localeEl ? localeEl.value.trim() : 'zh-CN',
            ...(folderEl && folderEl.value.trim() ? { folder: folderEl.value.trim() } : {}),
            ...(tags.length > 0 ? { tags: tags } : {}),
            ...(progressEl && progressEl.value.trim() ? { progress: progressEl.value.trim() } : {}),
            content_markdown: editorEl ? String(editorEl.value || '') : ''
        };
    }

    window.__WALNUT_TRANSFER_ADAPTERS__.micro = {
        buildEditorExportPayload: function() {
            const obj = readCurrentMicroEditorState();
            const safeSlug = (obj.title || 'micro').toLowerCase().replace(/[^\w\u4e00-\u9fa5-]+/g, '-').slice(0, 32) || 'micro';
            return { data: obj, filename: safeSlug + '-micro.json' };
        },
        buildAiContext: function(ctxMode) {
            const contractData = readJsonScript('content-transfer-data', {});
            const isEditor = ctxMode === 'editor';
            const includeEl = document.getElementById('transfer-ai-include-payload');
            const includePayload = isEditor && (!includeEl || includeEl.checked);
            const supportedLocales = Array.isArray(contractData.supportedLocales) && contractData.supportedLocales.length > 0
                ? contractData.supportedLocales
                : ['zh-CN', 'en-US'];
            const payload = {
                module: 'micro',
                context_mode: isEditor ? 'editor' : 'list',
                supported_locales: supportedLocales,
                existing_folders: Array.isArray(contractData.folders) ? contractData.folders.slice(0, 30) : [],
                existing_tags: Array.isArray(contractData.tags) ? contractData.tags.slice(0, 30) : [],
                theme_md_components: Array.isArray(contractData.mdComponents) ? contractData.mdComponents : [],
                existing_routes: Array.isArray(contractData.existingRoutes) ? contractData.existingRoutes.slice(0, 60) : []
            };
            if (includePayload) {
                payload.current_micro = readCurrentMicroEditorState();
            }
            const rules = [
                'Output a single JSON object `{ "title": "...", "locale": "' + supportedLocales[0] + '", "folder": "...", "progress": "...", "tags": ["..."], "status": "published|draft", "content_markdown": "..." }`, an array `[{...}]` (list batch mode), or clean Markdown text (editor mode).',
                'Micro boundaries: Micro-content entries are consumed via `@api:micro:` / `@api:feed:` aggregations and have NO standalone public route or `seo` object (`slug` is auto-generated when omitted). Pick `locale` from `supported_locales`, and prefer reusing `existing_folders` / `existing_tags`.',
                isEditor
                    ? 'Editor mode (`writeMode` = `overwrite` or `append`) updates the current micro editor buffer (`content_markdown`, `title`, `locale`, `folder`, `progress`, `tags`) and stays unsaved until you click Save.'
                    : 'List mode creates brand-new micro entries (`POST /admin/micros/api/batch-import`).',
                'Markdown formatting: Supported in `content_markdown`: `#`–`######` headings (auto `#anchor` IDs), single line breaks -> `<br />`, `*italic*` / `**bold**` (do NOT use `_` / `__` for emphasis; underscores stay literal), `~~strike~~`, nested lists, `- [ ]`/`- [x]` task lists, GFM tables, fenced code blocks (```lang), ASCII backslash escapes (`\\*`, `\\#`), `[[slug]]` / `[[slug|label]]` wiki-links referencing `existing_routes`, and `:::<name> [optional title] ... :::` containers ONLY when `<name>` appears in `theme_md_components`. Unsupported (avoid): Setext `===` headings, 4-space indented code blocks, `[a][1]` reference links, footnotes (`[^1]`), `==highlight==`, and `> [!NOTE]`.'
            ];
            return {
                filename: (isEditor ? 'micro-editor' : 'micro-list') + '-ai-context.md',
                markdown: '# Walnut Micro-Content AI Context\n\n## Output Rules\n' +
                    rules.map(function(r) { return '- ' + r; }).join('\n') +
                    '\n\n```json\n' + JSON.stringify(payload, null, 2) + '\n```\n'
            };
        },
        submitImport: async function(rawText, ctxMode, writeMode) {
            const feedback = document.getElementById('transfer-import-feedback');
            const items = parseMicroImportItems(rawText);
            if (!items.length) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('content_transfer.import_no_items')) + '</span>';
                return;
            }
            if (ctxMode === 'editor') {
                const editorEl = document.getElementById('editor-core');
                const combinedBody = items.map(function(it) {
                    return String(it.content_markdown ?? it.content_raw ?? it.content ?? it.markdown ?? '');
                }).filter(Boolean).join('\n\n---\n\n');
                const first = items[0] || {};
                const firstMeta = (first.meta && typeof first.meta === 'object') ? first.meta : first;
                if (editorEl) {
                    if (writeMode === 'append') {
                        const existing = String(editorEl.value || '').replace(/\s+$/, '');
                        editorEl.value = existing ? (existing + '\n\n' + combinedBody) : combinedBody;
                    } else {
                        editorEl.value = combinedBody;
                    }
                    editorEl.dispatchEvent(new Event('input', { bubbles: true }));
                }
                const titleIn = document.getElementById('article-title-input');
                if (titleIn && firstMeta.title && (writeMode === 'overwrite' || !titleIn.value.trim())) {
                    titleIn.value = String(firstMeta.title).trim();
                }
                const folderIn = document.getElementById('micro-folder-input');
                if (folderIn && firstMeta.folder && (writeMode === 'overwrite' || !folderIn.value.trim())) {
                    folderIn.value = String(firstMeta.folder).trim();
                }
                const progVal = firstMeta.progress !== undefined ? firstMeta.progress : first.progress;
                const progIn = document.getElementById('progress-input-field');
                if (progIn && progVal !== undefined && (writeMode === 'overwrite' || !progIn.value.trim())) {
                    progIn.value = String(progVal || '').trim();
                    progIn.dispatchEvent(new Event('input', { bubbles: true }));
                }
                const locVal = String(firstMeta.locale || first.locale || '').trim();
                const locIn = document.getElementById('form-locale-input');
                if (locVal && writeMode === 'overwrite' && locIn) {
                    locIn.value = locVal;
                }
                const tagList = Array.isArray(firstMeta.tags)
                    ? firstMeta.tags
                    : (typeof firstMeta.tags === 'string' ? firstMeta.tags.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : []);
                if (tagList.length > 0 && typeof window.__walnutSetArticleEditorTags === 'function') {
                    if (writeMode === 'append') {
                        const cur = (document.getElementById('form-tags-input')?.value || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
                        window.__walnutSetArticleEditorTags(Array.from(new Set(cur.concat(tagList))));
                    } else {
                        window.__walnutSetArticleEditorTags(tagList);
                    }
                }
                window.closeContentTransferModal();
                if (window.showToast) {
                    window.showToast(t(writeMode === 'append' ? 'content_transfer.append_success' : 'content_transfer.overwrite_success'), 'success');
                }
                return;
            }

            const contractData = readJsonScript('content-transfer-data', {});
            const defaultLocale = (Array.isArray(contractData.supportedLocales) && contractData.supportedLocales[0]) || 'zh-CN';
            const statusMode = typeof window.getContentTransferStatusMode === 'function' ? window.getContentTransferStatusMode() : 'draft';
            const batchItems = items.map(function(it, idx) {
                const m = (it.meta && typeof it.meta === 'object') ? it.meta : (it.metadata && typeof it.metadata === 'object' ? it.metadata : {});
                const md = String(it.content_markdown ?? it.content_raw ?? it.content ?? it.markdown ?? '');
                const folder = it.folder || m.folder || '';
                const tags = Array.isArray(it.tags || m.tags) ? (it.tags || m.tags) : [];
                const progress = it.progress !== undefined ? it.progress : m.progress;
                const itemStatus = statusMode === 'draft'
                    ? 'draft'
                    : ((it.status === 'draft' || it.status === 'scheduled' || it.status === 'published') ? it.status : 'draft');
                return {
                    type: 'micro',
                    title: String(it.title || m.title || ('Micro #' + (idx + 1))).trim(),
                    slug: String(it.slug || m.slug || ('memo-' + Date.now().toString(36) + '-' + idx)).trim(),
                    locale: it.locale || m.locale || defaultLocale,
                    content_raw: md,
                    status: itemStatus,
                    ...(it.visibility || m.visibility ? { visibility: it.visibility || m.visibility } : {}),
                    ...(it.published_at !== undefined ? { published_at: it.published_at } : {}),
                    ...(progress !== undefined ? { progress: String(progress || '').trim() } : {}),
                    metadata: Object.assign({}, m, {
                        ...(folder ? { folder: folder } : {}),
                        ...(tags.length > 0 ? { tags: tags } : {})
                    })
                };
            });

            try {
                let totalCount = 0;
                const runFn = window.runChunkedBatchRequest;
                if (typeof runFn === 'function') {
                    const runRes = await runFn({
                        items: batchItems,
                        chunkSize: 15,
                        fallbackError: t('common.error'),
                        sendChunk: async function(chunk) {
                            const r = await window.walnutFetchJson('/admin/micros/api/batch-import', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ items: chunk, conflict_strategy: 'skip', status_mode: statusMode })
                            }, t('common.error'));
                            return { ok: r.ok, error: r.error, data: r.data };
                        }
                    });
                    if (!runRes.ok) {
                        window.closeContentTransferModal();
                        return;
                    }
                    (runRes.results || []).forEach(function(d) { totalCount += Number(d.count || 0); });
                } else {
                    for (let i = 0; i < batchItems.length; i += 15) {
                        const r = await window.walnutFetchJson('/admin/micros/api/batch-import', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ items: batchItems.slice(i, i + 15), conflict_strategy: 'skip', status_mode: statusMode })
                        }, t('common.error'));
                        if (!r.ok) {
                            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(r.error || t('common.error')) + '</span>';
                            return;
                        }
                        totalCount += Number(r.data.count || 0);
                    }
                }
                window.closeContentTransferModal();
                if (window.showToast) {
                    window.showToast(t('content_transfer.micro_import_batch_success', { count: totalCount }), 'success');
                }
                if (typeof window.refreshAdminListView === 'function') window.refreshAdminListView();
                else window.location.reload();
            } catch {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('common.network_error')) + '</span>';
            }
        }
    };
})();
