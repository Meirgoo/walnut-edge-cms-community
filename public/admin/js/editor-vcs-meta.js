(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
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
        const doDelete = async function() {
            try {
                const res = await fetch('/admin/articles/api/translation-groups/delete/' + encodeURIComponent(groupId), { method: 'DELETE' });
                const data = await res.json().catch(function() { return {}; });
                if (!res.ok || data.success === false) {
                    if (window.showToast) window.showToast((data && data.error) || t('common.error'), 'error');
                    return;
                }
                const input = document.getElementById('form-translation-group-id');
                if (input && input.value === groupId) {
                    syncArticleTransGroupUi('');
                }
                const item = document.getElementById('trans-group-item-' + groupId);
                if (item) item.remove();
                if (window.showToast) window.showToast(t('common.success'), 'success');
            } catch (e) {
                if (window.showToast) window.showToast(t('common.network_error'), 'error');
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

    window.inspectVersionById = function(versionId, vNum) {
        if (window.setEditorViewMode) window.setEditorViewMode('split');
        const content = window.__EDGE_RUNTIME__?.vcsVersionsMap ? window.__EDGE_RUNTIME__?.vcsVersionsMap[versionId] : '';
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
                const nodeId = document.getElementById('form-node-id')?.value || '';
                const r = await window.walnutFetchJson('/admin/articles/api/version/' + encodeURIComponent(vId) + '?node_id=' + encodeURIComponent(nodeId), { method: 'DELETE' }, t('common.error'));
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
                const nodeId = document.getElementById('form-node-id')?.value || '';
                const delBase = isMicro ? '/admin/micros/api/delete/' : '/admin/articles/api/delete/';
                const r = await window.walnutFetchJson(delBase + encodeURIComponent(nodeId), { method: 'DELETE' }, t('common.error'));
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
                        locale: payload.locale,
                        status: payload.status,
                        visibility: payload.visibility,
                        maturity: payload.maturity,
                        publishedAt: payload.publishedAt,
                        translationGroupId: payload.translationGroupId,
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
        const tagsRaw = String(fd.get('meta_tags') || fd.get('meta_keywords') || '').trim();
        if (tagsRaw) {
            chunkMeta.tags = chunkMeta.keywords = Array.from(new Set(tagsRaw.split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean)));
        }
        const ogImg = String(fd.get('meta_og_image') || '').trim();
        if (ogImg) chunkMeta.og_image = ogImg;
        if (fd.get('meta_og_use_first_image') === '1' || fd.get('meta_og_use_first_image') === 'true') {
            chunkMeta.og_use_first_image = true;
        }
        const tplId = String(fd.get('meta_template_id') || fd.get('meta_template_page_id') || '').trim();
        if (tplId) {
            chunkMeta.template_id = tplId;
            chunkMeta.template_page_id = tplId;
        }
        const tplSlug = String(fd.get('meta_template_slug') || '').trim();
        if (tplSlug) chunkMeta.template_slug = tplSlug;
        const accessPw = String(fd.get('meta_access_password') || '').trim();
        if (accessPw) chunkMeta.access_password = accessPw;
        const aliasesRaw = String(fd.get('meta_aliases') || '').trim();
        if (aliasesRaw) {
            chunkMeta.aliases = aliasesRaw.split(/[\r\n,]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        }
        const schedAtRaw = String(fd.get('meta_scheduled_at') || '').trim();
        if (schedAtRaw) chunkMeta.scheduled_at = schedAtRaw;
        const schemaType = String(fd.get('meta_schema_type') || '').trim();
        if (schemaType) chunkMeta.schema_type = schemaType;
        const rawFieldsJson = String(fd.get('metadata_fields_json') || '').trim();
        if (rawFieldsJson) {
            try { chunkMeta.fields = JSON.parse(rawFieldsJson); } catch {}
        }
        for (const pair of fd.entries()) {
            const k = pair[0];
            if (!k || !k.startsWith('meta_')) continue;
            const bare = k.slice(5);
            if (!bare || bare === 'tags' || bare === 'keywords' || bare === 'og_use_first_image' || bare === 'aliases') continue;
            if (chunkMeta[bare] === undefined) {
                const v = String(pair[1] || '').trim();
                if (v) chunkMeta[bare] = v;
            }
        }
        const statusVal = statusValue || String(fd.get('status') || 'published');
        const pubAtRaw = (statusVal === 'scheduled' && schedAtRaw)
            ? schedAtRaw
            : String(fd.get('published_at') || '').trim();
        return {
            id: String(fd.get('id') || ''),
            title: String(fd.get('title') || ''),
            slug: String(fd.get('slug') || ''),
            summary: String(fd.get('summary') || ''),
            locale: String(fd.get('locale') || 'zh-CN'),
            status: statusVal,
            visibility: String(fd.get('visibility') || 'public').trim(),
            maturity: String(fd.get('progress') || fd.get('maturity') || 'none'),
            publishedAt: pubAtRaw || undefined,
            translationGroupId: String(fd.get('translation_group_id') || '') || null,
            metadata: chunkMeta,
            contentRaw: rawContent
        };
    };
})();
