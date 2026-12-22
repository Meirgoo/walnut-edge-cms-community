(function() {
    'use strict';

    const t = (key, params) => {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    let schemaFields = [];
    let rows = [];
    const deletedIds = [];
    let collectionId = '';
    let schemaSlug = '';
    let dragSrcIndex = null;

    function init() {
        const schemaEl = document.getElementById('collection-schema-data');
        const rowsEl = document.getElementById('collection-rows-data');
        const colIdEl = document.getElementById('collection-id');
        const slugEl = document.getElementById('collection-schema-slug');
        if (!schemaEl || !rowsEl || !slugEl) return;
        if (rowsEl.dataset && rowsEl.dataset.dceBound) return;
        if (rowsEl.dataset) rowsEl.dataset.dceBound = '1';
        deletedIds.length = 0;

        collectionId = colIdEl ? (colIdEl.value || '') : '';
        schemaSlug = slugEl.value || '';
        try { schemaFields = JSON.parse(schemaEl.textContent || '[]'); } catch { schemaFields = []; }
        try { rows = JSON.parse(rowsEl.textContent || '[]'); } catch { rows = []; }

        if (schemaFields.length === 0 && rows.length > 0) {
            const keySet = new Set();
            rows.forEach(r => {
                Object.keys(r.fields || {}).forEach(k => {
                    if (k !== 'schema_slug' && k !== 'schema_id' && k !== 'title') keySet.add(k);
                });
            });
            schemaFields = Array.from(keySet).map(k => ({ key: k, label: k, type: 'text' }));
        }

        renderHeader();
        renderBody();

        const addBtn = document.getElementById('btn-add-collection-row');
        if (addBtn) {
            addBtn.addEventListener('click', () => {
                const emptyFields = {};
                schemaFields.forEach(f => {
                    emptyFields[f.key] = f.default !== undefined ? f.default : (f.type === 'boolean' ? false : '');
                });
                rows.push({ id: '', title: '', summary: '', sort_order: 0, status: 'draft', fields: emptyFields });
                renderBody();
            });
        }

        const saveBtn = document.getElementById('btn-save-collection');
        if (saveBtn) {
            saveBtn.addEventListener('click', saveCollection);
        }

        const transferOpenBtn = document.getElementById('btn-open-collection-transfer');
        if (transferOpenBtn) {
            transferOpenBtn.addEventListener('click', () => {
                if (typeof window.openContentTransferModal === 'function') {
                    window.openContentTransferModal('dataset', 'editor', 'import');
                }
            });
        }
    }

    let parsedImportItems = null;

    const SYSTEM_SAMPLE_KEYS = new Set([
        'id', 'site_id', 'collection_id', 'schema_slug', 'schema_id',
        'created_at', 'updated_at', 'deleted_at', 'current_version_id', 'curator_id', 'status'
    ]);

    const SELF_EXPLANATORY_KEYS = new Set([
        'id', 'title', 'name', 'slug', 'url', 'link', 'href', 'image', 'image_url',
        'cover', 'avatar', 'icon', 'badge', 'tag', 'tags', 'category', 'description',
        'summary', 'content', 'markdown', 'text', 'label', 'email', 'date', 'time', 'sort_order'
    ]);

    function truncateSampleVal(val) {
        if (typeof val === 'string') {
            return val.length > 100 ? val.slice(0, 100) + '...' : val;
        }
        if (Array.isArray(val)) return val.slice(0, 2);
        return val;
    }

    function buildCollectionExportJson() {
        const colSlug = (document.getElementById('collection-slug')?.value) || schemaSlug;
        return JSON.stringify({
            collection_id: collectionId || undefined,
            collection_slug: colSlug,
            schema_slug: schemaSlug,
            items: rows.map(r => ({
                title: r.title || '',
                ...(r.slug ? { slug: r.slug } : {}),
                ...(r.summary ? { summary: r.summary } : {}),
                sort_order: Number(r.sort_order) || 0,
                fields: r.fields || {}
            }))
        }, null, 2);
    }

    window.buildCollectionAiCleanContext = function() {
        const colSlugEl = document.getElementById('collection-slug');
        const colSlug = (colSlugEl && colSlugEl.value) || schemaSlug;
        const exampleItem = { title: 'Sample Title', slug: 'sample-item' };
        const fieldsDesc = schemaFields.map(f => {
            const val = f.type === 'number' ? 1 : (f.type === 'boolean' ? false : ('<' + f.key + '>'));
            if (f.key !== 'title') exampleItem[f.key] = val;
            const out = { key: f.key, type: f.type || 'text' };
            const lbl = f.label !== undefined ? String(f.label).trim() : '';
            if (lbl && lbl !== f.key && !SELF_EXPLANATORY_KEYS.has(f.key)) {
                out.label = lbl.length > 40 ? lbl.slice(0, 40) : lbl;
            }
            if (f.required === true) out.required = true;
            if (Array.isArray(f.options) && f.options.length > 0) out.options = f.options;
            return out;
        });
        const existingSlugs = Array.from(new Set(
            (Array.isArray(rows) ? rows : []).map(r => String(r?.slug || '').trim()).filter(Boolean)
        )).slice(0, 50);
        const payload = {
            schema_slug: schemaSlug,
            fields: fieldsDesc,
            collection_slug: colSlug,
            target_collection_slug: colSlug,
            existing_slugs: existingSlugs
        };
        const validSamples = (Array.isArray(rows) ? rows : []).filter(r =>
            r && (r.id || r.title || Object.values(r.fields || {}).some(v => v !== '' && v !== undefined && v !== null))
        );
        if (validSamples.length > 0) {
            payload.reference_items = validSamples.slice(0, 2).map(row => {
                const sample = {};
                if (row.title) sample.title = truncateSampleVal(row.title);
                if (row.slug) sample.slug = row.slug;
                if (row.summary) sample.summary = truncateSampleVal(row.summary);
                const rawFields = (row.fields && typeof row.fields === 'object') ? row.fields : {};
                Object.keys(rawFields).forEach(k => {
                    if (SYSTEM_SAMPLE_KEYS.has(k)) return;
                    if (sample[k] === undefined && rawFields[k] !== undefined && rawFields[k] !== '') {
                        sample[k] = truncateSampleVal(rawFields[k]);
                    }
                });
                return sample;
            });
        } else {
            payload.example_output = [exampleItem];
        }
        const rules = [
            'Output ONLY a flat raw JSON array matching the schema (no markdown fences): `[{"title":"...","slug":"...","<field_key>":"..."}]` (`title` required; `slug`/`summary`/`sort_order` optional built-in, larger `sort_order` first; put custom keys matching `fields[].key` directly at item top level and NEVER nest them under `fields` or `data`; do not duplicate `title` in custom fields).',
            'Collection & slug policy: Writes items into this existing collection (`target_collection_slug`) ONLY and never auto-creates collections (create new collections in Admin first or via Page Assembly joint `{ datasets, blocks }` import). Omit `slug` to auto-generate, or avoid colliding with `existing_slugs` unless intentionally updating under `on_conflict` skip/overwrite. Use ISO8601 dates (`2026-12-22` or `2026-12-22T00:00:00Z`) for date/time text fields (e.g. `startedAt`, `lastReadAt`).'
        ];
        if (payload.reference_items) {
            rules.push('Match format, conventions, and language of `reference_items`.');
        }
        return '# Walnut Dataset AI Cleaning Context\n\n' +
            '## Output Rules\n' +
            rules.map(r => '- ' + r).join('\n') + '\n\n' +
            '```json\n' + JSON.stringify(payload) + '\n```\n';
    };

    window.unwrapCollectionImportPayload = function(parsed) {
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) return parsed.items;
        return null;
    };

    async function executeCollectionBatchImport(opts) {
        const items = opts.items;
        if (!Array.isArray(items) || items.length === 0) return;
        const btn = opts.btn || null;
        const feedback = opts.feedback || null;
        if (btn) btn.disabled = true;

        try {
            let totalImported = 0;
            let totalSkipped = 0;
            for (let i = 0; i < items.length; i += 10) {
                const slice = items.slice(i, i + 10);
                const r = await window.walnutFetchJson('/admin/datasets/api/batch-import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        collection_id: collectionId || undefined,
                        schema_slug: schemaSlug,
                        on_conflict: opts.onConflict,
                        clear_existing: Boolean(opts.isOverwrite && i === 0),
                        items: slice
                    })
                }, t('datasets.import_failed'));
                if (!r.ok) {
                    const errMsg = r.error || t('datasets.import_failed');
                    if (feedback) feedback.innerHTML = `<span class="text-red-500 font-bold">${window.escapeAdminHtml(errMsg)}</span>`;
                    if (window.showToast) window.showToast(errMsg, 'error');
                    if (btn) btn.disabled = false;
                    return;
                }
                totalImported += Number(r.data.count || 0);
                totalSkipped += Number(r.data.skippedCount || 0);
            }
            const okMsg = totalSkipped > 0
                ? t('datasets.import_success_with_skipped', { count: totalImported, skipped: totalSkipped })
                : t('datasets.import_success', { count: totalImported });
            if (typeof opts.onSuccess === 'function') opts.onSuccess();
            if (window.showToast) window.showToast(okMsg, 'success');
            setTimeout(() => window.location.reload(), 500);
        } catch {
            if (window.showToast) window.showToast(t('common.network_error'), 'error');
            if (btn) btn.disabled = false;
        }
    }

    function renderHeader() {
        const headTr = document.getElementById('collection-table-head');
        if (!headTr) return;
        headTr.innerHTML = '';
        const makeTh = (cls, text) => {
            const th = document.createElement('th');
            th.className = cls;
            th.textContent = text;
            return th;
        };
        headTr.appendChild(makeTh('w-10 px-3 py-3 text-center', '#'));
        headTr.appendChild(makeTh('px-4 py-3 min-w-[160px]', t('datasets.col_title') || 'Title'));
        headTr.appendChild(makeTh('w-24 px-3 py-3 text-center', t('datasets.col_sort_order') || 'Weight'));
        schemaFields.forEach(f => {
            if (f.key === 'title') return;
            headTr.appendChild(makeTh('px-4 py-3 min-w-[140px]', f.label || f.key));
        });
        headTr.appendChild(makeTh('w-24 px-3 py-3 text-center', t('common.col_status') || 'Status'));
        headTr.appendChild(makeTh('w-16 px-3 py-3 text-center', t('datasets.col_actions') || 'Actions'));
    }

    function renderBody() {
        const tbody = document.getElementById('collection-table-body');
        if (!tbody) return;
        tbody.innerHTML = '';

        if (rows.length === 0) {
            const emptyTr = document.createElement('tr');
            const colSpan = 5 + schemaFields.filter(f => f.key !== 'title').length;
            emptyTr.innerHTML = `<td colspan="${colSpan}" class="px-6 py-10 text-center text-stone-400 text-xs">${t('datasets.empty') || 'No items'}</td>`;
            tbody.appendChild(emptyTr);
            return;
        }

        rows.forEach((row, idx) => {
            const tr = document.createElement('tr');
            tr.className = 'h-11 hover:bg-stone-50/70 dark:hover:bg-stone-700/30 transition-colors duration-75 ease-out';
            tr.setAttribute('draggable', 'true');
            tr.dataset.index = String(idx);

            tr.addEventListener('dragstart', (e) => {
                dragSrcIndex = idx;
                tr.classList.add('opacity-50');
                if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
            });
            tr.addEventListener('dragend', () => {
                tr.classList.remove('opacity-50');
            });
            tr.addEventListener('dragover', (e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            });
            tr.addEventListener('drop', (e) => {
                e.preventDefault();
                if (dragSrcIndex !== null && dragSrcIndex !== idx) {
                    const moved = rows.splice(dragSrcIndex, 1)[0];
                    rows.splice(idx, 0, moved);
                    renderBody();
                }
                dragSrcIndex = null;
            });

            const tdDrag = document.createElement('td');
            tdDrag.className = 'px-3 py-2 text-center cursor-grab text-stone-400 hover:text-stone-600 dark:hover:text-stone-200';
            tdDrag.innerHTML = '<span class="material-symbols-outlined text-[16px]">drag_indicator</span>';
            tr.appendChild(tdDrag);

            const tdTitle = document.createElement('td');
            tdTitle.className = 'px-3 py-1.5';
            const titleInput = document.createElement('input');
            titleInput.type = 'text';
            titleInput.value = row.title || '';
            titleInput.className = 'w-full bg-transparent border border-transparent hover:border-[var(--admin-border)] focus:border-[var(--admin-accent)] focus:bg-[var(--admin-surface)] rounded-lg px-2.5 py-1 text-xs font-bold text-[var(--admin-text)] outline-none transition-colors duration-75 overflow-hidden text-ellipsis whitespace-nowrap';
            titleInput.addEventListener('input', (e) => { rows[idx].title = e.target.value; });
            tdTitle.appendChild(titleInput);
            tr.appendChild(tdTitle);

            const tdSort = document.createElement('td');
            tdSort.className = 'px-2 py-1.5';
            const sortInput = document.createElement('input');
            sortInput.type = 'number';
            sortInput.step = '1';
            sortInput.value = String(Number(row.sort_order) || 0);
            sortInput.className = 'w-full bg-transparent border border-transparent hover:border-[var(--admin-border)] focus:border-[var(--admin-accent)] focus:bg-[var(--admin-surface)] rounded-lg px-2 py-1 text-xs font-mono text-center text-[var(--admin-text)] outline-none transition-colors duration-75';
            sortInput.addEventListener('input', (e) => { rows[idx].sort_order = e.target.value === '' ? 0 : (Number(e.target.value) || 0); });
            tdSort.appendChild(sortInput);
            tr.appendChild(tdSort);

            schemaFields.forEach(f => {
                if (f.key === 'title') return;
                const td = document.createElement('td');
                td.className = 'px-3 py-1.5';
                const val = row.fields ? row.fields[f.key] : '';

                if (f.type === 'boolean') {
                    td.className = 'px-3 py-1.5 text-center';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = Boolean(val);
                    cb.className = 'w-4 h-4 rounded border-stone-300 dark:border-stone-600 text-amber-600 cursor-pointer accent-amber-600';
                    cb.addEventListener('change', (e) => {
                        if (!rows[idx].fields) rows[idx].fields = {};
                        rows[idx].fields[f.key] = e.target.checked;
                    });
                    td.appendChild(cb);
                } else {
                    const inp = document.createElement('input');
                    inp.type = f.type === 'number' ? 'number' : 'text';
                    inp.value = val !== undefined && val !== null ? String(val) : '';
                    inp.className = 'w-full bg-transparent border border-transparent hover:border-[var(--admin-border)] focus:border-[var(--admin-accent)] focus:bg-[var(--admin-surface)] rounded-lg px-2.5 py-1 text-xs font-mono text-[var(--admin-text)] outline-none transition-colors duration-75 overflow-hidden text-ellipsis whitespace-nowrap';
                    inp.title = inp.value;
                    inp.addEventListener('input', (e) => {
                        if (!rows[idx].fields) rows[idx].fields = {};
                        rows[idx].fields[f.key] = f.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value;
                    });
                    td.appendChild(inp);
                }
                tr.appendChild(td);
            });

            const tdStatus = document.createElement('td');
            tdStatus.className = 'px-3 py-1.5 text-center';
            const curStatus = row.status === 'published' ? 'published' : 'draft';
            rows[idx].status = curStatus;
            const statusBtn = document.createElement('button');
            statusBtn.type = 'button';
            statusBtn.className = (curStatus === 'published' ? 'list-pill list-pill-published' : 'list-pill list-pill-draft') + ' cursor-pointer';
            statusBtn.textContent = curStatus === 'published'
                ? (t('common.status_published') || 'Published')
                : (t('common.status_draft') || 'Draft');
            statusBtn.addEventListener('click', () => {
                rows[idx].status = rows[idx].status === 'published' ? 'draft' : 'published';
                renderBody();
            });
            tdStatus.appendChild(statusBtn);
            tr.appendChild(tdStatus);

            const tdAct = document.createElement('td');
            tdAct.className = 'px-3 py-2 text-center';
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'p-1 rounded-lg text-stone-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/50 transition-colors duration-75 cursor-pointer';
            delBtn.innerHTML = '<span class="material-symbols-outlined text-[16px]">delete</span>';
            delBtn.addEventListener('click', () => {
                if (rows[idx].id) deletedIds.push(rows[idx].id);
                rows.splice(idx, 1);
                renderBody();
            });
            tdAct.appendChild(delBtn);
            tr.appendChild(tdAct);

            tbody.appendChild(tr);
        });
    }

    async function saveCollection() {
        const btn = document.getElementById('btn-save-collection');
        if (btn) btn.disabled = true;
        try {
            let activeColId = collectionId || undefined;
            const totalBatches = Math.max(1, Math.ceil(Math.max(rows.length, deletedIds.length) / 15));
            for (let b = 0; b < totalBatches; b++) {
                const rowSlice = rows.slice(b * 15, (b + 1) * 15);
                const delSlice = deletedIds.slice(b * 15, (b + 1) * 15);
                const r = await window.walnutFetchJson('/admin/datasets/api/collection-save', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        collection_id: activeColId,
                        schema_slug: schemaSlug,
                        rows: rowSlice,
                        deleted_ids: delSlice
                    })
                }, t('common.error'));
                if (!r.ok) {
                    if (window.showToast) window.showToast(r.error || t('common.error') || 'Error', 'error');
                    return;
                }
                if (r.data && r.data.data && r.data.data.collectionId) {
                    activeColId = r.data.data.collectionId;
                }
            }
            if (window.showToast) window.showToast(t('datasets.save_collection_success') || 'Saved!', 'success');
            setTimeout(() => window.location.reload(), 500);
        } catch (err) {
            if (window.showToast) window.showToast(err.message || 'Error', 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function parseAndValidateCollectionItems(rawText) {
        if (!String(rawText || '').trim()) {
            return { items: [], errorHtml: '<span class="text-red-500 font-bold">' + t('datasets.import_empty_or_not_array') + '</span>' };
        }
        try {
            const parsed = JSON.parse(rawText);
            const items = window.unwrapCollectionImportPayload(parsed);
            if (!Array.isArray(items) || items.length === 0) {
                throw new Error(t('datasets.import_empty_or_not_array'));
            }
            const errors = [];
            items.forEach((item, idx) => {
                if (!item || typeof item !== 'object' || Array.isArray(item)) {
                    errors.push(`#${idx + 1}: invalid object`);
                    return;
                }
                const fields = item.fields || item.data || item;
                if (!item.title && !item.name && !fields.title && !fields.name) {
                    errors.push(t('datasets.import_err_missing_title', { row: idx + 1 }));
                }
                schemaFields.forEach(f => {
                    const resolvedVal = fields[f.key] !== undefined ? fields[f.key] : item[f.key];
                    if (f.required && (resolvedVal === undefined || resolvedVal === null || resolvedVal === '')) {
                        errors.push(t('datasets.import_err_missing_field', { row: idx + 1, field: f.label || f.key }));
                    }
                });
            });
            if (errors.length > 0) {
                const errList = errors.map(e => `<div>&bull; ${window.escapeAdminHtml(e)}</div>`).join('');
                return {
                    items: [],
                    errorHtml: `<div class="text-red-500 font-bold mb-1">${t('datasets.import_validation_failed', { errors: errors.length })}</div><div class="max-h-24 overflow-y-auto text-red-400 space-y-0.5">${errList}</div>`
                };
            }
            return { items: items, errorHtml: '' };
        } catch (err) {
            const safeMsg = window.escapeAdminHtml(err.message || t('datasets.import_invalid_json'));
            return { items: [], errorHtml: `<span class="text-red-500 font-bold">${safeMsg}</span>` };
        }
    }

    window.__WALNUT_TRANSFER_ADAPTERS__ = window.__WALNUT_TRANSFER_ADAPTERS__ || {};
    window.__WALNUT_TRANSFER_ADAPTERS__.dataset = {
        buildEditorExportPayload: function() {
            const colSlug = (document.getElementById('collection-slug')?.value) || schemaSlug || 'collection';
            return {
                filename: colSlug + '.json',
                data: buildCollectionExportJson()
            };
        },
        buildAiContext: function() {
            const colSlug = (document.getElementById('collection-slug')?.value) || schemaSlug || 'collection';
            return {
                filename: colSlug + '-ai-cleaning.md',
                markdown: window.buildCollectionAiCleanContext()
            };
        },
        submitImport: async function(rawText, _ctxMode, writeMode) {
            const feedback = document.getElementById('transfer-import-feedback');
            const validation = parseAndValidateCollectionItems(rawText);
            if (validation.errorHtml) {
                if (feedback) feedback.innerHTML = validation.errorHtml;
                return;
            }
            parsedImportItems = validation.items;
            const skipEl = document.getElementById('transfer-import-skip-conflicts');
            await executeCollectionBatchImport({
                items: parsedImportItems,
                onConflict: (skipEl && skipEl.checked) ? 'skip' : 'error',
                isOverwrite: writeMode === 'overwrite',
                feedback,
                onSuccess: function() {
                    if (window.closeContentTransferModal) window.closeContentTransferModal();
                }
            });
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
    if (typeof document.addEventListener === 'function') {
        document.addEventListener('htmx:afterSettle', init);
    }
})();
