(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };

    (window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {}).vcsVersionsMap = (function() {
        try {
            const el = document.getElementById('vcs-versions-data');
            return el ? JSON.parse(el.textContent || '{}') : {};
        } catch (e) {
            return {};
        }
    })();

    let currentTags = (function () {
        try {
            const el = document.getElementById('article-tags-data');
            return el ? JSON.parse(el.textContent || '[]') : [];
        } catch (e) {
            return [];
        }
    })();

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
                let backdrop = document.getElementById('mobile-drawer-backdrop');
                if (!backdrop) {
                    backdrop = document.createElement('div');
                    backdrop.id = 'mobile-drawer-backdrop';
                    backdrop.className = 'fixed inset-0 z-50 bg-black/25';
                    backdrop.addEventListener('click', function() {
                        if (window.closeMobileDrawers) window.closeMobileDrawers();
                    });
                }
                const targetParent = sidebar.parentElement || document.body;
                if (backdrop.parentElement !== targetParent) {
                    targetParent.appendChild(backdrop);
                }
                backdrop.classList.remove('hidden');
            }
            return;
        }

        if (sidebar.classList.contains('hidden')) {
            sidebar.classList.remove('hidden');
            if (icon) icon.innerText = 'dock_to_right';
            localStorage.setItem('walnut_editor_sidebar_collapsed', 'false');
        } else {
            sidebar.classList.add('hidden');
            if (icon) icon.innerText = 'view_sidebar';
            localStorage.setItem('walnut_editor_sidebar_collapsed', 'true');
        }
    };

    function applyResponsiveEditorLayout(prevWidth) {
        const w = window.innerWidth;
        const sidebar = document.getElementById('editor-inspector-sidebar');
        const icon = document.getElementById('editor-sidebar-toggle-icon');
        if (sidebar) {
            if (w < 1024 && (prevWidth === undefined || prevWidth >= 1024)) {
                sidebar.classList.add('hidden');
                sidebar.classList.remove('mobile-inspector-open');
                if (icon) icon.innerText = 'view_sidebar';
            } else if (w >= 1024 && prevWidth !== undefined && prevWidth < 1024) {
                sidebar.classList.remove('mobile-inspector-open');
                const isCollapsed = localStorage.getItem('walnut_editor_sidebar_collapsed') === 'true';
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
            const savedViewMode = localStorage.getItem('edge_editor_view_mode') || 'edit';
            if (window.setEditorViewMode) window.setEditorViewMode(savedViewMode);
        }
    }

    function initEditorSidebar() {
        const isCollapsed = localStorage.getItem('walnut_editor_sidebar_collapsed') === 'true' || window.innerWidth < 1024;
        const sidebar = document.getElementById('editor-inspector-sidebar');
        const icon = document.getElementById('editor-sidebar-toggle-icon');
        if (isCollapsed && sidebar) {
            sidebar.classList.add('hidden');
            if (icon) icon.innerText = 'view_sidebar';
        }
        applyResponsiveEditorLayout(undefined);
        let editorResizeTimer;
        let lastEditorWidth = window.innerWidth;
        window.addEventListener('resize', function() {
            clearTimeout(editorResizeTimer);
            editorResizeTimer = setTimeout(function() {
                const cur = window.innerWidth;
                applyResponsiveEditorLayout(lastEditorWidth);
                lastEditorWidth = cur;
            }, 120);
        });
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
        if (sourcePane) {
            sourcePane.classList.toggle('w-full', resolved === 'edit');
            sourcePane.classList.toggle('w-1/2', resolved === 'split');
        }
        if (sourceInner) {
            sourceInner.classList.toggle('max-w-4xl', resolved === 'edit');
            sourceInner.classList.toggle('mx-auto', resolved === 'edit');
            sourceInner.classList.toggle('px-8', resolved === 'edit');
            sourceInner.classList.toggle('px-10', resolved === 'split');
            sourceInner.classList.toggle('lg:px-12', resolved === 'split');
        }
        if (preview) {
            preview.classList.toggle('hidden', resolved !== 'split');
        }
        document.querySelectorAll('#editor-view-toggle button[data-mode]').forEach(function(btn) {
            const isActive = btn.getAttribute('data-mode') === resolved;
            btn.className = isActive
                ? 'h-full px-2.5 rounded-md text-[13px] font-semibold transition-colors cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] flex items-center'
                : 'h-full px-2.5 rounded-md text-[13px] font-semibold transition-colors cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] flex items-center';
        });
        if (resolved === 'split' && window.updatePreview) {
            window.updatePreview();
        }
    };

    window.copyArticlePreviewUrl = function() {
        const box = document.getElementById('preview-url-box');
        if (!box) return;
        const text = (box.textContent || '').trim();
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function() {
                if (window.showToast) window.showToast(t('editor.copied_url'), 'success');
            }).catch(function() {});
        }
    };

    window.selectTemplateOption = function(id, slug, label) {
        const hiddenIdInput = document.getElementById('form-template-id-input');
        const hiddenSlugInput = document.getElementById('form-template-slug-input');
        const labelElem = document.getElementById('template-selected-label');

        if (hiddenIdInput) hiddenIdInput.value = id || '';
        if (hiddenSlugInput) hiddenSlugInput.value = slug || '';
        if (labelElem) labelElem.innerText = label;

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
        switchSchemaTemplate(val);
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

    let localDraftBaseline = null;
    let localDraftReady = false;
    let localDraftDirty = false;
    let localDraftTimer = null;

    function getLocalDraftKey() {
        const form = document.getElementById('article-edit-form');
        const siteId = form?.querySelector('input[name="site_id"]')?.value || 'site_default';
        const nodeType = document.getElementById('form-type-input')?.value || 'article';
        const nodeId = document.getElementById('form-node-id')?.value || 'new';
        return 'walnut_editor_local_draft:' + siteId + ':' + nodeType + ':' + nodeId;
    }

    function captureEditorDraftSnapshot() {
        const titleEl = document.getElementById('article-title-input');
        const editorEl = document.getElementById('editor-core');
        const summaryEl = document.getElementById('summary-input');
        const slugEl = document.getElementById('slug-input');
        const tagsEl = document.getElementById('form-tags-input');
        return {
            title: titleEl ? titleEl.value : '',
            content_raw: editorEl ? editorEl.value : '',
            summary: summaryEl ? summaryEl.value : '',
            slug: slugEl ? slugEl.value : '',
            meta_tags: tagsEl ? tagsEl.value : ''
        };
    }

    function snapshotsEqual(a, b) {
        if (!a || !b) return false;
        return a.title === b.title
            && a.content_raw === b.content_raw
            && a.summary === b.summary
            && a.slug === b.slug
            && a.meta_tags === b.meta_tags;
    }

    function formatDraftTime(ts) {
        try {
            return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        } catch {
            return '';
        }
    }

    function updateLocalDraftStatusUi(savedAtTs) {
        const statusEl = document.getElementById('editor-local-draft-status');
        if (!statusEl) return;
        if (savedAtTs && localDraftDirty) {
            statusEl.textContent = t('editor.local_draft_saved', { time: formatDraftTime(savedAtTs) });
            statusEl.classList.remove('hidden');
        } else {
            statusEl.textContent = '';
            statusEl.classList.add('hidden');
        }
    }

    function clearStoredLocalDraft() {
        try {
            localStorage.removeItem(getLocalDraftKey());
        } catch {}
    }

    function flushLocalDraftToStorage() {
        if (!localDraftReady) return;
        const form = document.getElementById('article-edit-form');
        if (!form) return;
        const current = captureEditorDraftSnapshot();
        if (localDraftBaseline && snapshotsEqual(current, localDraftBaseline)) {
            localDraftDirty = false;
            clearStoredLocalDraft();
            updateLocalDraftStatusUi(0);
            return;
        }
        const now = Date.now();
        localDraftDirty = true;
        try {
            localStorage.setItem(getLocalDraftKey(), JSON.stringify({
                v: 1,
                savedAt: now,
                title: current.title,
                content_raw: current.content_raw,
                summary: current.summary,
                slug: current.slug,
                meta_tags: current.meta_tags
            }));
        } catch {}
        updateLocalDraftStatusUi(now);
    }

    function scheduleLocalDraftSave() {
        if (!localDraftReady) return;
        const current = captureEditorDraftSnapshot();
        localDraftDirty = !(localDraftBaseline && snapshotsEqual(current, localDraftBaseline));
        if (localDraftTimer) clearTimeout(localDraftTimer);
        localDraftTimer = setTimeout(flushLocalDraftToStorage, 450);
    }

    function markEditorLocalDraftClean() {
        if (localDraftTimer) {
            clearTimeout(localDraftTimer);
            localDraftTimer = null;
        }
        clearStoredLocalDraft();
        const form = document.getElementById('article-edit-form');
        const siteId = form?.querySelector('input[name="site_id"]')?.value || 'site_default';
        const nodeType = document.getElementById('form-type-input')?.value || 'article';
        try { localStorage.removeItem('walnut_editor_local_draft:' + siteId + ':' + nodeType + ':new'); } catch {}
        localDraftBaseline = captureEditorDraftSnapshot();
        localDraftDirty = false;
        document.getElementById('editor-local-draft-banner')?.classList.add('hidden');
        updateLocalDraftStatusUi(0);
    }

    window.restoreEditorLocalDraft = function() {
        let parsed = null;
        try {
            const raw = localStorage.getItem(getLocalDraftKey());
            if (raw) parsed = JSON.parse(raw);
        } catch {}
        if (!parsed || typeof parsed !== 'object') {
            document.getElementById('editor-local-draft-banner')?.classList.add('hidden');
            return;
        }
        const titleEl = document.getElementById('article-title-input');
        const editorEl = document.getElementById('editor-core');
        const summaryEl = document.getElementById('summary-input');
        const slugEl = document.getElementById('slug-input');
        const previewSlugText = document.getElementById('preview-slug-text');

        if (titleEl && typeof parsed.title === 'string') titleEl.value = parsed.title;
        if (editorEl && typeof parsed.content_raw === 'string') editorEl.value = parsed.content_raw;
        if (summaryEl && typeof parsed.summary === 'string') summaryEl.value = parsed.summary;
        if (slugEl && typeof parsed.slug === 'string') {
            slugEl.value = parsed.slug;
            updateArticleSlugHint(parsed.slug);
            if (previewSlugText) previewSlugText.innerText = parsed.slug === '/' ? '' : (parsed.slug || 'slug');
        }
        if (typeof parsed.meta_tags === 'string') {
            currentTags = parsed.meta_tags.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
            if (typeof window.renderTagChips === 'function') window.renderTagChips();
        }
        localDraftDirty = !(localDraftBaseline && snapshotsEqual(captureEditorDraftSnapshot(), localDraftBaseline));
        updateLocalDraftStatusUi(parsed.savedAt || Date.now());
        document.getElementById('editor-local-draft-banner')?.classList.add('hidden');
        schedulePreview();
        if (window.showToast) window.showToast(t('editor.local_draft_restored'), 'success');
    };

    window.discardEditorLocalDraft = function() {
        clearStoredLocalDraft();
        document.getElementById('editor-local-draft-banner')?.classList.add('hidden');
        const current = captureEditorDraftSnapshot();
        localDraftDirty = !(localDraftBaseline && snapshotsEqual(current, localDraftBaseline));
        if (!localDraftDirty) updateLocalDraftStatusUi(0);
    };

    function initLocalDraftCache() {
        const form = document.getElementById('article-edit-form');
        if (!form || form.dataset.localDraftBound === '1') return;
        form.dataset.localDraftBound = '1';

        localDraftBaseline = captureEditorDraftSnapshot();
        localDraftDirty = false;
        localDraftReady = true;

        let saved = null;
        try {
            const raw = localStorage.getItem(getLocalDraftKey());
            if (raw) saved = JSON.parse(raw);
        } catch {}

        if (saved && typeof saved === 'object') {
            const hasDiff = !snapshotsEqual(
                {
                    title: String(saved.title || ''),
                    content_raw: String(saved.content_raw || ''),
                    summary: String(saved.summary || ''),
                    slug: String(saved.slug || ''),
                    meta_tags: String(saved.meta_tags || '')
                },
                localDraftBaseline
            );
            if (hasDiff) {
                const banner = document.getElementById('editor-local-draft-banner');
                const bannerText = document.getElementById('editor-local-draft-banner-text');
                if (banner && bannerText) {
                    bannerText.textContent = t('editor.local_draft_found', { time: formatDraftTime(saved.savedAt || Date.now()) });
                    banner.classList.remove('hidden');
                }
            } else {
                clearStoredLocalDraft();
            }
        }

        const onFormChange = function() { scheduleLocalDraftSave(); };
        form.addEventListener('input', onFormChange);
        form.addEventListener('change', onFormChange);

        if (window.__walnutEditorBeforeUnload) {
            window.removeEventListener('beforeunload', window.__walnutEditorBeforeUnload);
        }
        window.__walnutEditorBeforeUnload = function(e) {
            if (!document.getElementById('article-edit-form')) return;
            if (!localDraftDirty) return;
            flushLocalDraftToStorage();
            e.preventDefault();
            e.returnValue = '';
        };
        window.addEventListener('beforeunload', window.__walnutEditorBeforeUnload);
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

    const ARTICLE_TG_KEY_RE = /^[a-z0-9_-]{1,64}$/;

    function syncArticleTransGroupUi(groupId) {
        const cleanId = String(groupId || '').trim().toLowerCase();
        const input = document.getElementById('form-translation-group-id');
        const combobox = document.getElementById('trans-group-combobox');
        const leaveBtn = document.getElementById('btn-leave-trans-group');
        const invalidHint = document.getElementById('article-tg-invalid-hint');
        if (input) input.value = cleanId;
        if (combobox) combobox.value = cleanId;
        if (leaveBtn) leaveBtn.classList.toggle('hidden', !cleanId);
        if (invalidHint) invalidHint.classList.add('hidden');
    }

    function filterArticleTransGroupMenu(rawQuery) {
        const menu = document.getElementById('dropdown-menu-article-tg');
        const createRow = document.getElementById('article-tg-create-row');
        const createKeyEl = document.getElementById('article-tg-create-key');
        const invalidHint = document.getElementById('article-tg-invalid-hint');
        if (!menu) return;
        const norm = String(rawQuery || '').trim().toLowerCase();
        const isInvalid = Boolean(norm) && !ARTICLE_TG_KEY_RE.test(norm);
        if (invalidHint) invalidHint.classList.toggle('hidden', !isInvalid);

        let exactMatch = false;
        menu.querySelectorAll('[data-value]').forEach(function(row) {
            const val = (row.getAttribute('data-value') || '').toLowerCase();
            if (!val) {
                row.classList.toggle('hidden', Boolean(norm));
                return;
            }
            if (val === norm) exactMatch = true;
            const hay = (row.getAttribute('data-search') || val).toLowerCase();
            row.classList.toggle('hidden', Boolean(norm) && !hay.includes(norm));
        });

        if (createRow && createKeyEl) {
            const canOfferCreate = Boolean(norm) && !isInvalid && !exactMatch;
            createKeyEl.textContent = norm;
            createRow.classList.toggle('hidden', !canOfferCreate);
        }
    }

    window.openTransGroupMenu = function() {
        const menu = document.getElementById('dropdown-menu-article-tg');
        const combobox = document.getElementById('trans-group-combobox');
        if (!menu) return;
        menu.classList.remove('hidden');
        if (combobox) combobox.setAttribute('aria-expanded', 'true');
        filterArticleTransGroupMenu('');
    };

    window.closeTransGroupMenu = function() {
        const menu = document.getElementById('dropdown-menu-article-tg');
        const combobox = document.getElementById('trans-group-combobox');
        if (menu) menu.classList.add('hidden');
        if (combobox) combobox.setAttribute('aria-expanded', 'false');
    };

    window.onTransGroupComboboxInput = function(rawVal) {
        const menu = document.getElementById('dropdown-menu-article-tg');
        const combobox = document.getElementById('trans-group-combobox');
        const input = document.getElementById('form-translation-group-id');
        const leaveBtn = document.getElementById('btn-leave-trans-group');
        if (menu) menu.classList.remove('hidden');
        if (combobox) combobox.setAttribute('aria-expanded', 'true');
        const norm = String(rawVal || '').trim().toLowerCase();
        if (!norm) {
            if (input) input.value = '';
            if (leaveBtn) leaveBtn.classList.add('hidden');
        } else if (ARTICLE_TG_KEY_RE.test(norm)) {
            if (input) input.value = norm;
            if (leaveBtn) leaveBtn.classList.remove('hidden');
        }
        filterArticleTransGroupMenu(norm);
    };

    window.commitTransGroupCombobox = function() {
        const combobox = document.getElementById('trans-group-combobox');
        const norm = combobox ? combobox.value.trim().toLowerCase() : '';
        if (!norm) {
            syncArticleTransGroupUi('');
            window.closeTransGroupMenu();
            return;
        }
        if (!ARTICLE_TG_KEY_RE.test(norm)) {
            const invalidHint = document.getElementById('article-tg-invalid-hint');
            if (invalidHint) invalidHint.classList.remove('hidden');
            if (window.showToast) window.showToast(t('editor.trans_group_key_invalid_hint'), 'warning');
            return;
        }
        syncArticleTransGroupUi(norm);
        window.closeTransGroupMenu();
        if (window.showToast) window.showToast(t('articles.col_trans_group') + ': ' + norm, 'info');
    };

    if (!document.__walnutArticleTgOutsideBound) {
        document.__walnutArticleTgOutsideBound = true;
        document.addEventListener('click', function(e) {
            const wrap = document.getElementById('article-tg-combobox-wrap');
            if (wrap && !wrap.contains(e.target)) {
                window.closeTransGroupMenu();
            }
        });
    }

    window.selectTransGroup = function(groupId) {
        syncArticleTransGroupUi(groupId);
        window.closeTransGroupMenu();
        const label = groupId ? String(groupId).trim().toLowerCase() : t('editor.trans_group_not_joined');
        if (window.showToast) window.showToast(t('articles.col_trans_group') + ': ' + label, 'info');
    };

    window.deleteTransGroup = async function(groupId) {
        const doDelete = async function () {
            try {
                await fetch('/admin/articles/api/translation-groups/delete/' + encodeURIComponent(groupId), {method: 'DELETE'});
                const input = document.getElementById('form-translation-group-id');
                if (input && input.value === groupId) {
                    syncArticleTransGroupUi('');
                }
                const item = document.getElementById('trans-group-item-' + groupId);
                if (item) item.remove();
                if (window.showToast) window.showToast(t('common.success'), 'success');
            } catch (e) {
            }
        };
        if (window.showConfirmDialog) {
            window.showConfirmDialog({ title: t('editor.delete_trans_group'), message: t('common.prompt_confirm'), onConfirm: doDelete });
        } else {
            doDelete();
        }
    };

    window.leaveTransGroup = function() {
        syncArticleTransGroupUi('');
        window.closeTransGroupMenu();
    };

    window.fillTransGroupFromSlug = function() {
        const slugInput = document.getElementById('slug-input');
        const rawSlug = slugInput ? slugInput.value : '';
        const key = typeof window.extractSlugLastSegmentForTransGroup === 'function'
            ? window.extractSlugLastSegmentForTransGroup(rawSlug)
            : '';
        if (!key || !ARTICLE_TG_KEY_RE.test(key)) {
            if (window.showToast) window.showToast(t('editor.trans_group_from_slug_empty'), 'warning');
            return;
        }
        syncArticleTransGroupUi(key);
        window.closeTransGroupMenu();
        if (window.showToast) window.showToast(t('articles.col_trans_group') + ': ' + key, 'info');
    };

    function getFolderComboboxEls() {
        const input = document.getElementById('article-folder-input') || document.getElementById('micro-folder-input');
        return {
            wrap: document.getElementById('folder-combobox-wrap'),
            input,
            menu: document.getElementById('dropdown-menu-folder'),
            clearBtn: document.getElementById('btn-clear-folder'),
            createRow: document.getElementById('folder-create-row'),
            createLabel: document.getElementById('folder-create-label')
        };
    }

    function syncFolderOptionActiveState(val) {
        const { menu, clearBtn } = getFolderComboboxEls();
        const cleanVal = String(val || '').trim();
        if (clearBtn) clearBtn.classList.toggle('hidden', !cleanVal);
        if (!menu) return;
        menu.querySelectorAll('[data-value]').forEach(function(row) {
            const rowVal = row.getAttribute('data-value') || '';
            const active = Boolean(cleanVal) && rowVal === cleanVal;
            row.classList.toggle('bg-[var(--admin-accent-soft)]', active);
            row.classList.toggle('text-[var(--admin-accent-text)]', active);
            row.classList.toggle('font-semibold', active);
            row.classList.toggle('text-[var(--admin-text)]', !active);
            row.classList.toggle('font-medium', !active);
            const check = row.querySelector('[data-folder-check]');
            if (check) check.classList.toggle('hidden', !active);
        });
    }

    function filterFolderMenu(rawQuery) {
        const { menu, createRow, createLabel } = getFolderComboboxEls();
        if (!menu) return false;
        const query = String(rawQuery || '').trim();
        const norm = query.toLowerCase();
        let exactMatch = false;
        let visibleCount = 0;

        menu.querySelectorAll('[data-value]').forEach(function(row) {
            const val = row.getAttribute('data-value') || '';
            const hay = (row.getAttribute('data-search') || val).toLowerCase();
            if (val.toLowerCase() === norm && norm) exactMatch = true;
            const visible = !norm || hay.includes(norm);
            row.classList.toggle('hidden', !visible);
            if (visible) visibleCount++;
        });

        if (createRow && createLabel) {
            const showCreate = Boolean(query) && !exactMatch;
            createLabel.textContent = query;
            createRow.classList.toggle('hidden', !showCreate);
            if (showCreate) visibleCount++;
        }
        return visibleCount > 0;
    }

    window.openFolderMenu = function() {
        const { input, menu } = getFolderComboboxEls();
        if (!menu) return;
        const hasVisible = filterFolderMenu('');
        menu.classList.toggle('hidden', !hasVisible);
        if (input) input.setAttribute('aria-expanded', hasVisible ? 'true' : 'false');
    };

    window.closeFolderMenu = function() {
        const { input, menu } = getFolderComboboxEls();
        if (menu) menu.classList.add('hidden');
        if (input) input.setAttribute('aria-expanded', 'false');
    };

    window.toggleFolderMenu = function() {
        const { menu } = getFolderComboboxEls();
        if (!menu) return;
        if (menu.classList.contains('hidden')) {
            window.openFolderMenu();
        } else {
            window.closeFolderMenu();
        }
    };

    window.onFolderComboboxInput = function(rawVal) {
        const { input, menu } = getFolderComboboxEls();
        syncFolderOptionActiveState(rawVal);
        const hasVisible = filterFolderMenu(rawVal);
        if (menu && input && document.activeElement === input) {
            menu.classList.toggle('hidden', !hasVisible);
            input.setAttribute('aria-expanded', hasVisible ? 'true' : 'false');
        }
    };

    window.selectArticleFolder = function(folderVal) {
        const { input } = getFolderComboboxEls();
        const cleanVal = String(folderVal || '').trim();
        if (input) input.value = cleanVal;
        syncFolderOptionActiveState(cleanVal);
        window.closeFolderMenu();
    };

    window.commitFolderCombobox = function() {
        const { input } = getFolderComboboxEls();
        window.selectArticleFolder(input ? input.value : '');
    };

    if (!document.__walnutFolderOutsideBound) {
        document.__walnutFolderOutsideBound = true;
        document.addEventListener('click', function(e) {
            const { wrap } = getFolderComboboxEls();
            if (wrap && !wrap.contains(e.target)) {
                window.closeFolderMenu();
            }
        });
    }

    window.updateWikiOutgoingLinks = function() {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        // Strip fenced and inline code before scanning [[...]] so code examples and extension containers are not listed as wiki links.
        const stripped = (editor.value || '')
            .replace(/```[\s\S]*?```/g, '')
            .replace(/`[^`]*`/g, '');
        const wikiRegex = new RegExp('\\[\\[([^\\]|]+)(?:\\|[^\\]]+)?\\]\\]', 'g');
        const extPrefixRe = /^(?:tip|warn|warning|info|note|step|quote|callout|details|tabs|card):/i;
        const matches = Array.from(stripped.matchAll(wikiRegex));
        const uniqueTargets = [];
        for (let i = 0; i < matches.length; i++) {
            const m = matches[i][1].trim();
            if (m && !extPrefixRe.test(m) && uniqueTargets.indexOf(m) === -1) uniqueTargets.push(m);
        }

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
    function getThemeMdComps() {
        if (cachedThemeMdComps !== null) return cachedThemeMdComps;
        cachedThemeMdComps = {};
        const el = document.getElementById('theme-md-components-data');
        if (el && el.textContent) {
            try { cachedThemeMdComps = JSON.parse(el.textContent) || {}; } catch (_) {}
        }
        return cachedThemeMdComps;
    }

    const FALLBACK_MD_STYLES = {
        callout: '<div class="my-4 p-4 rounded-xl border border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800/70 text-sm text-stone-700 dark:text-stone-200"><div class="font-bold text-xs uppercase tracking-wider text-stone-500 dark:text-stone-400 mb-1">CALLOUT</div><div>{{content}}</div></div>',
        tip: '<div class="my-4 p-4 rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/40 text-sm text-amber-900 dark:text-amber-200"><div class="font-bold text-xs uppercase tracking-wider text-amber-600 dark:text-amber-400 mb-1">TIP</div><div>{{content}}</div></div>',
        warning: '<div class="my-4 p-4 rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/40 text-sm text-amber-900 dark:text-amber-200"><div class="font-bold text-xs uppercase tracking-wider text-amber-600 dark:text-amber-400 mb-1">WARNING</div><div>{{content}}</div></div>',
        quote: '<blockquote class="my-4 pl-4 py-2 border-l-4 border-amber-500 bg-stone-50/60 dark:bg-stone-800/40 rounded-r-xl italic text-stone-700 dark:text-stone-300">{{content}}</blockquote>',
        step: '<div class="my-4 pl-4 py-2 border-l-2 border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30 rounded-r-xl text-sm text-stone-800 dark:text-stone-200">{{content}}</div>'
    };

    function escWikiText(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function renderWikiLinks(html) {
        var protectedTokens = [];
        var stash = function(m) {
            var idx = protectedTokens.length;
            protectedTokens.push(m);
            return '\x00EDHTML' + idx + '\x00';
        };
        // Protect <pre>, <code>, existing <a> links, and raw HTML tags so code examples and attributes keep literal [[slug]].
        var protectedStr = String(html || '')
            .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, stash)
            .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, stash)
            .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, stash)
            .replace(/<[^>]+>/g, stash);
        protectedStr = protectedStr
            .replace(/\[\[([^\[\]\n|]+)\|([^\[\]\n]+)\]\]/g, function(_, slug, label) {
                var cleanSlug = String(slug || '').trim().replace(/^\/+/, '');
                return '<a href="/' + escWikiText(cleanSlug) + '" class="text-amber-600 dark:text-amber-400 font-semibold hover:underline">' + escWikiText(label.trim()) + '</a>';
            })
            .replace(/\[\[([^\[\]\n:：]+)\]\]/g, function(_, slug) {
                var cleanSlug = String(slug || '').trim().replace(/^\/+/, '');
                return '<a href="/' + escWikiText(cleanSlug) + '" class="text-amber-600 dark:text-amber-400 font-semibold hover:underline">' + escWikiText(slug.trim()) + '</a>';
            });
        return protectedStr.replace(/\x00EDHTML(\d+)\x00/g, function(_, idx) {
            return protectedTokens[Number(idx)] || '';
        });
    }

    function renderCustomMarkdownPreview(rawMd) {
        if (!rawMd || !window.marked) return '';
        const themeComps = getThemeMdComps();
        const getTpl = function(tag) {
            const k = String(tag || '').toLowerCase();
            return themeComps[tag] || themeComps[k] || FALLBACK_MD_STYLES[k] || '';
        };
        const placeholders = [];
        const makeBlock = function(tag, inner) {
            const tpl = getTpl(tag);
            if (!tpl) return null;
            const parsedInner = window.marked.parse(String(inner || '').trim()).replace(/^<p[^>]*>([\s\S]*)<\/p>\s*$/i, '$1');
            const innerHtml = renderWikiLinks(parsedInner);
            const rendered = tpl.replace(/\{\{\{?\s*content\s*\}?\}\}/g, function() { return innerHtml; });
            const idx = placeholders.length;
            placeholders.push(rendered);
            return '\n\nWALNUTPREVIEWMD' + idx + 'TOKEN\n\n';
        };

        let processed = String(rawMd);
        const allTags = Array.from(new Set(Object.keys(FALLBACK_MD_STYLES).concat(Object.keys(themeComps).map(function(k) { return k.toLowerCase(); }))));
        if (allTags.length > 0) {
            const escTags = allTags.map(function(t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|');
            const htmlTagRe = new RegExp('<(' + escTags + ')\\b[^>]*>([\\s\\S]*?)<\\/\\1>', 'gi');
            processed = processed.replace(htmlTagRe, function(m, tag, inner) {
                return makeBlock(tag, inner) || m;
            });
            const fenceRe = new RegExp(':::(' + escTags + ')(?:[ \\t]+[^\\n]*)?\\r?\\n([\\s\\S]*?)\\r?\\n:::', 'gi');
            processed = processed.replace(fenceRe, function(m, tag, inner) {
                return makeBlock(tag, inner) || m;
            });
        }

        // Track bracket depth so nested [[wiki]] links inside [[tag: ...]] blocks do not terminate the outer block prematurely.
        const prefixRe = /\[\[([a-zA-Z0-9_\u4e00-\u9fa5-]+)\s*[:：]\s*/g;
        let match;
        let lastIdx = 0;
        let out = '';
        while ((match = prefixRe.exec(processed)) !== null) {
            const tag = match[1];
            if (!getTpl(tag)) continue;
            const startIdx = match.index;
            const contentStart = startIdx + match[0].length;
            let depth = 0;
            let closeIdx = -1;
            for (let i = contentStart; i < processed.length - 1; i++) {
                if (processed[i] === '[' && processed[i + 1] === '[') { depth++; i++; }
                else if (processed[i] === ']' && processed[i + 1] === ']') {
                    if (depth > 0) { depth--; i++; }
                    else { closeIdx = i; break; }
                }
            }
            if (closeIdx !== -1) {
                out += processed.slice(lastIdx, startIdx);
                const tok = makeBlock(tag, processed.slice(contentStart, closeIdx));
                out += tok || processed.slice(startIdx, closeIdx + 2);
                lastIdx = closeIdx + 2;
                prefixRe.lastIndex = lastIdx;
            }
        }
        out += processed.slice(lastIdx);

        let html = renderWikiLinks(window.marked.parse(out));
        placeholders.forEach(function(compHtml, idx) {
            const tokRe = new RegExp('<p[^>]*>\\s*WALNUTPREVIEWMD' + idx + 'TOKEN\\s*</p>|WALNUTPREVIEWMD' + idx + 'TOKEN', 'g');
            html = html.replace(tokRe, function() { return compHtml; });
        });
        return html;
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
                        html += escWikiText(text.slice(cursor, r.start));
                    }
                    html += '<mark class="walnut-alt-missing-mark">' + escWikiText(text.slice(r.start, r.end)) + '</mark>';
                    cursor = r.end;
                }
                if (cursor < text.length) {
                    html += escWikiText(text.slice(cursor));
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
        if (!raw) return '';
        const trimmed = String(raw).trim();
        if (trimmed === '/' || trimmed.replace(/\/+/g, '/') === '/' || trimmed.toLowerCase() === 'index') {
            return '/';
        }
        const parts = trimmed.toLowerCase().split('/');
        const clean = [];
        for (let i = 0; i < parts.length; i++) {
            if (parts[i]) clean.push(parts[i]);
        }
        return clean.join('/');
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

    window.submitWithStatus = async function(statusValue) {
        const statusInput = document.getElementById('form-status-input');
        statusValue = statusValue || (statusInput ? statusInput.value : '') || 'published';
        const form = document.getElementById('article-edit-form');
        if (!form) return;

        const publishBtn = document.getElementById('publish-main-btn');
        const typeInput = document.getElementById('form-type-input');
        const titleInput = document.getElementById('article-title-input');
        const editor = document.getElementById('editor-core');
        const slugInput = document.getElementById('slug-input');
        const summaryInput = document.getElementById('summary-input');
        const clipUrlInput = document.getElementById('clip-url-input');

        const selectedType = typeInput ? typeInput.value : 'article';
        const titleVal = titleInput ? titleInput.value.trim() : '';
        const contentVal = editor ? editor.value.trim() : '';
        const slugVal = slugInput ? sanitizeSlug(slugInput.value) : '';

        if (selectedType === 'clip' && clipUrlInput && !clipUrlInput.value.trim()) {
            highlightInvalidField(clipUrlInput, '⚠️ ' + t('editor.field_source_url'), 'meta');
            return;
        }

        if (selectedType === 'article') {
            if (!titleVal) {
                highlightInvalidField(titleInput, '⚠️ ' + t('editor.field_title'), null);
                return;
            }
            if (!slugVal) {
                highlightInvalidField(slugInput, '⚠️ ' + t('editor.field_slug'), 'meta');
                return;
            }
            const specialCheck = inspectArticleSpecialSlug(slugInput ? slugInput.value : slugVal);
            if (specialCheck.level === 'forbidden') {
                updateArticleSlugHint(slugInput ? slugInput.value : slugVal);
                highlightInvalidField(slugInput, specialCheck.message, 'meta');
                return;
            }
            if (!contentVal) {
                highlightInvalidField(editor, '⚠️ ' + t('editor.placeholder_content'), null);
                return;
            }
        } else if (selectedType === 'topic') {
            if (!titleVal) {
                highlightInvalidField(titleInput, '⚠️ ' + t('editor.field_title'), null);
                return;
            }
            if (summaryInput && !summaryInput.value.trim()) {
                highlightInvalidField(summaryInput, '⚠️ ' + t('editor.field_summary'), 'seo');
                return;
            }
        } else if (selectedType === 'clip') {
            if (!titleVal) {
                highlightInvalidField(titleInput, '⚠️ ' + t('editor.field_title'), null);
                return;
            }
        } else if (selectedType === 'note' || selectedType === 'memo') {
            if (!contentVal) {
                highlightInvalidField(editor, '⚠️ ' + t('editor.placeholder_content'), null);
                return;
            }
            if (!titleVal && titleInput) {
                const lines = contentVal.split('\n');
                const firstLine = lines.length > 0 ? lines[0].replace(/#/g, '').replace(/\*/g, '').trim() : '';
                titleInput.value = firstLine.slice(0, 20) || t('editor.type_note');
            }
        } else if (selectedType === 'log') {
            if (!contentVal) {
                highlightInvalidField(editor, '⚠️ ' + t('editor.placeholder_content'), null);
                return;
            }
            if (!titleVal && titleInput) {
                titleInput.value = t('editor.type_log') + ' ' + new Date().toLocaleDateString();
            }
        }

        if (slugInput) slugInput.value = slugVal;
        if (statusInput) statusInput.value = statusValue;

        flushPendingTagInput();

        const fd = new FormData(form);

        if (publishBtn) {
            publishBtn.disabled = true;
            publishBtn.style.opacity = '0.7';
        }

        try {
            const rawContent = editor ? editor.value : '';
            if (selectedType === 'article' && typeof window.walnutSaveLongArticleChunks === 'function' && new Blob([rawContent]).size > 50 * 1024) {
                const tagsRaw = String(fd.get('meta_tags') || '').trim();
                const chunkMeta = {};
                if (tagsRaw) {
                    chunkMeta.tags = chunkMeta.keywords = tagsRaw.split(',').map(s => s.trim()).filter(Boolean);
                }
                const ogImg = String(fd.get('meta_og_image') || '').trim();
                if (ogImg) chunkMeta.og_image = ogImg;
                if (fd.get('meta_og_use_first_image') === '1') chunkMeta.og_use_first_image = true;
                const tplId = String(fd.get('meta_template_page_id') || '').trim();
                if (tplId) { chunkMeta.template_page_id = tplId; chunkMeta.template_id = tplId; }
                const visVal = String(fd.get('visibility') || 'public').trim();
                const accessPw = String(fd.get('meta_access_password') || '').trim();
                if (accessPw) chunkMeta.access_password = accessPw;
                const aliasesRaw = String(fd.get('meta_aliases') || '').trim();
                if (aliasesRaw) {
                    chunkMeta.aliases = aliasesRaw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
                }
                const schedAtRaw = String(fd.get('meta_scheduled_at') || '').trim();
                if (schedAtRaw) chunkMeta.scheduled_at = schedAtRaw;
                const pubAtRaw = (statusValue === 'scheduled' && schedAtRaw)
                    ? schedAtRaw
                    : String(fd.get('published_at') || '').trim();
                const res = await window.walnutSaveLongArticleChunks({
                    id: String(fd.get('id') || ''),
                    title: String(fd.get('title') || ''),
                    slug: String(fd.get('slug') || ''),
                    summary: String(fd.get('summary') || ''),
                    locale: String(fd.get('locale') || 'zh-CN'),
                    status: statusValue,
                    visibility: visVal,
                    maturity: String(fd.get('progress') || fd.get('maturity') || 'none'),
                    publishedAt: pubAtRaw || undefined,
                    translationGroupId: String(fd.get('translation_group_id') || '') || null,
                    metadata: chunkMeta,
                    contentRaw: rawContent
                });
                if (window.showToast) window.showToast(t('common.success'), 'success');
                markEditorLocalDraftClean();
                if (!fd.get('id') && res && res.id) {
                    window.location.href = '/admin/articles/edit/' + res.id;
                }
                if (publishBtn) {
                    publishBtn.disabled = false;
                    publishBtn.style.opacity = '1';
                }
                return;
            }

            const res = await fetch('/admin/articles/api/save', {
                method: 'POST',
                headers: {'Accept': 'application/json'},
                body: fd
            });

            const data = await res.json();

            if (res.ok && data.success) {
                markEditorLocalDraftClean();
                if (data.unchanged) {
                    window.showToast('ℹ️ ' + t('editor.no_changes_detected'), 'warning');
                } else if (data.isNew) {
                    window.showToast(t('articles.save_success_redirect'), 'success');
                    setTimeout(function() {
                        window.location.href = data.redirectUrl || '/admin/articles';
                    }, 400);
                } else {
                    window.showToast(data.message || t('articles.save_success_version', { version: data.versionNumber || '1' }), 'success');
                    const vcsBadge = document.getElementById('vcs-versions-count');
                    if (vcsBadge && data.versionNumber) {
                        vcsBadge.innerText = t('editor.versions_count', { count: data.versionNumber });
                    }
                }
            } else {
                window.showToast(t('articles.save_rejected', { reason: data.error || '' }), 'error');
            }
        } catch (err) {
            console.error('[Editor]', err);
            window.showToast('❌ ' + t('common.network_error'), 'error');
        } finally {
            if (publishBtn) {
                publishBtn.disabled = false;
                publishBtn.style.opacity = '1';
            }
        }
    };

    function focusEditorPreserveScroll(editor) {
        if (!editor || typeof editor.focus !== 'function') return;
        try {
            editor.focus({ preventScroll: true });
        } catch (_) {
            editor.focus();
        }
    }

    function replaceEditorRangePreserveScroll(editor, start, end, replacement, caretStart, caretEnd) {
        if (!editor) return;
        const val = String(editor.value || '');
        const safeStart = Math.max(0, Math.min(start, val.length));
        const safeEnd = Math.max(safeStart, Math.min(end, val.length));
        const prevScrollTop = editor.scrollTop || 0;
        const prevScrollLeft = editor.scrollLeft || 0;

        editor.value = val.substring(0, safeStart) + replacement + val.substring(safeEnd);

        const cStart = typeof caretStart === 'number' ? caretStart : (safeStart + replacement.length);
        const cEnd = typeof caretEnd === 'number' ? caretEnd : cStart;
        if (typeof editor.setSelectionRange === 'function') {
            editor.setSelectionRange(cStart, cEnd);
        }
        focusEditorPreserveScroll(editor);
        // Restore scroll position immediately and on next frame because browsers may jump textarea scrollTop when value or focus changes.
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
        schedulePreview();
    }

    window.insertFormat = function(startTag, endTag) {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const end = endTag || '';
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
        const val = String(editor.value || '');
        const start = typeof editor.selectionStart === 'number' ? editor.selectionStart : val.length;
        replaceEditorRangePreserveScroll(editor, start, start, prefix, start + prefix.length, start + prefix.length);
    };

    window.insertTable = function() {
        const editor = document.getElementById('editor-core');
        if (!editor) return;
        const tableMarkdown = '\n| Col 1 | Col 2 | Col 3 |\n| --- | --- | --- |\n| Data 1 | Data 2 | Data 3 |\n';
        window.insertFormat(tableMarkdown, '');
    };

    let savedInsertRange = null;
    let currentModalMode = 'image';
    let currentModalPanel = 'picker';
    let editorImageMediaItems = [];
    let editorImageMediaFolders = [];
    let editorPickerFolder = '';
    let editorPickerViewMode = 'grid';
    try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('walnut_picker_view_mode') === 'list') {
            editorPickerViewMode = 'list';
        }
    } catch {}
    let selectedMediaIdsOrder = [];
    let selectedInternalPathsOrder = [];
    let mediaListFetchAttempted = false;
    let batchExcelRows = [{ url: '', label: '' }];

    function normalizePickerFolder(raw) {
        const cleaned = String(raw || '').replace(/\\/g, '/').replace(/[\x00-\x1f<>"]/g, '').trim();
        if (!cleaned || cleaned === '/') return '';
        return cleaned.split('/').map(function(s) { return s.trim(); }).filter(function(s) { return s && s !== '.' && s !== '..'; }).slice(0, 10).join('/');
    }

    function getPickerParentFolder(folderPath) {
        const norm = normalizePickerFolder(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? '' : norm.slice(0, idx);
    }

    function getPickerFolderName(folderPath) {
        const norm = normalizePickerFolder(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? norm : norm.slice(idx + 1);
    }

    function expandPickerFolders(folders, assets) {
        const set = new Set();
        const addPath = function(raw) {
            const norm = normalizePickerFolder(raw);
            if (!norm) return;
            const segs = norm.split('/');
            let acc = '';
            for (let i = 0; i < segs.length; i++) {
                acc = acc ? (acc + '/' + segs[i]) : segs[i];
                set.add(acc);
            }
        };
        (folders || []).forEach(addPath);
        (assets || []).forEach(function(a) { addPath(a && a.folder); });
        return Array.from(set).sort(function(a, b) { return a.localeCompare(b); });
    }

    function buildMarkdownTokenForMode(mode, url, label) {
        const cleanUrl = String(url || '').trim();
        const cleanLabel = String(label || '').replace(/[\r\n]+/g, ' ').replace(/[\[\]]/g, '').trim();
        return (mode === 'link' ? '[' : '![') + cleanLabel + '](' + cleanUrl + ')';
    }

    function insertMarkdownAtSavedRange(snippet) {
        const editor = document.getElementById('editor-core');
        if (!editor || !snippet) return;
        const val = String(editor.value || '');
        const hasSaved = savedInsertRange && typeof savedInsertRange.start === 'number';
        const start = hasSaved
            ? Math.min(savedInsertRange.start, val.length)
            : (typeof editor.selectionStart === 'number' ? editor.selectionStart : val.length);
        const end = hasSaved
            ? Math.min(savedInsertRange.end, val.length)
            : (typeof editor.selectionEnd === 'number' ? editor.selectionEnd : start);
        savedInsertRange = null;
        replaceEditorRangePreserveScroll(editor, start, end, snippet, start + snippet.length, start + snippet.length);
    }

    function getSiteInternalRouteItems() {
        const el = document.getElementById('article-contract-data');
        if (!el || !el.textContent) return [];
        try {
            const parsed = JSON.parse(el.textContent) || {};
            return Array.isArray(parsed.existingRoutes) ? parsed.existingRoutes : [];
        } catch (_) {
            return [];
        }
    }

    function updatePickerSelectionBar() {
        const activeOrder = currentModalMode === 'link' ? selectedInternalPathsOrder : selectedMediaIdsOrder;
        const count = activeOrder.length;
        const hintEl = document.getElementById('editor-image-selection-hint');
        const clearBtn = document.getElementById('editor-image-clear-btn');
        const toBatchBtn = document.getElementById('editor-image-to-batch-btn');
        const batchBtn = document.getElementById('editor-image-batch-insert-btn');
        const batchLabel = document.getElementById('editor-image-batch-insert-label');

        if (hintEl) {
            hintEl.textContent = count > 0
                ? t('editor.image_selected_summary', { count: count })
                : t(currentModalMode === 'link' ? 'editor.link_multi_hint' : 'editor.image_multi_hint');
        }
        if (clearBtn) clearBtn.classList.toggle('hidden', count === 0);
        if (toBatchBtn) toBatchBtn.disabled = count === 0;
        if (batchBtn) batchBtn.disabled = count === 0;
        if (batchLabel) {
            batchLabel.textContent = count > 0
                ? (t('editor.btn_insert_selected_images') + ' (' + count + ')')
                : t('editor.btn_insert_selected_images');
        }
    }

    function renderInternalRoutePickerGrid() {
        const grid = document.getElementById('editor-image-media-grid');
        if (!grid) return;
        const searchEl = document.getElementById('editor-image-media-search');
        const q = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
        const routes = getSiteInternalRouteItems().filter(function(r) {
            if (!r || !r.path) return false;
            if (!q) return true;
            const hay = (String(r.title || '') + ' ' + String(r.path || '') + ' ' + String(r.slug || '')).toLowerCase();
            return hay.indexOf(q) !== -1;
        });

        grid.className = 'flex-1 min-h-[14rem] overflow-y-auto thin-scrollbar p-4 grid grid-cols-1 sm:grid-cols-2 gap-2.5 content-start';
        grid.innerHTML = '';
        if (routes.length === 0) {
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'col-span-full py-10 text-center text-xs text-[var(--admin-text-muted)]';
            emptyDiv.textContent = t('editor.link_internal_empty');
            grid.appendChild(emptyDiv);
            updatePickerSelectionBar();
            return;
        }

        routes.forEach(function(route) {
            const pathKey = String(route.path || '').trim();
            const orderIdx = selectedInternalPathsOrder.indexOf(pathKey);
            const isSelected = orderIdx !== -1;

            const card = document.createElement('button');
            card.type = 'button';
            card.setAttribute('data-route-path', pathKey);
            card.className = 'p-3 rounded-xl border text-left transition cursor-pointer flex items-center justify-between gap-2 '
                + (isSelected
                    ? 'border-[var(--admin-accent)] bg-[var(--admin-accent-soft)]/50 ring-1 ring-[var(--admin-accent-border)]'
                    : 'border-[var(--admin-border)] bg-[var(--admin-chrome)]/40 hover:border-[var(--admin-accent)]');

            const metaCol = document.createElement('div');
            metaCol.className = 'min-w-0 flex-1';

            const titleEl = document.createElement('div');
            titleEl.className = 'text-xs font-semibold text-[var(--admin-text)] truncate';
            titleEl.textContent = route.title || pathKey;
            metaCol.appendChild(titleEl);

            const pathEl = document.createElement('div');
            pathEl.className = 'text-[11px] font-mono text-[var(--admin-text-muted)] truncate mt-0.5';
            pathEl.textContent = pathKey;
            metaCol.appendChild(pathEl);

            const badge = document.createElement('span');
            badge.className = 'w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 '
                + (isSelected
                    ? 'bg-[var(--admin-accent)] text-[var(--admin-accent-on)]'
                    : 'border border-[var(--admin-border)] text-[var(--admin-text-muted)]');
            badge.textContent = isSelected ? String(orderIdx + 1) : '';

            card.appendChild(metaCol);
            card.appendChild(badge);
            card.onclick = function() {
                const idx = selectedInternalPathsOrder.indexOf(pathKey);
                if (idx !== -1) selectedInternalPathsOrder.splice(idx, 1);
                else selectedInternalPathsOrder.push(pathKey);
                renderInternalRoutePickerGrid();
            };
            grid.appendChild(card);
        });

        updatePickerSelectionBar();
    }

    function renderEditorPickerBreadcrumbs() {
        const nav = document.getElementById('editor-media-breadcrumb');
        const upBtn = document.getElementById('editor-media-nav-up-btn');
        if (upBtn) upBtn.disabled = !editorPickerFolder;
        if (!nav) return;

        nav.innerHTML = '';
        const addCrumb = function(label, folderPath, isRoot, isCurrent) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'inline-flex items-center space-x-1 px-1.5 py-0.5 rounded font-semibold transition cursor-pointer '
                + (isCurrent
                    ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]'
                    : 'text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-surface-hover)]');
            if (isRoot) {
                const ico = document.createElement('span');
                ico.className = 'material-symbols-outlined text-[13px]';
                ico.textContent = 'home';
                btn.appendChild(ico);
            }
            const txt = document.createElement('span');
            txt.textContent = label;
            btn.appendChild(txt);
            btn.onclick = function() { window.navigateEditorMediaFolder(folderPath); };
            nav.appendChild(btn);
        };

        const segs = editorPickerFolder ? editorPickerFolder.split('/').filter(Boolean) : [];
        addCrumb(t('editor.media_root_folder'), '', true, segs.length === 0);
        let acc = '';
        segs.forEach(function(seg, idx) {
            const sep = document.createElement('span');
            sep.className = 'material-symbols-outlined text-[13px] text-[var(--admin-text-muted)]';
            sep.textContent = 'chevron_right';
            nav.appendChild(sep);
            acc = acc ? (acc + '/' + seg) : seg;
            addCrumb(seg, acc, false, idx === segs.length - 1);
        });
    }

    function renderEditorPickerViewButtons() {
        const gridBtn = document.getElementById('editor-media-view-grid-btn');
        const listBtn = document.getElementById('editor-media-view-list-btn');
        const activeCls = 'h-7 px-2 rounded-md text-xs font-semibold inline-flex items-center space-x-1 transition cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]';
        const idleCls = 'h-7 px-2 rounded-md text-xs font-semibold inline-flex items-center space-x-1 transition cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]';
        if (gridBtn) gridBtn.className = editorPickerViewMode === 'grid' ? activeCls : idleCls;
        if (listBtn) listBtn.className = editorPickerViewMode === 'list' ? activeCls : idleCls;
    }

    function countEditorFolderImages(folderPath) {
        const subCount = editorImageMediaFolders.filter(function(f) { return getPickerParentFolder(f) === folderPath; }).length;
        const imgCount = editorImageMediaItems.filter(function(a) { return normalizePickerFolder(a.folder) === folderPath; }).length;
        return subCount + imgCount;
    }

    window.navigateEditorMediaFolder = function(folderPath) {
        editorPickerFolder = normalizePickerFolder(folderPath);
        renderEditorImageMediaGrid();
    };

    window.navigateEditorMediaUp = function() {
        if (!editorPickerFolder) return;
        editorPickerFolder = getPickerParentFolder(editorPickerFolder);
        renderEditorImageMediaGrid();
    };

    window.setEditorMediaViewMode = function(mode) {
        editorPickerViewMode = mode === 'list' ? 'list' : 'grid';
        try { localStorage.setItem('walnut_picker_view_mode', editorPickerViewMode); } catch {}
        renderEditorImageMediaGrid();
    };

    window.uploadEditorPickerFiles = async function(fileList) {
        if (!fileList || !fileList.length) return;
        const fd = new FormData();
        if (editorPickerFolder) fd.append('folder', editorPickerFolder);
        for (let i = 0; i < fileList.length; i++) {
            const processed = typeof window.walnutConvertImageToWebp === 'function'
                ? await window.walnutConvertImageToWebp(fileList[i])
                : fileList[i];
            fd.append('files', processed);
        }
        try {
            const res = await fetch('/admin/media/api/upload', { method: 'POST', body: fd });
            const data = await res.json().catch(function() { return {}; });
            if (res.ok && data.success) {
                if (window.showToast) window.showToast(t('editor.media_upload_done'), 'success');
                await window.loadEditorImageMediaGrid(true);
            } else {
                if (window.showToast) window.showToast(data.error || t('common.error'), 'error');
            }
        } catch {
            if (window.showToast) window.showToast(t('common.network_error'), 'error');
        }
    };

    function renderEditorImageMediaGrid() {
        if (currentModalMode === 'link') {
            renderInternalRoutePickerGrid();
            return;
        }
        const grid = document.getElementById('editor-image-media-grid');
        if (!grid) return;

        renderEditorPickerBreadcrumbs();
        renderEditorPickerViewButtons();

        const isList = editorPickerViewMode === 'list';
        grid.className = isList
            ? 'flex-1 min-h-[14rem] overflow-y-auto thin-scrollbar p-3 flex flex-col gap-1.5 content-start'
            : 'flex-1 min-h-[14rem] overflow-y-auto thin-scrollbar p-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 content-start';

        const searchEl = document.getElementById('editor-image-media-search');
        const q = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
        const visibleFolders = q
            ? editorImageMediaFolders.filter(function(f) { return f.toLowerCase().indexOf(q) !== -1; })
            : editorImageMediaFolders.filter(function(f) { return getPickerParentFolder(f) === editorPickerFolder; });

        const filtered = editorImageMediaItems.filter(function(item) {
            const folder = normalizePickerFolder(item.folder);
            if (!q) return folder === editorPickerFolder;
            const hay = (String(item.file_name || '') + ' ' + String(item.alt || '') + ' ' + folder).toLowerCase();
            return hay.indexOf(q) !== -1;
        });

        grid.innerHTML = '';
        if (visibleFolders.length === 0 && filtered.length === 0) {
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'col-span-full py-10 text-center text-xs text-[var(--admin-text-muted)]';
            emptyDiv.textContent = (!q && editorPickerFolder) ? t('editor.media_picker_empty_folder') : t('editor.media_picker_empty');
            grid.appendChild(emptyDiv);
            updatePickerSelectionBar();
            return;
        }

        visibleFolders.forEach(function(folderPath) {
            const name = getPickerFolderName(folderPath);
            const cnt = countEditorFolderImages(folderPath);
            const folderEl = document.createElement('button');
            folderEl.type = 'button';
            folderEl.setAttribute('data-folder-path', folderPath);

            if (isList) {
                folderEl.className = 'w-full px-3 py-2 rounded-xl border border-[var(--admin-border)] bg-[var(--admin-chrome)]/40 hover:border-[var(--admin-accent)] hover:bg-[var(--admin-surface-hover)] flex items-center justify-between gap-3 text-left transition cursor-pointer';
                const leftWrap = document.createElement('div');
                leftWrap.className = 'flex items-center space-x-2.5 min-w-0';
                const ico = document.createElement('span');
                ico.className = 'material-symbols-outlined text-[20px] text-amber-500 shrink-0';
                ico.textContent = 'folder';
                const meta = document.createElement('div');
                meta.className = 'min-w-0';
                const nameEl = document.createElement('div');
                nameEl.className = 'text-xs font-semibold text-[var(--admin-text)] truncate';
                nameEl.textContent = name;
                const pathEl = document.createElement('div');
                pathEl.className = 'text-[10px] font-mono text-[var(--admin-text-muted)] truncate';
                pathEl.textContent = '/' + folderPath;
                meta.appendChild(nameEl);
                meta.appendChild(pathEl);
                leftWrap.appendChild(ico);
                leftWrap.appendChild(meta);
                const rightCnt = document.createElement('span');
                rightCnt.className = 'text-[11px] font-mono text-[var(--admin-text-muted)] shrink-0';
                rightCnt.textContent = String(cnt);
                folderEl.appendChild(leftWrap);
                folderEl.appendChild(rightCnt);
            } else {
                folderEl.className = 'group aspect-[4/3] w-full rounded-xl border border-[var(--admin-border)] bg-amber-50/35 dark:bg-amber-950/20 hover:border-[var(--admin-accent)] flex flex-col items-center justify-center p-2.5 transition cursor-pointer text-center';
                const ico = document.createElement('span');
                ico.className = 'material-symbols-outlined text-[36px] text-amber-500 group-hover:scale-105 transition';
                ico.textContent = 'folder';
                const nameEl = document.createElement('div');
                nameEl.className = 'mt-1 text-xs font-semibold text-[var(--admin-text)] truncate max-w-full';
                nameEl.textContent = name;
                const pathEl = document.createElement('div');
                pathEl.className = 'text-[10px] font-mono text-[var(--admin-text-muted)] truncate max-w-full';
                pathEl.textContent = '/' + folderPath;
                folderEl.appendChild(ico);
                folderEl.appendChild(nameEl);
                folderEl.appendChild(pathEl);
            }

            folderEl.onclick = function() { window.navigateEditorMediaFolder(folderPath); };
            grid.appendChild(folderEl);
        });

        filtered.forEach(function(asset) {
            const orderIdx = selectedMediaIdsOrder.indexOf(asset.id);
            const isSelected = orderIdx !== -1;
            const assetFolder = normalizePickerFolder(asset.folder);

            const card = document.createElement('button');
            card.type = 'button';
            card.setAttribute('data-media-id', asset.id);

            if (isList) {
                card.className = 'w-full px-3 py-2 rounded-xl border text-left transition cursor-pointer flex items-center justify-between gap-3 '
                    + (isSelected
                        ? 'border-[var(--admin-accent)] bg-[var(--admin-accent-soft)]/50 ring-1 ring-[var(--admin-accent-border)]'
                        : 'border-[var(--admin-border)] bg-[var(--admin-surface)] hover:border-[var(--admin-accent)]');

                const left = document.createElement('div');
                left.className = 'flex items-center space-x-2.5 min-w-0 flex-1';

                const thumbBox = document.createElement('div');
                thumbBox.className = 'w-10 h-10 rounded-lg overflow-hidden bg-[var(--admin-chrome)] border border-[var(--admin-border)] shrink-0';
                const img = document.createElement('img');
                img.src = asset.public_url;
                img.alt = asset.alt || asset.file_name || '';
                img.loading = 'lazy';
                img.className = 'w-full h-full object-cover';
                thumbBox.appendChild(img);
                left.appendChild(thumbBox);

                const info = document.createElement('div');
                info.className = 'min-w-0 flex-1';
                const titleEl = document.createElement('div');
                titleEl.className = 'text-xs font-semibold text-[var(--admin-text)] truncate';
                titleEl.textContent = asset.file_name || asset.public_url;
                const subEl = document.createElement('div');
                subEl.className = 'text-[10px] font-mono text-[var(--admin-text-muted)] truncate mt-0.5';
                subEl.textContent = (assetFolder ? ('/' + assetFolder) : '/') + (asset.alt ? (' · ' + asset.alt) : '');
                info.appendChild(titleEl);
                info.appendChild(subEl);
                left.appendChild(info);

                const badge = document.createElement('span');
                badge.className = 'w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 '
                    + (isSelected
                        ? 'bg-[var(--admin-accent)] text-[var(--admin-accent-on)]'
                        : 'border border-[var(--admin-border)] text-[var(--admin-text-muted)]');
                badge.textContent = isSelected ? String(orderIdx + 1) : '';

                card.appendChild(left);
                card.appendChild(badge);
            } else {
                card.className = 'group relative aspect-[4/3] w-full rounded-xl overflow-hidden bg-[var(--admin-chrome)] border-2 transition cursor-pointer text-left '
                    + (isSelected
                        ? 'border-[var(--admin-accent)] ring-2 ring-[var(--admin-accent-soft)]'
                        : 'border-[var(--admin-border)] hover:border-[var(--admin-accent)]');

                const img = document.createElement('img');
                img.src = asset.public_url;
                img.alt = asset.alt || asset.file_name || '';
                img.loading = 'lazy';
                img.className = 'w-full h-full object-cover transition-transform duration-150 group-hover:scale-105';
                card.appendChild(img);

                const badge = document.createElement('span');
                badge.className = 'absolute top-2 right-2 w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold shadow-sm transition '
                    + (isSelected
                        ? 'bg-[var(--admin-accent)] text-[var(--admin-accent-on)]'
                        : 'bg-black/45 text-white/80 opacity-80 group-hover:opacity-100');
                if (isSelected) {
                    badge.textContent = String(orderIdx + 1);
                } else {
                    const icon = document.createElement('span');
                    icon.className = 'material-symbols-outlined text-[14px]';
                    icon.textContent = 'check';
                    badge.appendChild(icon);
                }
                card.appendChild(badge);

                if (asset.file_name) {
                    const cap = document.createElement('div');
                    cap.className = 'pointer-events-none absolute inset-x-0 bottom-0 px-2 py-1 bg-gradient-to-t from-black/70 via-black/35 to-transparent text-[10px] text-white truncate opacity-0 group-hover:opacity-100 transition-opacity';
                    cap.textContent = (q && assetFolder) ? ('[' + assetFolder + '] ' + asset.file_name) : asset.file_name;
                    card.appendChild(cap);
                }
            }

            card.onclick = function() {
                const existingIdx = selectedMediaIdsOrder.indexOf(asset.id);
                if (existingIdx !== -1) selectedMediaIdsOrder.splice(existingIdx, 1);
                else selectedMediaIdsOrder.push(asset.id);
                renderEditorImageMediaGrid();
            };
            grid.appendChild(card);
        });

        updatePickerSelectionBar();
    }

    window.loadEditorImageMediaGrid = async function(forceRefresh) {
        if (currentModalMode === 'link') {
            renderInternalRoutePickerGrid();
            return;
        }
        const grid = document.getElementById('editor-image-media-grid');
        if (!grid) return;
        if (!forceRefresh && mediaListFetchAttempted && editorImageMediaItems.length > 0) {
            renderEditorImageMediaGrid();
            return;
        }
        grid.innerHTML = '';
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'col-span-full py-10 text-center text-xs text-[var(--admin-text-muted)]';
        loadingDiv.textContent = t('editor.media_picker_loading');
        grid.appendChild(loadingDiv);

        try {
            mediaListFetchAttempted = true;
            const res = await fetch('/admin/media/api/list', { headers: { 'Accept': 'application/json' } });
            const data = await res.json().catch(function() { return {}; });
            if (!res.ok || !data.success) {
                throw new Error(data.error || 'Failed to load media');
            }
            editorImageMediaItems = (data.assets || []).filter(function(a) {
                return a && a.mime_type && a.mime_type.indexOf('image/') === 0 && a.public_url;
            });
            editorImageMediaFolders = expandPickerFolders(data.folders || [], editorImageMediaItems);
            if (editorPickerFolder && !editorImageMediaFolders.includes(editorPickerFolder)) {
                editorPickerFolder = '';
            }
            renderEditorImageMediaGrid();
        } catch (err) {
            grid.innerHTML = '';
            const errDiv = document.createElement('div');
            errDiv.className = 'col-span-full py-10 text-center text-xs text-red-500';
            errDiv.textContent = t('editor.media_picker_error');
            grid.appendChild(errDiv);
        }
    };

    window.filterEditorImageMedia = function() {
        renderEditorImageMediaGrid();
    };

    window.clearEditorImageSelection = function() {
        if (currentModalMode === 'link') selectedInternalPathsOrder = [];
        else selectedMediaIdsOrder = [];
        renderEditorImageMediaGrid();
    };

    function parseBatchLinkLines(rawText) {
        const lines = String(rawText || '').split(/\r?\n/);
        const items = [];
        const isUrlToken = function(s) {
            return /^(?:https?:\/\/|\/)\S+$/i.test(String(s || '').trim());
        };
        const mediaAltByUrl = {};
        editorImageMediaItems.forEach(function(m) {
            if (m && m.public_url && m.alt) mediaAltByUrl[String(m.public_url).trim()] = String(m.alt).trim();
        });

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            const mdMatch = line.match(/^!?\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)$/);
            if (mdMatch) {
                items.push({ url: mdMatch[2].trim(), label: mdMatch[1].trim() });
                continue;
            }

            if (line.indexOf('\t') !== -1 || line.indexOf(' | ') !== -1) {
                const cols = line.split(line.indexOf('\t') !== -1 ? '\t' : /\s+\|\s+/).map(function(c) { return c.trim(); });
                if (cols.length >= 2) {
                    if (isUrlToken(cols[0])) {
                        items.push({ url: cols[0], label: cols.slice(1).join(' ').trim() });
                        continue;
                    }
                    if (isUrlToken(cols[1])) {
                        items.push({ url: cols[1], label: cols[0] });
                        continue;
                    }
                }
            }

            const multiUrls = line.match(/https?:\/\/[^\s]+/gi);
            if (multiUrls && multiUrls.length > 1 && line.replace(/https?:\/\/[^\s]+/gi, '').trim() === '') {
                multiUrls.forEach(function(u) {
                    const cleanU = u.trim();
                    items.push({ url: cleanU, label: currentModalMode === 'image' ? (mediaAltByUrl[cleanU] || '') : '' });
                });
                continue;
            }

            items.push({
                url: line,
                label: currentModalMode === 'image' ? (mediaAltByUrl[line] || '') : ''
            });
        }
        return items;
    }

    function updateBatchExcelControls() {
        const validCount = batchExcelRows.filter(function(r) { return r && String(r.url || '').trim(); }).length;
        const badge = document.getElementById('editor-batch-rows-badge');
        const insertBtn = document.getElementById('editor-batch-insert-btn');
        const insertLabel = document.getElementById('editor-batch-insert-label');

        if (badge) {
            badge.textContent = String(validCount);
            badge.classList.toggle('hidden', validCount === 0);
        }
        if (insertBtn) insertBtn.disabled = validCount === 0;
        if (insertLabel) {
            insertLabel.textContent = validCount > 0
                ? (t('editor.btn_insert_batch_all') + ' (' + validCount + ')')
                : t('editor.btn_insert_batch_all');
        }
    }

    function focusExcelCell(rowIdx, col) {
        const tbody = document.getElementById('editor-batch-tbody');
        if (!tbody) return;
        const target = tbody.querySelector('input[data-excel-row="' + rowIdx + '"][data-excel-col="' + col + '"]');
        if (target && typeof target.focus === 'function') {
            target.focus();
            if (typeof target.select === 'function' && !target.value) target.select();
        }
    }

    function renderBatchExcelTable(focusRowIdx, focusCol) {
        const tbody = document.getElementById('editor-batch-tbody');
        const thumbTh = document.getElementById('editor-batch-thumb-th');
        const labelTh = document.getElementById('editor-batch-label-th');
        if (!tbody) return;

        const isImage = currentModalMode === 'image';
        if (thumbTh) thumbTh.classList.toggle('hidden', !isImage);
        if (labelTh) labelTh.textContent = t(isImage ? 'editor.excel_col_alt' : 'editor.excel_col_link_text');

        if (!batchExcelRows.length) {
            batchExcelRows = [{ url: '', label: '' }];
        }

        tbody.innerHTML = '';
        batchExcelRows.forEach(function(row, rowIdx) {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-[var(--admin-chrome)]/40 transition-colors';

            const numTd = document.createElement('td');
            numTd.className = 'py-1 px-2 text-center font-mono text-[11px] text-[var(--admin-text-muted)] border-r border-[var(--admin-border)] select-none';
            numTd.textContent = String(rowIdx + 1);
            tr.appendChild(numTd);

            if (isImage) {
                const thumbTd = document.createElement('td');
                thumbTd.className = 'py-1 px-1.5 text-center border-r border-[var(--admin-border)]';
                const box = document.createElement('div');
                box.className = 'w-8 h-8 mx-auto rounded bg-[var(--admin-chrome)] border border-[var(--admin-border)] overflow-hidden flex items-center justify-center';
                const cleanU = String(row.url || '').trim();
                if (cleanU) {
                    const thumbImg = document.createElement('img');
                    thumbImg.src = cleanU;
                    thumbImg.alt = row.label || '';
                    thumbImg.className = 'w-full h-full object-cover';
                    box.appendChild(thumbImg);
                } else {
                    const ph = document.createElement('span');
                    ph.className = 'material-symbols-outlined text-[14px] text-[var(--admin-text-muted)]';
                    ph.textContent = 'image';
                    box.appendChild(ph);
                }
                thumbTd.appendChild(box);
                tr.appendChild(thumbTd);
            }

            const makeCellInput = function(colName, val, phText, extraCls) {
                const td = document.createElement('td');
                td.className = 'p-0 border-r border-[var(--admin-border)]';
                const inp = document.createElement('input');
                inp.type = 'text';
                inp.value = val || '';
                inp.placeholder = phText;
                inp.setAttribute('data-excel-row', String(rowIdx));
                inp.setAttribute('data-excel-col', colName);
                inp.className = 'w-full h-9 px-2.5 bg-transparent focus:bg-[var(--admin-accent-soft)]/30 border-0 outline-none text-xs text-[var(--admin-text)] ' + (extraCls || '');

                inp.oninput = function() {
                    batchExcelRows[rowIdx][colName] = inp.value;
                    updateBatchExcelControls();
                };
                if (colName === 'url' && isImage) {
                    inp.onblur = function() {
                        const prevSibling = td.previousElementSibling;
                        const box = prevSibling && prevSibling.querySelector ? prevSibling.querySelector('div') : null;
                        if (box) {
                            const nextUrl = String(inp.value || '').trim();
                            box.innerHTML = '';
                            if (nextUrl) {
                                const imgEl = document.createElement('img');
                                imgEl.src = nextUrl;
                                imgEl.className = 'w-full h-full object-cover';
                                box.appendChild(imgEl);
                            }
                        }
                    };
                }
                inp.addEventListener('paste', function(e) {
                    if (colName !== 'url') return;
                    const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
                    if (!/\r?\n|\t/.test(text)) return;
                    const parsed = parseBatchLinkLines(text);
                    if (parsed.length <= 1 && text.indexOf('\t') === -1) return;
                    e.preventDefault();
                    const head = batchExcelRows.slice(0, rowIdx);
                    const tail = batchExcelRows.slice(rowIdx + 1);
                    batchExcelRows = head.concat(parsed).concat(tail);
                    renderBatchExcelTable(rowIdx, 'label');
                });
                inp.addEventListener('keydown', function(e) {
                    if (e.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        window.insertBatchTableLinksFromModal();
                        return;
                    }
                    if (e.key === 'ArrowUp') {
                        if (rowIdx > 0) {
                            e.preventDefault();
                            focusExcelCell(rowIdx - 1, colName);
                        }
                        return;
                    }
                    if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        if (rowIdx + 1 < batchExcelRows.length) {
                            focusExcelCell(rowIdx + 1, colName);
                        } else if (String(batchExcelRows[rowIdx].url || '').trim() || String(batchExcelRows[rowIdx].label || '').trim()) {
                            batchExcelRows.push({ url: '', label: '' });
                            renderBatchExcelTable(rowIdx + 1, colName);
                        }
                        return;
                    }
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        if (colName === 'url') {
                            focusExcelCell(rowIdx, 'label');
                        } else if (rowIdx + 1 < batchExcelRows.length) {
                            focusExcelCell(rowIdx + 1, 'label');
                        } else {
                            const confirmBtn = document.getElementById('editor-batch-insert-btn');
                            if (confirmBtn && !confirmBtn.disabled) confirmBtn.focus();
                        }
                    }
                });
                td.appendChild(inp);
                return td;
            };

            tr.appendChild(makeCellInput('url', row.url, 'https://...', 'font-mono'));
            tr.appendChild(makeCellInput('label', row.label, t(isImage ? 'editor.excel_cell_alt_ph' : 'editor.excel_cell_text_ph')));

            const delTd = document.createElement('td');
            delTd.className = 'p-0 text-center';
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'w-7 h-7 rounded hover:bg-red-500/10 text-[var(--admin-text-muted)] hover:text-red-500 inline-flex items-center justify-center cursor-pointer transition';
            const delIcon = document.createElement('span');
            delIcon.className = 'material-symbols-outlined text-[15px]';
            delIcon.textContent = 'close';
            delBtn.appendChild(delIcon);
            delBtn.onclick = function() {
                batchExcelRows.splice(rowIdx, 1);
                if (!batchExcelRows.length) batchExcelRows.push({ url: '', label: '' });
                renderBatchExcelTable();
            };
            delTd.appendChild(delBtn);
            tr.appendChild(delTd);

            tbody.appendChild(tr);
        });

        updateBatchExcelControls();
        if (typeof focusRowIdx === 'number' && focusCol) {
            focusExcelCell(focusRowIdx, focusCol);
        }
    }

    function applyModalModeUi() {
        const isLink = currentModalMode === 'link';
        const imgModeBtn = document.getElementById('editor-insert-mode-image');
        const linkModeBtn = document.getElementById('editor-insert-mode-link');
        const syntaxBadge = document.getElementById('editor-insert-syntax-badge');
        const singleTitle = document.getElementById('editor-image-single-title');
        const urlInput = document.getElementById('editor-image-ext-url');
        const altInput = document.getElementById('editor-image-ext-alt');
        const pickerTabIcon = document.getElementById('editor-insert-tab-picker-icon');
        const pickerTabLabel = document.getElementById('editor-insert-tab-picker-label');
        const searchInput = document.getElementById('editor-image-media-search');
        const refreshBtn = document.getElementById('editor-image-refresh-btn');
        const pickerActions = document.getElementById('editor-media-picker-actions');
        const folderBar = document.getElementById('editor-media-folder-bar');

        const activeModeCls = 'px-2.5 py-1 rounded-md text-xs font-semibold inline-flex items-center space-x-1.5 transition cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]';
        const idleModeCls = 'px-2.5 py-1 rounded-md text-xs font-semibold inline-flex items-center space-x-1.5 transition cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]';
        if (imgModeBtn) imgModeBtn.className = isLink ? idleModeCls : activeModeCls;
        if (linkModeBtn) linkModeBtn.className = isLink ? activeModeCls : idleModeCls;
        if (syntaxBadge) syntaxBadge.textContent = isLink ? '[text](url)' : '![alt](url)';
        if (singleTitle) singleTitle.textContent = t(isLink ? 'editor.link_external_title' : 'editor.image_external_title');
        if (urlInput) urlInput.placeholder = t(isLink ? 'editor.link_ext_url_ph' : 'editor.image_ext_url_ph');
        if (altInput) altInput.placeholder = t(isLink ? 'editor.link_ext_text_ph' : 'editor.image_ext_alt_ph');
        if (pickerTabIcon) pickerTabIcon.textContent = isLink ? 'article' : 'photo_library';
        if (pickerTabLabel) pickerTabLabel.textContent = t(isLink ? 'editor.link_internal_section' : 'editor.image_media_section');
        if (searchInput) {
            searchInput.placeholder = t(isLink ? 'editor.link_internal_search_ph' : 'editor.image_media_search_ph');
            searchInput.value = '';
        }
        if (refreshBtn) refreshBtn.classList.toggle('hidden', isLink);
        if (pickerActions) pickerActions.classList.toggle('hidden', isLink);
        if (folderBar) folderBar.classList.toggle('hidden', isLink);
    }

    window.switchEditorInsertPanel = function(panel) {
        currentModalPanel = panel === 'batch' ? 'batch' : 'picker';
        const pickerTab = document.getElementById('editor-insert-tab-picker');
        const batchTab = document.getElementById('editor-insert-tab-batch');
        const pickerPanel = document.getElementById('editor-insert-panel-picker');
        const batchPanel = document.getElementById('editor-insert-panel-batch');

        const activeTabCls = 'px-3.5 py-2.5 border-b-2 border-[var(--admin-accent)] text-[var(--admin-text)] cursor-pointer transition inline-flex items-center space-x-1.5';
        const idleTabCls = 'px-3.5 py-2.5 border-b-2 border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer transition inline-flex items-center space-x-1.5';

        if (pickerTab) pickerTab.className = currentModalPanel === 'picker' ? activeTabCls : idleTabCls;
        if (batchTab) batchTab.className = currentModalPanel === 'batch' ? activeTabCls : idleTabCls;
        if (pickerPanel) pickerPanel.classList.toggle('hidden', currentModalPanel !== 'picker');
        if (batchPanel) batchPanel.classList.toggle('hidden', currentModalPanel !== 'batch');

        if (currentModalPanel === 'picker') {
            window.loadEditorImageMediaGrid(false);
        } else {
            renderBatchExcelTable();
        }
    };

    window.switchEditorInsertMode = function(mode) {
        currentModalMode = mode === 'link' ? 'link' : 'image';
        applyModalModeUi();
        if (currentModalPanel === 'picker') {
            window.loadEditorImageMediaGrid(false);
        } else {
            renderBatchExcelTable();
        }
    };

    window.addBatchTableRow = function(shouldFocus) {
        const nextIdx = batchExcelRows.length;
        batchExcelRows.push({ url: '', label: '' });
        renderBatchExcelTable(shouldFocus ? nextIdx : undefined, shouldFocus ? 'url' : undefined);
    };

    window.clearBatchTableRows = function() {
        batchExcelRows = [{ url: '', label: '' }];
        const pasteBox = document.getElementById('editor-batch-paste-input');
        if (pasteBox) pasteBox.value = '';
        renderBatchExcelTable();
    };

    window.importBatchLinksToTable = function() {
        const pasteBox = document.getElementById('editor-batch-paste-input');
        const raw = pasteBox ? pasteBox.value : '';
        const parsed = parseBatchLinkLines(raw);
        if (!parsed.length) {
            if (window.showToast) window.showToast(t('editor.batch_paste_empty'), 'warning');
            if (pasteBox) pasteBox.focus();
            return;
        }
        const existingNonEmpty = batchExcelRows.filter(function(r) {
            return r && (String(r.url || '').trim() || String(r.label || '').trim());
        });
        const startFocusRow = existingNonEmpty.length;
        batchExcelRows = existingNonEmpty.concat(parsed);
        if (pasteBox) pasteBox.value = '';
        let targetRow = startFocusRow;
        for (let i = startFocusRow; i < batchExcelRows.length; i++) {
            if (!String(batchExcelRows[i].label || '').trim()) {
                targetRow = i;
                break;
            }
        }
        renderBatchExcelTable(targetRow, 'label');
    };

    window.importSelectedPickerToBatch = function() {
        const rows = [];
        if (currentModalMode === 'link') {
            const routeMap = {};
            getSiteInternalRouteItems().forEach(function(r) {
                if (r && r.path) routeMap[String(r.path).trim()] = r;
            });
            selectedInternalPathsOrder.forEach(function(p) {
                const r = routeMap[p];
                if (r) rows.push({ url: r.path, label: String(r.title || '').trim() });
            });
        } else {
            const assetMap = {};
            editorImageMediaItems.forEach(function(a) {
                if (a && a.id) assetMap[a.id] = a;
            });
            selectedMediaIdsOrder.forEach(function(id) {
                const a = assetMap[id];
                if (a && a.public_url) rows.push({ url: a.public_url, label: String(a.alt || '').trim() });
            });
        }
        if (!rows.length) return;
        const existingNonEmpty = batchExcelRows.filter(function(r) {
            return r && (String(r.url || '').trim() || String(r.label || '').trim());
        });
        const firstNewRow = existingNonEmpty.length;
        batchExcelRows = existingNonEmpty.concat(rows);
        window.clearEditorImageSelection();
        window.switchEditorInsertPanel('batch');
        let firstEmptyLabelRow = firstNewRow;
        for (let i = firstNewRow; i < batchExcelRows.length; i++) {
            if (!String(batchExcelRows[i].label || '').trim()) {
                firstEmptyLabelRow = i;
                break;
            }
        }
        renderBatchExcelTable(firstEmptyLabelRow, 'label');
    };

    window.openEditorInsertModal = function(mode) {
        const editor = document.getElementById('editor-core');
        const modal = document.getElementById('editor-image-modal');
        if (!modal) return;

        if (editor) {
            const start = typeof editor.selectionStart === 'number' ? editor.selectionStart : (editor.value || '').length;
            const end = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : start;
            savedInsertRange = { start: start, end: end };
        } else {
            savedInsertRange = null;
        }

        currentModalMode = mode === 'link' ? 'link' : 'image';
        const urlInput = document.getElementById('editor-image-ext-url');
        const altInput = document.getElementById('editor-image-ext-alt');
        const pasteInput = document.getElementById('editor-batch-paste-input');
        const selectedText = (editor && savedInsertRange && savedInsertRange.end > savedInsertRange.start)
            ? (editor.value || '').slice(savedInsertRange.start, savedInsertRange.end).trim()
            : '';

        if (urlInput) {
            urlInput.value = /^(https?:\/\/|\/)\S+$/i.test(selectedText) ? selectedText : '';
        }
        if (altInput) {
            altInput.value = (selectedText && !/^(https?:\/\/|\/)\S+$/i.test(selectedText) && selectedText.indexOf('\n') === -1)
                ? selectedText
                : '';
        }
        if (pasteInput) pasteInput.value = '';
        selectedMediaIdsOrder = [];
        selectedInternalPathsOrder = [];
        batchExcelRows = [{ url: '', label: '' }];
        applyModalModeUi();
        updatePickerSelectionBar();
        updateBatchExcelControls();

        modal.classList.remove('hidden');
        // Default image toolbar opens Media Library picker; hyperlink toolbar opens Batch Links & Table.
        window.switchEditorInsertPanel(currentModalMode === 'link' ? 'batch' : 'picker');
        if (currentModalMode === 'link' && pasteInput && !selectedText) {
            pasteInput.focus();
        } else if (urlInput) {
            urlInput.focus();
        }
    };

    window.openEditorImageModal = function() {
        window.openEditorInsertModal('image');
    };

    window.openEditorLinkModal = function() {
        window.openEditorInsertModal('link');
    };

    window.closeEditorImageModal = function() {
        const modal = document.getElementById('editor-image-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.insertExternalImageFromModal = function() {
        const urlInput = document.getElementById('editor-image-ext-url');
        const altInput = document.getElementById('editor-image-ext-alt');
        const url = urlInput ? String(urlInput.value || '').trim() : '';
        if (!url) {
            if (window.showToast) window.showToast(t('editor.image_url_required'), 'warning');
            if (urlInput) urlInput.focus();
            return;
        }
        const label = altInput ? String(altInput.value || '') : '';
        const md = buildMarkdownTokenForMode(currentModalMode, url, label);
        const modeUsed = currentModalMode;
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(md);
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: 1 }), 'success');
        }
    };

    window.insertSelectedMediaFromModal = function() {
        const lines = [];
        if (currentModalMode === 'link') {
            if (!selectedInternalPathsOrder.length) return;
            const routeMap = {};
            getSiteInternalRouteItems().forEach(function(r) {
                if (r && r.path) routeMap[String(r.path).trim()] = r;
            });
            selectedInternalPathsOrder.forEach(function(p) {
                const r = routeMap[p];
                if (r) lines.push(buildMarkdownTokenForMode('link', r.path, r.title || ''));
            });
        } else {
            if (!selectedMediaIdsOrder.length) return;
            const assetMap = {};
            editorImageMediaItems.forEach(function(item) {
                if (item && item.id) assetMap[item.id] = item;
            });
            selectedMediaIdsOrder.forEach(function(id) {
                const asset = assetMap[id];
                if (asset && asset.public_url) {
                    lines.push(buildMarkdownTokenForMode('image', asset.public_url, asset.alt || ''));
                }
            });
        }
        if (!lines.length) return;
        const modeUsed = currentModalMode;
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(lines.join('\n'));
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: lines.length }), 'success');
        }
    };

    window.insertBatchTableLinksFromModal = function() {
        const lines = [];
        for (let i = 0; i < batchExcelRows.length; i++) {
            const row = batchExcelRows[i];
            const cleanUrl = row ? String(row.url || '').trim() : '';
            if (!cleanUrl) continue;
            lines.push(buildMarkdownTokenForMode(currentModalMode, cleanUrl, row.label || ''));
        }
        if (!lines.length) return;
        const modeUsed = currentModalMode;
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(lines.join('\n'));
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: lines.length }), 'success');
        }
    };

    window.inspectVersionById = function(versionId, vNum) {
        if (window.setEditorViewMode) window.setEditorViewMode('split');
        const content = window.__EDGE_RUNTIME__?.vcsVersionsMap ? window.__EDGE_RUNTIME__?.vcsVersionsMap[versionId] : '';
        const preview = document.getElementById('preview-core');
        const diffBanner = document.getElementById('vcs-diff-banner');
        const diffLabel = document.getElementById('vcs-diff-label');

        if (!preview || !window.marked) return;
        preview.innerHTML = renderCustomMarkdownPreview(content || '');
        if (diffBanner && diffLabel) {
            diffLabel.innerText = t('editor.viewing_snapshot', { version: vNum });
            diffBanner.classList.remove('hidden');
        }
    };

    window.returnToLiveEdit = function() {
        const diffBanner = document.getElementById('vcs-diff-banner');
        if (diffBanner) diffBanner.classList.add('hidden');
        window.updatePreview();
    };

    window.rollbackToVersionById = function(versionId, vNum) {
        const content = window.__EDGE_RUNTIME__?.vcsVersionsMap ? window.__EDGE_RUNTIME__?.vcsVersionsMap[versionId] : '';
        window.showConfirmDialog({
            title: t('editor.btn_rollback_snapshot'),
            message: t('editor.confirm_rollback', { version: vNum }),
            icon: 'history',
            onConfirm: function() {
                const editor = document.getElementById('editor-core');
                if (editor) {
                    editor.value = content || '';
                    const commitInput = document.querySelector('input[name="commit_message"]');
                    if (commitInput) commitInput.value = t('editor.rollback_commit_prefix', { version: vNum });
                    window.updatePreview();
                    window.returnToLiveEdit();
                    scheduleLocalDraftSave();
                    window.showToast('✔️ ' + t('editor.rollback_success', { version: vNum }), 'success');
                }
            }
        });
    };

    window.deletePastVersion = function(vId, vNum) {
        window.showConfirmDialog({
            title: t('common.delete'),
            message: 'v' + vNum,
            icon: 'delete',
            onConfirm: async function() {
                const nodeId = document.getElementById('form-node-id')?.value || '';
                const res = await fetch('/admin/articles/api/version/' + vId + '?node_id=' + nodeId, {method: 'DELETE'});
                if (res.ok) {
                    document.getElementById('version-card-' + vId)?.remove();
                    window.showToast('✔️ ' + t('common.success'), 'success');
                }
            }
        });
    };

    window.confirmSoftDeleteArticle = function() {
        const nodeType = document.getElementById('form-type-input')?.value || 'article';
        const isMicro = nodeType === 'micro';
        window.showConfirmDialog({
            title: isMicro ? t('common.btn_move_to_trash') : t('editor.btn_trash_article'),
            message: isMicro ? t('micro.confirm_delete') : t('articles.confirm_delete'),
            icon: 'delete',
            onConfirm: async function() {
                const nodeId = document.getElementById('form-node-id')?.value || '';
                const delBase = isMicro ? '/admin/micros/api/delete/' : '/admin/articles/api/delete/';
                await fetch(delBase + encodeURIComponent(nodeId), { method: 'DELETE' });
                window.location.href = isMicro ? '/admin/micros' : '/admin/articles';
            }
        });
    };

    function switchSchemaTemplate(schemaType) {
        const groups = document.querySelectorAll('.schema-fields-group');
        groups.forEach(function(el) { el.classList.add('hidden'); });

        const targetId = 'schema-fields-' + (schemaType || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        const target = document.getElementById(targetId);
        if (target) {
            target.classList.remove('hidden');
        }
    }

    window.deleteSchemaModel = function(schemaId, schemaTitle) {
        if (!schemaId) return;
        window.showConfirmDialog({
            title: t('editor.btn_delete_schema'),
            message: (schemaTitle || schemaId),
            icon: 'delete',
            onConfirm: async function() {
                try {
                    const res = await fetch('/admin/schemas/api/delete/' + encodeURIComponent(schemaId), {
                        method: 'DELETE'
                    });
                    const data = await res.json();
                    if (res.ok && data.success) {
                        if (window.showToast) window.showToast(t('editor.schema_deleted'), 'success');
                        window.selectSchemaOption('default', t('editor.schema_standard'));

                        const optItem = document.getElementById('schema-item-' + schemaId)
                            || document.querySelector('#dropdown-menu-schema [data-value="' + schemaId + '"]');
                        if (optItem) optItem.remove();

                        const fieldsGroup = document.querySelector('[data-schema-id="' + schemaId + '"]');
                        if (fieldsGroup) fieldsGroup.remove();
                    } else {
                        if (window.showToast) window.showToast(data.error || t('common.error'), 'error');
                    }
                } catch(e) {
                    if (window.showToast) window.showToast(t('common.network_error'), 'error');
                }
            }
        });
    };

    document.addEventListener('DOMContentLoaded', function() {
        const editor = document.getElementById('editor-core');
        const slugInput = document.getElementById('slug-input');
        const previewSlugText = document.getElementById('preview-slug-text');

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

                    const res = await fetch('/admin/api/upload', {
                        method: 'POST',
                        headers: { 'X-Admin-CSRF-Token': 'edge-admin-csrf-valid-token' },
                        body: fd
                    });
                    const data = await res.json().catch(function() { return {}; });
                    const tokenIdx = editorEl.value.indexOf(entry.placeholder);
                    if (res.ok && data.url) {
                        const mdImg = '![' + (data.file_name || 'image') + '](' + data.url + ')';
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
            editor.addEventListener('input', function() {
                schedulePreview();
            });
            editor.addEventListener('scroll', function() {
                const backdrop = document.getElementById('editor-highlight-backdrop');
                if (backdrop) {
                    backdrop.scrollTop = editor.scrollTop;
                    backdrop.scrollLeft = editor.scrollLeft;
                }
            });
            syncEditorAltHighlights();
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

        if (slugInput) {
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
            updateArticleSlugHint(slugInput.value);
            window.addEventListener('walnut:i18n-loaded', function() {
                updateArticleSlugHint(slugInput.value);
            });
        }

        const previewCore = document.getElementById('preview-core');
        if (previewCore && !previewCore.dataset.navGuardBound) {
            previewCore.dataset.navGuardBound = '1';
            // Keep preview strictly visual-only so accidental clicks on links or buttons never navigate away from the editor.
            previewCore.addEventListener('click', function(e) {
                const interactive = e.target && e.target.closest ? e.target.closest('a, button, form') : null;
                if (interactive) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }, true);
        }

        document.addEventListener('keydown', function(e) {
            const imgModal = document.getElementById('editor-image-modal');
            if (!imgModal || imgModal.classList.contains('hidden')) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                window.closeEditorImageModal();
            } else if (e.key === 'Enter' && (e.target && (e.target.id === 'editor-image-ext-url' || e.target.id === 'editor-image-ext-alt'))) {
                e.preventDefault();
                window.insertExternalImageFromModal();
            }
        });

        let savedViewMode = 'edit';
        try { savedViewMode = localStorage.getItem('edge_editor_view_mode') || 'edit'; } catch (e) {}
        window.setEditorViewMode(savedViewMode);
        window.renderTagChips();
        initEditorSidebar();
        initLocalDraftCache();
    });

    if (document.readyState !== 'loading') {
        initLocalDraftCache();
    }
    document.addEventListener('htmx:afterSettle', initLocalDraftCache);

    function splitContentSmartChunks(text, targetBytes) {
        const encoder = new TextEncoder();
        if (encoder.encode(text).length <= 50 * 1024 && targetBytes >= 40 * 1024) {
            return [text];
        }
        const chunks = [];
        let start = 0;
        const approxCharsPerByte = text.length / Math.max(1, encoder.encode(text).length);
        while (start < text.length) {
            const estSpan = Math.max(1024, Math.floor(targetBytes * approxCharsPerByte));
            const maxChunkBytes = targetBytes + 8 * 1024;
            if (start + estSpan >= text.length && encoder.encode(text.slice(start)).length <= maxChunkBytes) {
                chunks.push(text.slice(start));
                break;
            }
            let cut = Math.min(text.length, start + estSpan);
            const doubleNl = text.lastIndexOf('\n\n', cut);
            if (doubleNl > start + Math.floor(estSpan * 0.4)) {
                cut = doubleNl + 2;
            } else {
                const singleNl = text.lastIndexOf('\n', cut);
                if (singleNl > start + Math.floor(estSpan * 0.4)) {
                    cut = singleNl + 1;
                }
            }
            // Enforce <= 48KB UTF-8 byte cap (when targetBytes is 40KB) so newline-free payloads stay within request limits.
            while (cut > start + 1 && encoder.encode(text.slice(start, cut)).length > maxChunkBytes) {
                cut = start + Math.max(1, Math.floor((cut - start) * 0.8));
            }
            chunks.push(text.slice(start, cut));
            start = cut;
        }
        return chunks;
    }

    window.walnutSaveLongArticleChunks = async function(payload) {
        const isCpuLimit = window.__EDGE_RUNTIME__ && window.__EDGE_RUNTIME__.isCpuLimitResponse;
        const fullText = String(payload.contentRaw || '');
        let targetBytes = 40 * 1024;
        let chunks = splitContentSmartChunks(fullText, targetBytes);
        let articleId = payload.id || '';
        let versionId = '';
        let idx = 0;

        while (idx < chunks.length) {
            const mode = idx === 0 ? 'init' : (idx === chunks.length - 1 ? 'commit' : 'append');
            if (window.showToast) {
                window.showToast(t('common.chunk_save_progress', { current: idx + 1, total: chunks.length }), 'info');
            }
            const res = await fetch('/admin/articles/api/save-chunk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    articleId: articleId || undefined,
                    versionId: versionId || undefined,
                    chunkMode: mode,
                    chunkText: chunks[idx],
                    title: payload.title,
                    slug: payload.slug,
                    summary: payload.summary,
                    locale: payload.locale,
                    status: payload.status,
                    maturity: payload.maturity,
                    translationGroupId: payload.translationGroupId,
                    metadata: payload.metadata
                })
            });
            const bodyText = await res.clone().text();
            if (typeof isCpuLimit === 'function' && isCpuLimit(res.status, bodyText) && targetBytes > 8 * 1024) {
                targetBytes = Math.max(8 * 1024, Math.floor(targetBytes / 2));
                const remaining = chunks.slice(idx).join('');
                const reChunks = splitContentSmartChunks(remaining, targetBytes);
                chunks = chunks.slice(0, idx).concat(reChunks);
                await new Promise(function(r) { setTimeout(r, 500); });
                continue;
            }
            const json = JSON.parse(bodyText || '{}');
            if (!res.ok || !json.success) {
                throw new Error(json.error || t('common.error'));
            }
            articleId = json.id || articleId;
            versionId = json.versionId || versionId;
            idx++;
        }
        return { id: articleId, versionId: versionId, chunks: chunks.length };
    };

    document.addEventListener('submit', async function(evt) {
        const form = evt.target;
        if (!form || form.id !== 'editor-form') return;
        const typeInput = form.querySelector('input[name="type"]');
        const contentInput = form.querySelector('textarea[name="content_raw"]') || document.getElementById('editor-core');
        if (!typeInput || typeInput.value !== 'article' || !contentInput) return;
        const raw = contentInput.value || '';
        if (new Blob([raw]).size <= 50 * 1024) return;

        evt.preventDefault();
        evt.stopPropagation();
        try {
            flushPendingTagInput();
            const fd = new FormData(form);
            const res = await window.walnutSaveLongArticleChunks({
                id: fd.get('id') || '',
                title: fd.get('title') || '',
                slug: fd.get('slug') || '',
                summary: fd.get('summary') || '',
                locale: fd.get('locale') || 'zh-CN',
                status: fd.get('status') || 'published',
                contentRaw: raw
            });
            if (window.showToast) window.showToast(t('common.success'), 'success');
            markEditorLocalDraftClean();
            if (!fd.get('id') && res.id) {
                window.location.href = '/admin/articles/edit/' + res.id;
            }
        } catch (err) {
            if (window.showToast) window.showToast(err.message || t('common.error'), 'error');
        }
    }, true);
})();
