(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };
    const escHtml = window.escapeAdminHtml;

    let parsedDatasetImportItems = null;

    async function runChunkedOrSinglePost(opts) {
        const items = opts.items || [];
        const chunkSize = opts.chunkSize || 20;
        const postSlice = function(slice) {
            return window.walnutFetchJson(opts.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(opts.makeBody(slice))
            }, opts.fallbackError);
        };
        if (typeof window.runChunkedBatchRequest === 'function') {
            return window.runChunkedBatchRequest({
                items: items,
                chunkSize: chunkSize,
                fallbackError: opts.fallbackError,
                sendChunk: async function(slice) {
                    const r = await postSlice(slice);
                    return { ok: r.ok, error: r.error, data: r.data };
                }
            });
        }
        const results = [];
        for (let i = 0; i < items.length; i += chunkSize) {
            const r = await postSlice(items.slice(i, i + chunkSize));
            if (!r.ok) return { ok: false, error: r.error, results: [] };
            results.push(r.data || {});
        }
        return { ok: true, results: results };
    }

    function runConfirmedAction(title, message, icon, onConfirm) {
        if (window.showConfirmDialog) {
            window.showConfirmDialog({ title: title, message: message, icon: icon, onConfirm: onConfirm });
        } else {
            onConfirm();
        }
    }

    window.updateDatasetBatchState = function() {
        const checked = document.querySelectorAll('.dataset-select-box:checked');
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.updateBatchSelectionUi === 'function') {
            window.__WALNUT_UTILS__.updateBatchSelectionUi('datasets-batch-toolbar', 'datasets-selected-badge', checked.length);
            return;
        }
        const badge = document.getElementById('datasets-selected-badge');
        document.getElementById('datasets-batch-toolbar')?.classList.toggle('hidden', checked.length === 0);
        if (checked.length > 0 && badge) badge.textContent = t('common.selected_count', { count: checked.length });
    };

    window.toggleAllDatasetCheckboxes = function(master) {
        document.querySelectorAll('.dataset-select-box').forEach(function(cb) {
            const row = cb.closest('tr');
            if (!row || row.style.display !== 'none') cb.checked = !!master.checked;
        });
        window.updateDatasetBatchState();
    };

    window.clearDatasetCollectionSelection = function() {
        const master = document.getElementById('dataset-select-all');
        if (master) master.checked = false;
        document.querySelectorAll('.dataset-select-box').forEach(function(cb) { cb.checked = false; });
        window.updateDatasetBatchState();
    };

    function readJsonScriptArray(elId) {
        try {
            const el = document.getElementById(elId);
            if (!el || !el.textContent) return [];
            const parsed = JSON.parse(el.textContent);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    window.handleCreateCollectionNameInput = function() {
        const nameEl = document.getElementById('new-collection-name');
        const slugEl = document.getElementById('new-collection-slug');
        if (!nameEl || !slugEl || slugEl.dataset.manual === '1') return;
        const derived = nameEl.value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
        if (derived) {
            slugEl.value = derived;
            window.handleCreateCollectionSlugInput();
        }
    };

    window.handleCreateCollectionSlugInput = function() {
        const slugEl = document.getElementById('new-collection-slug');
        if (slugEl && slugEl.value.trim()) slugEl.dataset.manual = '1';
        if (slugEl && !slugEl.value.trim()) slugEl.dataset.manual = '';
    };

    window.openCreateCollectionModal = function() {
        const modal = document.getElementById('dataset-create-collection-modal');
        const nameEl = document.getElementById('new-collection-name');
        const slugEl = document.getElementById('new-collection-slug');
        if (nameEl) nameEl.value = '';
        if (slugEl) { slugEl.value = ''; slugEl.dataset.manual = ''; }
        if (modal) modal.classList.remove('hidden');
    };

    window.submitCreateCollection = async function() {
        const nameEl = document.getElementById('new-collection-name');
        const slugEl = document.getElementById('new-collection-slug');
        const schemaEl = document.getElementById('new-collection-schema');
        const name = nameEl ? nameEl.value.trim() : '';
        const slug = slugEl ? slugEl.value.trim().toLowerCase() : '';
        const schemaKey = schemaEl ? schemaEl.value.trim() : '';
        if (!name || !slug || !schemaKey) {
            if (window.showToast) window.showToast(t('common.fill_required'), 'warning');
            return;
        }
        const r = await window.walnutFetchJson('/admin/datasets/api/collections/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, slug, schema_key: schemaKey })
        }, t('common.save_failed'));
        if (!r.ok) {
            if (window.showToast) window.showToast(r.error || t('common.save_failed'), 'error');
            return;
        }
        if (window.showToast) window.showToast(t('datasets.collection_created'), 'success');
        document.getElementById('dataset-create-collection-modal')?.classList.add('hidden');
        if (window.refreshAdminListView) window.refreshAdminListView();
        else window.location.reload();
    };

    window.deleteDatasetCollection = function(id, name, itemCount) {
        const msg = Number(itemCount) > 0
            ? t('datasets.confirm_delete_collection_with_items', { name: name, count: itemCount })
            : t('datasets.confirm_delete_collection_empty', { name: name });
        const execDelete = async function() {
            const r = await window.walnutFetchJson('/admin/datasets/api/collections/batch-delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: [id] })
            }, t('common.delete_failed'));
            if (r.ok) {
                if (window.showToast) window.showToast(t('datasets.collection_deleted'), 'success');
                if (window.refreshAdminListView) window.refreshAdminListView();
                else window.location.reload();
            } else if (window.showToast) {
                window.showToast(r.error || t('common.delete_failed'), 'error');
            }
        };
        runConfirmedAction(t('common.confirm_delete_title'), msg, 'delete', execDelete);
    };

    window.handleBatchDeleteCollections = function() {
        const selected = Array.from(document.querySelectorAll('.dataset-select-box:checked')).map(function(el) {
            return el.getAttribute('data-id');
        }).filter(Boolean);
        if (selected.length === 0) return;
        const msg = t('datasets.confirm_batch_delete_collections', { count: selected.length });
        const execDelete = async function() {
            const runRes = await runChunkedOrSinglePost({
                items: selected,
                chunkSize: 20,
                url: '/admin/datasets/api/collections/batch-delete',
                fallbackError: t('common.delete_failed'),
                makeBody: function(chunk) { return { ids: chunk }; }
            });
            if (!runRes.ok) {
                if (typeof window.runChunkedBatchRequest !== 'function' && window.showToast) {
                    window.showToast(runRes.error || t('common.delete_failed'), 'error');
                }
                return;
            }
            if (window.showToast) window.showToast(t('datasets.collection_deleted'), 'success');
            if (window.refreshAdminListView) window.refreshAdminListView();
            else window.location.reload();
        };
        runConfirmedAction(t('common.confirm_delete_title'), msg, 'delete', execDelete);
    };

    window.exportSingleDatasetCollection = function(id) {
        if (!id) return;
        const master = document.getElementById('dataset-select-all');
        if (master) master.checked = false;
        document.querySelectorAll('.dataset-select-box').forEach(function(cb) {
            cb.checked = cb.getAttribute('data-id') === id;
        });
        if (typeof window.updateDatasetBatchState === 'function') window.updateDatasetBatchState();
        window.handleBatchExportDatasetJson();
    };

    window.handleBatchExportDatasetJson = function() {
        const selected = Array.from(document.querySelectorAll('.dataset-select-box:checked'));
        if (selected.length === 0) {
            if (window.showToast) window.showToast(t('common.no_items_selected'), 'warning');
            return;
        }
        if (document.getElementById('content-transfer-modal') && typeof window.openContentTransferModal === 'function') {
            window.openContentTransferModal('dataset', 'list', 'export');
            return;
        }
        const ids = selected.map(function(el) { return el.getAttribute('data-id'); }).filter(Boolean);
        window.location.href = '/admin/datasets/api/collections/export-selected?ids=' + ids.join(',');
    };

    window.openDatasetImportModal = function() {
        if (typeof window.openContentTransferModal === 'function') {
            window.openContentTransferModal('dataset', 'list', 'import');
        }
    };

    window.handleDatasetFormSubmit = async function(event) {
        event.preventDefault();
        const form = event.target;
        const feedback = document.getElementById('dataset-editor-feedback') || document.getElementById('dataset-form-feedback');
        const submitBtn = form.querySelector('button[type="submit"]');

        const formData = new FormData(form);
        const title = (formData.get('title') || '').toString().trim();
        const slug = (formData.get('slug') || '').toString().trim();
        const schemaSlug = (formData.get('schema_slug') || '').toString().trim();
        const summary = (formData.get('summary') || '').toString().trim();
        const commitMessage = (formData.get('commit_message') || '').toString().trim();
        const status = (formData.get('status') || 'draft').toString();
        const id = (formData.get('dataset_id') || formData.get('id') || '').toString().trim();
        const expectedVersionId = (formData.get('expected_version_id') || '').toString().trim();

        if (!title) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(t('datasets.error_title_required')) + '</span>';
            return;
        }

        const fields = {};
        form.querySelectorAll('input[type="checkbox"][name^="field_"]').forEach(function(cb) {
            if (cb.name.startsWith('field___bool_')) return;
            fields[cb.name.replace('field_', '')] = !!cb.checked;
        });
        for (const [key, value] of formData.entries()) {
            if (key.startsWith('field_') && !key.startsWith('field___bool_')) {
                const fieldName = key.replace('field_', '');
                if (typeof fields[fieldName] !== 'boolean') {
                    fields[fieldName] = value;
                }
            }
        }

        const payload = {
            dataset_id: id || undefined,
            expected_version_id: expectedVersionId || undefined,
            title: title,
            slug: slug || undefined,
            schema_slug: schemaSlug,
            summary: summary,
            sort_order: Number(formData.get('sort_order')) || 0,
            commit_message: commitMessage,
            status: status,
            fields: fields
        };

        if (submitBtn) submitBtn.disabled = true;
        if (feedback) feedback.innerHTML = '<span class="text-stone-400 font-bold">' + escHtml(t('common.saving')) + '</span>';

        try {
            const r = await window.walnutFetchJson('/admin/datasets/api/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }, t('common.error'));

            const result = r.data || {};
            if (r.ok) {
                if (datasetDraftMgr) datasetDraftMgr.markClean();
                const isEditEl = document.getElementById('dataset-is-edit-input');
                const idInEl = document.getElementById('dataset-id-input');
                const expVerIn = document.getElementById('form-expected-version-id');
                const slugInEl = document.getElementById('dataset-slug-input');
                const isEditMode = (isEditEl && isEditEl.value === 'true') || Boolean(id);
                if (result.id && idInEl) idInEl.value = result.id;
                if (result.id && isEditEl) isEditEl.value = 'true';
                if (result.versionId && expVerIn) expVerIn.value = result.versionId;
                if (result.slug && slugInEl) slugInEl.value = result.slug;
                if (result.unchanged) {
                    if (feedback) feedback.innerHTML = '';
                    if (window.showToast) window.showToast('ℹ️ ' + t('editor.no_changes_detected'), 'warning');
                } else if (isEditMode) {
                    if (window.showToast) window.showToast(t('articles.save_success_version', { version: result.version || 1 }), 'success');
                    if (feedback) feedback.innerHTML = '';
                    if (window.refreshVcsPanel) window.refreshVcsPanel();
                } else {
                    if (window.showToast) window.showToast(t('articles.save_success_version', { version: result.version || 1 }), 'success');
                    setTimeout(function() { window.location.href = '/admin/datasets'; }, 500);
                }
            } else {
                if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(r.error || t('common.error')) + '</span>';
            }
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    };

    window.filterDatasetTable = function(query) {
        if (typeof window.filterTableRows === 'function') {
            window.filterTableRows('datasets-table', query, 'datasets-filter-count', 'datasets-empty-state');
            return;
        }
        const cleanQ = (query || '').toLowerCase().trim();
        const rows = document.querySelectorAll('.dataset-row');
        rows.forEach(function(row) {
            const text = row.innerText.toLowerCase();
            if (!cleanQ || text.includes(cleanQ)) {
                row.classList.remove('hidden');
            } else {
                row.classList.add('hidden');
            }
        });
    };

    window.selectDatasetSchemaOption = function(slug, label) {
        const input = document.getElementById('dataset-schema-input');
        const labelEl = document.getElementById('dataset-schema-label');
        const menu = document.getElementById('dropdown-menu-dataset-schema');

        if (input) input.value = slug;
        if (labelEl) labelEl.innerText = label;
        if (menu) menu.classList.add('hidden');

        let schemasData = [];
        try {
            const dataEl = document.getElementById('dataset-schemas-data');
            if (dataEl && dataEl.textContent) schemasData = JSON.parse(dataEl.textContent);
        } catch(e) {}

        const matchedSchema = schemasData.find(function(s) { return s.slug === slug; });
        const container = document.getElementById('dynamic-schema-fields-container');
        if (matchedSchema && container) {
            const fields = matchedSchema.fields || [];
            const emptyHtml = '<div class="p-6 text-center text-stone-400 text-xs italic">' + (t('editor.no_schema_fields') || 'No custom fields in this schema contract.') + '</div>';
            if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.renderSchemaFormFields === 'function') {
                container.innerHTML = window.__WALNUT_UTILS__.renderSchemaFormFields(fields, {}, { namePrefix: 'field_', idPrefix: 'field_', emptyHtml: emptyHtml });
            } else {
                container.innerHTML = emptyHtml;
            }
        }
    };

    window.addNewSchemaFieldRow = function() {
        const container = document.getElementById('new-schema-fields-list');
        const emptyTip = document.getElementById('new-schema-fields-empty');
        if (!container) return;
        if (emptyTip) emptyTip.style.display = 'none';

        const rowId = 'field_row_' + Date.now();
        const row = document.createElement('div');
        row.id = rowId;
        row.className = 'flex items-center gap-2 p-2 bg-[var(--admin-canvas)] rounded-lg border border-[var(--admin-border)]';
        row.innerHTML =
            '<input type="text" placeholder="' + t('schemas.field_key_placeholder') + '" class="schema-field-key flex-1 min-w-0 h-7 bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-md px-2 text-xs font-mono text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" required />' +
            '<input type="text" placeholder="' + t('schemas.field_label_placeholder') + '" class="schema-field-label flex-1 min-w-0 h-7 bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-md px-2 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" required />' +
            '<edge-select class="schema-field-type edge-select-compact inline-flex items-center w-28 h-7 shrink-0 bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-md px-2 text-xs text-[var(--admin-text)] outline-none">' +
                '<option value="text">' + t('schemas.field_type_text') + '</option>' +
                '<option value="textarea">' + t('schemas.field_type_textarea') + '</option>' +
                '<option value="number">' + t('schemas.field_type_number') + '</option>' +
                '<option value="boolean">' + t('schemas.field_type_boolean') + '</option>' +
            '</edge-select>' +
            '<label class="inline-flex items-center gap-1 h-7 text-[11px] text-[var(--admin-text-muted)] cursor-pointer shrink-0">' +
                '<input type="checkbox" class="schema-field-required rounded text-[var(--admin-accent)] focus:ring-0" />' +
                '<span class="leading-none">' + t('schemas.field_required') + '</span>' +
            '</label>' +
            '<button type="button" onclick="document.getElementById(\'' + rowId + '\').remove()" class="inline-flex items-center justify-center h-7 w-7 rounded-md text-[var(--admin-text-muted)] hover:text-red-500 hover:bg-[var(--admin-surface-hover)] transition cursor-pointer shrink-0">' +
                '<span class="material-symbols-outlined text-[16px] leading-none">delete</span>' +
            '</button>';
        container.appendChild(row);
    };

    window.handleNewSchemaModalSubmit = async function(event) {
        event.preventDefault();
        const title = (document.getElementById('new-schema-title-input')?.value || '').trim();
        const slug = (document.getElementById('new-schema-slug-input')?.value || '').trim().replace(/^\/+/, '');
        const desc = (document.getElementById('new-schema-summary-input')?.value || '').trim();
        const feedback = document.getElementById('new-schema-modal-feedback');

        if (!title || !slug) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + t('common.fill_required') + '</span>';
            return;
        }

        const existingSlugs = new Set(['default']);
        document.querySelectorAll('#dropdown-menu-schema [data-value]').forEach(function(el) {
            const v = el.getAttribute('data-value');
            if (v) existingSlugs.add(v);
        });
        try {
            const dsEl = document.getElementById('dataset-schemas-data');
            if (dsEl && dsEl.textContent) {
                JSON.parse(dsEl.textContent).forEach(function(s) {
                    if (s && s.slug) existingSlugs.add(s.slug);
                });
            }
        } catch (e) {}

        if (existingSlugs.has(slug)) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(t('schemas.duplicate_slug', { slug: slug })) + '</span>';
            return;
        }

        const rows = document.querySelectorAll('#new-schema-fields-list > div[id^="field_row_"]');
        const fields = [];
        rows.forEach(function(row) {
            const key = (row.querySelector('.schema-field-key')?.value || '').trim();
            const label = (row.querySelector('.schema-field-label')?.value || '').trim();
            const type = row.querySelector('.schema-field-type')?.value || 'text';
            const req = row.querySelector('.schema-field-required')?.checked || false;

            if (key) {
                fields.push({
                    key: key,
                    name: key,
                    label: label || key,
                    title: label || key,
                    type: type,
                    required: req,
                    default: type === 'boolean' ? false : ''
                });
            }
        });

        if (fields.length === 0) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + t('schemas.fields_required') + '</span>';
            return;
        }

        const apiOnly = Boolean(document.getElementById('schema-api-only-input')?.checked);
        const metadata = {
            schema: { fields: fields },
            fields: fields,
            description: desc,
            api_only: apiOnly
        };

        try {
            const r = await window.walnutFetchJson('/admin/schemas/api/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: title,
                    slug: slug,
                    summary: desc,
                    fields: fields,
                    api_only: apiOnly,
                    metadata: metadata
                })
            }, t('common.error'));

            const result = r.data || {};
            if (r.ok && result.success) {
                const createdSlug = result.slug || slug;
                window.closeNewSchemaModal();
                if (window.showToast) window.showToast(t('schemas.save_success', { title: title }), 'success');

                const safeTitle = escHtml(title);
                const safeSlug = escHtml(createdSlug);

                // Update ContentEditor schema dropdown & fields container in place so unsaved article edits are preserved
                const articleMenu = document.getElementById('dropdown-menu-schema');
                const articleFields = document.getElementById('schema-fields-container');
                if (articleMenu && typeof window.selectSchemaOption === 'function') {
                    const opt = document.createElement('div');
                    opt.id = 'schema-item-' + (result.id || createdSlug);
                    opt.setAttribute('data-value', createdSlug);
                    opt.setAttribute('data-label', title);
                    opt.className = 'px-2.5 py-1.5 hover:bg-[var(--admin-surface-hover)] cursor-pointer flex items-center justify-between gap-2';
                    opt.addEventListener('click', function() {
                        window.selectSchemaOption(createdSlug, title + ' (' + createdSlug + ')');
                    });
                    opt.innerHTML = '<span class="truncate font-medium">' + safeTitle + '</span><span class="text-[10px] text-[var(--admin-accent-text)] font-mono shrink-0">' + safeSlug + '</span>';
                    articleMenu.appendChild(opt);

                    if (articleFields) {
                        const schemaNodeId = result.id || result.slug || createdSlug;
                        const group = document.createElement('div');
                        group.id = 'schema-fields-' + createdSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
                        group.setAttribute('data-schema-id', schemaNodeId);
                        group.className = 'schema-fields-group hidden p-2 bg-[var(--admin-surface)] rounded-lg border border-[var(--admin-border)] space-y-1.5';
                        let fieldsHtml = '';
                        if (fields.length === 0) {
                            fieldsHtml = '<div class="text-[11px] text-[var(--admin-text-muted)] italic">' + escHtml(t('editor.no_schema_fields') || '') + '</div>';
                        } else {
                            fieldsHtml = fields.map(function(f) {
                                const fKey = escHtml(f.key || '');
                                const fLabel = escHtml(f.label || f.key || '');
                                return '<div><label class="block text-[10px] font-bold text-[var(--admin-text-muted)] mb-0.5">' + fLabel + ' <span class="font-mono font-normal">(' + fKey + ')</span></label>' +
                                    '<input type="text" name="meta_' + fKey + '" placeholder="' + fLabel + '" class="w-full h-7 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-md px-2 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" /></div>';
                            }).join('');
                        }
                        const headerRow = document.createElement('div');
                        headerRow.className = 'flex items-center justify-between gap-1.5';
                        headerRow.innerHTML = '<span class="text-[10px] font-bold text-[var(--admin-accent-text)] font-mono truncate">' + safeTitle + ' (' + safeSlug + ')</span>';
                        const delSchemaBtn = document.createElement('button');
                        delSchemaBtn.type = 'button';
                        delSchemaBtn.className = 'text-[var(--admin-text-muted)] hover:text-red-500 transition inline-flex items-center justify-center w-5 h-5 rounded shrink-0 cursor-pointer';
                        delSchemaBtn.title = t('editor.btn_delete_schema') || '';
                        delSchemaBtn.innerHTML = '<span class="material-symbols-outlined text-[14px] leading-none">delete</span>';
                        delSchemaBtn.addEventListener('click', function() {
                            if (typeof window.deleteSchemaModel === 'function') {
                                window.deleteSchemaModel(String(schemaNodeId), title);
                            }
                        });
                        headerRow.appendChild(delSchemaBtn);
                        group.appendChild(headerRow);
                        if (fieldsHtml) {
                            const fieldsWrap = document.createElement('div');
                            fieldsWrap.className = 'space-y-1.5';
                            fieldsWrap.innerHTML = fieldsHtml;
                            group.appendChild(fieldsWrap);
                        }
                        articleFields.appendChild(group);
                    }
                    window.selectSchemaOption(createdSlug, title + ' (' + createdSlug + ')');
                }

                // Update DatasetEditor schema dropdown & JSON cache in place
                const datasetMenu = document.getElementById('dropdown-menu-dataset-schema');
                const datasetJsonEl = document.getElementById('dataset-schemas-data');
                if (datasetJsonEl) {
                    try {
                        const arr = JSON.parse(datasetJsonEl.textContent || '[]');
                        arr.push({
                            id: result.id || ('schema_' + createdSlug),
                            slug: createdSlug,
                            title: title,
                            summary: desc,
                            is_custom: true,
                            dependent_count: 0,
                            fields: fields
                        });
                        datasetJsonEl.textContent = JSON.stringify(arr);
                    } catch (e) {}
                }
                if (datasetMenu && typeof window.selectDatasetSchemaOption === 'function') {
                    const opt = document.createElement('div');
                    opt.className = 'px-3 py-2.5 hover:bg-stone-50 dark:hover:bg-stone-700 cursor-pointer text-stone-800 dark:text-stone-200 flex items-center justify-between';
                    opt.addEventListener('click', function() {
                        window.selectDatasetSchemaOption && window.selectDatasetSchemaOption(createdSlug, title + ' (' + createdSlug + ')');
                    });
                    opt.innerHTML = '<span class="truncate">' + escHtml(title) + '</span><span class="text-[10px] text-stone-400 font-mono ml-2 shrink-0">' + escHtml(createdSlug) + '</span>';
                    datasetMenu.appendChild(opt);
                    window.selectDatasetSchemaOption(createdSlug, title + ' (' + createdSlug + ')');
                }

                // Update DatasetList new-collection <edge-select> in place and select the newly created site schema.
                const collectionSchemaSelect = document.getElementById('new-collection-schema');
                if (collectionSchemaSelect) {
                    const emptyPlaceholder = collectionSchemaSelect.querySelector('option[value=""]');
                    if (emptyPlaceholder) emptyPlaceholder.remove();
                    const optEl = document.createElement('option');
                    optEl.value = createdSlug;
                    optEl.setAttribute('data-custom', '1');
                    optEl.textContent = title + ' (' + createdSlug + ') · ' + t('schemas.source_site');
                    collectionSchemaSelect.appendChild(optEl);
                    if (typeof collectionSchemaSelect.refresh === 'function') {
                        collectionSchemaSelect.refresh(createdSlug);
                    } else {
                        collectionSchemaSelect.value = createdSlug;
                    }
                }
                if (typeof window.renderManageSchemasList === 'function') {
                    window.renderManageSchemasList();
                }
            } else {
                if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(result.error || t('common.error')) + '</span>';
            }
        } catch (e) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(e.message) + '</span>';
        }
    };

    window.openNewSchemaModal = function() {
        const modal = document.getElementById('new-schema-modal');
        if (!modal) return;
        const form = document.getElementById('new-schema-modal-form');
        if (form) form.reset();
        const list = document.getElementById('new-schema-fields-list');
        if (list) {
            list.querySelectorAll('div[id^="field_row_"]').forEach(function(el) { el.remove(); });
        }
        const emptyTip = document.getElementById('new-schema-fields-empty');
        if (emptyTip) emptyTip.style.display = '';
        const feedback = document.getElementById('new-schema-modal-feedback');
        if (feedback) feedback.innerHTML = '';
        modal.classList.remove('hidden');
        const titleInput = document.getElementById('new-schema-title-input');
        if (titleInput) titleInput.focus();
    };

    window.closeNewSchemaModal = function() {
        const modal = document.getElementById('new-schema-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.renderManageSchemasList = function() {
        const listEl = document.getElementById('manage-schemas-list');
        if (!listEl) return;
        let schemas = [];
        try {
            const raw = document.getElementById('dataset-schemas-data')?.textContent;
            if (raw) schemas = JSON.parse(raw);
        } catch (e) {}
        listEl.innerHTML = '';
        if (!Array.isArray(schemas) || schemas.length === 0) {
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'p-6 text-center text-[var(--admin-text-muted)] italic';
            emptyDiv.textContent = t('schemas.empty_custom_tip');
            listEl.appendChild(emptyDiv);
            return;
        }
        schemas.forEach(function(s) {
            const row = document.createElement('div');
            row.className = 'p-3 rounded-xl bg-[var(--admin-canvas)] border border-[var(--admin-border)] flex items-center justify-between gap-3';

            const left = document.createElement('div');
            left.className = 'min-w-0 space-y-1';

            const topLine = document.createElement('div');
            topLine.className = 'flex items-center gap-2 flex-wrap';
            const titleEl = document.createElement('span');
            titleEl.className = 'font-bold text-[var(--admin-text)] truncate';
            titleEl.textContent = s.title || s.slug;
            const slugEl = document.createElement('span');
            slugEl.className = 'font-mono text-[11px] text-[var(--admin-text-muted)]';
            slugEl.textContent = s.slug;
            const srcBadge = document.createElement('span');
            srcBadge.className = s.is_custom
                ? 'px-1.5 py-0.5 rounded bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] border border-[var(--admin-accent-border)] text-[10px] font-semibold'
                : 'px-1.5 py-0.5 rounded bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] border border-[var(--admin-border)] text-[10px] font-semibold';
            srcBadge.textContent = s.is_custom ? t('schemas.source_site') : t('schemas.source_theme');
            topLine.append(titleEl, slugEl, srcBadge);
            left.appendChild(topLine);

            const fieldsText = Array.isArray(s.fields) && s.fields.length > 0
                ? s.fields.map(function(f) { return f.key || f.name; }).filter(Boolean).join(', ')
                : '';
            if (fieldsText) {
                const subEl = document.createElement('div');
                subEl.className = 'text-[11px] font-mono text-[var(--admin-text-muted)] truncate';
                subEl.textContent = fieldsText;
                left.appendChild(subEl);
            }

            const right = document.createElement('div');
            right.className = 'shrink-0 flex items-center gap-1.5';
            const copyOneBtn = document.createElement('button');
            copyOneBtn.type = 'button';
            copyOneBtn.className = 'h-7 px-2 rounded-lg text-[11px] font-semibold text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-chrome)] border border-[var(--admin-border)] transition cursor-pointer whitespace-nowrap';
            copyOneBtn.textContent = t('common.copy');
            copyOneBtn.onclick = function() {
                window.copySchemaContractJson && window.copySchemaContractJson(s);
            };
            const exportOneBtn = document.createElement('button');
            exportOneBtn.type = 'button';
            exportOneBtn.className = 'h-7 px-2 rounded-lg text-[11px] font-semibold text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-chrome)] border border-[var(--admin-border)] transition cursor-pointer whitespace-nowrap';
            exportOneBtn.textContent = t('schemas.btn_export_one');
            exportOneBtn.onclick = function() {
                window.exportSchemaContractJson && window.exportSchemaContractJson(s);
            };
            right.append(copyOneBtn, exportOneBtn);
            const depCount = Number(s.dependent_count || 0);
            if (!s.is_custom) {
                const locked = document.createElement('span');
                locked.className = 'text-[11px] text-[var(--admin-text-muted)]';
                locked.textContent = t('schemas.theme_locked_badge');
                right.appendChild(locked);
            } else if (depCount > 0) {
                const inUse = document.createElement('span');
                inUse.className = 'px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[11px] font-mono';
                inUse.textContent = t('schemas.in_use_badge', { count: depCount });
                right.appendChild(inUse);
            } else {
                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'h-7 px-2.5 rounded-lg text-[11px] font-semibold text-red-600 hover:bg-red-500/10 border border-red-500/20 transition cursor-pointer';
                delBtn.textContent = t('schemas.btn_delete');
                delBtn.onclick = function() {
                    window.deleteSiteSchema && window.deleteSiteSchema(s.slug, s.title || s.slug);
                };
                right.appendChild(delBtn);
            }

            row.append(left, right);
            listEl.appendChild(row);
        });
    };

    function triggerSchemaJsonDownload(filename, payload) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.downloadTextFile === 'function') {
            window.__WALNUT_UTILS__.downloadTextFile(filename, JSON.stringify(payload, null, 2), 'application/json');
        }
    }

    function toExportableSchema(schemaObj) {
        return {
            slug: schemaObj.slug,
            title: schemaObj.title || schemaObj.slug,
            summary: schemaObj.summary || '',
            source: schemaObj.is_custom ? 'site' : 'theme',
            fields: Array.isArray(schemaObj.fields) ? schemaObj.fields : []
        };
    }

    function buildAllSiteSchemasExportPayload() {
        const jsonEl = document.getElementById('dataset-schemas-data');
        let schemas = [];
        try { schemas = jsonEl ? JSON.parse(jsonEl.textContent || '[]') : []; } catch (e) {}
        return {
            exported_at: new Date().toISOString(),
            schemas: schemas.map(toExportableSchema)
        };
    }

    window.exportSchemaContractJson = function(schemaObj) {
        if (!schemaObj) return;
        triggerSchemaJsonDownload('schema-' + (schemaObj.slug || 'contract') + '.json', toExportableSchema(schemaObj));
    };

    window.copySchemaContractJson = async function(schemaObj) {
        if (!schemaObj) return;
        const json = JSON.stringify(toExportableSchema(schemaObj), null, 2);
        if (window.walnutCopyText) {
            await window.walnutCopyText(json, t('common.copy_clipboard_success'), t('common.error'));
        }
    };

    window.exportAllSiteSchemasJson = function() {
        triggerSchemaJsonDownload('site-schemas.json', buildAllSiteSchemasExportPayload());
    };

    window.copyAllSiteSchemasJson = async function() {
        const ta = document.getElementById('export-schema-textarea');
        const text = (ta && ta.value) || JSON.stringify(buildAllSiteSchemasExportPayload(), null, 2);
        if (window.walnutCopyText) {
            await window.walnutCopyText(text, t('common.copy_clipboard_success'), t('common.error'));
        }
    };

    window.openManageSchemasModal = function() {
        const importPanel = document.getElementById('import-schema-panel');
        const exportPanel = document.getElementById('export-schema-panel');
        if (importPanel) importPanel.classList.add('hidden');
        if (exportPanel) exportPanel.classList.add('hidden');
        window.renderManageSchemasList();
        const modal = document.getElementById('manage-schemas-modal');
        if (modal) modal.classList.remove('hidden');
    };

    window.toggleImportSchemaPanel = function() {
        const panel = document.getElementById('import-schema-panel');
        const exportPanel = document.getElementById('export-schema-panel');
        const feedback = document.getElementById('import-schema-feedback');
        if (!panel) return;
        if (exportPanel) exportPanel.classList.add('hidden');
        if (feedback) feedback.innerHTML = '';
        panel.classList.toggle('hidden');
    };

    window.toggleExportSchemaPanel = function() {
        const panel = document.getElementById('export-schema-panel');
        const importPanel = document.getElementById('import-schema-panel');
        const ta = document.getElementById('export-schema-textarea');
        if (!panel) return;
        if (importPanel) importPanel.classList.add('hidden');
        const willOpen = panel.classList.contains('hidden');
        panel.classList.toggle('hidden');
        if (willOpen && ta) {
            ta.value = JSON.stringify(buildAllSiteSchemasExportPayload(), null, 2);
        }
    };

    window.handleSchemaJsonFileSelected = async function(fileInput) {
        const files = fileInput && fileInput.files ? Array.from(fileInput.files) : [];
        if (!files.length) return;
        const readOne = function(f) {
            return new Promise(function(resolve) {
                const reader = new FileReader();
                reader.onload = function(ev) {
                    resolve(String((ev && ev.target && ev.target.result) || ''));
                };
                reader.readAsText(f);
            });
        };
        const contents = await Promise.all(files.map(readOne));
        const ta = document.getElementById('import-schema-textarea');
        if (!ta) return;
        if (files.length === 1) {
            ta.value = contents[0];
            return;
        }
        const merged = [];
        contents.forEach(function(raw) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) parsed.forEach(function(s) { merged.push(s); });
                else if (parsed && Array.isArray(parsed.schemas)) parsed.schemas.forEach(function(s) { merged.push(s); });
                else if (parsed && typeof parsed === 'object') merged.push(parsed);
            } catch {}
        });
        ta.value = JSON.stringify(merged, null, 2);
    };

    function appendImportedSchemaToUi(slug, title, summary, fields, id) {
        const jsonEl = document.getElementById('dataset-schemas-data');
        if (jsonEl) {
            try {
                const arr = JSON.parse(jsonEl.textContent || '[]');
                arr.push({
                    id: id || ('schema_' + slug),
                    slug: slug,
                    title: title,
                    summary: summary || '',
                    is_custom: true,
                    dependent_count: 0,
                    fields: fields
                });
                jsonEl.textContent = JSON.stringify(arr);
            } catch (e) {}
        }
        const selectEl = document.getElementById('new-collection-schema');
        if (selectEl) {
            const emptyPlaceholder = selectEl.querySelector('option[value=""]');
            if (emptyPlaceholder) emptyPlaceholder.remove();
            const optEl = document.createElement('option');
            optEl.value = slug;
            optEl.setAttribute('data-custom', '1');
            optEl.textContent = title + ' (' + slug + ') · ' + t('schemas.source_site');
            selectEl.appendChild(optEl);
            if (typeof selectEl.refresh === 'function') selectEl.refresh();
        }
    }

    window.submitImportSchemaJson = async function() {
        const ta = document.getElementById('import-schema-textarea');
        const feedback = document.getElementById('import-schema-feedback');
        const raw = ta ? ta.value.trim() : '';
        if (!raw) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + t('schemas.import_invalid_payload') + '</span>';
            return;
        }
        try {
            const parsed = JSON.parse(raw);
            const rawList = Array.isArray(parsed)
                ? parsed
                : (parsed && Array.isArray(parsed.schemas) ? parsed.schemas : [parsed]);
            const candidates = rawList.filter(function(item) {
                return item && typeof item === 'object' && item.source !== 'theme';
            });
            if (candidates.length === 0) {
                throw new Error(t('schemas.import_invalid_payload'));
            }

            const normalizedList = candidates.map(function(s) {
                const slug = String(s.slug || '').trim().replace(/^\/+/, '');
                const title = String(s.title || s.name || '').trim();
                const summary = String(s.summary || s.description || '').trim();
                const fields = Array.isArray(s.fields) ? s.fields : (s.schema && Array.isArray(s.schema.fields) ? s.schema.fields : []);
                const validFields = fields.filter(function(f) { return f && String(f.key || f.name || '').trim().length > 0; }).map(function(f) {
                    const k = String(f.key || f.name).trim();
                    return {
                        key: k,
                        name: k,
                        label: f.label || f.title || k,
                        title: f.title || f.label || k,
                        type: f.type || 'text',
                        required: Boolean(f.required),
                        ...(Array.isArray(f.options) && f.options.length > 0 ? { options: f.options } : {}),
                        default: f.default !== undefined ? f.default : (f.type === 'boolean' ? false : '')
                    };
                });
                if (!slug || !title || validFields.length === 0) {
                    throw new Error(t('schemas.import_invalid_payload'));
                }
                return { slug: slug, title: title, summary: summary, api_only: Boolean(s.api_only), fields: validFields };
            });

            let importedCount = 0;
            for (const item of normalizedList) {
                const r = await window.walnutFetchJson('/admin/schemas/api/create', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(item)
                }, t('common.error'));
                const resJson = r.data || {};
                if (!r.ok) {
                    throw new Error(r.error || t('common.error'));
                }
                appendImportedSchemaToUi(resJson.slug || item.slug, item.title, item.summary, item.fields, resJson.id);
                importedCount++;
            }

            window.renderManageSchemasList();
            if (ta) ta.value = '';
            const panel = document.getElementById('import-schema-panel');
            if (panel) panel.classList.add('hidden');
            if (feedback) feedback.innerHTML = '';
            if (window.showToast) window.showToast(t('schemas.import_success', { count: importedCount }), 'success');
        } catch (err) {
            const safeErr = window.escapeAdminHtml ? window.escapeAdminHtml(err.message || t('schemas.import_invalid_payload')) : String(err.message || t('schemas.import_invalid_payload')).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
            if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + safeErr + '</span>';
        }
    };

    window.closeManageSchemasModal = function() {
        const modal = document.getElementById('manage-schemas-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.deleteSiteSchema = function(schemaSlug, schemaTitle) {
        if (!schemaSlug) return;
        const execDelete = async function() {
            const r = await window.walnutFetchJson('/admin/schemas/api/delete/' + encodeURIComponent(schemaSlug), {
                method: 'DELETE'
            }, t('common.error'));
            if (!r.ok) {
                if (window.showToast) window.showToast(r.error || t('common.error'), 'error');
                return;
            }
            try {
                const jsonEl = document.getElementById('dataset-schemas-data');
                if (jsonEl) {
                    try {
                        const arr = JSON.parse(jsonEl.textContent || '[]').filter(function(item) {
                            return item && item.slug !== schemaSlug;
                        });
                        jsonEl.textContent = JSON.stringify(arr);
                    } catch (e) {}
                }
                const selectEl = document.getElementById('new-collection-schema');
                if (selectEl) {
                    Array.from(selectEl.querySelectorAll('option')).forEach(function(opt) {
                        if (opt.value === schemaSlug) opt.remove();
                    });
                    if (typeof selectEl.refresh === 'function') selectEl.refresh();
                }
                window.renderManageSchemasList();
                if (window.showToast) window.showToast(t('editor.schema_deleted'), 'success');
            } catch (e) {
                if (window.showToast) window.showToast(t('common.network_error'), 'error');
            }
        };
        if (window.showConfirmDialog) {
            window.showConfirmDialog({
                title: t('schemas.btn_delete'),
                message: schemaTitle || schemaSlug,
                icon: 'delete',
                onConfirm: execDelete
            });
        } else {
            execDelete();
        }
    };

    let datasetDraftMgr = null;

    function initDatasetDraftProtection() {
        const form = document.getElementById('dataset-editor-form');
        if (!form || !window.__WALNUT_UTILS__ || typeof window.__WALNUT_UTILS__.createLocalDraftManager !== 'function') return;
        datasetDraftMgr = window.__WALNUT_UTILS__.createLocalDraftManager({
            formId: 'dataset-editor-form',
            getKey: function() {
                const siteId = document.body?.dataset?.activeSiteId || 'site_default';
                const dsId = document.getElementById('dataset-id-input')?.value || 'new';
                return 'walnut_editor_local_draft:' + siteId + ':dataset:' + dsId;
            },
            getNewKey: function() {
                const siteId = document.body?.dataset?.activeSiteId || 'site_default';
                return 'walnut_editor_local_draft:' + siteId + ':dataset:new';
            },
            beforeApply: function(fields) {
                if (fields && fields.schema_slug) {
                    const schemaInput = document.getElementById('dataset-schema-input');
                    if (schemaInput && schemaInput.value !== fields.schema_slug) {
                        window.selectDatasetSchemaOption && window.selectDatasetSchemaOption(fields.schema_slug, fields.schema_slug);
                    }
                }
            }
        });
        datasetDraftMgr.init();
    }

    initDatasetDraftProtection();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !window.__walnutDatasetDraftHtmxBound) {
        window.__walnutDatasetDraftHtmxBound = true;
        document.addEventListener('htmx:load', initDatasetDraftProtection);
    }

    function getDatasetVcsMap() {
        try {
            const el = document.getElementById('vcs-versions-data');
            return el ? JSON.parse(el.textContent || '{}') : {};
        } catch (e) {
            return {};
        }
    }

    window.inspectVersionById = function(versionId, vNum) {
        const snap = getDatasetVcsMap()[versionId];
        if (!snap) return;
        const text = typeof snap.contentRaw === 'string' && snap.contentRaw.trim()
            ? snap.contentRaw
            : JSON.stringify(snap.fields || {}, null, 2);
        if (window.showConfirmDialog) {
            window.showConfirmDialog({
                title: t('editor.viewing_snapshot', { version: vNum }),
                message: text.slice(0, 1800),
                icon: 'history',
                onConfirm: function() {}
            });
        }
    };

    window.rollbackToVersionById = function(versionId, vNum) {
        const snap = getDatasetVcsMap()[versionId];
        if (!snap) return;
        const applyRollback = function() {
            const form = document.getElementById('dataset-editor-form');
            if (!form) return;
            const titleInput = form.querySelector('#dataset-title-input');
            if (titleInput && snap.title) titleInput.value = snap.title;
            const summaryInput = form.querySelector('input[name="summary"]');
            if (summaryInput && snap.summary !== undefined) summaryInput.value = snap.summary;
            const fields = snap.fields || {};
            Object.keys(fields).forEach(function(k) {
                const attrName = 'field_' + k;
                const escapedSelector = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                    ? '[name="' + CSS.escape(attrName) + '"]'
                    : '[name="' + attrName.replace(/["\\]/g, '\\$&') + '"]';
                const el = form.querySelector(escapedSelector);
                if (!el) return;
                if (el.type === 'checkbox') el.checked = Boolean(fields[k] === true || fields[k] === 'true' || fields[k] === 1);
                else el.value = fields[k] ?? '';
            });
            const commitInput = form.querySelector('input[name="commit_message"]');
            if (commitInput) commitInput.value = t('editor.rollback_commit_prefix', { version: vNum });
            if (window.showToast) window.showToast('✔️ ' + t('editor.rollback_success', { version: vNum }), 'success');
        };
        if (window.showConfirmDialog) {
            window.showConfirmDialog({
                title: t('editor.btn_rollback_snapshot'),
                message: t('editor.confirm_rollback', { version: vNum }),
                icon: 'history',
                onConfirm: applyRollback
            });
        } else {
            applyRollback();
        }
    };

    window.deletePastVersion = function(vId, vNum) {
        const form = document.getElementById('dataset-editor-form');
        const dsId = form ? (form.querySelector('input[name="dataset_id"]')?.value || '') : '';
        window.showConfirmDialog({
            title: t('common.delete'),
            message: 'v' + vNum,
            icon: 'delete',
            onConfirm: async function() {
                const r = await window.walnutFetchJson('/admin/articles/api/version/' + encodeURIComponent(vId) + '?id=' + encodeURIComponent(dsId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    document.getElementById('version-card-' + vId)?.remove();
                    if (window.showToast) window.showToast('✔️ ' + t('common.success'), 'success');
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    window.confirmSoftDeleteDataset = function() {
        const form = document.getElementById('dataset-editor-form');
        const dsId = form ? (form.querySelector('input[name="dataset_id"]')?.value || '') : '';
        if (!dsId) return;
        window.showConfirmDialog({
            title: t('common.btn_move_to_trash'),
            message: t('datasets.confirm_delete'),
            icon: 'delete',
            onConfirm: async function() {
                const r = await window.walnutFetchJson('/admin/datasets/api/delete/' + encodeURIComponent(dsId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    window.location.href = '/admin/datasets';
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    if (!document.getElementById('collection-schema-data')) {
        const SELF_EXPLANATORY_KEYS = new Set([
            'id', 'title', 'name', 'slug', 'url', 'link', 'href', 'image', 'image_url',
            'cover', 'avatar', 'icon', 'badge', 'tag', 'tags', 'category', 'description',
            'summary', 'content', 'markdown', 'text', 'label', 'email', 'date', 'time', 'sort_order'
        ]);
        function compactDatasetField(f) {
            const key = String(f?.key || f?.name || '').trim();
            if (!key) return null;
            const out = { key, type: f.type || f.widget || 'text' };
            const lbl = f.label !== undefined ? String(f.label).trim() : '';
            if (lbl && lbl !== key && !SELF_EXPLANATORY_KEYS.has(key)) {
                out.label = lbl.length > 40 ? lbl.slice(0, 40) : lbl;
            }
            if (f.required === true) out.required = true;
            if (Array.isArray(f.options) && f.options.length > 0) out.options = f.options;
            return out;
        }
        function buildDatasetListAiContext() {
            const schemasData = (() => {
                try {
                    const el = document.getElementById('dataset-schemas-data');
                    return el && el.textContent ? JSON.parse(el.textContent) : [];
                } catch { return []; }
            })();
            const targetSel = document.getElementById('transfer-dataset-target-collection');
            const collectionsSummary = [];
            if (targetSel) {
                Array.from(targetSel.querySelectorAll ? targetSel.querySelectorAll('option') : []).forEach(function(opt) {
                    const val = opt.getAttribute('value');
                    if (!val) return;
                    collectionsSummary.push({
                        collection_id: val,
                        label: (opt.textContent || '').trim(),
                        schema_slug: opt.getAttribute('data-schema') || ''
                    });
                });
            }
            const selectedColId = targetSel ? String(targetSel.value || '').trim() : '';
            const selectedCol = selectedColId ? collectionsSummary.find(function(c) { return c.collection_id === selectedColId; }) : null;
            const targetSchemaSlug = selectedCol ? String(selectedCol.schema_slug || '').trim() : '';
            const scopedSchemas = targetSchemaSlug
                ? schemasData.filter(function(s) { return s && s.slug === targetSchemaSlug; })
                : schemasData;
            const payload = {
                module: 'dataset',
                context_mode: 'list',
                ...(selectedCol ? { target_collection_id: selectedCol.collection_id, target_collection_label: selectedCol.label, target_schema_slug: targetSchemaSlug } : {}),
                schemas: scopedSchemas.map(function(s) {
                    return {
                        slug: s.slug,
                        title: s.title,
                        fields: (Array.isArray(s.fields) ? s.fields : []).map(compactDatasetField).filter(Boolean)
                    };
                }),
                collections: selectedCol ? [selectedCol] : collectionsSummary
            };
            const rules = [
                'Output ONLY a flat raw JSON array matching the target schema (no markdown fences): `[{"title":"...","slug":"...","<field_key>":"..."}]` (`title` required; `slug`, `summary`, `sort_order` optional built-in integers/strings, larger `sort_order` first; put custom keys directly at top level and NEVER nest them inside `fields` or `data`).',
                'Collection & slug policy: Dataset batch import writes items into an existing collection only (never auto-creates collections—create collections in Admin first or via Page Assembly joint `{ datasets, blocks }` import). `slug` may be omitted to auto-generate cleanly; otherwise honor `on_conflict` behavior on duplicates. Use ISO8601 dates (`2026-12-22` or `2026-12-22T00:00:00Z`) for date/time text fields (e.g. `startedAt`, `lastReadAt`).'
            ];
            return {
                filename: 'datasets-schemas-ai-context.md',
                markdown: '# Walnut Datasets AI Context\n\n## Output Rules\n' +
                    rules.map(function(r) { return '- ' + r; }).join('\n') +
                    '\n\n```json\n' + JSON.stringify(payload) + '\n```\n'
            };
        }

        function parseAndValidateSchemaImportJson(rawText, schemaFields) {
            const parsed = JSON.parse(rawText);
            const items = Array.isArray(parsed)
                ? parsed
                : (parsed && typeof parsed === 'object' && Array.isArray(parsed.items) ? parsed.items : null);
            if (!Array.isArray(items) || items.length === 0) {
                throw new Error(t('datasets.import_empty_or_not_array'));
            }
            const errors = [];
            items.forEach(function(item, idx) {
                const fields = (item && (item.fields || item.data)) || item || {};
                if (!item || (!item.title && !item.name && !fields.title && !fields.name)) {
                    errors.push(t('datasets.import_err_missing_title', { row: idx + 1 }));
                }
                if (Array.isArray(schemaFields) && schemaFields.length > 0) {
                    schemaFields.forEach(function(f) {
                        const val = fields[f.key] !== undefined ? fields[f.key] : item[f.key];
                        if (f.required && (val === undefined || val === null || val === '')) {
                            errors.push(t('datasets.import_err_missing_field', { row: idx + 1, field: f.label || f.key }));
                        }
                    });
                }
            });
            return { items: items, errors: errors };
        }

        function resolveCollectionSchemaFields(col) {
            if (col && Array.isArray(col.schemaFields)) return col.schemaFields;
            const schemasData = readJsonScriptArray('dataset-schemas-data');
            const targetKey = String(col?.schema_slug || col?.schema_key || col?.schema?.slug || '').trim().toLowerCase();
            if (targetKey) {
                const match = schemasData.find(function(s) { return String(s?.slug || '').trim().toLowerCase() === targetKey; });
                if (match && Array.isArray(match.fields)) return match.fields;
            }
            if (col?.schema && Array.isArray(col.schema.fields)) return col.schema.fields;
            return [];
        }

        function validateDatasetItemList(items, schemaFields, rowPrefix) {
            const errors = [];
            (items || []).forEach(function(item, idx) {
                const fields = (item && (item.fields || item.data)) || item || {};
                const rowLabel = rowPrefix ? (rowPrefix + ' #' + (idx + 1)) : (idx + 1);
                if (!item || (!item.title && !item.name && !fields.title && !fields.name)) {
                    errors.push(t('datasets.import_err_missing_title', { row: rowLabel }));
                }
                if (Array.isArray(schemaFields) && schemaFields.length > 0) {
                    schemaFields.forEach(function(f) {
                        const val = fields[f.key] !== undefined ? fields[f.key] : item[f.key];
                        if (f.required && (val === undefined || val === null || val === '')) {
                            errors.push(t('datasets.import_err_missing_field', { row: rowLabel, field: f.label || f.key }));
                        }
                    });
                }
            });
            return errors;
        }

        function parseDatasetDynamicImportPlan(rawText) {
            const trimmed = String(rawText || '').trim();
            if (!trimmed) return null;
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                return null;
            }
            const existingCols = readJsonScriptArray('dataset-collections-data');
            const existingSchemas = readJsonScriptArray('dataset-schemas-data');
            const findCol = function(slugVal, idVal) {
                const lowSlug = String(slugVal || '').trim().toLowerCase();
                return existingCols.find(function(c) {
                    return (idVal && c.id === idVal) || (lowSlug && String(c.slug || '').trim().toLowerCase() === lowSlug);
                }) || null;
            };
            const findSchema = function(slugVal) {
                const low = String(slugVal || '').trim().toLowerCase();
                return existingSchemas.find(function(s) { return String(s?.slug || '').trim().toLowerCase() === low; }) || null;
            };

            const isCollectionBundle = function(obj) {
                if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
                if (!Array.isArray(obj.items)) return false;
                return Boolean(obj.collection_slug || obj.slug || obj.schema_key || obj.schema_slug || obj.schema);
            };

            let rawBundles = null;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.datasets)) {
                rawBundles = parsed.datasets;
            } else if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isCollectionBundle)) {
                rawBundles = parsed;
            } else if (isCollectionBundle(parsed)) {
                rawBundles = [parsed];
            }
            if (!rawBundles || rawBundles.length === 0) return { mode: 'manual', parsed: parsed };

            const bundles = rawBundles.map(function(entry) {
                const rawSlug = String(entry.collection_slug || entry.slug || entry.schema?.slug || entry.schema_slug || entry.schema_key || '').trim().toLowerCase();
                const matchedCol = findCol(rawSlug, entry.id);
                const schemaKey = String(entry.schema_slug || entry.schema_key || entry.schema?.slug || (matchedCol ? matchedCol.schema_key : '') || rawSlug).trim().toLowerCase();
                const matchedSchema = schemaKey ? findSchema(schemaKey) : null;
                const schemaFields = matchedSchema && Array.isArray(matchedSchema.fields)
                    ? matchedSchema.fields
                    : (entry.schema && Array.isArray(entry.schema.fields) ? entry.schema.fields : []);
                return {
                    action: matchedCol ? 'append' : 'create',
                    collectionId: matchedCol ? matchedCol.id : '',
                    slug: matchedCol ? matchedCol.slug : rawSlug,
                    name: matchedCol ? matchedCol.name : String(entry.collection_name || entry.name || entry.schema?.name || rawSlug || 'Imported Collection'),
                    schemaKey: schemaKey || 'default',
                    inlineSchema: (!matchedSchema && entry.schema && typeof entry.schema === 'object') ? entry.schema : null,
                    schemaFields: schemaFields,
                    items: Array.isArray(entry.items) ? entry.items : []
                };
            });
            return { mode: 'dynamic', bundles: bundles };
        }

        function syncDatasetDynamicTargetUi(rawText) {
            const banner = document.getElementById('transfer-dataset-dynamic-banner');
            const bannerText = document.getElementById('transfer-dataset-dynamic-text');
            const bannerBadge = document.getElementById('transfer-dataset-dynamic-badge');
            const selectBox = document.getElementById('transfer-dataset-target-select-box');
            const selectEl = document.getElementById('transfer-dataset-target-collection');
            const plan = parseDatasetDynamicImportPlan(rawText);

            if (!plan || plan.mode !== 'dynamic') {
                if (banner) banner.classList.add('hidden');
                if (selectBox) selectBox.classList.remove('hidden');
                return;
            }
            const bundles = plan.bundles;
            const createCnt = bundles.filter(function(b) { return b.action === 'create'; }).length;
            const appendCnt = bundles.filter(function(b) { return b.action === 'append'; }).length;
            const totalItems = bundles.reduce(function(acc, b) { return acc + b.items.length; }, 0);

            if (bundles.length === 1 && bundles[0].action === 'append' && bundles[0].collectionId && selectEl) {
                if (typeof selectEl.refresh === 'function') selectEl.refresh(bundles[0].collectionId);
                else selectEl.value = bundles[0].collectionId;
            }
            if (selectBox) selectBox.classList.add('hidden');
            if (banner && bannerText && bannerBadge) {
                if (bundles.length === 1) {
                    const b = bundles[0];
                    if (b.action === 'append') {
                        bannerText.textContent = t('datasets.import_plan_append', { name: b.name, count: b.items.length });
                        bannerBadge.textContent = t('datasets.import_badge_append');
                    } else {
                        bannerText.textContent = t('datasets.import_plan_create', { name: b.name, slug: b.slug, count: b.items.length });
                        bannerBadge.textContent = t('datasets.import_badge_create');
                    }
                } else {
                    bannerText.textContent = t('datasets.import_plan_multi', { cols: bundles.length, create: createCnt, append: appendCnt, count: totalItems });
                    bannerBadge.textContent = createCnt > 0 && appendCnt === 0
                        ? t('datasets.import_badge_create')
                        : (appendCnt > 0 && createCnt === 0 ? t('datasets.import_badge_append') : t('datasets.import_badge_mixed'));
                }
                banner.classList.remove('hidden');
            }
        }

        function validateDatasetListItems(rawText) {
            const selectEl = document.getElementById('transfer-dataset-target-collection');
            const colId = selectEl ? selectEl.value : '';
            const selectedOpt = selectEl && selectEl.querySelector
                ? Array.from(selectEl.querySelectorAll('option')).find(function(o) { return o.getAttribute('value') === colId; })
                : null;
            const rawMeta = selectedOpt ? selectedOpt.getAttribute('data-fields') : null;
            let schemaFields = [];
            if (rawMeta) {
                try {
                    const parsedMeta = JSON.parse(decodeURIComponent(rawMeta));
                    schemaFields = parsedMeta.fields || parsedMeta.schema?.fields || [];
                } catch {}
            }
            const validated = parseAndValidateSchemaImportJson(rawText, schemaFields);
            return { colId: colId, items: validated.items, errors: validated.errors };
        }

        window.__WALNUT_TRANSFER_ADAPTERS__ = window.__WALNUT_TRANSFER_ADAPTERS__ || {};
        window.__WALNUT_TRANSFER_ADAPTERS__.dataset = {
            onOpen: function() {
                const ta = document.getElementById('transfer-import-textarea');
                syncDatasetDynamicTargetUi(ta ? ta.value : '');
            },
            onInput: function(val) {
                syncDatasetDynamicTargetUi(val);
            },
            buildAiContext: function() {
                return buildDatasetListAiContext();
            },
            submitImport: async function(rawText) {
                const feedback = document.getElementById('transfer-import-feedback');
                const skipEl = document.getElementById('transfer-import-skip-conflicts');
                const onConflict = (skipEl && skipEl.checked) ? 'skip' : 'error';
                const statusMode = typeof window.getContentTransferStatusMode === 'function' ? window.getContentTransferStatusMode() : 'draft';
                const plan = parseDatasetDynamicImportPlan(rawText);

                if (plan && plan.mode === 'dynamic') {
                    const allErrors = [];
                    plan.bundles.forEach(function(b) {
                        if (!b.items.length) {
                            allErrors.push(t('datasets.import_empty_or_not_array'));
                            return;
                        }
                        const fieldsList = b.schemaFields.length > 0 ? b.schemaFields : resolveCollectionSchemaFields(b);
                        validateDatasetItemList(b.items, fieldsList, b.slug || b.name).forEach(function(e) { allErrors.push(e); });
                    });
                    if (allErrors.length > 0) {
                        if (feedback) {
                            feedback.innerHTML = '<div class="text-red-500 font-bold mb-1">' + escHtml(t('datasets.import_validation_failed', { errors: allErrors.length })) + '</div>' +
                                allErrors.map(function(e) { return '<div>&bull; ' + escHtml(e) + '</div>'; }).join('');
                        }
                        return;
                    }
                    try {
                        let totalImported = 0;
                        for (let bIdx = 0; bIdx < plan.bundles.length; bIdx++) {
                            const bundle = plan.bundles[bIdx];
                            let targetColId = bundle.collectionId;
                            if (bundle.inlineSchema && bundle.schemaKey && bundle.schemaKey !== 'default') {
                                const schemaFields = Array.isArray(bundle.inlineSchema.fields)
                                    ? bundle.inlineSchema.fields
                                    : (Array.isArray(bundle.schemaFields) ? bundle.schemaFields : []);
                                await window.walnutFetchJson('/admin/schemas/api/create', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                        title: bundle.inlineSchema.name || bundle.inlineSchema.title || bundle.name,
                                        slug: bundle.schemaKey,
                                        summary: bundle.inlineSchema.description || '',
                                        api_only: Boolean(bundle.inlineSchema.api_only),
                                        fields: schemaFields
                                    })
                                }, '');
                            }
                            if (!targetColId) {
                                const rCol = await window.walnutFetchJson('/admin/datasets/api/collections/create', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ name: bundle.name, slug: bundle.slug, schema_key: bundle.schemaKey })
                                }, t('common.save_failed'));
                                if (!rCol.ok) {
                                    if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(rCol.error || t('common.save_failed')) + '</span>';
                                    return;
                                }
                                targetColId = (rCol.data && rCol.data.data && rCol.data.data.id) || (rCol.data && rCol.data.id) || '';
                            }
                            const runRes = await runChunkedOrSinglePost({
                                items: bundle.items,
                                chunkSize: 15,
                                url: '/admin/datasets/api/batch-import',
                                fallbackError: t('datasets.import_failed'),
                                makeBody: function(slice) {
                                    return {
                                        collection_id: targetColId,
                                        on_conflict: onConflict,
                                        status_mode: statusMode,
                                        items: slice
                                    };
                                }
                            });
                            if (!runRes.ok) {
                                if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(runRes.error || t('datasets.import_failed')) + '</span>';
                                return;
                            }
                            (runRes.results || []).forEach(function(d) { totalImported += Number(d.count || 0); });
                        }
                        if (window.closeContentTransferModal) window.closeContentTransferModal();
                        if (window.showToast) window.showToast(t('datasets.import_success', { count: totalImported }), 'success');
                        if (window.refreshAdminListView) window.refreshAdminListView();
                        else window.location.reload();
                        return;
                    } catch {
                        if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(t('common.network_error')) + '</span>';
                        return;
                    }
                }

                let validated;
                try {
                    validated = validateDatasetListItems(rawText);
                } catch (err) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml((err && err.message) || t('datasets.import_invalid_json')) + '</span>';
                    return;
                }
                if (validated.errors.length > 0) {
                    if (feedback) {
                        feedback.innerHTML = '<div class="text-red-500 font-bold mb-1">' + escHtml(t('datasets.import_validation_failed', { errors: validated.errors.length })) + '</div>' +
                            validated.errors.map(function(e) { return '<div>&bull; ' + escHtml(e) + '</div>'; }).join('');
                    }
                    return;
                }
                if (!validated.colId) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(t('datasets.no_collections')) + '</span>';
                    return;
                }
                try {
                    const hasGlobalChunker = typeof window.runChunkedBatchRequest === 'function';
                    const runRes = await runChunkedOrSinglePost({
                        items: validated.items,
                        chunkSize: 15,
                        url: '/admin/datasets/api/batch-import',
                        fallbackError: t('datasets.import_failed'),
                        makeBody: function(slice) {
                            return {
                                collection_id: validated.colId,
                                on_conflict: onConflict,
                                status_mode: statusMode,
                                items: slice
                            };
                        }
                    });
                    if (!runRes.ok) {
                        if (hasGlobalChunker) {
                            if (window.closeContentTransferModal) window.closeContentTransferModal();
                        } else if (feedback) {
                            feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(runRes.error || t('datasets.import_failed')) + '</span>';
                        }
                        return;
                    }
                    let totalImported = 0;
                    (runRes.results || []).forEach(function(d) { totalImported += Number(d.count || 0); });
                    if (window.closeContentTransferModal) window.closeContentTransferModal();
                    if (window.showToast) window.showToast(t('datasets.import_success', { count: totalImported }), 'success');
                    if (window.refreshAdminListView) window.refreshAdminListView();
                    else window.location.reload();
                } catch {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500 font-bold">' + escHtml(t('common.network_error')) + '</span>';
                }
            }
        };
    }
})();
