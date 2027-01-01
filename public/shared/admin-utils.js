(function() {
    'use strict';

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function t(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    }

    async function fetchJson(url, options, fallbackError) {
        try {
            const res = await fetch(url, options);
            const rawText = await res.text();
            let data = null;
            if (rawText) {
                try { data = JSON.parse(rawText); } catch {}
            }
            const ok = res.ok && (!data || data.success !== false);
            return {
                ok: ok,
                status: res.status,
                data: data || {},
                rawText: rawText,
                error: (data && data.error) || (!res.ok ? (res.statusText || ('HTTP ' + res.status)) : '') || fallbackError || ''
            };
        } catch (err) {
            return {
                ok: false,
                status: 0,
                data: {},
                rawText: '',
                error: (err && err.message) || t('common.network_error') || fallbackError || 'Network error'
            };
        }
    }

    function getUserTimezone() {
        return (
            (document.body && document.body.getAttribute('data-user-tz')) ||
            (document.getElementById('admin-sidebar') && document.getElementById('admin-sidebar').getAttribute('data-user-tz')) ||
            'UTC'
        );
    }

    function parseUtcDateClient(rawDt) {
        if (!rawDt) return null;
        if (rawDt instanceof Date) return Number.isNaN(rawDt.getTime()) ? null : rawDt;
        const raw = String(rawDt).trim();
        if (!raw) return null;
        const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(?:\.\d+)?)?$/.test(raw)
            ? raw.replace(' ', 'T') + 'Z'
            : raw;
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? null : d;
    }

    function formatSiteDateTimeClient(rawDt) {
        if (!rawDt) return '-';
        const d = parseUtcDateClient(rawDt);
        if (!d) return String(rawDt);
        const tz = getUserTimezone();
        const loc = (document.documentElement && document.documentElement.lang) || 'zh-CN';
        try {
            return new Intl.DateTimeFormat(loc, {
                timeZone: tz,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false
            }).format(d);
        } catch {
            return d.toLocaleString(loc);
        }
    }

    function formatDateTimeLocalClient(rawDt) {
        if (!rawDt) return '';
        const raw = String(rawDt).trim();
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) return raw;
        const d = parseUtcDateClient(raw);
        if (!d) return '';
        const tz = getUserTimezone();
        try {
            const parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: tz,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hourCycle: 'h23'
            }).formatToParts(d);
            const pick = function(tp) {
                const hit = parts.find(function(p) { return p.type === tp; });
                return hit ? hit.value : '';
            };
            const hr = pick('hour');
            return pick('year') + '-' + pick('month') + '-' + pick('day') + 'T' + (hr === '24' ? '00' : hr) + ':' + pick('minute');
        } catch {
            return d.toISOString().slice(0, 16);
        }
    }

    async function refreshVcsPanelFromCurrentPage(targetUrl) {
        const fetchUrl = targetUrl || window.location.href;
        if (!fetchUrl || typeof fetch !== 'function') return;
        try {
            const res = await fetch(fetchUrl, { headers: { 'Accept': 'text/html' } });
            if (!res.ok) return;
            const html = await res.text();
            if (!html) return;
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const nextVcsData = doc.getElementById('vcs-versions-data');
            const curVcsData = document.getElementById('vcs-versions-data');
            if (nextVcsData && curVcsData) {
                curVcsData.textContent = nextVcsData.textContent;
                try {
                    (window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {}).vcsVersionsMap = JSON.parse(curVcsData.textContent || '{}');
                } catch {}
            }
            const nextList = doc.getElementById('vcs-versions-list');
            const curList = document.getElementById('vcs-versions-list');
            if (nextList && curList) curList.innerHTML = nextList.innerHTML;
            const nextCount = doc.getElementById('vcs-versions-count');
            const curCount = document.getElementById('vcs-versions-count');
            if (nextCount && curCount) curCount.textContent = nextCount.textContent;
            const nextBadge = doc.getElementById('dataset-version-badge');
            const curBadge = document.getElementById('dataset-version-badge');
            if (nextBadge && curBadge) curBadge.textContent = nextBadge.textContent;
        } catch {}
    }

    function captureFormDraftFields(form, skipNames) {
        const skipSet = new Set(skipNames || ['expected_version_id', 'is_edit', 'id', 'dataset_id', 'commit_message']);
        const out = {};
        if (!form || !form.elements) return out;
        Array.from(form.elements).forEach(function(el) {
            if (!el || !el.name || skipSet.has(el.name)) return;
            if (el.type === 'checkbox') {
                out[el.name] = !!el.checked;
            } else if (el.type === 'radio') {
                if (el.checked) out[el.name] = el.value;
            } else {
                out[el.name] = el.value == null ? '' : String(el.value);
            }
        });
        return out;
    }

    function applyFormDraftFields(form, fieldMap) {
        if (!form || !form.elements || !fieldMap || typeof fieldMap !== 'object') return;
        Array.from(form.elements).forEach(function(el) {
            if (!el || !el.name || !(el.name in fieldMap)) return;
            const val = fieldMap[el.name];
            if (el.type === 'checkbox') {
                el.checked = Boolean(val === true || val === 'true' || val === '1' || val === 1);
            } else if (el.type === 'radio') {
                el.checked = String(el.value) === String(val);
            } else {
                el.value = val == null ? '' : String(val);
            }
        });
    }

    function createLocalDraftManager(config) {
        let ready = false;
        let dirty = false;
        let destroyed = false;
        let baseline = null;
        let timer = null;
        let boundForm = null;

        function formatTime(ts) {
            try {
                return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            } catch {
                return '';
            }
        }

        function getForm() {
            return document.getElementById(config.formId);
        }

        function getKey() {
            return config.getKey();
        }

        function getNewKey() {
            return typeof config.getNewKey === 'function' ? config.getNewKey() : '';
        }

        function capture(targetForm) {
            const form = targetForm || getForm();
            const base = captureFormDraftFields(form, config.skipNames);
            return typeof config.captureExtra === 'function'
                ? Object.assign(base, config.captureExtra(form) || {})
                : base;
        }

        function serialize(val) {
            if (val === null || val === undefined || typeof val !== 'object') {
                return JSON.stringify(val);
            }
            if (Array.isArray(val)) {
                return '[' + val.map(serialize).join(',') + ']';
            }
            const keys = Object.keys(val).sort();
            return '{' + keys.map(function(k) {
                return JSON.stringify(k) + ':' + serialize(val[k]);
            }).join(',') + '}';
        }

        function updateStatusUi(savedAtTs) {
            if (destroyed) return;
            const el = document.getElementById(config.statusId || 'editor-local-draft-status');
            if (!el) return;
            if (savedAtTs && dirty) {
                el.textContent = t('editor.local_draft_saved', { time: formatTime(savedAtTs) });
                el.classList.remove('hidden');
            } else {
                el.textContent = '';
                el.classList.add('hidden');
            }
        }

        function clearStored() {
            try { localStorage.removeItem(getKey()); } catch {}
        }

        function flush() {
            if (destroyed || !ready) return;
            const form = getForm();
            if (!form || !boundForm || form !== boundForm || !form.isConnected) return;
            const current = capture(form);
            if (baseline !== null && serialize(current) === serialize(baseline)) {
                dirty = false;
                clearStored();
                updateStatusUi(0);
                return;
            }
            const now = Date.now();
            dirty = true;
            try {
                localStorage.setItem(getKey(), JSON.stringify({
                    v: 2,
                    savedAt: now,
                    fields: current
                }));
            } catch {}
            updateStatusUi(now);
        }

        function schedule() {
            if (destroyed || !ready) return;
            const form = getForm();
            if (!form || !boundForm || form !== boundForm || !form.isConnected) return;
            const current = capture(form);
            dirty = !(baseline !== null && serialize(current) === serialize(baseline));
            if (timer) clearTimeout(timer);
            timer = setTimeout(flush, 450);
        }

        function destroy() {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            destroyed = true;
            ready = false;
            if (boundForm) {
                boundForm.removeEventListener('input', schedule);
                boundForm.removeEventListener('change', schedule);
            }
            if (window.__walnutActiveDraftManager === managerApi) {
                window.__walnutActiveDraftManager = null;
                window.__walnutActiveDraftFlush = null;
                window.__walnutActiveDraftForm = null;
                window.__walnutActiveDraftDestroy = null;
            }
            boundForm = null;
        }

        function markClean() {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            clearStored();
            const nk = getNewKey();
            if (nk) {
                try { localStorage.removeItem(nk); } catch {}
            }
            if (!destroyed) {
                baseline = capture(boundForm);
            }
            dirty = false;
            document.getElementById(config.bannerId || 'editor-local-draft-banner')?.classList.add('hidden');
            updateStatusUi(0);
        }

        function restore() {
            let parsed = null;
            try {
                const raw = localStorage.getItem(getKey());
                if (raw) parsed = JSON.parse(raw);
            } catch {}
            if (!parsed || typeof parsed !== 'object') {
                document.getElementById(config.bannerId || 'editor-local-draft-banner')?.classList.add('hidden');
                return;
            }
            const form = getForm();
            const fields = parsed.fields && typeof parsed.fields === 'object' ? parsed.fields : parsed;
            if (typeof config.beforeApply === 'function') config.beforeApply(fields, form);
            applyFormDraftFields(form, fields);
            if (typeof config.afterApply === 'function') config.afterApply(fields, form);
            dirty = !(baseline !== null && serialize(capture()) === serialize(baseline));
            updateStatusUi(parsed.savedAt || Date.now());
            document.getElementById(config.bannerId || 'editor-local-draft-banner')?.classList.add('hidden');
            if (window.showToast) window.showToast(t('editor.local_draft_restored'), 'success');
        }

        function discard() {
            clearStored();
            document.getElementById(config.bannerId || 'editor-local-draft-banner')?.classList.add('hidden');
            dirty = !(baseline !== null && serialize(capture()) === serialize(baseline));
            if (!dirty) updateStatusUi(0);
        }

        function init() {
            const form = getForm();
            if (!form || form.dataset.localDraftBound === '1') return;
            if (typeof window.__walnutActiveDraftDestroy === 'function') {
                window.__walnutActiveDraftDestroy();
            }
            destroyed = false;
            boundForm = form;
            form.dataset.localDraftBound = '1';
            baseline = capture(form);
            dirty = false;
            ready = true;

            let saved = null;
            try {
                const raw = localStorage.getItem(getKey());
                if (raw) saved = JSON.parse(raw);
            } catch {}
            if (saved && typeof saved === 'object') {
                const savedFields = saved.fields && typeof saved.fields === 'object' ? saved.fields : saved;
                if (serialize(savedFields) !== serialize(baseline)) {
                    const banner = document.getElementById(config.bannerId || 'editor-local-draft-banner');
                    const bannerText = document.getElementById(config.bannerTextId || 'editor-local-draft-banner-text');
                    if (banner && bannerText) {
                        bannerText.textContent = t('editor.local_draft_found', { time: formatTime(saved.savedAt || Date.now()) });
                        banner.classList.remove('hidden');
                    }
                } else {
                    clearStored();
                }
            }

            form.addEventListener('input', schedule);
            form.addEventListener('change', schedule);
            window.restoreEditorLocalDraft = restore;
            window.discardEditorLocalDraft = discard;

            if (window.__walnutEditorBeforeUnload) {
                window.removeEventListener('beforeunload', window.__walnutEditorBeforeUnload);
            }
            window.__walnutEditorBeforeUnload = function(e) {
                if (destroyed || !boundForm || !boundForm.isConnected) return;
                if (!dirty) return;
                flush();
                e.preventDefault();
                e.returnValue = '';
            };
            window.addEventListener('beforeunload', window.__walnutEditorBeforeUnload);
            window.__walnutActiveDraftManager = managerApi;
            window.__walnutActiveDraftForm = boundForm;
            window.__walnutActiveDraftFlush = function() {
                if (!destroyed && boundForm && boundForm.isConnected && dirty) flush();
            };
            window.__walnutActiveDraftDestroy = destroy;
            if (!window.__walnutEditorHtmxFlushBound && typeof document.addEventListener === 'function') {
                window.__walnutEditorHtmxFlushBound = true;
                document.addEventListener('htmx:beforeRequest', function() {
                    if (typeof window.__walnutActiveDraftFlush === 'function') {
                        window.__walnutActiveDraftFlush();
                    }
                });
                document.addEventListener('htmx:beforeCleanupElement', function(evt) {
                    const target = evt && evt.detail && evt.detail.elt;
                    const activeForm = window.__walnutActiveDraftForm;
                    if (!target || !activeForm) return;
                    if (target === activeForm || (typeof target.contains === 'function' && target.contains(activeForm))) {
                        if (typeof window.__walnutActiveDraftFlush === 'function') {
                            window.__walnutActiveDraftFlush();
                        }
                        if (typeof window.__walnutActiveDraftDestroy === 'function') {
                            window.__walnutActiveDraftDestroy();
                        }
                    }
                });
            }
        }

        const managerApi = { init, schedule, flush, markClean, restore, discard, destroy };
        return managerApi;
    }

    const SCHEMA_INPUT_TYPES = new Set(['text', 'url', 'number', 'email', 'password', 'date', 'tel']);

    function renderSchemaFormFields(fields, valuesMap, opts) {
        const list = Array.isArray(fields) ? fields : [];
        const options = opts || {};
        if (list.length === 0) return options.emptyHtml || '';
        const vals = valuesMap && typeof valuesMap === 'object' ? valuesMap : {};
        const namePrefix = options.namePrefix != null ? options.namePrefix : '';
        const idPrefix = options.idPrefix != null ? options.idPrefix : '';
        const baseCls = options.inputClass || 'w-full bg-stone-50 dark:bg-stone-950 border border-stone-300 dark:border-stone-700 rounded-xl px-3 py-2 text-xs text-stone-800 dark:text-stone-100 focus:border-stone-900 dark:focus:border-amber-500 outline-none';
        const labelCls = options.labelClass || 'block text-xs font-bold text-stone-700 dark:text-stone-300 mb-1';

        return list.map(function(f) {
            if (!f || typeof f !== 'object') return '';
            const rawKey = String(f.key || f.name || '').trim();
            if (!rawKey) return '';
            const safeKey = escapeHtml(rawKey);
            const safeLabel = escapeHtml(f.label || rawKey);
            const safePh = escapeHtml(f.placeholder || '');
            const reqMark = f.required ? '<span class="text-red-500 font-bold ml-0.5">*</span>' : '';
            const reqAttr = f.required ? 'required' : '';
            const fieldId = (idPrefix || 'field_') + safeKey;
            const fieldName = namePrefix + safeKey;
            const rawVal = vals[rawKey] !== undefined ? vals[rawKey] : (f.default !== undefined && f.default !== null ? f.default : '');
            const safeVal = escapeHtml(rawVal);

            if (f.type === 'textarea') {
                return '<div><label class="' + labelCls + '" for="' + fieldId + '">' + safeLabel + reqMark + '</label>' +
                    '<textarea id="' + fieldId + '" name="' + fieldName + '" ' + reqAttr + ' placeholder="' + safePh + '" class="' + baseCls + ' h-24 resize-none leading-relaxed">' + safeVal + '</textarea></div>';
            }
            if (f.type === 'select' && Array.isArray(f.options)) {
                const optHtml = f.options.map(function(opt) {
                    const oVal = opt && typeof opt === 'object' ? (opt.value != null ? opt.value : (opt.label || '')) : opt;
                    const oLbl = opt && typeof opt === 'object' ? (opt.label || opt.value || '') : opt;
                    const selAttr = String(oVal) === String(rawVal) ? ' selected' : '';
                    return '<option value="' + escapeHtml(oVal) + '"' + selAttr + '>' + escapeHtml(oLbl) + '</option>';
                }).join('');
                return '<div><label class="' + labelCls + '" for="' + fieldId + '">' + safeLabel + reqMark + '</label>' +
                    '<edge-select id="' + fieldId + '" name="' + fieldName + '" class="' + baseCls + ' p-2.5 font-semibold">' + optHtml + '</edge-select></div>';
            }
            if (f.type === 'boolean') {
                const isChk = rawVal === true || rawVal === 'true' || rawVal === 1 || rawVal === '1';
                return '<div class="flex items-center space-x-2 pt-2"><input type="checkbox" id="' + fieldId + '" name="' + fieldName + '" value="true" ' + (isChk ? 'checked' : '') + ' class="rounded text-amber-600 focus:ring-0 cursor-pointer w-4 h-4" /><label for="' + fieldId + '" class="text-xs font-bold text-stone-700 dark:text-stone-300 cursor-pointer">' + safeLabel + reqMark + '</label></div>';
            }
            const safeType = SCHEMA_INPUT_TYPES.has(String(f.type || '')) ? String(f.type) : 'text';
            return '<div><label class="' + labelCls + '" for="' + fieldId + '">' + safeLabel + reqMark + '</label>' +
                '<input type="' + safeType + '" id="' + fieldId + '" name="' + fieldName + '" ' + reqAttr + ' value="' + safeVal + '" placeholder="' + safePh + '" class="' + baseCls + '" /></div>';
        }).join('');
    }

    function normalizeFolderPath(raw) {
        const cleaned = String(raw || '').replace(/\\/g, '/').replace(/[\x00-\x1f<>"]/g, '').trim();
        if (!cleaned || cleaned === '/') return '';
        return cleaned.split('/').map(function(s) { return s.trim(); }).filter(function(s) { return s && s !== '.' && s !== '..'; }).slice(0, 10).join('/');
    }

    function parentFolderPath(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? '' : norm.slice(0, idx);
    }

    function folderBaseName(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? norm : norm.slice(idx + 1);
    }

    function expandFolderPaths(folders, assets) {
        const set = new Set();
        const addPath = function(raw) {
            const norm = normalizeFolderPath(raw);
            if (!norm) return;
            let acc = '';
            norm.split('/').forEach(function(seg) {
                acc = acc ? (acc + '/' + seg) : seg;
                set.add(acc);
            });
        };
        (folders || []).forEach(addPath);
        (assets || []).forEach(function(a) { addPath(a && a.folder); });
        return Array.from(set).sort(function(a, b) { return a.localeCompare(b); });
    }

    const SHORTCUT_CODE_MAP = {
        Space: 'space',
        Slash: '/',
        Backslash: '\\',
        Period: '.',
        Comma: ',',
        Semicolon: ';',
        Quote: "'",
        Backquote: '`',
        Minus: '-',
        Equal: '=',
        BracketLeft: '[',
        BracketRight: ']',
        Enter: 'enter',
        Tab: 'tab',
        Backspace: 'backspace',
        Delete: 'delete',
        ArrowUp: 'up',
        ArrowDown: 'down',
        ArrowLeft: 'left',
        ArrowRight: 'right'
    };

    // Normalize via e.code to avoid macOS Option+letter producing special characters.
    function normalizeEventKey(e) {
        const code = (e && e.code) || '';
        if (/^Key([A-Z])$/.test(code)) return code.slice(3).toLowerCase();
        if (/^Digit([0-9])$/.test(code)) return code.slice(5);
        if (/^Numpad([0-9])$/.test(code)) return code.slice(6);
        if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
        if (SHORTCUT_CODE_MAP[code]) return SHORTCUT_CODE_MAP[code];
        const rawKey = ((e && e.key) || '').toLowerCase();
        return rawKey === ' ' ? 'space' : rawKey;
    }

    function parseLocalDatetimeInputMs(rawVal) {
        const s = String(rawVal || '').trim();
        if (!s) return NaN;
        if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return Date.parse(s);
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
        if (!m) return Date.parse(s);
        const wallUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
        const tz = getUserTimezone();
        const offM = String(tz || 'UTC').trim().match(/^([+-])(\d{2}):(\d{2})$/);
        if (offM) {
            const sign = offM[1] === '-' ? -1 : 1;
            const offMin = sign * (Number(offM[2]) * 60 + Number(offM[3]));
            return wallUtc - offMin * 60000;
        }
        if (tz === 'UTC' || tz === 'GMT') return wallUtc;
        try {
            const d = new Date(wallUtc);
            const fmt = new Intl.DateTimeFormat('en-CA', {
                timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
            }).formatToParts(d);
            const g = function(tp) { return Number((fmt.find(function(p) { return p.type === tp; }) || {}).value || 0); };
            const guessWall = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') === 24 ? 0 : g('hour'), g('minute'), g('second'));
            return wallUtc - (guessWall - wallUtc);
        } catch {
            return Date.parse(s);
        }
    }

    function bindPublishScheduleSync(config) {
        const cfg = config || {};
        const form = document.getElementById(cfg.formId);
        const btn = document.getElementById(cfg.buttonId);
        if (!form || !btn) return null;
        const labelSpan = btn.querySelector('span:last-child') || btn;
        if (!btn.dataset.defaultSaveLabel) {
            btn.dataset.defaultSaveLabel = (labelSpan.textContent || '').trim();
        }
        const getStatusInput = function() { return document.getElementById(cfg.statusInputId || 'form-status-input'); };
        const getStatusSelect = function() { return document.getElementById(cfg.statusSelectId || 'inspector-status-select'); };
        const getDateInput = function() { return form.querySelector(cfg.dateSelector || 'input[name="published_at"]'); };

        const syncUi = function(fromDateChange) {
            const statusInput = getStatusInput();
            const statusSelect = getStatusSelect();
            const dateInput = getDateInput();
            const curStatus = (statusInput && statusInput.value) || 'published';
            const dateMs = dateInput && dateInput.value ? parseLocalDatetimeInputMs(dateInput.value) : NaN;
            const isFuture = !Number.isNaN(dateMs) && dateMs > Date.now();
            if (fromDateChange && curStatus !== 'draft') {
                const nextStatus = isFuture ? 'scheduled' : 'published';
                if (statusInput) statusInput.value = nextStatus;
                if (statusSelect) {
                    if (typeof statusSelect.refresh === 'function') statusSelect.refresh(nextStatus);
                    else statusSelect.value = nextStatus;
                }
            }
            const effStatus = (statusInput && statusInput.value) || 'published';
            if (effStatus !== 'draft' && (isFuture || effStatus === 'scheduled')) {
                labelSpan.textContent = t('common.btn_schedule_publish') || t('common.status_scheduled');
            } else {
                labelSpan.textContent = btn.dataset.defaultSaveLabel || t('common.save');
            }
        };

        const dateInput = getDateInput();
        if (dateInput && !dateInput.dataset.schedSyncBound) {
            dateInput.dataset.schedSyncBound = '1';
            dateInput.addEventListener('input', function() { syncUi(true); });
            dateInput.addEventListener('change', function() { syncUi(true); });
        }
        const statusSelect = getStatusSelect();
        if (statusSelect && !statusSelect.dataset.schedSyncBound) {
            statusSelect.dataset.schedSyncBound = '1';
            statusSelect.addEventListener('change', function() { syncUi(false); });
        }
        window.__WALNUT_UTILS__.syncPublishScheduleUi = function() { syncUi(false); };
        syncUi(false);
        return syncUi;
    }

    const TRANS_GROUP_KEY_RE = /^[a-z0-9_-]{1,64}$/;

    function createTransGroupController(cfg) {
        const els = function() {
            return {
                wrap: document.getElementById(cfg.wrapId),
                menu: document.getElementById(cfg.menuId),
                input: document.getElementById(cfg.inputId),
                combobox: document.getElementById(cfg.comboboxId),
                leaveBtn: document.getElementById(cfg.leaveBtnId),
                createRow: document.getElementById(cfg.createRowId),
                createKeyEl: document.getElementById(cfg.createKeyId),
                invalidHint: document.getElementById(cfg.invalidHintId)
            };
        };

        const syncUi = function(groupId) {
            const cleanId = String(groupId || '').trim().toLowerCase();
            const e = els();
            if (e.input) e.input.value = cleanId;
            if (e.combobox) e.combobox.value = cleanId;
            if (e.leaveBtn) e.leaveBtn.classList.toggle('hidden', !cleanId);
            if (e.invalidHint) e.invalidHint.classList.add('hidden');
            if (typeof cfg.onSync === 'function') cfg.onSync(cleanId);
        };

        const filterMenu = function(rawQuery) {
            const e = els();
            if (!e.menu) return;
            const norm = String(rawQuery || '').trim().toLowerCase();
            const isInvalid = Boolean(norm) && !TRANS_GROUP_KEY_RE.test(norm);
            if (e.invalidHint) e.invalidHint.classList.toggle('hidden', !isInvalid);

            let exactMatch = false;
            e.menu.querySelectorAll('[data-value]').forEach(function(row) {
                const val = (row.getAttribute('data-value') || '').toLowerCase();
                if (!val) {
                    row.classList.toggle('hidden', Boolean(norm));
                    return;
                }
                if (val === norm) exactMatch = true;
                const hay = (row.getAttribute('data-search') || val).toLowerCase();
                row.classList.toggle('hidden', Boolean(norm) && !hay.includes(norm));
            });

            if (e.createRow && e.createKeyEl) {
                e.createKeyEl.textContent = norm;
                e.createRow.classList.toggle('hidden', !(Boolean(norm) && !isInvalid && !exactMatch));
            }
        };

        const openMenu = function() {
            const e = els();
            if (!e.menu) return;
            e.menu.classList.remove('hidden');
            if (e.combobox) e.combobox.setAttribute('aria-expanded', 'true');
            filterMenu('');
        };

        const closeMenu = function() {
            const e = els();
            if (e.menu) e.menu.classList.add('hidden');
            if (e.combobox) e.combobox.setAttribute('aria-expanded', 'false');
        };

        const onInput = function(rawVal) {
            const e = els();
            if (e.menu) e.menu.classList.remove('hidden');
            if (e.combobox) e.combobox.setAttribute('aria-expanded', 'true');
            const norm = String(rawVal || '').trim().toLowerCase();
            if (!norm) {
                if (e.input) e.input.value = '';
                if (e.leaveBtn) e.leaveBtn.classList.add('hidden');
            } else if (TRANS_GROUP_KEY_RE.test(norm)) {
                if (e.input) e.input.value = norm;
                if (e.leaveBtn) e.leaveBtn.classList.remove('hidden');
            }
            filterMenu(norm);
        };

        const commitCombobox = function() {
            const e = els();
            const norm = e.combobox ? e.combobox.value.trim().toLowerCase() : '';
            if (!norm) {
                syncUi('');
                closeMenu();
                return;
            }
            if (!TRANS_GROUP_KEY_RE.test(norm)) {
                if (e.invalidHint) e.invalidHint.classList.remove('hidden');
                if (window.showToast) window.showToast(t('editor.trans_group_key_invalid_hint'), 'warning');
                return;
            }
            syncUi(norm);
            closeMenu();
            if (cfg.toastOnCommit && window.showToast) {
                window.showToast(t('articles.col_trans_group') + ': ' + norm, 'info');
            }
        };

        const selectGroup = function(groupId) {
            syncUi(groupId);
            closeMenu();
            if (cfg.toastOnSelect && window.showToast) {
                const label = groupId ? String(groupId).trim().toLowerCase() : t('editor.trans_group_not_joined');
                window.showToast(t('articles.col_trans_group') + ': ' + label, 'info');
            }
        };

        const deleteGroup = async function(groupId) {
            const doDelete = async function() {
                const deleteBase = cfg.deleteUrl || '/admin/articles/api/translation-groups/delete/';
                const r = await fetchJson(deleteBase + encodeURIComponent(groupId), { method: 'DELETE' }, t('common.error'));
                if (!r.ok) {
                    if (window.showToast) window.showToast(r.error || t('common.error'), 'error');
                    return;
                }
                const e = els();
                if (e.input && e.input.value === groupId) syncUi('');
                const item = document.getElementById(cfg.itemPrefix + groupId);
                if (item) item.remove();
                if (window.showToast) window.showToast(t('common.success'), 'success');
            };
            if (window.showConfirmDialog) {
                window.showConfirmDialog({ title: t('editor.delete_trans_group'), message: t('common.prompt_confirm'), onConfirm: doDelete });
            } else {
                doDelete();
            }
        };

        const leave = function() {
            syncUi('');
            closeMenu();
        };

        const fillFromSlug = function(slugVal) {
            const rawVal = slugVal !== undefined
                ? slugVal
                : (cfg.slugInputId ? (document.getElementById(cfg.slugInputId)?.value || '') : '');
            const key = typeof window.extractSlugLastSegmentForTransGroup === 'function'
                ? window.extractSlugLastSegmentForTransGroup(rawVal)
                : String(rawVal || '').trim().toLowerCase().split('/').filter(Boolean).pop()?.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || '';
            if (!key || !TRANS_GROUP_KEY_RE.test(key)) {
                if (window.showToast) window.showToast(t('editor.trans_group_from_slug_empty'), 'warning');
                return false;
            }
            syncUi(key);
            closeMenu();
            if (cfg.toastOnSlugFill && window.showToast) {
                window.showToast(t('articles.col_trans_group') + ': ' + key, 'info');
            }
            return true;
        };

        if (cfg.outsideFlag && !document[cfg.outsideFlag]) {
            document[cfg.outsideFlag] = true;
            document.addEventListener('click', function(ev) {
                const wrap = document.getElementById(cfg.wrapId);
                if (wrap && !wrap.contains(ev.target)) closeMenu();
            });
        }

        return {
            KEY_RE: TRANS_GROUP_KEY_RE,
            syncUi: syncUi,
            filterMenu: filterMenu,
            openMenu: openMenu,
            closeMenu: closeMenu,
            onInput: onInput,
            commitCombobox: commitCombobox,
            selectGroup: selectGroup,
            deleteGroup: deleteGroup,
            leave: leave,
            fillFromSlug: fillFromSlug
        };
    }

    function sanitizeImagePreviewUrl(raw) {
        const val = String(raw || '').trim();
        if (!val) return '';
        if (val.startsWith('/') && !val.startsWith('//')) return val;
        if (/^https?:\/\//i.test(val)) return val;
        return '';
    }

    function stripForbiddenAiFields(obj, forbiddenSet) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
        const clean = {};
        Object.keys(obj).forEach(function(k) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
            if (!forbiddenSet || !forbiddenSet.has(k)) clean[k] = obj[k];
        });
        return clean;
    }

    function applyGrantedTitleAndSlug(titleId, slugId, rawMeta, isAppend) {
        let count = 0;
        const titleIn = titleId ? document.getElementById(titleId) : null;
        const slugIn = slugId ? document.getElementById(slugId) : null;
        if (rawMeta.title && titleIn && (!isAppend || !titleIn.value.trim())) {
            titleIn.value = String(rawMeta.title);
            titleIn.dispatchEvent(new Event('input', { bubbles: true }));
            count++;
        }
        if (rawMeta.slug && slugIn && (!isAppend || !slugIn.value.trim())) {
            slugIn.value = String(rawMeta.slug);
            slugIn.dispatchEvent(new Event('input', { bubbles: true }));
            count++;
        }
        return count;
    }

    function applyGrantedSeoFields(opts) {
        const parsed = opts.parsed || {};
        const isAppend = opts.isAppend;
        const forbiddenSet = opts.forbiddenSet;
        const rawSeo = Object.assign(
            {},
            stripForbiddenAiFields(parsed.metadata, forbiddenSet),
            stripForbiddenAiFields(parsed.seo, forbiddenSet)
        );
        let appliedCount = 0;
        const setField = function(el, val) {
            if (el && (!isAppend || !el.value.trim())) {
                el.value = String(val);
                appliedCount++;
            }
        };
        const desc = rawSeo.description ?? rawSeo.summary ?? (parsed.summary !== undefined ? parsed.summary : undefined);
        if (desc !== undefined) setField(document.getElementById(opts.summaryId), desc || '');
        if (opts.keywordsSelector && rawSeo.keywords !== undefined) {
            setField(document.querySelector(opts.keywordsSelector), Array.isArray(rawSeo.keywords) ? rawSeo.keywords.join(', ') : String(rawSeo.keywords || ''));
        }
        if (opts.canonicalSelector && rawSeo.canonical_url !== undefined) {
            setField(document.querySelector(opts.canonicalSelector), rawSeo.canonical_url || '');
        }
        const ogIn = document.getElementById(opts.ogInputId);
        const ogPreview = document.getElementById(opts.ogPreviewId);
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
        if (opts.aliasesSelector && Array.isArray(rawSeo.aliases)) {
            setField(document.querySelector(opts.aliasesSelector), rawSeo.aliases.join('\n'));
        }
        return appliedCount;
    }

    function buildContractCreateRequest(opts) {
        const obj = opts.obj || {};
        const grants = opts.grants || {};
        const forbiddenSet = opts.forbiddenSet;
        const titleIn = opts.titleIn || '';
        const slugIn = opts.slugIn || '';
        const extraMeta = Object.assign(
            {},
            titleIn ? { title: titleIn } : (obj.title && !obj.meta?.title ? { title: obj.title } : {}),
            slugIn ? { slug: slugIn } : (obj.slug && !obj.meta?.slug ? { slug: obj.slug } : {}),
            opts.extraGrantedMeta || {}
        );
        const cleanMeta = grants.meta
            ? Object.assign(
                {},
                stripForbiddenAiFields(obj.metadata, forbiddenSet),
                stripForbiddenAiFields(obj.meta, forbiddenSet),
                extraMeta
            )
            : Object.assign({}, titleIn ? { title: titleIn } : {}, slugIn ? { slug: slugIn } : {});
        const cleanSeo = grants.seo
            ? Object.assign(
                {},
                stripForbiddenAiFields(obj.seo, forbiddenSet),
                (!obj.seo?.description && obj.summary ? { description: obj.summary } : {})
            )
            : undefined;
        const grantedList = (opts.grantDomainKeys || []).filter(function(k) { return grants[k]; });
        return {
            grantedDomains: grantedList.length > 0 ? grantedList : (titleIn || slugIn ? ['meta'] : []),
            payload: Object.assign(
                {},
                Object.keys(cleanMeta).length ? { meta: cleanMeta } : {},
                cleanSeo && Object.keys(cleanSeo).length ? { seo: cleanSeo } : {},
                opts.contentPayload || {}
            )
        };
    }

    function updateBatchSelectionUi(toolbarId, badgeId, count) {
        const toolbar = document.getElementById(toolbarId);
        const badge = document.getElementById(badgeId);
        if (count > 0) {
            if (toolbar) toolbar.classList.remove('hidden');
            if (badge) badge.innerText = t('common.selected_count', { count: count });
        } else if (toolbar) {
            toolbar.classList.add('hidden');
        }
    }

    function buildSandboxedPreviewPayload(fd, typeOverride, opts) {
        opts = opts || {};
        return {
            type: typeOverride || String(fd.get('type') || 'article'),
            id: String(fd.get('id') || '').trim() || undefined,
            site_id: String(fd.get('site_id') || '').trim() || undefined,
            title: opts.titleVal !== undefined ? opts.titleVal : String(fd.get('title') || '').trim(),
            slug: opts.rawSlug !== undefined ? opts.rawSlug : String(fd.get('slug') || '').trim(),
            locale: String(fd.get('locale') || '').trim() || undefined,
            status: String(fd.get('status') || 'draft'),
            visibility: String(fd.get('visibility') || 'public'),
            summary: String(fd.get('summary') || ''),
            cover_image_url: opts.coverImageUrl !== undefined ? opts.coverImageUrl : String(fd.get('cover_image_url') || fd.get('meta_cover_image_url') || '').trim(),
            content_raw: opts.contentRaw !== undefined ? opts.contentRaw : String(fd.get('content_raw') || ''),
            translation_group_id: String(fd.get('translation_group_id') || '').trim() || undefined,
            metadata: opts.metadata || {}
        };
    }

    function downloadTextFile(filename, content, mimeType) {
        const blob = new Blob([String(content ?? '')], { type: mimeType || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
    }

    function showToast(msg, type, opts) {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
        type = type || 'success';
        const options = (opts && typeof opts === 'object') ? opts : {};
        let container = document.getElementById('global-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'global-toast-container';
            container.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 z-[99999] flex flex-col items-center space-y-2 pointer-events-none';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        let colorClasses = 'bg-[var(--admin-surface)] text-[var(--admin-text)] border-[var(--admin-border)]';
        let iconName = 'check_circle';

        if (type === 'error') {
            colorClasses = 'bg-red-600 text-white border-red-500';
            iconName = 'error';
        } else if (type === 'warning' || type === 'info') {
            colorClasses = 'bg-[var(--admin-accent)] text-[var(--admin-accent-on)] border-[var(--admin-accent-border)]';
            iconName = 'info';
        }

        toast.className = 'toast-animate px-3.5 py-2 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 pointer-events-auto ' + colorClasses;
        const iconSpan = document.createElement('span');
        iconSpan.className = 'material-symbols-outlined text-[16px] shrink-0';
        iconSpan.textContent = iconName;
        const textSpan = document.createElement('span');
        textSpan.textContent = String(msg ?? '');
        toast.appendChild(iconSpan);
        toast.appendChild(textSpan);

        const dismiss = function() {
            toast.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(12px)';
            setTimeout(function() { toast.remove(); }, 260);
        };

        if (options.actionLabel && typeof options.onAction === 'function') {
            const actionBtn = document.createElement('button');
            actionBtn.type = 'button';
            actionBtn.className = 'ml-1 px-2 py-0.5 rounded-md bg-black/15 hover:bg-black/25 text-current font-semibold text-[11px] cursor-pointer transition-colors';
            actionBtn.textContent = String(options.actionLabel);
            actionBtn.addEventListener('click', function() {
                try { options.onAction(); } catch {}
                dismiss();
            });
            toast.appendChild(actionBtn);
        }

        container.appendChild(toast);

        const duration = typeof options.durationMs === 'number' ? options.durationMs : 3000;
        setTimeout(dismiss, duration);
    }

    async function copyText(text, okMsg, errMsg) {
        const str = String(text ?? '');
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(str);
            } else {
                const ta = document.createElement('textarea');
                ta.value = str;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
            }
            if (okMsg) showToast(okMsg, 'success');
            return true;
        } catch {
            if (errMsg) showToast(errMsg, 'error');
            return false;
        }
    }

    function readTextFile(file) {
        return new Promise(function(resolve, reject) {
            if (!file) {
                reject(new Error('FILE_REQUIRED'));
                return;
            }
            const reader = new FileReader();
            reader.onload = function(ev) {
                resolve({ name: file.name || '', text: String((ev && ev.target && ev.target.result) || '') });
            };
            reader.onerror = function() {
                reject(new Error('FILE_READ_FAILED'));
            };
            reader.readAsText(file);
        });
    }

    function readFileInput(inputEl, onLoaded, onError) {
        if (!inputEl) return;
        inputEl.addEventListener('change', function() {
            const file = inputEl.files && inputEl.files[0];
            if (!file) return;
            readTextFile(file).then(function(res) {
                if (typeof onLoaded === 'function') onLoaded(res.text, file);
            }).catch(function(err) {
                if (typeof onError === 'function') onError(err);
            });
        });
    }

    async function fetchMediaAssetsList(opts) {
        opts = opts || {};
        const qs = opts.siteId ? ('?site_id=' + encodeURIComponent(opts.siteId)) : '';
        const res = await fetchJson('/admin/media/api/list' + qs, { headers: { Accept: 'application/json' } }, t('common.error'));
        if (!res.ok) {
            return { ok: false, assets: [], folders: [], error: res.error || t('common.error') };
        }
        const data = res.data || {};
        let assets = Array.isArray(data.assets) ? data.assets : [];
        if (opts.imagesOnly) {
            assets = assets.filter(function(a) {
                return a && a.mime_type && a.mime_type.indexOf('image/') === 0 && a.public_url;
            });
        }
        const folders = expandFolderPaths(data.folders || [], assets);
        return { ok: true, assets: assets, folders: folders, error: '' };
    }

    function filterMediaFolderView(allFolders, assets, currentFolder, query) {
        const cur = normalizeFolderPath(currentFolder);
        const q = String(query || '').trim().toLowerCase();
        const childFolders = q
            ? (allFolders || []).filter(function(f) { return f.toLowerCase().indexOf(q) !== -1; })
            : (allFolders || []).filter(function(f) { return parentFolderPath(f) === cur; });
        const curAssets = (assets || []).filter(function(a) {
            const af = normalizeFolderPath(a && a.folder);
            if (!q) return af === cur;
            const hay = (String((a && a.file_name) || '') + ' ' + String((a && a.alt) || '') + ' ' + af).toLowerCase();
            return hay.indexOf(q) !== -1;
        });
        return { currentFolder: cur, query: q, folders: childFolders, assets: curAssets };
    }

    function renderFolderBreadcrumb(navEl, currentFolder, opts) {
        if (!navEl) return;
        opts = opts || {};
        navEl.innerHTML = '';
        const rootIcon = opts.rootIcon || '';
        const sepText = opts.separatorText || 'chevron_right';
        const sepAsIcon = opts.separatorIcon !== false;

        const addCrumb = function(label, folderPath, isRoot, isCurrent) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = opts.buttonClass
                ? opts.buttonClass(isCurrent)
                : ('inline-flex items-center space-x-1 px-1.5 py-0.5 rounded font-semibold transition cursor-pointer '
                    + (isCurrent
                        ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]'
                        : 'text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-surface-hover)]'));
            if (isRoot && rootIcon) {
                const ico = document.createElement('span');
                ico.className = opts.rootIconClass || 'material-symbols-outlined text-[13px]';
                ico.textContent = rootIcon;
                btn.appendChild(ico);
            }
            const txt = document.createElement('span');
            txt.textContent = label;
            btn.appendChild(txt);
            btn.onclick = function() {
                if (typeof opts.onNavigate === 'function') opts.onNavigate(folderPath);
            };
            if (typeof opts.onDecorateCrumb === 'function') {
                opts.onDecorateCrumb(btn, folderPath);
            }
            navEl.appendChild(btn);
        };

        const cur = normalizeFolderPath(currentFolder);
        const segs = cur ? cur.split('/').filter(Boolean) : [];
        addCrumb(opts.rootLabel || t('editor.media_root_folder'), '', true, segs.length === 0);
        let acc = '';
        segs.forEach(function(seg, idx) {
            const sep = document.createElement('span');
            if (sepAsIcon) {
                sep.className = opts.separatorClass || 'material-symbols-outlined text-[13px] text-[var(--admin-text-muted)] select-none';
                sep.textContent = sepText;
            } else {
                sep.className = opts.separatorClass || 'text-[var(--admin-text-muted)]';
                sep.textContent = sepText;
            }
            navEl.appendChild(sep);
            acc = acc ? (acc + '/' + seg) : seg;
            addCrumb(seg, acc, false, idx === segs.length - 1);
        });
    }

    function normalizeContractMdComponents(raw) {
        const list = Array.isArray(raw)
            ? raw
            : (raw && typeof raw === 'object' ? Object.keys(raw) : []);
        return list.map(function(c) {
            if (typeof c === 'string') return c;
            if (!c || typeof c !== 'object') return null;
            const slug = String(c.slug || c.name || '').trim();
            if (!slug) return null;
            const label = c.label && c.label !== slug ? String(c.label).slice(0, 40) : '';
            const description = c.description ? String(c.description).slice(0, 120) : '';
            if (!label && !description) return slug;
            return { slug: slug, ...(label ? { label: label } : {}), ...(description ? { description: description } : {}) };
        }).filter(Boolean);
    }

    const bodyLockKeys = new Set();
    const bodyLock = {
        lock: function(key) {
            const k = String(key || 'default');
            bodyLockKeys.add(k);
            if (typeof document !== 'undefined' && document.body) {
                document.body.classList.add('overflow-hidden');
            }
            return bodyLockKeys.size;
        },
        unlock: function(key) {
            const k = String(key || 'default');
            bodyLockKeys.delete(k);
            if (bodyLockKeys.size === 0 && typeof document !== 'undefined' && document.body) {
                document.body.classList.remove('overflow-hidden');
            }
            return bodyLockKeys.size;
        },
        has: function(key) {
            return bodyLockKeys.has(String(key || 'default'));
        },
        count: function() {
            return bodyLockKeys.size;
        },
        reset: function() {
            bodyLockKeys.clear();
            if (typeof document !== 'undefined' && document.body) {
                document.body.classList.remove('overflow-hidden');
            }
        }
    };

    window.__WALNUT_UTILS__ = {
        bodyLock: bodyLock,
        escapeHtml: escapeHtml,
        t: t,
        showToast: showToast,
        copyText: copyText,
        readTextFile: readTextFile,
        readFileInput: readFileInput,
        fetchMediaAssetsList: fetchMediaAssetsList,
        filterMediaFolderView: filterMediaFolderView,
        renderFolderBreadcrumb: renderFolderBreadcrumb,
        fetchJson: fetchJson,
        downloadTextFile: downloadTextFile,
        refreshVcsPanelFromCurrentPage: refreshVcsPanelFromCurrentPage,
        captureFormDraftFields: captureFormDraftFields,
        applyFormDraftFields: applyFormDraftFields,
        createLocalDraftManager: createLocalDraftManager,
        createTransGroupController: createTransGroupController,
        renderSchemaFormFields: renderSchemaFormFields,
        normalizeFolderPath: normalizeFolderPath,
        parentFolderPath: parentFolderPath,
        folderBaseName: folderBaseName,
        expandFolderPaths: expandFolderPaths,
        normalizeEventKey: normalizeEventKey,
        parseLocalDatetimeInputMs: parseLocalDatetimeInputMs,
        bindPublishScheduleSync: bindPublishScheduleSync,
        formatSiteDateTime: formatSiteDateTimeClient,
        formatDateTimeLocal: formatDateTimeLocalClient,
        sanitizeImagePreviewUrl: sanitizeImagePreviewUrl,
        stripForbiddenAiFields: stripForbiddenAiFields,
        applyGrantedTitleAndSlug: applyGrantedTitleAndSlug,
        applyGrantedSeoFields: applyGrantedSeoFields,
        buildContractCreateRequest: buildContractCreateRequest,
        updateBatchSelectionUi: updateBatchSelectionUi,
        buildSandboxedPreviewPayload: buildSandboxedPreviewPayload,
        normalizeContractMdComponents: normalizeContractMdComponents,
        deferRevokeObjectUrl: function(url) {
            if (!url) return;
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }
    };
    if (typeof window.showToast !== 'function') {
        window.showToast = showToast;
    }
    window.alert = function(msg) { showToast(msg, 'info'); };
    window.walnutCopyText = copyText;
    window.walnutDownloadFile = downloadTextFile;
    window.walnutReadFileInput = readFileInput;
    if (typeof window.refreshVcsPanel !== 'function') {
        window.refreshVcsPanel = refreshVcsPanelFromCurrentPage;
    }
    if (typeof window.formatSiteDateTime !== 'function') {
        window.formatSiteDateTime = formatSiteDateTimeClient;
    }
    if (typeof window.formatDateTimeLocal !== 'function') {
        window.formatDateTimeLocal = formatDateTimeLocalClient;
    }
    if (typeof window.escapeAdminHtml !== 'function') {
        window.escapeAdminHtml = escapeHtml;
    }
    if (typeof window.t !== 'function') {
        window.t = t;
    }
    if (typeof window.walnutFetchJson !== 'function') {
        window.walnutFetchJson = fetchJson;
    }
    if (!window.walnutBodyLock) {
        window.walnutBodyLock = bodyLock;
    }
})();
