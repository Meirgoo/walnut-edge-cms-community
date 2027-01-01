(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };

    function syncEditorBootstrapData() {
        (window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {}).vcsVersionsMap = (function() {
            try {
                const el = document.getElementById('vcs-versions-data');
                return el ? JSON.parse(el.textContent || '{}') : {};
            } catch (e) {
                return {};
            }
        })();

        currentTags = (function () {
            try {
                const el = document.getElementById('article-tags-data');
                return el ? JSON.parse(el.textContent || '[]') : [];
            } catch (e) {
                return [];
            }
        })();
    }

    let currentTags = [];
    syncEditorBootstrapData();

    window.toggleEditorSidebar = function() {
        const sidebar = document.getElementById('editor-inspector-sidebar');
        const icon = document.getElementById('editor-sidebar-toggle-icon');
        if (!sidebar) return;

        if (window.innerWidth < 1024) {
            const willOpen = !sidebar.classList.contains('mobile-inspector-open');
            if (window.closeMobileDrawers) window.closeMobileDrawers();
            if (willOpen) {
                sidebar.classList.remove('hidden');
                sidebar.classList.add('mobile-inspector-open');
                if (typeof window.__walnutEnsureMobileDrawerBackdrop === 'function') {
                    window.__walnutEnsureMobileDrawerBackdrop(sidebar.parentElement || document.body).classList.remove('hidden');
                }
            }
            return;
        }

        if (sidebar.classList.contains('hidden')) {
            sidebar.classList.remove('hidden');
            if (icon) icon.innerText = 'dock_to_right';
            try { localStorage.setItem('walnut_editor_sidebar_collapsed', 'false'); } catch {}
        } else {
            sidebar.classList.add('hidden');
            if (icon) icon.innerText = 'view_sidebar';
            try { localStorage.setItem('walnut_editor_sidebar_collapsed', 'true'); } catch {}
        }
    };

    function applyResponsiveEditorLayout(prevWidth) {
        const w = typeof window.innerWidth === 'number' ? window.innerWidth : 1280;
        const sidebar = document.getElementById('editor-inspector-sidebar');
        const icon = document.getElementById('editor-sidebar-toggle-icon');
        if (sidebar) {
            if (w < 1024 && (prevWidth === undefined || prevWidth >= 1024)) {
                sidebar.classList.add('hidden');
                sidebar.classList.remove('mobile-inspector-open');
                if (icon) icon.innerText = 'view_sidebar';
            } else if (w >= 1024 && prevWidth !== undefined && prevWidth < 1024) {
                sidebar.classList.remove('mobile-inspector-open');
                let isCollapsed = false;
                try { isCollapsed = localStorage.getItem('walnut_editor_sidebar_collapsed') === 'true'; } catch {}
                sidebar.classList.toggle('hidden', isCollapsed);
                if (icon) icon.innerText = isCollapsed ? 'view_sidebar' : 'dock_to_right';
            }
        }
        if (w < 768) {
            const sourcePane = document.getElementById('editor-pane-source');
            if (sourcePane) {
                sourcePane.classList.add('w-full');
                sourcePane.classList.remove('w-1/2');
            }
        } else if (prevWidth !== undefined && prevWidth < 768) {
            let savedViewMode = 'edit';
            try { savedViewMode = localStorage.getItem('edge_editor_view_mode') || 'edit'; } catch {}
            if (window.setEditorViewMode) window.setEditorViewMode(savedViewMode);
        }
    }

    function initEditorSidebar() {
        let cachedCollapse = false;
        try { cachedCollapse = localStorage.getItem('walnut_editor_sidebar_collapsed') === 'true'; } catch {}
        const w = typeof window.innerWidth === 'number' ? window.innerWidth : 1280;
        const isCollapsed = cachedCollapse || w < 1024;
        const sidebar = document.getElementById('editor-inspector-sidebar');
        const icon = document.getElementById('editor-sidebar-toggle-icon');
        if (isCollapsed && sidebar && sidebar.classList) {
            sidebar.classList.add('hidden');
            if (icon) icon.innerText = 'view_sidebar';
        }
        applyResponsiveEditorLayout(undefined);
        if (!window.__walnutEditorResizeBound && typeof window.addEventListener === 'function') {
            window.__walnutEditorResizeBound = true;
            let editorResizeTimer;
            let lastEditorWidth = w;
            window.addEventListener('resize', function() {
                clearTimeout(editorResizeTimer);
                editorResizeTimer = setTimeout(function() {
                    const cur = window.innerWidth;
                    applyResponsiveEditorLayout(lastEditorWidth);
                    lastEditorWidth = cur;
                }, 120);
            });
        }
    }

    const ALL_TABS = ['props', 'seo', 'links', 'versions'];
    const SECTION_TO_TAB = { meta: 'props', props: 'props', seo: 'seo', wiki: 'links', links: 'links', publish: 'versions', versions: 'versions' };

    window.switchInspectorTab = function(targetKey) {
        const tabKey = SECTION_TO_TAB[targetKey] || 'props';
        for (let i = 0; i < ALL_TABS.length; i++) {
            const k = ALL_TABS[i];
            const panel = document.getElementById('inspector-panel-' + k);
            const btn = document.getElementById('inspector-tab-' + k);
            const isActive = k === tabKey;
            if (panel) panel.classList.toggle('hidden', !isActive);
            if (btn) {
                btn.className = isActive
                    ? 'py-1.5 px-2 rounded-md text-xs font-bold transition-colors cursor-pointer bg-[var(--admin-surface)] text-[var(--admin-text)] shadow-sm border border-[var(--admin-border)]'
                    : 'py-1.5 px-2 rounded-md text-xs font-bold transition-colors cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] border border-transparent';
            }
        }
    };

    window.openSingleAccordion = function(targetKey) {
        window.switchInspectorTab(targetKey);
    };

    window.setEditorViewMode = function(mode) {
        const resolved = mode === 'split' ? 'split' : 'edit';
        try { localStorage.setItem('edge_editor_view_mode', resolved); } catch (e) {}
        const sourcePane = document.getElementById('editor-pane-source');
        const sourceInner = document.getElementById('editor-source-inner');
        const preview = document.getElementById('preview-core');
        if (sourcePane && sourcePane.classList) {
            sourcePane.classList.toggle('w-full', resolved === 'edit');
            sourcePane.classList.toggle('w-1/2', resolved === 'split');
        }
        if (sourceInner && sourceInner.classList) {
            sourceInner.classList.toggle('max-w-[52rem]', resolved === 'edit');
            sourceInner.classList.toggle('mx-auto', resolved === 'edit');
            sourceInner.classList.toggle('md:px-10', resolved === 'edit');
            sourceInner.classList.toggle('lg:px-10', resolved === 'split');
        }
        if (preview && preview.classList) {
            preview.classList.toggle('hidden', resolved !== 'split');
        }
        document.querySelectorAll('#editor-view-toggle button[data-mode]').forEach(function(btn) {
            const isActive = btn.getAttribute('data-mode') === resolved;
            btn.className = isActive
                ? 'h-full px-2 rounded-md text-xs font-semibold transition-colors cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] flex items-center'
                : 'h-full px-2 rounded-md text-xs font-medium transition-colors cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] flex items-center';
        });
        if (resolved === 'split' && window.updatePreview) {
            window.updatePreview();
        }
    };

    window.copyArticlePreviewUrl = function() {
        const box = document.getElementById('preview-url-box');
        if (!box) return;
        const text = (box.textContent || '').trim();
        if (text) window.walnutCopyText(text, t('editor.copied_url'));
    };

    window.selectTemplateOption = function(id, label) {
        const hiddenIdInput = document.getElementById('form-template-page-id-input');
        const labelElem = document.getElementById('template-selected-label');

        if (hiddenIdInput) hiddenIdInput.value = id || '';
        if (labelElem) labelElem.innerText = label || '';

        const menu = document.getElementById('dropdown-menu-template');
        if (menu) menu.classList.add('hidden');
    };

    window.selectLocaleOption = function(val, label) {
        const hiddenInput = document.getElementById('form-locale-input');
        const labelElem = document.getElementById('locale-selected-label');

        if (hiddenInput) hiddenInput.value = val;
        if (labelElem) labelElem.innerText = label;

        const menu = document.getElementById('dropdown-menu-locale');
        if (menu) menu.classList.add('hidden');
    };

    window.selectSchemaOption = function(val, label) {
        const hiddenInput = document.getElementById('form-schema-input');
        const labelElem = document.getElementById('schema-selected-label');

        if (hiddenInput) hiddenInput.value = val;
        if (labelElem) labelElem.innerText = label;

        const menu = document.getElementById('dropdown-menu-schema');
        if (menu) menu.classList.add('hidden');
        if (typeof window.switchSchemaTemplate === 'function') window.switchSchemaTemplate(val);
    };

    window.selectArticleRobotsOption = function(val) {
        const input = document.getElementById('form-robots-input');
        const labelElem = document.getElementById('article-robots-selected-label');
        if (input) input.value = val;
        if (labelElem) labelElem.textContent = val;
        document.getElementById('dropdown-menu-article-robots')?.classList.add('hidden');
    };

    window.renderTagChips = function() {
        const container = document.getElementById('tag-chips-container');
        const hiddenInput = document.getElementById('form-tags-input');
        if (hiddenInput) hiddenInput.value = currentTags.join(',');

        if (!container) return;
        container.innerHTML = '';
        for (let i = 0; i < currentTags.length; i++) {
            const tag = currentTags[i];
            const chip = document.createElement('span');
            chip.className = 'inline-flex items-center space-x-1 bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] border border-[var(--admin-accent-border)] px-2 py-0.5 rounded-md text-xs font-bold';

            const label = document.createElement('span');
            label.textContent = '#' + tag;

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'hover:text-red-600 text-amber-500 font-bold ml-1 cursor-pointer';
            delBtn.textContent = '×';
            (function(t) {
                delBtn.onclick = function() { window.removeTagChip(t); };
            })(tag);

            chip.appendChild(label);
            chip.appendChild(delBtn);
            container.appendChild(chip);
        }
    };

    function commitTagsFromText(rawText, onlyCompleteSegments) {
        const str = String(rawText || '');
        if (!str) return '';
        const parts = str.split(/[,，]+/);
        const trailing = onlyCompleteSegments ? (parts.pop() || '') : '';
        let changed = false;
        for (let i = 0; i < parts.length; i++) {
            const cleaned = parts[i].trim();
            if (cleaned && currentTags.indexOf(cleaned) === -1) {
                currentTags.push(cleaned);
                changed = true;
            }
        }
        if (changed) {
            window.renderTagChips();
            scheduleLocalDraftSave();
        }
        return trailing;
    }

    let articleDraftMgr = null;

    function ensureArticleDraftMgr() {
        if (!articleDraftMgr && window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.createLocalDraftManager === 'function') {
            articleDraftMgr = window.__WALNUT_UTILS__.createLocalDraftManager({
                formId: 'article-edit-form',
                getKey: function() {
                    const form = document.getElementById('article-edit-form');
                    const siteId = form?.querySelector('input[name="site_id"]')?.value || 'site_default';
                    const entityType = document.getElementById('form-type-input')?.value || 'article';
                    const entityId = document.getElementById('form-node-id')?.value || 'new';
                    return 'walnut_editor_local_draft:' + siteId + ':' + entityType + ':' + entityId;
                },
                getNewKey: function() {
                    const form = document.getElementById('article-edit-form');
                    const siteId = form?.querySelector('input[name="site_id"]')?.value || 'site_default';
                    const entityType = document.getElementById('form-type-input')?.value || 'article';
                    return 'walnut_editor_local_draft:' + siteId + ':' + entityType + ':new';
                },
                afterApply: function(savedFields) {
                    const slugEl = document.getElementById('slug-input');
                    const previewSlugText = document.getElementById('preview-slug-text');
                    if (slugEl && typeof savedFields.slug === 'string') {
                        slugEl.value = savedFields.slug;
                        updateArticleSlugHint(savedFields.slug);
                        if (previewSlugText) previewSlugText.innerText = savedFields.slug === '/' ? '' : (savedFields.slug || 'slug');
                    }
                    if (typeof savedFields.meta_tags === 'string') {
                        currentTags = savedFields.meta_tags.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
                        if (typeof window.renderTagChips === 'function') window.renderTagChips();
                    }
                    const restoredEditor = document.getElementById('editor-core');
                    if (restoredEditor && window.__walnutEditorApi && typeof window.__walnutEditorApi.pushHistory === 'function') {
                        window.__walnutEditorApi.pushHistory(restoredEditor, 'command');
                    }
                    schedulePreview();
                }
            });
        }
        return articleDraftMgr;
    }

    function scheduleLocalDraftSave() {
        const mgr = ensureArticleDraftMgr();
        if (mgr) mgr.schedule();
    }

    function markEditorLocalDraftClean() {
        const mgr = ensureArticleDraftMgr();
        if (mgr) mgr.markClean();
    }

    function initLocalDraftCache() {
        articleDraftMgr = null;
        const mgr = ensureArticleDraftMgr();
        if (mgr) mgr.init();
    }

    window.handleTagInputKey = function(e) {
        if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
            e.preventDefault();
            commitTagsFromText(e.target.value, false);
            e.target.value = '';
        }
    };

    window.handleTagInputChange = function(inputEl) {
        if (!inputEl || !/[,，]/.test(inputEl.value)) return;
        inputEl.value = commitTagsFromText(inputEl.value, true);
    };

    window.handleTagInputPaste = function(e) {
        const pasted = (e.clipboardData && e.clipboardData.getData('text')) || '';
        if (!/[,，]/.test(pasted)) return;
        e.preventDefault();
        const combined = (e.target.value ? e.target.value + ',' : '') + pasted;
        commitTagsFromText(combined, false);
        e.target.value = '';
    };

    function flushPendingTagInput() {
        const el = document.getElementById('tag-input-field');
        if (!el || !el.value || !el.value.trim()) return;
        commitTagsFromText(el.value, false);
        el.value = '';
    }

    window.handleTagInputBlur = function(inputEl) {
        if (!inputEl || !inputEl.value || !inputEl.value.trim()) return;
        commitTagsFromText(inputEl.value, false);
        inputEl.value = '';
    };

    window.removeTagChip = function(tag) {
        const next = [];
        for (let i = 0; i < currentTags.length; i++) {
            if (currentTags[i] !== tag) next.push(currentTags[i]);
        }
        currentTags = next;
        window.renderTagChips();
        scheduleLocalDraftSave();
    };

    window.__walnutSetArticleEditorTags = function(tags) {
        currentTags = Array.isArray(tags)
            ? Array.from(new Set(tags.map(function(v) { return String(v || '').trim(); }).filter(Boolean)))
            : [];
        window.renderTagChips();
    };

    window.updateWikiOutgoingLinks = function() {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const uniqueTargets = window.WalnutMdCore && typeof window.WalnutMdCore.extractWikiSlugs === 'function'
            ? window.WalnutMdCore.extractWikiSlugs(editor.value || '')
            : [];

        const countBadge = document.getElementById('wiki-outgoing-count');
        const listElem = document.getElementById('wiki-outgoing-list');
        if (countBadge) countBadge.innerText = t('editor.outgoing_count_tag', { count: uniqueTargets.length }) || String(uniqueTargets.length);

        if (listElem) {
            listElem.innerHTML = '';
            if (uniqueTargets.length === 0) {
                const emptySpan = document.createElement('span');
                emptySpan.className = 'text-stone-400 text-[11px]';
                const tipMsg = document.getElementById('msg-no-outgoing-links');
                emptySpan.textContent = tipMsg ? tipMsg.value : (t('editor.no_outgoing_links') || '');
                listElem.appendChild(emptySpan);
            } else {
                for (let j = 0; j < uniqueTargets.length; j++) {
                    const target = uniqueTargets[j];
                    const item = document.createElement('div');
                    item.className = 'flex items-center space-x-1 text-amber-700 font-bold py-0.5';

                    const icon = document.createElement('span');
                    icon.className = 'material-symbols-outlined text-[14px]';
                    icon.textContent = 'link';

                    const txt = document.createElement('span');
                    txt.textContent = '[[' + target + ']]';

                    item.appendChild(icon);
                    item.appendChild(txt);
                    listElem.appendChild(item);
                }
            }
        }
    };

    window.insertWikiLink = function(target) {
        window.insertFormat('[[' + target + ']]');
        window.updateWikiOutgoingLinks();
    };

    window.autoExtractTdk = function() {
        const editor = document.getElementById('editor-core');
        const titleInput = document.getElementById('article-title-input');
        const summaryInput = document.getElementById('summary-input');
        const keywordsInput = document.querySelector('input[name="meta_keywords"]');

        const raw = editor ? editor.value.trim() : '';
        if (!raw) {
            if (window.showToast) window.showToast(t('editor.placeholder_content'), 'warning');
            return;
        }

        if (titleInput && !titleInput.value.trim()) {
            const hMatch = raw.match(/^#{1,3}\s+(.+)$/m);
            if (hMatch) {
                titleInput.value = hMatch[1].replace(/[*`_]/g, '').trim();
            } else {
                const firstLine = raw.split('\n')[0].replace(/[*`_#]/g, '').trim();
                if (firstLine) titleInput.value = firstLine.slice(0, 30);
            }
        }

        if (summaryInput) {
            const cleanedText = raw
                .replace(/^#{1,6}\s+.*$/gm, '')
                .replace(/\[\[(?:[^\]|]+\|)?([^\]]+)\]\]/g, '$1')
                .replace(/!\[.*?\]\(.*?\)/g, '')
                .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                .replace(/`{3}[\s\S]*?`{3}/g, '')
                .replace(/`([^`]+)`/g, '$1')
                .replace(/[*_~>#-]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();

            if (cleanedText) {
                summaryInput.value = cleanedText.length > 160 ? cleanedText.slice(0, 160) + '...' : cleanedText;
            }
        }

        if (keywordsInput && !keywordsInput.value.trim()) {
            const tagMatches = Array.from(raw.matchAll(/#([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g));
            if (tagMatches.length > 0) {
                const uniqueTags = Array.from(new Set(tagMatches.map(function (m) {
                    return m[1].trim();
                })));
                keywordsInput.value = uniqueTags.join(', ');
            }
        }

        if (window.showToast) window.showToast('✨ ' + t('editor.auto_extract_tdk'), 'success');
    };

    let cachedThemeMdComps = null;
    let cachedThemeMdCompMeta = null;
    function getThemeMdComps() {
        if (cachedThemeMdComps !== null) return cachedThemeMdComps;
        cachedThemeMdComps = {};
        const el = document.getElementById('theme-md-components-data');
        if (el && el.textContent) {
            try { cachedThemeMdComps = JSON.parse(el.textContent) || {}; } catch (_) {}
        }
        return cachedThemeMdComps;
    }
    function getThemeMdCompMeta() {
        if (cachedThemeMdCompMeta !== null) return cachedThemeMdCompMeta;
        cachedThemeMdCompMeta = {};
        const el = document.getElementById('theme-md-components-meta');
        if (el && el.textContent) {
            try { cachedThemeMdCompMeta = JSON.parse(el.textContent) || {}; } catch (_) {}
        }
        return cachedThemeMdCompMeta;
    }

    function escText(str) {
        return window.WalnutMdCore?.escapeHtmlText
            ? window.WalnutMdCore.escapeHtmlText(str)
            : window.escapeAdminHtml(str);
    }

    function renderCustomMarkdownPreview(rawMd) {
        if (!rawMd || !window.marked) return '';
        const themeComps = getThemeMdComps();
        if (typeof window.marked.parseComponents === 'function') {
            return window.marked.parseComponents(String(rawMd), themeComps);
        }
        return window.marked.parse(String(rawMd));
    }

    function findMissingAltImageRanges(rawText) {
        const src = String(rawText || '');
        if (!src) return [];
        // Replace fenced and inline code with spaces of identical length so character indices align 1:1 with the textarea value.
        const maskPreserveLines = function(m) { return m.replace(/[^\n]/g, ' '); };
        const masked = src
            .replace(/```[\s\S]*?```/g, maskPreserveLines)
            .replace(/~~~[\s\S]*?~~~/g, maskPreserveLines)
            .replace(/`[^`\n]+`/g, maskPreserveLines);

        const ranges = [];
        const mdEmptyLabelRe = /!?\[\s*\]\([^)\n]+\)/g;
        let match;
        while ((match = mdEmptyLabelRe.exec(masked)) !== null) {
            ranges.push({ start: match.index, end: match.index + match[0].length });
        }
        const htmlImgRe = /<img\b[^>]*>/gi;
        while ((match = htmlImgRe.exec(masked)) !== null) {
            const tag = match[0];
            if (!/\balt\s*=\s*(?:"[^"\s][^"]*"|'[^'\s][^']*'|[^\s"'>]+)/i.test(tag)) {
                ranges.push({ start: match.index, end: match.index + tag.length });
            }
        }
        ranges.sort(function(a, b) { return a.start - b.start; });
        return ranges;
    }

    function syncEditorAltHighlights() {
        const editor = document.getElementById('editor-core');
        const backdrop = document.getElementById('editor-highlight-backdrop');
        const warningBar = document.getElementById('editor-alt-warning-bar');
        const warningText = document.getElementById('editor-alt-warning-text');
        if (!editor) return [];

        const text = String(editor.value || '');
        const ranges = findMissingAltImageRanges(text);

        if (backdrop) {
            if (ranges.length === 0) {
                backdrop.innerHTML = '';
            } else {
                let html = '';
                let cursor = 0;
                for (let i = 0; i < ranges.length; i++) {
                    const r = ranges[i];
                    if (r.start < cursor) continue;
                    if (r.start > cursor) {
                        html += escText(text.slice(cursor, r.start));
                    }
                    html += '<mark class="walnut-alt-missing-mark">' + escText(text.slice(r.start, r.end)) + '</mark>';
                    cursor = r.end;
                }
                if (cursor < text.length) {
                    html += escText(text.slice(cursor));
                }
                if (text.endsWith('\n')) html += ' ';
                backdrop.innerHTML = html;
                backdrop.scrollTop = editor.scrollTop;
                backdrop.scrollLeft = editor.scrollLeft;
            }
        }

        if (warningBar && warningText) {
            if (ranges.length > 0) {
                warningText.textContent = t('editor.image_missing_alt_hint', { count: ranges.length });
                warningBar.classList.remove('hidden');
            } else {
                warningBar.classList.add('hidden');
            }
        }
        return ranges;
    }

    window.jumpToFirstMissingAltImage = function() {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const ranges = findMissingAltImageRanges(editor.value || '');
        if (!ranges.length) return;
        const target = ranges[0];
        editor.focus();
        if (typeof editor.setSelectionRange === 'function') {
            editor.setSelectionRange(target.start, target.end);
        }
        syncEditorAltHighlights();
        const backdrop = document.getElementById('editor-highlight-backdrop');
        const firstMark = backdrop && backdrop.querySelector('.walnut-alt-missing-mark');
        if (firstMark && typeof firstMark.offsetTop === 'number') {
            editor.scrollTop = Math.max(0, firstMark.offsetTop - Math.floor((editor.clientHeight || 200) / 3));
            backdrop.scrollTop = editor.scrollTop;
        }
    };

    window.updatePreview = function() {
        const editor = document.getElementById('editor-core');
        const preview = document.getElementById('preview-core');
        if (editor && preview && window.marked) {
            preview.innerHTML = renderCustomMarkdownPreview(editor.value || '');
            window.updateWikiOutgoingLinks();
        }
        syncEditorAltHighlights();
    };

    function sanitizeSlug(raw) {
        if (window.WalnutContentRules && typeof window.WalnutContentRules.normalizeContentSlug === 'function') {
            const typeInput = document.getElementById('form-type-input');
            const kind = typeInput && typeInput.value === 'micro' ? 'micro' : 'article';
            return window.WalnutContentRules.normalizeContentSlug(raw, kind);
        }
        if (!raw) return '';
        return String(raw).trim().toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
    }

    function inspectArticleSpecialSlug(rawVal) {
        const trimmed = (rawVal || '').trim();
        if (!trimmed) return { level: 'none', message: '' };
        const clean = sanitizeSlug(trimmed);
        const fullPath = clean === '/' ? '/' : ('/' + clean);
        return typeof window.inspectEdgeSpecialRouteSlug === 'function'
            ? window.inspectEdgeSpecialRouteSlug(trimmed, fullPath)
            : { level: 'none', message: '' };
    }

    function updateArticleSlugHint(rawVal) {
        const hintEl = document.getElementById('article-slug-special-hint');
        const slugInput = document.getElementById('slug-input');
        if (hintEl && typeof window.renderEdgeSpecialRouteHint === 'function') {
            window.renderEdgeSpecialRouteHint(hintEl, slugInput, inspectArticleSpecialSlug(rawVal));
        }
    }

    let previewDebounceTimer = null;

    function schedulePreview() {
        syncEditorAltHighlights();
        scheduleLocalDraftSave();
        if (previewDebounceTimer) clearTimeout(previewDebounceTimer);
        previewDebounceTimer = setTimeout(window.updatePreview, 100);
    }

    function highlightInvalidField(inputElem, message, accordionKey) {
        if (!inputElem) return;
        if (accordionKey) window.openSingleAccordion(accordionKey);
        inputElem.classList.add('ring-2', 'ring-red-500', 'border-red-500', 'bg-red-50/20');
        inputElem.focus();
        if (window.showToast) window.showToast(message, 'warning');
        inputElem.addEventListener('input', function() {
            inputElem.classList.remove('ring-2', 'ring-red-500', 'border-red-500', 'bg-red-50/20');
        }, { once: true });
    }

    function applySavedEntityIdsToForm(form, entityId, versionId) {
        if (!form) return;
        const entityIdIn = document.getElementById('form-node-id');
        if (entityIdIn && entityId) entityIdIn.value = entityId;
        const isEditIn = form.querySelector('input[name="is_edit"]');
        if (isEditIn && entityId) isEditIn.value = 'true';
        const expVerIn = document.getElementById('form-expected-version-id');
        if (expVerIn && versionId) expVerIn.value = versionId;
        if (entityId && typeof window.history?.replaceState === 'function') {
            window.history.replaceState(null, '', '/admin/articles/edit/' + encodeURIComponent(entityId));
        }
    }

    window.submitWithStatus = async function(statusValue, options) {
        const opts = options && typeof options === 'object' ? options : {};
        const statusInput = document.getElementById('form-status-input');
        statusValue = statusValue || (statusInput ? statusInput.value : '') || 'draft';
        const form = document.getElementById('article-edit-form');
        if (!form) return { ok: false };

        const publishBtn = document.getElementById('article-save-top-btn') || document.getElementById('publish-main-btn');
        const typeInput = document.getElementById('form-type-input');
        const titleInput = document.getElementById('article-title-input');
        const editor = document.getElementById('editor-core');
        const slugInput = document.getElementById('slug-input');
        const selectedType = typeInput ? typeInput.value : 'article';
        const titleVal = titleInput ? titleInput.value.trim() : '';
        const contentVal = editor ? editor.value.trim() : '';
        const slugVal = slugInput ? sanitizeSlug(slugInput.value) : '';

        if (selectedType === 'article') {
            if (!titleVal) {
                highlightInvalidField(titleInput, '⚠️ ' + t('editor.field_title'), null);
                return { ok: false };
            }
            if (!slugVal) {
                highlightInvalidField(slugInput, '⚠️ ' + t('editor.field_slug'), 'meta');
                return { ok: false };
            }
            const specialCheck = inspectArticleSpecialSlug(slugInput ? slugInput.value : slugVal);
            if (specialCheck.level === 'forbidden') {
                updateArticleSlugHint(slugInput ? slugInput.value : slugVal);
                highlightInvalidField(slugInput, specialCheck.message, 'meta');
                return { ok: false };
            }
            if (!contentVal) {
                highlightInvalidField(editor, '⚠️ ' + t('editor.placeholder_content'), null);
                return { ok: false };
            }
        } else {
            if (!contentVal) {
                highlightInvalidField(editor, '⚠️ ' + t('editor.placeholder_content'), null);
                return { ok: false };
            }
            if (!titleVal && titleInput) {
                const lines = contentVal.split('\n');
                const firstLine = lines.length > 0 ? lines[0].replace(/#/g, '').replace(/\*/g, '').trim() : '';
                titleInput.value = firstLine.slice(0, 20) || t('micro.title');
            }
        }

        if (slugInput) slugInput.value = slugVal;
        if (statusInput) statusInput.value = statusValue;
        const formLocaleInput = document.getElementById('form-locale-input');
        const microLocaleSelect = document.getElementById('micro-locale-select');
        if (formLocaleInput && microLocaleSelect && microLocaleSelect.value) {
            formLocaleInput.value = microLocaleSelect.value;
        }

        flushPendingTagInput();

        const fd = new FormData(form);

        if (publishBtn) {
            publishBtn.disabled = true;
            publishBtn.style.opacity = '0.7';
        }

        try {
            const rawContent = editor ? editor.value : '';
            if (selectedType === 'article' && typeof window.walnutSaveLongArticleChunks === 'function' && new Blob([rawContent]).size > 50 * 1024) {
                const chunkPayload = typeof window.walnutBuildChunkedArticlePayload === 'function'
                    ? window.walnutBuildChunkedArticlePayload(fd, rawContent, statusValue)
                    : {
                        id: String(fd.get('id') || ''),
                        title: String(fd.get('title') || ''),
                        slug: String(fd.get('slug') || ''),
                        summary: String(fd.get('summary') || ''),
                        locale: String(fd.get('locale') || 'zh-CN'),
                        status: statusValue,
                        visibility: String(fd.get('visibility') || 'public').trim(),
                        progress: String(fd.get('progress') || 'none'),
                        translationGroupId: String(fd.get('translation_group_id') || '') || null,
                        metadata: {},
                        contentRaw: rawContent
                    };
                const res = await window.walnutSaveLongArticleChunks(chunkPayload);
                if (window.showToast) window.showToast(t('common.success'), 'success');
                if (window.walnutShowSaveNotices && res && Array.isArray(res.notices)) {
                    window.walnutShowSaveNotices(res.notices);
                }
                markEditorLocalDraftClean();
                if (!fd.get('id') && res && res.id) {
                    if (opts.stayInEditor) {
                        applySavedEntityIdsToForm(form, res.id, res.versionId);
                        if (window.refreshVcsPanel) window.refreshVcsPanel('/admin/articles/edit/' + res.id);
                    } else {
                        window.location.href = '/admin/articles/edit/' + res.id;
                    }
                } else if (res && res.id) {
                    if (res.versionId) {
                        const expVerInput = document.getElementById('form-expected-version-id');
                        if (expVerInput) expVerInput.value = res.versionId;
                    }
                    if (window.refreshVcsPanel) window.refreshVcsPanel();
                }
                return { ok: true, slug: slugVal };
            }

            const r = await window.walnutFetchJson('/admin/articles/api/save', {
                method: 'POST',
                headers: {'Accept': 'application/json'},
                body: fd
            }, t('common.error'));
            const data = r.data || {};

            if (r.ok && data.success) {
                markEditorLocalDraftClean();
                if (data.unchanged) {
                    if (!opts.silentUnchanged && window.showToast) {
                        window.showToast('ℹ️ ' + t('editor.no_changes_detected'), 'warning');
                    }
                } else if (data.isNew) {
                    if (opts.stayInEditor && data.id) {
                        applySavedEntityIdsToForm(form, data.id, data.versionId);
                        if (window.showToast) {
                            window.showToast(t('articles.save_success_version', { version: data.versionNumber || '1' }), 'success');
                        }
                        if (window.refreshVcsPanel) window.refreshVcsPanel('/admin/' + (selectedType === 'micro' ? 'micros' : 'articles') + '/edit/' + data.id);
                    } else {
                        window.showToast(t('articles.save_success_redirect'), 'success');
                        setTimeout(function() {
                            window.location.href = data.redirectUrl || '/admin/articles';
                        }, 400);
                    }
                } else {
                    const expVerInput = document.getElementById('form-expected-version-id');
                    if (expVerInput && data.versionId) expVerInput.value = data.versionId;
                    window.showToast(data.message || t('articles.save_success_version', { version: data.versionNumber || '1' }), 'success');
                    const vcsBadge = document.getElementById('vcs-versions-count');
                    if (vcsBadge && data.versionNumber) {
                        vcsBadge.innerText = t('editor.versions_count', { count: data.versionNumber });
                    }
                    if (window.refreshVcsPanel) window.refreshVcsPanel();
                }
                if (window.walnutShowSaveNotices && Array.isArray(data.notices)) {
                    window.walnutShowSaveNotices(data.notices);
                }
                const dirtyDot = document.getElementById('article-dirty-dot');
                if (dirtyDot) dirtyDot.classList.add('hidden');
                return { ok: true, slug: data.slug || data.rawSlug || slugVal };
            } else {
                window.showToast(t('articles.save_rejected', { reason: data.error || '' }), 'error');
                return { ok: false };
            }
        } catch (err) {
            console.error('[Editor]', err);
            window.showToast('❌ ' + t('common.network_error'), 'error');
            return { ok: false };
        } finally {
            if (publishBtn) {
                publishBtn.disabled = false;
                publishBtn.style.opacity = '1';
            }
        }
    };

    window.previewArticleInMemory = async function() {
        const previewBtn = document.getElementById('article-preview-top-btn');
        const form = document.getElementById('article-edit-form');
        if (!form || (previewBtn && previewBtn.disabled)) return;
        const fd = new FormData(form);
        const editorEl = document.getElementById('editor-core');
        const titleVal = String(fd.get('title') || document.getElementById('article-title-input')?.value || '').trim();
        const rawSlug = String(fd.get('slug') || document.getElementById('slug-input')?.value || '').trim();
        const contentRaw = editorEl ? String(editorEl.value || '') : String(fd.get('content_raw') || '');
        const rawTags = String(fd.get('meta_tags') || '').split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        const rawKeywords = String(fd.get('meta_keywords') || '').split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        const coverImageUrl = String(fd.get('cover_image_url') || fd.get('meta_cover_image_url') || '').trim();
        const meta = {
            category: String(fd.get('meta_category') || '').trim(),
            tags: rawTags,
            keywords: rawKeywords,
            template_page_id: String(fd.get('meta_template_page_id') || '').trim(),
            og_image: String(fd.get('meta_og_image') || '').trim(),
            canonical_url: String(fd.get('meta_canonical_url') || '').trim(),
            robots: String(fd.get('meta_robots') || '').trim(),
            og_use_first_image: fd.get('meta_og_use_first_image') === '1' || fd.get('meta_og_use_first_image') === 'true'
        };
        const payload = window.__WALNUT_UTILS__.buildSandboxedPreviewPayload(fd, String(fd.get('type') || 'article'), {
            titleVal: titleVal,
            rawSlug: rawSlug,
            coverImageUrl: coverImageUrl,
            contentRaw: contentRaw,
            metadata: meta
        });
        const previewPath = rawSlug.startsWith('/') ? rawSlug : ('/' + rawSlug);
        if (previewBtn) {
            previewBtn.disabled = true;
            previewBtn.style.opacity = '0.7';
        }
        try {
            if (typeof window.renderInMemorySandboxedPreview === 'function') {
                await window.renderInMemorySandboxedPreview({
                    payload: payload,
                    title: titleVal,
                    displayPath: previewPath
                });
            }
        } finally {
            if (previewBtn) {
                previewBtn.disabled = false;
                previewBtn.style.opacity = '1';
            }
        }
    };
    window.saveAndOpenSandboxedPreview = window.previewArticleInMemory;

    const EDITOR_HISTORY_MAX = 200;

    function makeEditorSnapshot(editor, kind, overrideScrollTop, overrideScrollLeft) {
        const val = String((editor && editor.value) || '');
        const selStart = editor && typeof editor.selectionStart === 'number' ? Math.max(0, Math.min(editor.selectionStart, val.length)) : val.length;
        const selEnd = editor && typeof editor.selectionEnd === 'number' ? Math.max(selStart, Math.min(editor.selectionEnd, val.length)) : selStart;
        return {
            value: val,
            selectionStart: selStart,
            selectionEnd: selEnd,
            scrollTop: typeof overrideScrollTop === 'number' ? overrideScrollTop : ((editor && editor.scrollTop) || 0),
            scrollLeft: typeof overrideScrollLeft === 'number' ? overrideScrollLeft : ((editor && editor.scrollLeft) || 0),
            at: Date.now(),
            kind: kind || 'command'
        };
    }

    function ensureEditorHistory(editor) {
        if (!editor) return null;
        if (!editor.__walnutHistory) {
            editor.__walnutHistory = {
                stack: [makeEditorSnapshot(editor, 'init')],
                index: 0,
                applying: false
            };
        }
        return editor.__walnutHistory;
    }

    function pushEditorSnapshot(editor, snapshot, allowMerge) {
        const hist = ensureEditorHistory(editor);
        if (!hist || hist.applying) return;
        if (hist.index < hist.stack.length - 1) {
            hist.stack.length = hist.index + 1;
        }
        const current = hist.stack[hist.index];
        if (current && current.value === snapshot.value && current.selectionStart === snapshot.selectionStart && current.selectionEnd === snapshot.selectionEnd) {
            return;
        }
        if (allowMerge && hist.index > 0 && current && current.kind === 'input' && (snapshot.at - current.at) < 800) {
            hist.stack[hist.index] = snapshot;
            return;
        }
        hist.stack.push(snapshot);
        if (hist.stack.length > EDITOR_HISTORY_MAX) {
            hist.stack.shift();
        }
        hist.index = hist.stack.length - 1;
    }

    function syncExternalEditorValueToHistory(editor) {
        const hist = ensureEditorHistory(editor);
        if (!hist || hist.applying) return;
        const curVal = String(editor.value || '');
        const top = hist.stack[hist.index];
        if (top && top.value !== curVal) {
            pushEditorSnapshot(editor, makeEditorSnapshot(editor, 'input'), false);
        }
    }

    function recordEditorInputHistory(editor, inputEvent) {
        const hist = ensureEditorHistory(editor);
        if (!hist || hist.applying) return;
        const curVal = String(editor.value || '');
        const top = hist.stack[hist.index];
        if (top && top.value === curVal) return;
        const delta = top ? (curVal.length - top.value.length) : 0;
        const inserted = inputEvent && typeof inputEvent.data === 'string' ? inputEvent.data : '';
        const inputType = inputEvent && inputEvent.inputType ? String(inputEvent.inputType) : '';
        const isBreak = inserted === ' ' || inserted === '\n' || inputType.indexOf('LineBreak') !== -1 || inputType.indexOf('Paste') !== -1 || inputType.indexOf('Drop') !== -1;
        const allowMerge = !isBreak && Math.abs(delta) <= 2;
        pushEditorSnapshot(editor, makeEditorSnapshot(editor, 'input'), allowMerge);
    }

    function focusEditorPreserveScroll(editor) {
        if (!editor || typeof editor.focus !== 'function') return;
        try {
            editor.focus({ preventScroll: true });
        } catch (_) {
            editor.focus();
        }
    }

    function restoreEditorScrollAndSync(editor, prevScrollTop, prevScrollLeft) {
        const restore = function() {
            editor.scrollTop = prevScrollTop;
            editor.scrollLeft = prevScrollLeft;
            const backdrop = document.getElementById('editor-highlight-backdrop');
            if (backdrop) {
                backdrop.scrollTop = prevScrollTop;
                backdrop.scrollLeft = prevScrollLeft;
            }
        };
        restore();
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restore);
        }
        syncEditorAltHighlights();
        schedulePreview();
    }

    function applyHistorySnapshot(editor, snap) {
        const hist = ensureEditorHistory(editor);
        if (!hist || !snap) return;
        hist.applying = true;
        try {
            editor.value = snap.value;
            if (typeof editor.setSelectionRange === 'function') {
                editor.setSelectionRange(snap.selectionStart, snap.selectionEnd);
            }
            focusEditorPreserveScroll(editor);
            restoreEditorScrollAndSync(editor, snap.scrollTop || 0, snap.scrollLeft || 0);
            scheduleLocalDraftSave();
        } finally {
            hist.applying = false;
        }
    }

    function performEditorHistoryStep(editor, direction) {
        if (!editor) return false;
        const hist = ensureEditorHistory(editor);
        if (!hist) return false;
        if (direction < 0) {
            syncExternalEditorValueToHistory(editor);
            if (hist.index <= 0) return false;
            hist.index -= 1;
            applyHistorySnapshot(editor, hist.stack[hist.index]);
            return true;
        }
        if (hist.index >= hist.stack.length - 1) return false;
        hist.index += 1;
        applyHistorySnapshot(editor, hist.stack[hist.index]);
        return true;
    }

    function handleEditorUndoRedoKeydown(e, editor) {
        if (!e || e.__walnutUndoHandled || e.altKey || !editor) return false;
        const keyLower = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        const isUndo = (e.metaKey || e.ctrlKey) && !e.shiftKey && keyLower === 'z';
        const isRedo = ((e.metaKey || e.ctrlKey) && e.shiftKey && keyLower === 'z')
            || (e.ctrlKey && !e.metaKey && !e.shiftKey && keyLower === 'y');
        if (!isUndo && !isRedo) return false;
        e.__walnutUndoHandled = true;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        performEditorHistoryStep(editor, isRedo ? 1 : -1);
        return true;
    }

    window.editorUndo = function() {
        return performEditorHistoryStep(document.getElementById('editor-core'), -1);
    };

    window.editorRedo = function() {
        return performEditorHistoryStep(document.getElementById('editor-core'), 1);
    };

    function replaceEditorRangePreserveScroll(editor, start, end, replacement, caretStart, caretEnd) {
        if (!editor) return;
        const val = String(editor.value || '');
        const safeStart = Math.max(0, Math.min(start, val.length));
        const safeEnd = Math.max(safeStart, Math.min(end, val.length));
        const prevScrollTop = editor.scrollTop || 0;
        const prevScrollLeft = editor.scrollLeft || 0;
        const hist = ensureEditorHistory(editor);
        syncExternalEditorValueToHistory(editor);
        if (hist && hist.stack[hist.index] && hist.stack[hist.index].value === val) {
            hist.stack[hist.index].selectionStart = typeof editor.selectionStart === 'number' ? editor.selectionStart : safeStart;
            hist.stack[hist.index].selectionEnd = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : safeEnd;
            hist.stack[hist.index].scrollTop = prevScrollTop;
            hist.stack[hist.index].scrollLeft = prevScrollLeft;
        }

        const cStart = typeof caretStart === 'number' ? caretStart : (safeStart + replacement.length);
        const cEnd = typeof caretEnd === 'number' ? caretEnd : cStart;
        if (hist) hist.applying = true;
        try {
            editor.value = val.substring(0, safeStart) + replacement + val.substring(safeEnd);
            if (typeof editor.setSelectionRange === 'function') {
                editor.setSelectionRange(cStart, cEnd);
            }
            focusEditorPreserveScroll(editor);
            restoreEditorScrollAndSync(editor, prevScrollTop, prevScrollLeft);
        } finally {
            if (hist) hist.applying = false;
        }
        pushEditorSnapshot(editor, makeEditorSnapshot(editor, 'command', prevScrollTop, prevScrollLeft), false);
        scheduleLocalDraftSave();
    }

    function applyBlockLineFormat(editor, prefix) {
        if (!editor) return;
        const val = String(editor.value || '');
        const rawStart = typeof editor.selectionStart === 'number' ? editor.selectionStart : val.length;
        const rawEnd = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : rawStart;
        const selStart = Math.max(0, Math.min(Math.min(rawStart, rawEnd), val.length));
        const selEnd = Math.max(selStart, Math.min(Math.max(rawStart, rawEnd), val.length));

        const blockStart = selStart === 0 ? 0 : (val.lastIndexOf('\n', selStart - 1) + 1);
        const effectiveEnd = (selEnd > selStart && val[selEnd - 1] === '\n') ? selEnd - 1 : selEnd;
        const nextNl = val.indexOf('\n', effectiveEnd);
        const blockEnd = nextNl === -1 ? val.length : nextNl;

        const blockText = val.slice(blockStart, blockEnd);
        const lines = blockText.split('\n');
        const nonEmpty = lines.filter(function(line) { return line.trim().length > 0; });
        const singleLine = lines.length === 1;
        const stripAnyListPrefix = function(body) {
            return body.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/, '');
        };

        let newLines;
        if (prefix === '> ') {
            const allQuoted = nonEmpty.length > 0 && nonEmpty.every(function(line) { return /^\s*>/.test(line); });
            newLines = lines.map(function(line) {
                if (allQuoted) return line.replace(/^(\s*)>\s?/, '$1');
                return (singleLine || line.trim().length > 0) ? ('> ' + line) : line;
            });
        } else if (/^#{1,6}\s+$/.test(prefix)) {
            const allSameHeading = nonEmpty.length > 0 && nonEmpty.every(function(line) { return line.indexOf(prefix) === 0; });
            newLines = lines.map(function(line) {
                if (allSameHeading) return line.indexOf(prefix) === 0 ? line.slice(prefix.length) : line;
                return (singleLine || line.trim().length > 0) ? (prefix + line.replace(/^#{1,6}\s+/, '')) : line;
            });
        } else if (prefix === '- [ ] ') {
            const allTasks = nonEmpty.length > 0 && nonEmpty.every(function(line) { return /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line); });
            newLines = lines.map(function(line) {
                if (allTasks) return line.replace(/^(\s*)[-*+]\s+\[[ xX]\]\s+/, '$1');
                if (!singleLine && line.trim().length === 0) return line;
                const m = line.match(/^(\s*)(.*)$/);
                return (m ? m[1] : '') + '- [ ] ' + stripAnyListPrefix(m ? m[2] : line);
            });
        } else if (prefix === '- ') {
            const allUl = nonEmpty.length > 0 && nonEmpty.every(function(line) { return /^\s*[-*+]\s+(?!\[[ xX]\])/.test(line); });
            newLines = lines.map(function(line) {
                if (allUl) return line.replace(/^(\s*)[-*+]\s+/, '$1');
                if (!singleLine && line.trim().length === 0) return line;
                const m = line.match(/^(\s*)(.*)$/);
                return (m ? m[1] : '') + '- ' + stripAnyListPrefix(m ? m[2] : line);
            });
        } else if (prefix === '1. ') {
            const allOl = nonEmpty.length > 0 && nonEmpty.every(function(line) { return /^\s*\d+\.\s+/.test(line); });
            let seq = 1;
            newLines = lines.map(function(line) {
                if (allOl) return line.replace(/^(\s*)\d+\.\s+/, '$1');
                if (!singleLine && line.trim().length === 0) return line;
                const m = line.match(/^(\s*)(.*)$/);
                return (m ? m[1] : '') + (seq++) + '. ' + stripAnyListPrefix(m ? m[2] : line);
            });
        } else {
            newLines = lines.map(function(line) {
                return (singleLine || line.trim().length > 0) ? (prefix + line) : line;
            });
        }

        const replacement = newLines.join('\n');
        let cStart;
        let cEnd;
        if (singleLine) {
            const delta = replacement.length - blockText.length;
            if (selStart === selEnd) {
                cStart = cEnd = Math.max(blockStart, Math.min(blockStart + replacement.length, selStart + delta));
            } else {
                cStart = Math.max(blockStart, selStart + delta);
                cEnd = Math.max(cStart, Math.min(blockStart + replacement.length, selEnd + delta));
            }
        } else {
            cStart = blockStart;
            cEnd = blockStart + replacement.length;
        }
        replaceEditorRangePreserveScroll(editor, blockStart, blockEnd, replacement, cStart, cEnd);
    }

    window.insertFormat = function(startTag, endTag) {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const end = endTag || '';
        if (startTag === '> ' && !end) {
            applyBlockLineFormat(editor, '> ');
            return;
        }
        const val = String(editor.value || '');
        const start = typeof editor.selectionStart === 'number' ? editor.selectionStart : val.length;
        const endPos = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : start;
        const selectedText = val.substring(start, endPos);
        const replacement = startTag + selectedText + end;
        replaceEditorRangePreserveScroll(editor, start, endPos, replacement, start + startTag.length, endPos + startTag.length);
    };

    window.insertHeading = function(prefix) {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        applyBlockLineFormat(editor, prefix);
    };

    window.insertTable = function() {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const tableMarkdown = '\n| Col 1 | Col 2 | Col 3 |\n| --- | --- | --- |\n| Data 1 | Data 2 | Data 3 |\n';
        window.insertFormat(tableMarkdown, '');
    };

    let mdCompSyntaxMode = 'fence';
    let mdCompSavedRange = null;

    function buildMdCompSnippet(tagName, innerBody, mode) {
        const body = String(innerBody || '').trim();
        if (mode === 'tag') {
            return '<' + tagName + '>\n' + body + '\n</' + tagName + '>';
        }
        if (mode === 'wiki') {
            return '[[' + tagName + ': ' + body + ']]';
        }
        return ':::' + tagName + '\n' + body + '\n:::';
    }

    function renderMdCompGrid() {
        const grid = document.getElementById('editor-md-comp-grid');
        if (!grid) return;
        const searchEl = document.getElementById('editor-md-comp-search');
        const bodyEl = document.getElementById('editor-md-comp-body-input');
        const q = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
        const bodySample = (bodyEl && String(bodyEl.value || '').trim()) || t('editor.md_comp_sample_text');
        const comps = getThemeMdComps();
        const metaMap = getThemeMdCompMeta();
        const keys = Object.keys(comps).filter(function(k) {
            if (!q) return true;
            const meta = metaMap[k] || {};
            return k.toLowerCase().indexOf(q) !== -1
                || String(meta.name || '').toLowerCase().indexOf(q) !== -1
                || String(meta.description || '').toLowerCase().indexOf(q) !== -1
                || String(comps[k] || '').toLowerCase().indexOf(q) !== -1;
        });

        grid.innerHTML = '';
        if (keys.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'py-10 text-center text-xs text-[var(--admin-text-muted)]';
            empty.textContent = Object.keys(comps).length === 0
                ? t('themes.empty_md_components')
                : t('editor.md_comp_search_empty');
            grid.appendChild(empty);
            return;
        }

        const sanitize = window.__EDGE_SANITIZE_PREVIEW_HTML__;
        const parsedSample = window.marked ? window.marked.parseInline(bodySample) : escText(bodySample);

        keys.forEach(function(tagName) {
            const tpl = String(comps[tagName] || '');
            const renderedRaw = window.marked && typeof window.marked.renderComponentTemplate === 'function'
                ? window.marked.renderComponentTemplate(tpl, { content: parsedSample, raw_content: escText(bodySample), title: escText(tagName) })
                : tpl.replace(/\{\{\{?\s*(?:content|raw_content)\s*\}?\}\}/g, function() { return parsedSample; });
            const safeRendered = typeof sanitize === 'function' ? sanitize(renderedRaw) : escText(bodySample);
            const syntaxExample = buildMdCompSnippet(tagName, bodySample, mdCompSyntaxMode);

            const card = document.createElement('div');
            card.className = 'rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:border-[var(--admin-accent)] transition overflow-hidden';

            const topBar = document.createElement('div');
            topBar.className = 'px-4 py-2.5 border-b border-[var(--admin-border)] bg-[var(--admin-chrome)]/60 flex items-center justify-between gap-2';

            const leftInfo = document.createElement('div');
            leftInfo.className = 'flex items-center space-x-2 min-w-0';
            const badge = document.createElement('span');
            badge.className = 'px-2 py-0.5 rounded-md bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-mono text-xs font-bold shrink-0';
            badge.textContent = tagName;
            leftInfo.appendChild(badge);

            const metaInfo = metaMap[tagName] || {};
            if (metaInfo.name && metaInfo.name !== tagName) {
                const nameSpan = document.createElement('span');
                nameSpan.className = 'text-xs font-semibold text-[var(--admin-text)] truncate';
                nameSpan.textContent = String(metaInfo.name);
                leftInfo.appendChild(nameSpan);
            }

            const codeHint = document.createElement('span');
            codeHint.className = 'text-[11px] font-mono text-[var(--admin-text-muted)] truncate';
            codeHint.textContent = mdCompSyntaxMode === 'tag'
                ? ('<' + tagName + '>...</' + tagName + '>')
                : (mdCompSyntaxMode === 'wiki' ? ('[[' + tagName + ': ...]]') : (':::' + tagName + ' ... :::'));
            leftInfo.appendChild(codeHint);
            topBar.appendChild(leftInfo);

            const insertBtn = document.createElement('button');
            insertBtn.type = 'button';
            insertBtn.className = 'h-7 px-2.5 rounded-md bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] text-xs font-semibold inline-flex items-center space-x-1 transition cursor-pointer shrink-0';
            const ico = document.createElement('span');
            ico.className = 'material-symbols-outlined text-[14px]';
            ico.textContent = 'add';
            const txt = document.createElement('span');
            txt.textContent = t('editor.md_comp_btn_insert');
            insertBtn.appendChild(ico);
            insertBtn.appendChild(txt);
            insertBtn.onclick = function() { window.insertThemeMdComponent(tagName); };
            topBar.appendChild(insertBtn);
            card.appendChild(topBar);

            const previewBody = document.createElement('div');
            previewBody.className = 'p-3.5 text-xs space-y-2';
            if (metaInfo.description) {
                const descEl = document.createElement('p');
                descEl.className = 'text-[11px] text-[var(--admin-text-muted)] leading-relaxed';
                descEl.textContent = String(metaInfo.description);
                previewBody.appendChild(descEl);
            }
            const renderedWrap = document.createElement('div');
            renderedWrap.className = 'md-preview-prose walnut-prose rounded-lg border border-dashed border-[var(--admin-border)] bg-[var(--admin-canvas)]/60 px-3 py-2 text-[var(--admin-text)]';
            renderedWrap.innerHTML = safeRendered;
            const snippetPre = document.createElement('pre');
            snippetPre.className = 'text-[11px] font-mono text-[var(--admin-text-muted)] bg-[var(--admin-canvas)] px-2.5 py-1.5 rounded-md overflow-x-auto whitespace-pre-wrap';
            snippetPre.textContent = syntaxExample;
            previewBody.appendChild(renderedWrap);
            previewBody.appendChild(snippetPre);
            card.appendChild(previewBody);

            grid.appendChild(card);
        });
    }

    window.setEditorMdCompSyntaxMode = function(mode) {
        mdCompSyntaxMode = (mode === 'tag' || mode === 'wiki') ? mode : 'fence';
        const activeCls = 'px-2 py-1 rounded-md font-semibold cursor-pointer transition bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]';
        const idleCls = 'px-2 py-1 rounded-md font-semibold cursor-pointer transition text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]';
        const fenceBtn = document.getElementById('editor-md-comp-syntax-fence');
        const tagBtn = document.getElementById('editor-md-comp-syntax-tag');
        const wikiBtn = document.getElementById('editor-md-comp-syntax-wiki');
        if (fenceBtn) fenceBtn.className = mdCompSyntaxMode === 'fence' ? activeCls : idleCls;
        if (tagBtn) tagBtn.className = mdCompSyntaxMode === 'tag' ? activeCls : idleCls;
        if (wikiBtn) wikiBtn.className = mdCompSyntaxMode === 'wiki' ? activeCls : idleCls;
        renderMdCompGrid();
    };

    window.filterEditorMdComponents = function() {
        renderMdCompGrid();
    };

    window.openEditorMdComponentsModal = function() {
        const modal = document.getElementById('editor-md-comp-modal');
        const editor = document.getElementById('editor-core');
        if (!modal) return;
        cachedThemeMdComps = null;
        cachedThemeMdCompMeta = null;
        if (editor) {
            const start = typeof editor.selectionStart === 'number' ? editor.selectionStart : (editor.value || '').length;
            const end = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : start;
            mdCompSavedRange = { start: start, end: end };
            const selected = end > start ? String(editor.value || '').slice(start, end).trim() : '';
            const bodyEl = document.getElementById('editor-md-comp-body-input');
            if (bodyEl) bodyEl.value = selected;
        } else {
            mdCompSavedRange = null;
        }
        const searchEl = document.getElementById('editor-md-comp-search');
        if (searchEl) searchEl.value = '';
        modal.classList.remove('hidden');
        window.setEditorMdCompSyntaxMode(mdCompSyntaxMode);
        if (searchEl) searchEl.focus();
    };

    window.closeEditorMdComponentsModal = function() {
        const modal = document.getElementById('editor-md-comp-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.insertThemeMdComponent = function(tagName) {
        const editor = document.getElementById('editor-core');
        if (!editor || !tagName) return;
        const bodyEl = document.getElementById('editor-md-comp-body-input');
        const innerText = (bodyEl && String(bodyEl.value || '').trim()) || t('editor.md_comp_sample_text');
        const snippet = buildMdCompSnippet(tagName, innerText, mdCompSyntaxMode);
        const val = String(editor.value || '');
        const hasSaved = mdCompSavedRange && typeof mdCompSavedRange.start === 'number';
        const start = hasSaved ? Math.min(mdCompSavedRange.start, val.length) : (typeof editor.selectionStart === 'number' ? editor.selectionStart : val.length);
        const end = hasSaved ? Math.min(mdCompSavedRange.end, val.length) : (typeof editor.selectionEnd === 'number' ? editor.selectionEnd : start);
        mdCompSavedRange = null;
        const prefixNeedNl = start > 0 && val[start - 1] !== '\n' ? '\n' : '';
        const fullInsert = prefixNeedNl + snippet + '\n';
        const innerOffset = mdCompSyntaxMode === 'tag'
            ? (tagName.length + 3)
            : (mdCompSyntaxMode === 'wiki' ? (tagName.length + 4) : (tagName.length + 4));
        const cStart = start + prefixNeedNl.length + innerOffset;
        const cEnd = cStart + innerText.length;
        window.closeEditorMdComponentsModal();
        replaceEditorRangePreserveScroll(editor, start, end, fullInsert, cStart, cEnd);
        if (window.showToast) {
            window.showToast(t('editor.md_comp_inserted', { tag: tagName }), 'success');
        }
    };


    window.__walnutEditorApi = {
        renderPreview: renderCustomMarkdownPreview,
        scheduleDraft: scheduleLocalDraftSave,
        markDraftClean: markEditorLocalDraftClean,
        flushTags: flushPendingTagInput,
        replaceRange: replaceEditorRangePreserveScroll,
        pushHistory: function(editor, kind) {
            if (!editor) return;
            pushEditorSnapshot(editor, makeEditorSnapshot(editor, kind || 'command'), false);
        },
        undo: function() { return window.editorUndo(); },
        redo: function() { return window.editorRedo(); }
    };

    function initArticleEditor() {
        cachedThemeMdComps = null;
        cachedThemeMdCompMeta = null;
        const form = document.getElementById('article-edit-form');
        const editor = document.getElementById('editor-core');
        const slugInput = document.getElementById('slug-input');
        const previewSlugText = document.getElementById('preview-slug-text');
        if (!form && !editor && !slugInput) return;
        const hostGuardEl = form || editor || slugInput;
        if (hostGuardEl.__walnutEditorInitDone) return;
        hostGuardEl.__walnutEditorInitDone = '1';

        try {
            const tagsEl = document.getElementById('article-tags-data');
            currentTags = tagsEl ? JSON.parse(tagsEl.textContent || '[]') : [];
        } catch {
            currentTags = [];
        }
        if (window.__walnutEditorMediaModal && typeof window.__walnutEditorMediaModal.reset === 'function') {
            window.__walnutEditorMediaModal.reset();
        }

        async function uploadAndInsertImageFiles(editorEl, rawFiles) {
            const imageFiles = Array.from(rawFiles || []).filter(function(f) {
                return f && f.type && f.type.indexOf('image/') === 0;
            });
            if (!imageFiles.length) return;

            const basePlaceholder = t('editor.uploading_placeholder') || '![Uploading...](uploading)';
            const entries = imageFiles.map(function(file, idx) {
                const token = imageFiles.length > 1
                    ? (basePlaceholder.replace('](uploading)', '-' + (idx + 1) + '](uploading-' + Date.now().toString(36) + '-' + idx + ')'))
                    : basePlaceholder;
                return { file: file, placeholder: token };
            });

            const start = typeof editorEl.selectionStart === 'number' ? editorEl.selectionStart : editorEl.value.length;
            const end = typeof editorEl.selectionEnd === 'number' ? editorEl.selectionEnd : start;
            const insertText = entries.map(function(it) { return it.placeholder; }).join('\n');
            replaceEditorRangePreserveScroll(editorEl, start, end, insertText, start + insertText.length, start + insertText.length);

            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                try {
                    const processedFile = typeof window.walnutConvertImageToWebp === 'function'
                        ? await window.walnutConvertImageToWebp(entry.file)
                        : entry.file;
                    const fallbackExt = (processedFile.type && processedFile.type.split('/')[1]) || 'png';
                    const fileName = processedFile.name || ('pasted-image-' + Date.now() + '.' + fallbackExt);
                    const fd = new FormData();
                    fd.append('file', processedFile, fileName);
                    if (typeof window.walnutGenerateImageVariants === 'function') {
                        const vars = await window.walnutGenerateImageVariants(processedFile);
                        if (vars && vars.sm) fd.append('variant_sm', vars.sm);
                        if (vars && vars.md) fd.append('variant_md', vars.md);
                    }

                    const uploadRes = typeof window.walnutFetchJson === 'function'
                        ? await window.walnutFetchJson('/admin/api/upload', { method: 'POST', body: fd }, t('common.error'))
                        : await (async function() {
                            const r = await fetch('/admin/api/upload', { method: 'POST', body: fd });
                            const d = await r.json().catch(function() { return {}; });
                            return { ok: r.ok, data: d, error: d.error };
                        })();
                    const data = (uploadRes && uploadRes.data) || {};
                    const tokenIdx = editorEl.value.indexOf(entry.placeholder);
                    if (uploadRes && uploadRes.ok && data.url) {
                        const safeAlt = String(data.file_name || 'image').replace(/[\r\n\[\]]+/g, ' ').trim() || 'image';
                        const mdImg = '![' + safeAlt + '](' + data.url + ')';
                        if (tokenIdx !== -1) {
                            replaceEditorRangePreserveScroll(editorEl, tokenIdx, tokenIdx + entry.placeholder.length, mdImg, tokenIdx + mdImg.length, tokenIdx + mdImg.length);
                        }
                        if (window.showToast) window.showToast(t('media.upload_success'), 'success');
                    } else {
                        const failTxt = t('editor.upload_failed_placeholder');
                        if (tokenIdx !== -1) {
                            replaceEditorRangePreserveScroll(editorEl, tokenIdx, tokenIdx + entry.placeholder.length, failTxt, tokenIdx + failTxt.length, tokenIdx + failTxt.length);
                        }
                        if (window.showToast) window.showToast(data.error || t('common.error'), 'error');
                    }
                } catch {
                    const errTxt = t('editor.upload_error_placeholder');
                    const errIdx = editorEl.value.indexOf(entry.placeholder);
                    if (errIdx !== -1) {
                        replaceEditorRangePreserveScroll(editorEl, errIdx, errIdx + entry.placeholder.length, errTxt, errIdx + errTxt.length, errIdx + errTxt.length);
                    }
                    if (window.showToast) window.showToast(t('common.network_error'), 'error');
                }
            }
        }

        function collectImageFilesFromDataTransfer(dt) {
            if (!dt) return [];
            const files = [];
            if (dt.items && dt.items.length > 0) {
                for (let i = 0; i < dt.items.length; i++) {
                    const item = dt.items[i];
                    if (item && item.type && item.type.indexOf('image') !== -1) {
                        const f = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
                        if (f) files.push(f);
                    }
                }
            }
            if (files.length === 0 && dt.files && dt.files.length > 0) {
                for (let i = 0; i < dt.files.length; i++) {
                    const f = dt.files[i];
                    if (f && f.type && f.type.indexOf('image/') === 0) files.push(f);
                }
            }
            return files;
        }

        if (editor) {
            ensureEditorHistory(editor);
            const toolbarEl = document.getElementById('editor-format-toolbar');
            if (toolbarEl && !toolbarEl.__walnutMousedownBound && typeof toolbarEl.addEventListener === 'function') {
                toolbarEl.__walnutMousedownBound = '1';
                // Keep #editor-core selection and scroll untouched when clicking formatting buttons.
                toolbarEl.addEventListener('mousedown', function(e) {
                    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
                    if (btn) e.preventDefault();
                });
            }
            if (typeof editor.addEventListener === 'function') {
                editor.addEventListener('keydown', function(e) {
                    handleEditorUndoRedoKeydown(e, editor);
                });
                editor.addEventListener('input', function(e) {
                    recordEditorInputHistory(editor, e);
                    schedulePreview();
                });
                editor.addEventListener('scroll', function() {
                    const backdrop = document.getElementById('editor-highlight-backdrop');
                    if (backdrop) {
                        backdrop.scrollTop = editor.scrollTop;
                        backdrop.scrollLeft = editor.scrollLeft;
                    }
                });
                editor.addEventListener('paste', async function(e) {
                    const clipboard = e.clipboardData || window.clipboardData;
                    const imageFiles = collectImageFilesFromDataTransfer(clipboard);
                    if (!imageFiles.length) return;
                    e.preventDefault();
                    await uploadAndInsertImageFiles(editor, imageFiles);
                });
                editor.addEventListener('dragover', function(e) {
                    const dt = e.dataTransfer;
                    const hasFiles = dt && dt.types && Array.from(dt.types).includes('Files');
                    if (!hasFiles && (!dt || !dt.files || dt.files.length === 0)) return;
                    e.preventDefault();
                    editor.classList.add('ring-2', 'ring-[var(--admin-accent)]', 'rounded-xl');
                });
                editor.addEventListener('dragleave', function() {
                    editor.classList.remove('ring-2', 'ring-[var(--admin-accent)]', 'rounded-xl');
                });
                editor.addEventListener('drop', async function(e) {
                    editor.classList.remove('ring-2', 'ring-[var(--admin-accent)]', 'rounded-xl');
                    const imageFiles = collectImageFilesFromDataTransfer(e.dataTransfer);
                    if (!imageFiles.length) return;
                    e.preventDefault();
                    await uploadAndInsertImageFiles(editor, imageFiles);
                });
            }
            syncEditorAltHighlights();
        }

        if (slugInput) {
            if (typeof slugInput.addEventListener === 'function') {
                slugInput.addEventListener('input', function(e) {
                    const raw = e.target.value;
                    const clean = sanitizeSlug(raw);
                    if (previewSlugText) previewSlugText.innerText = clean === '/' ? '' : (clean || 'slug');
                    updateArticleSlugHint(raw);
                });
                slugInput.addEventListener('blur', function(e) {
                    const raw = e.target.value;
                    updateArticleSlugHint(raw);
                    e.target.value = sanitizeSlug(raw);
                    if (previewSlugText) previewSlugText.innerText = e.target.value === '/' ? '' : (e.target.value || 'slug');
                });
            }
            updateArticleSlugHint(slugInput.value);
        }

        const previewCore = document.getElementById('preview-core');
        if (previewCore && !previewCore.__walnutNavGuardBound && typeof previewCore.addEventListener === 'function') {
            previewCore.__walnutNavGuardBound = '1';
            // Keep preview strictly visual-only so accidental clicks on links or buttons never navigate away from the editor.
            previewCore.addEventListener('click', function(e) {
                const interactive = e.target && e.target.closest ? e.target.closest('a, button, form') : null;
                if (interactive) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }, true);
        }

        const titleInputEl = document.getElementById('article-title-input');
        const topbarTitleEl = document.getElementById('editor-topbar-title');
        const dirtyDotEl = document.getElementById('article-dirty-dot');
        const markDirty = function() {
            if (dirtyDotEl) dirtyDotEl.classList.remove('hidden');
        };
        if (titleInputEl && !titleInputEl.__walnutTitleSyncBound && typeof titleInputEl.addEventListener === 'function') {
            titleInputEl.__walnutTitleSyncBound = '1';
            titleInputEl.addEventListener('input', function() {
                if (topbarTitleEl) topbarTitleEl.textContent = titleInputEl.value || '';
                markDirty();
            });
        }
        const editorCoreEl = document.getElementById('editor-core');
        if (editorCoreEl && !editorCoreEl.__walnutDirtyBound && typeof editorCoreEl.addEventListener === 'function') {
            editorCoreEl.__walnutDirtyBound = '1';
            editorCoreEl.addEventListener('input', markDirty);
        }

        syncEditorBootstrapData();
        const editFormEl = document.getElementById('article-edit-form');
        const defaultSplitPref = (editFormEl && editFormEl.getAttribute('data-default-view-mode')) || 'edit';
        let savedViewMode = defaultSplitPref;
        try { savedViewMode = localStorage.getItem('edge_editor_view_mode') || defaultSplitPref; } catch (e) {}
        window.setEditorViewMode(savedViewMode);
        window.renderTagChips();
        initEditorSidebar();
        initLocalDraftCache();
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.bindPublishScheduleSync === 'function') {
            window.__WALNUT_UTILS__.bindPublishScheduleSync({
                formId: 'article-edit-form',
                buttonId: 'article-save-top-btn'
            });
        }
    }

    if (typeof window.addEventListener === 'function' && !window.__walnutArticleEditorGlobalBound) {
        window.__walnutArticleEditorGlobalBound = true;
        window.addEventListener('walnut:i18n-loaded', function() {
            const si = document.getElementById('slug-input');
            if (si) updateArticleSlugHint(si.value);
        });
        document.addEventListener('keydown', function(e) {
            const mdCompModal = document.getElementById('editor-md-comp-modal');
            if (mdCompModal && !mdCompModal.classList.contains('hidden')) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    window.closeEditorMdComponentsModal();
                }
                return;
            }
            const imgModal = document.getElementById('editor-image-modal');
            if (imgModal && !imgModal.classList.contains('hidden')) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    window.closeEditorImageModal();
                } else if (e.key === 'Enter' && (e.target && (e.target.id === 'editor-image-ext-url' || e.target.id === 'editor-image-ext-alt'))) {
                    e.preventDefault();
                    window.insertExternalImageFromModal();
                }
                return;
            }
            const editorEl = document.getElementById('editor-core');
            const toolbarEl = document.getElementById('editor-format-toolbar');
            const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
            const inEditorOrToolbar = editorEl && (
                e.target === editorEl
                || activeEl === editorEl
                || (toolbarEl && ((e.target && toolbarEl.contains && toolbarEl.contains(e.target)) || (activeEl && toolbarEl.contains && toolbarEl.contains(activeEl))))
            );
            if (inEditorOrToolbar) {
                handleEditorUndoRedoKeydown(e, editorEl);
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initArticleEditor);
    } else {
        initArticleEditor();
    }
    if (typeof document.addEventListener === 'function' && !window.__walnutArticleEditorAfterSettleBound) {
        window.__walnutArticleEditorAfterSettleBound = true;
        document.addEventListener('htmx:afterSettle', initArticleEditor);
    }
})();
