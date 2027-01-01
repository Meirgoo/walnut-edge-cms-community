(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };

    const tgCtrl = (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.createTransGroupController === 'function')
        ? window.__WALNUT_UTILS__.createTransGroupController({
            wrapId: 'article-tg-combobox-wrap',
            menuId: 'dropdown-menu-article-tg',
            inputId: 'form-translation-group-id',
            comboboxId: 'trans-group-combobox',
            leaveBtnId: 'btn-leave-trans-group',
            createRowId: 'article-tg-create-row',
            createKeyId: 'article-tg-create-key',
            invalidHintId: 'article-tg-invalid-hint',
            itemPrefix: 'trans-group-item-',
            slugInputId: 'slug-input',
            outsideFlag: '__walnutArticleTgOutsideBound',
            toastOnCommit: true,
            toastOnSelect: true,
            toastOnSlugFill: true
        })
        : { KEY_RE: /^[a-z0-9_-]{1,64}$/, syncUi: function() {}, openMenu: function() {}, closeMenu: function() {}, onInput: function() {}, commitCombobox: function() {}, selectGroup: function() {}, deleteGroup: function() {}, leave: function() {}, fillFromSlug: function() {} };

    window.openTransGroupMenu = tgCtrl.openMenu;
    window.closeTransGroupMenu = tgCtrl.closeMenu;
    window.onTransGroupComboboxInput = tgCtrl.onInput;
    window.commitTransGroupCombobox = tgCtrl.commitCombobox;
    window.selectTransGroup = tgCtrl.selectGroup;
    window.deleteTransGroup = tgCtrl.deleteGroup;
    window.leaveTransGroup = tgCtrl.leave;
    window.fillTransGroupFromSlug = function() { tgCtrl.fillFromSlug(); };

    function getCategoryComboboxEls() {
        const input = document.getElementById('article-category-input') || document.getElementById('micro-category-input');
        return {
            wrap: document.getElementById('category-combobox-wrap'),
            input,
            menu: document.getElementById('dropdown-menu-category'),
            clearBtn: document.getElementById('btn-clear-category'),
            createRow: document.getElementById('category-create-row'),
            createLabel: document.getElementById('category-create-label')
        };
    }

    function syncCategoryOptionActiveState(val) {
        const { menu, clearBtn } = getCategoryComboboxEls();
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
            const check = row.querySelector('[data-category-check]');
            if (check) check.classList.toggle('hidden', !active);
        });
    }

    function filterCategoryMenu(rawQuery) {
        const { menu, createRow, createLabel } = getCategoryComboboxEls();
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

    window.openCategoryMenu = function() {
        const { input, menu } = getCategoryComboboxEls();
        if (!menu) return;
        const hasVisible = filterCategoryMenu('');
        menu.classList.toggle('hidden', !hasVisible);
        if (input) input.setAttribute('aria-expanded', hasVisible ? 'true' : 'false');
    };

    window.closeCategoryMenu = function() {
        const { input, menu } = getCategoryComboboxEls();
        if (menu) menu.classList.add('hidden');
        if (input) input.setAttribute('aria-expanded', 'false');
    };

    window.toggleCategoryMenu = function() {
        const { menu } = getCategoryComboboxEls();
        if (!menu) return;
        if (menu.classList.contains('hidden')) {
            window.openCategoryMenu();
        } else {
            window.closeCategoryMenu();
        }
    };

    window.onCategoryComboboxInput = function(rawVal) {
        const { input, menu } = getCategoryComboboxEls();
        syncCategoryOptionActiveState(rawVal);
        const hasVisible = filterCategoryMenu(rawVal);
        if (menu && input && document.activeElement === input) {
            menu.classList.toggle('hidden', !hasVisible);
            input.setAttribute('aria-expanded', hasVisible ? 'true' : 'false');
        }
    };

    window.selectArticleCategory = function(catVal) {
        const { input } = getCategoryComboboxEls();
        const cleanVal = String(catVal || '').trim();
        if (input) input.value = cleanVal;
        syncCategoryOptionActiveState(cleanVal);
        window.closeCategoryMenu();
    };

    window.commitCategoryCombobox = function() {
        const { input } = getCategoryComboboxEls();
        window.selectArticleCategory(input ? input.value : '');
    };

    if (!document.__walnutCategoryOutsideBound) {
        document.__walnutCategoryOutsideBound = true;
        document.addEventListener('click', function(e) {
            const { wrap } = getCategoryComboboxEls();
            if (wrap && !wrap.contains(e.target)) {
                window.closeCategoryMenu();
            }
        });
    }

    window.inspectVersionById = function(versionId, vNum) {
        const content = window.__EDGE_RUNTIME__?.vcsVersionsMap ? window.__EDGE_RUNTIME__?.vcsVersionsMap[versionId] : '';
        if (typeof window.openReadableRevisionModal === 'function') {
            const editor = document.getElementById('editor-core');
            const titleInput = document.querySelector('input[name="title"]');
            const summaryInput = document.querySelector('textarea[name="summary"]');
            const slugInput = document.querySelector('input[name="slug"]');
            const statusInput = document.getElementById('form-status-input');
            const visInput = document.getElementById('form-visibility-input');
            const catInput = document.querySelector('input[name="meta_category"]');
            const tagsInput = document.getElementById('form-tags-input');
            window.openReadableRevisionModal({
                entityType: document.getElementById('form-type-input')?.value || 'article',
                versionId: versionId,
                vNum: vNum,
                snapshotRaw: content || '',
                currentRaw: editor ? editor.value : '',
                currentMeta: {
                    title: titleInput ? titleInput.value : '',
                    summary: summaryInput ? summaryInput.value : '',
                    slug: slugInput ? slugInput.value : '',
                    status: statusInput ? statusInput.value : '',
                    visibility: visInput ? visInput.value : '',
                    category: catInput ? catInput.value : '',
                    tags: tagsInput && tagsInput.value ? tagsInput.value.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : []
                },
                onRollback: window.rollbackToVersionById
            });
            return;
        }
        if (window.setEditorViewMode) window.setEditorViewMode('split');
        const preview = document.getElementById('preview-core');
        const diffBanner = document.getElementById('vcs-diff-banner');
        const diffLabel = document.getElementById('vcs-diff-label');

        if (!preview || !window.marked) return;
        const api = window.__walnutEditorApi;
        preview.innerHTML = api && api.renderPreview ? api.renderPreview(content || '') : '';
        if (diffBanner && diffLabel) {
            diffLabel.innerText = t('editor.viewing_snapshot', { version: vNum });
            diffBanner.classList.remove('hidden');
        }
    };

    window.returnToLiveEdit = function() {
        const diffBanner = document.getElementById('vcs-diff-banner');
        if (diffBanner) diffBanner.classList.add('hidden');
        if (window.updatePreview) window.updatePreview();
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
                    if (window.updatePreview) window.updatePreview();
                    window.returnToLiveEdit();
                    window.__walnutEditorApi?.scheduleDraft?.();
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
                const entityId = document.getElementById('form-node-id')?.value || '';
                const r = await window.walnutFetchJson('/admin/articles/api/version/' + encodeURIComponent(vId) + '?id=' + encodeURIComponent(entityId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    document.getElementById('version-card-' + vId)?.remove();
                    window.showToast('✔️ ' + t('common.success'), 'success');
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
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
                const entityId = document.getElementById('form-node-id')?.value || '';
                const delBase = isMicro ? '/admin/micros/api/delete/' : '/admin/articles/api/delete/';
                const r = await window.walnutFetchJson(delBase + encodeURIComponent(entityId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    window.location.href = isMicro ? '/admin/micros' : '/admin/articles';
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    window.switchSchemaTemplate = function(schemaType) {
        const groups = document.querySelectorAll('.schema-fields-group');
        groups.forEach(function(el) { el.classList.add('hidden'); });

        const targetId = 'schema-fields-' + (schemaType || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        const target = document.getElementById(targetId);
        if (target) {
            target.classList.remove('hidden');
        }
    };

    window.deleteSchemaModel = function(schemaId, schemaTitle) {
        if (!schemaId) return;
        window.showConfirmDialog({
            title: t('editor.btn_delete_schema'),
            message: (schemaTitle || schemaId),
            icon: 'delete',
            onConfirm: async function() {
                const r = await window.walnutFetchJson('/admin/schemas/api/delete/' + encodeURIComponent(schemaId), {
                    method: 'DELETE'
                }, t('common.error'));
                if (r.ok) {
                    if (window.showToast) window.showToast(t('editor.schema_deleted'), 'success');
                    window.selectSchemaOption('default', t('editor.schema_standard'));

                    const optItem = document.getElementById('schema-item-' + schemaId)
                        || document.querySelector('#dropdown-menu-schema [data-value="' + schemaId + '"]');
                    if (optItem) optItem.remove();

                    const fieldsGroup = document.querySelector('[data-schema-id="' + schemaId + '"]');
                    if (fieldsGroup) fieldsGroup.remove();
                } else {
                    if (window.showToast) window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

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

        const postChunk = async function(mode, readChunkText) {
            while (true) {
                const currentChunkText = typeof readChunkText === 'function' ? readChunkText() : readChunkText;
                const res = await fetch('/admin/articles/api/save-chunk', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        articleId: articleId || undefined,
                        versionId: versionId || undefined,
                        chunkMode: mode,
                        chunkText: currentChunkText,
                        title: payload.title,
                        slug: payload.slug,
                        summary: payload.summary,
                        coverImageUrl: payload.coverImageUrl,
                        locale: payload.locale,
                        status: payload.status,
                        visibility: payload.visibility,
                        progress: payload.progress,
                        publishedAt: payload.publishedAt,
                        translationGroupId: payload.translationGroupId,
                        expectedVersionId: payload.expectedVersionId || undefined,
                        commitMessage: payload.commitMessage || undefined,
                        metadata: payload.metadata
                    })
                });
                const bodyText = await res.clone().text();
                if (mode !== 'commit' && typeof isCpuLimit === 'function' && isCpuLimit(res.status, bodyText) && targetBytes > 8 * 1024) {
                    targetBytes = Math.max(8 * 1024, Math.floor(targetBytes / 2));
                    const remaining = chunks.slice(idx).join('');
                    const reChunks = splitContentSmartChunks(remaining, targetBytes);
                    chunks = chunks.slice(0, idx).concat(reChunks);
                    await new Promise(function(r) { setTimeout(r, 500); });
                    continue;
                }
                let json = {};
                try { json = JSON.parse(bodyText || '{}'); } catch {}
                if (!res.ok || !json.success) {
                    throw new Error(json.error || t('common.error'));
                }
                articleId = json.id || articleId;
                versionId = json.versionId || versionId;
                return;
            }
        };

        while (idx < chunks.length) {
            const mode = idx === 0 ? 'init' : (idx === chunks.length - 1 ? 'commit' : 'append');
            if (window.showToast) {
                window.showToast(t('common.chunk_save_progress', { current: idx + 1, total: chunks.length }), 'info');
            }
            await postChunk(mode, function() { return chunks[idx] ?? ''; });
            if (idx === 0 && chunks.length === 1) {
                await postChunk('commit', '');
            }
            idx++;
        }
        return { id: articleId, versionId: versionId, chunks: chunks.length };
    };

    window.walnutBuildChunkedArticlePayload = function(fd, rawContent, statusValue) {
        const chunkMeta = {};
        const tagsRaw = String(fd.get('meta_tags') || '').trim();
        if (tagsRaw) {
            chunkMeta.tags = Array.from(new Set(tagsRaw.split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean)));
        }
        const keywordsRaw = String(fd.get('meta_keywords') || '').trim();
        if (keywordsRaw) {
            chunkMeta.keywords = Array.from(new Set(keywordsRaw.split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean)));
        }
        const covImg = String(fd.get('cover_image_url') || fd.get('meta_cover_image_url') || '').trim();
        const ogImg = String(fd.get('meta_og_image') || '').trim();
        if (ogImg) chunkMeta.og_image = ogImg;
        if (fd.get('meta_og_use_first_image') === '1' || fd.get('meta_og_use_first_image') === 'true') {
            chunkMeta.og_use_first_image = true;
        }
        const tplId = String(fd.get('meta_template_page_id') || '').trim();
        if (tplId) {
            chunkMeta.template_page_id = tplId;
        }
        const accessPw = String(fd.get('meta_access_password') || '').trim();
        if (accessPw) chunkMeta.access_password = accessPw;
        const aliasesRaw = String(fd.get('meta_aliases') || '').trim();
        if (aliasesRaw) {
            chunkMeta.aliases = aliasesRaw.split(/[\r\n,]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        }
        const rawSortOrder = String(fd.get('meta_sort_order') || '').trim();
        if (rawSortOrder && Number.isFinite(Number(rawSortOrder))) {
            chunkMeta.sort_order = Math.trunc(Number(rawSortOrder));
        }
        const schemaType = String(fd.get('meta_schema_type') || '').trim();
        if (schemaType) chunkMeta.schema_type = schemaType;
        const rawFieldsJson = String(fd.get('metadata_fields_json') || '').trim();
        if (rawFieldsJson) {
            try { chunkMeta.fields = JSON.parse(rawFieldsJson); } catch {}
        }
        const boolKeys = new Set();
        for (const pair of fd.entries()) {
            if (pair[0] && pair[0].startsWith('meta___bool_')) {
                boolKeys.add(pair[0].slice('meta___bool_'.length));
            }
        }
        boolKeys.forEach(function(bk) {
            const val = fd.get('meta_' + bk);
            chunkMeta[bk] = val === 'true' || val === '1' || val === 'on';
        });
        for (const pair of fd.entries()) {
            const k = pair[0];
            if (!k || !k.startsWith('meta_') || k.startsWith('meta___bool_')) continue;
            const bare = k.slice(5);
            if (!bare || boolKeys.has(bare) || bare === 'tags' || bare === 'keywords' || bare === 'og_use_first_image' || bare === 'aliases' || bare === 'sort_order' || bare === 'cover_image_url') continue;
            if (chunkMeta[bare] === undefined) {
                const v = String(pair[1] || '').trim();
                if (v) chunkMeta[bare] = v;
            }
        }
        const statusVal = statusValue || String(fd.get('status') || 'draft');
        const pubAtRaw = String(fd.get('published_at') || '').trim();
        return {
            id: String(fd.get('id') || ''),
            title: String(fd.get('title') || ''),
            slug: String(fd.get('slug') || ''),
            summary: String(fd.get('summary') || ''),
            coverImageUrl: covImg,
            locale: String(fd.get('locale') || 'zh-CN'),
            status: statusVal,
            visibility: String(fd.get('visibility') || 'public').trim(),
            progress: String(fd.get('progress') || 'none'),
            publishedAt: pubAtRaw === '' ? null : pubAtRaw,
            translationGroupId: String(fd.get('translation_group_id') || '') || null,
            expectedVersionId: String(fd.get('expected_version_id') || '').trim() || undefined,
            commitMessage: String(fd.get('commit_message') || '').trim() || undefined,
            metadata: chunkMeta,
            contentRaw: rawContent
        };
    };
})();
