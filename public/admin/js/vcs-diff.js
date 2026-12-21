(function() {
    'use strict';

    const t = function(key, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    function escapeText(value) {
        return String(value == null ? '' : value);
    }

    function escapeHtml(str) {
        return escapeText(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function safeParseJson(raw, fallback) {
        if (typeof raw !== 'string') return raw == null ? fallback : raw;
        try {
            return JSON.parse(raw);
        } catch {
            return fallback;
        }
    }

    function readJsonScript(id, fallback) {
        const el = document.getElementById(id);
        return el ? safeParseJson(el.textContent || '', fallback) : fallback;
    }

    function tokenizeWords(text) {
        const src = escapeText(text);
        if (!src) return [];
        const lang = document.documentElement.lang || navigator.language || 'en';
        if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
            try {
                const seg = new Intl.Segmenter(lang, { granularity: 'word' });
                const tokens = [];
                for (const part of seg.segment(src)) {
                    if (part.segment) tokens.push(part.segment);
                }
                return tokens;
            } catch {}
        }
        return src.match(/\S+|\s+/g) || [src];
    }

    function trimCommonAffixes(a, b) {
        let start = 0;
        const minLen = Math.min(a.length, b.length);
        while (start < minLen && a[start] === b[start]) start++;
        let endA = a.length;
        let endB = b.length;
        while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
            endA--;
            endB--;
        }
        return {
            prefix: a.slice(0, start),
            midA: a.slice(start, endA),
            midB: b.slice(start, endB),
            suffix: a.slice(endA)
        };
    }

    function computeLcsOps(a, b) {
        const m = a.length;
        const n = b.length;
        const dp = new Uint32Array((m + 1) * (n + 1));
        const stride = n + 1;
        for (let i = m - 1; i >= 0; i--) {
            const row = i * stride;
            const nextRow = (i + 1) * stride;
            for (let j = n - 1; j >= 0; j--) {
                if (a[i] === b[j]) {
                    dp[row + j] = dp[nextRow + j + 1] + 1;
                } else {
                    const down = dp[nextRow + j];
                    const right = dp[row + j + 1];
                    dp[row + j] = down >= right ? down : right;
                }
            }
        }
        const ops = [];
        let i = 0;
        let j = 0;
        while (i < m && j < n) {
            if (a[i] === b[j]) {
                ops.push({ op: 'eq', text: a[i] });
                i++;
                j++;
            } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
                ops.push({ op: 'del', text: a[i] });
                i++;
            } else {
                ops.push({ op: 'add', text: b[j] });
                j++;
            }
        }
        while (i < m) ops.push({ op: 'del', text: a[i++] });
        while (j < n) ops.push({ op: 'add', text: b[j++] });
        return ops;
    }

    function coalesceOps(ops) {
        const merged = [];
        for (const item of ops) {
            if (!item.text) continue;
            const prev = merged[merged.length - 1];
            if (prev && prev.op === item.op) {
                prev.text += item.text;
            } else {
                merged.push({ op: item.op, text: item.text });
            }
        }
        return merged;
    }

    function diffTokensBounded(tokensA, tokensB) {
        const trimmed = trimCommonAffixes(tokensA, tokensB);
        const ops = [];
        if (trimmed.prefix.length) ops.push({ op: 'eq', text: trimmed.prefix.join('') });
        if (trimmed.midA.length * trimmed.midB.length <= 240000) {
            ops.push(...computeLcsOps(trimmed.midA, trimmed.midB));
        } else {
            if (trimmed.midA.length) ops.push({ op: 'del', text: trimmed.midA.join('') });
            if (trimmed.midB.length) ops.push({ op: 'add', text: trimmed.midB.join('') });
        }
        if (trimmed.suffix.length) ops.push({ op: 'eq', text: trimmed.suffix.join('') });
        return coalesceOps(ops);
    }

    function diffTextReadable(oldText, newText) {
        const a = escapeText(oldText);
        const b = escapeText(newText);
        if (a === b) {
            return { ops: [{ op: 'eq', text: b }], addedCount: 0, removedCount: 0, changed: false };
        }
        const tokA = tokenizeWords(a);
        const tokB = tokenizeWords(b);
        let ops;
        if (tokA.length * tokB.length <= 240000) {
            ops = diffTokensBounded(tokA, tokB);
        } else {
            const linesA = a.split('\n').map(function(l) { return l + '\n'; });
            const linesB = b.split('\n').map(function(l) { return l + '\n'; });
            ops = diffTokensBounded(linesA, linesB);
        }
        let addedCount = 0;
        let removedCount = 0;
        for (const seg of ops) {
            if (seg.op === 'add') addedCount += seg.text.trim() ? tokenizeWords(seg.text).filter(function(w) { return w.trim(); }).length : 0;
            if (seg.op === 'del') removedCount += seg.text.trim() ? tokenizeWords(seg.text).filter(function(w) { return w.trim(); }).length : 0;
        }
        return { ops, addedCount, removedCount, changed: addedCount > 0 || removedCount > 0 };
    }

    function buildPageBlocksDiff(oldRaw, newRaw) {
        const parseBlocks = function(raw) {
            const parsed = safeParseJson(raw, []);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && Array.isArray(parsed.blocks)) return parsed.blocks;
            return [];
        };
        const oldBlocks = parseBlocks(oldRaw);
        const newBlocks = parseBlocks(newRaw);
        const oldById = new Map();
        oldBlocks.forEach(function(blk, idx) {
            const key = blk && blk.id ? String(blk.id) : '__idx_' + idx + '_' + String(blk?.component || '');
            oldById.set(key, blk);
        });
        const matchedOldKeys = new Set();
        const items = [];

        newBlocks.forEach(function(blk, idx) {
            const key = blk && blk.id ? String(blk.id) : '__idx_' + idx + '_' + String(blk?.component || '');
            const prev = oldById.get(key);
            if (!prev) {
                items.push({ kind: 'added', component: String(blk?.component || 'block'), slot: String(blk?.target_slot || 'main'), id: String(blk?.id || ''), changes: [] });
                return;
            }
            matchedOldKeys.add(key);
            if (JSON.stringify(prev) !== JSON.stringify(blk)) {
                const prevProps = (prev && typeof prev.props === 'object' && prev.props) ? prev.props : {};
                const curProps = (blk && typeof blk.props === 'object' && blk.props) ? blk.props : {};
                const allKeys = Array.from(new Set(Object.keys(prevProps).concat(Object.keys(curProps))));
                const changes = [];
                if (String(prev?.target_slot || 'main') !== String(blk?.target_slot || 'main')) {
                    changes.push({ field: 'slot', before: String(prev?.target_slot || 'main'), after: String(blk?.target_slot || 'main') });
                }
                for (const k of allKeys) {
                    const vOld = prevProps[k];
                    const vNew = curProps[k];
                    if (JSON.stringify(vOld) !== JSON.stringify(vNew)) {
                        changes.push({
                            field: k,
                            before: typeof vOld === 'string' ? vOld : JSON.stringify(vOld ?? ''),
                            after: typeof vNew === 'string' ? vNew : JSON.stringify(vNew ?? '')
                        });
                    }
                }
                items.push({ kind: 'edited', component: String(blk?.component || prev?.component || 'block'), slot: String(blk?.target_slot || 'main'), id: String(blk?.id || ''), changes });
            }
        });

        oldBlocks.forEach(function(blk, idx) {
            const key = blk && blk.id ? String(blk.id) : '__idx_' + idx + '_' + String(blk?.component || '');
            if (!matchedOldKeys.has(key)) {
                items.push({ kind: 'removed', component: String(blk?.component || 'block'), slot: String(blk?.target_slot || 'main'), id: String(blk?.id || ''), changes: [] });
            }
        });

        return items;
    }

    function diffMetadataFields(snapshotMeta, currentMeta) {
        if (!snapshotMeta || !currentMeta) return [];
        const keys = ['title', 'summary', 'slug', 'status', 'visibility', 'category', 'tags'];
        const diffs = [];
        for (const k of keys) {
            if (!(k in snapshotMeta) && !(k in currentMeta)) continue;
            const norm = function(v) {
                if (Array.isArray(v)) return v.join(', ');
                return String(v == null ? '' : v).trim();
            };
            const before = norm(snapshotMeta[k]);
            const after = norm(currentMeta[k]);
            if (before !== after) {
                diffs.push({ field: k, before, after });
            }
        }
        return diffs;
    }

    function ensureDiffModal() {
        let modal = document.getElementById('walnut-vcs-diff-modal');
        if (modal) return modal;
        modal = document.createElement('div');
        modal.id = 'walnut-vcs-diff-modal';
        modal.className = 'hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4';
        modal.innerHTML =
            '<div class="bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-2xl shadow-2xl w-full max-w-4xl max-h-[86vh] min-h-0 flex flex-col overflow-hidden">' +
                '<div class="px-5 py-3.5 border-b border-[var(--admin-border)] bg-[var(--admin-chrome)] flex items-center justify-between gap-3 shrink-0">' +
                    '<div class="min-w-0 flex items-center gap-2.5">' +
                        '<span class="material-symbols-outlined text-[20px] text-[var(--admin-accent-text)] shrink-0">history</span>' +
                        '<div class="min-w-0">' +
                            '<h3 id="vcs-diff-modal-title" class="text-sm font-bold text-[var(--admin-text)] truncate"></h3>' +
                            '<p id="vcs-diff-modal-subtitle" class="text-[11px] text-[var(--admin-text-muted)] truncate"></p>' +
                        '</div>' +
                    '</div>' +
                    '<button type="button" id="vcs-diff-modal-close-top" class="p-1.5 rounded-lg text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-surface-hover)] cursor-pointer"><span class="material-symbols-outlined text-[18px]">close</span></button>' +
                '</div>' +
                '<div class="px-5 py-2.5 border-b border-[var(--admin-border)] bg-[var(--admin-surface)] flex flex-wrap items-center justify-between gap-2 shrink-0">' +
                    '<div class="inline-flex p-0.5 rounded-lg bg-[var(--admin-chrome)] border border-[var(--admin-border)]">' +
                        '<button type="button" id="vcs-diff-tab-readable" class="px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]"></button>' +
                        '<button type="button" id="vcs-diff-tab-raw" class="px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer text-[var(--admin-text-muted)]"></button>' +
                    '</div>' +
                    '<span id="vcs-diff-stats-pill" class="text-[11px] font-mono text-[var(--admin-text-muted)]"></span>' +
                '</div>' +
                '<div id="vcs-diff-pane-readable" class="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-5 space-y-4 bg-[var(--admin-canvas)]"></div>' +
                '<pre id="vcs-diff-pane-raw" class="hidden flex-1 min-h-0 overflow-y-auto thin-scrollbar p-5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words bg-[var(--admin-canvas)] text-[var(--admin-text)] m-0"></pre>' +
                '<div class="px-5 py-3 border-t border-[var(--admin-border)] bg-[var(--admin-chrome)] flex items-center justify-between gap-2 shrink-0">' +
                    '<button type="button" id="vcs-diff-copy-btn" class="h-8 px-3 rounded-lg text-xs font-semibold bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] border border-[var(--admin-border)] inline-flex items-center gap-1.5 cursor-pointer"><span class="material-symbols-outlined text-[15px]">content_copy</span><span></span></button>' +
                    '<div class="flex items-center gap-2">' +
                        '<button type="button" id="vcs-diff-rollback-btn" class="h-8 px-3 rounded-lg text-xs font-semibold bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] inline-flex items-center gap-1.5 cursor-pointer"><span class="material-symbols-outlined text-[15px]">restore</span><span></span></button>' +
                        '<button type="button" id="vcs-diff-close-btn" class="h-8 px-3 rounded-lg text-xs font-semibold bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] border border-[var(--admin-border)] cursor-pointer"></button>' +
                    '</div>' +
                '</div>' +
            '</div>';
        modal.addEventListener('click', function(e) {
            if (e.target === modal) modal.classList.add('hidden');
        });
        document.body.appendChild(modal);
        return modal;
    }

    window.getVcsVersionMeta = function(versionId) {
        const metaMap = readJsonScript('vcs-versions-meta-data', {});
        return metaMap && versionId ? (metaMap[versionId] || null) : null;
    };

    window.openReadableRevisionModal = function(opts) {
        const modal = ensureDiffModal();
        const entityType = opts?.entityType || 'article';
        const vNum = opts?.vNum || '';
        const versionId = opts?.versionId || '';
        const snapshotRaw = escapeText(opts?.snapshotRaw || '');
        const currentRaw = escapeText(opts?.currentRaw || '');
        const snapshotMeta = opts?.snapshotMeta || window.getVcsVersionMeta(versionId) || null;
        const currentMeta = opts?.currentMeta || null;

        const titleEl = modal.querySelector('#vcs-diff-modal-title');
        const subEl = modal.querySelector('#vcs-diff-modal-subtitle');
        const tabReadable = modal.querySelector('#vcs-diff-tab-readable');
        const tabRaw = modal.querySelector('#vcs-diff-tab-raw');
        const statsEl = modal.querySelector('#vcs-diff-stats-pill');
        const paneReadable = modal.querySelector('#vcs-diff-pane-readable');
        const paneRaw = modal.querySelector('#vcs-diff-pane-raw');
        const copyBtn = modal.querySelector('#vcs-diff-copy-btn');
        const rollbackBtn = modal.querySelector('#vcs-diff-rollback-btn');
        const closeBtn = modal.querySelector('#vcs-diff-close-btn');
        const closeTopBtn = modal.querySelector('#vcs-diff-modal-close-top');

        titleEl.textContent = t('editor.viewing_snapshot', { version: vNum });
        const commitMsg = snapshotMeta?.commit_message ? String(snapshotMeta.commit_message) : '';
        const createdAt = snapshotMeta?.created_at ? String(snapshotMeta.created_at) : '';
        subEl.textContent = [commitMsg, createdAt].filter(Boolean).join(' · ') || t('editor.diff_compare_live');
        tabReadable.textContent = t('editor.diff_tab_readable');
        tabRaw.textContent = t('editor.diff_tab_raw');
        copyBtn.querySelector('span:last-child').textContent = t('editor.diff_copy_snapshot');
        rollbackBtn.querySelector('span:last-child').textContent = t('editor.btn_rollback_snapshot');
        closeBtn.textContent = t('common.cancel');

        const metaDiffs = diffMetadataFields(snapshotMeta, currentMeta);
        const sections = [];

        if (metaDiffs.length > 0) {
            const rowsHtml = metaDiffs.map(function(d) {
                return '<div class="flex flex-wrap items-baseline gap-2 text-xs py-1 border-b border-[var(--admin-border)]/60 last:border-b-0">' +
                    '<span class="font-mono font-semibold text-[var(--admin-text-muted)] w-24 shrink-0">' + escapeHtml(d.field) + '</span>' +
                    '<del class="bg-red-500/15 text-red-700 dark:text-red-300 px-1.5 py-0.5 rounded break-all">' + escapeHtml(d.before || '—') + '</del>' +
                    '<span class="text-[var(--admin-text-muted)]">→</span>' +
                    '<ins class="no-underline bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 px-1.5 py-0.5 rounded break-all">' + escapeHtml(d.after || '—') + '</ins>' +
                '</div>';
            }).join('');
            sections.push(
                '<div class="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-3.5 space-y-2">' +
                    '<div class="text-[11px] font-bold uppercase tracking-wider text-[var(--admin-text-muted)]">' + escapeHtml(t('editor.diff_meta_changes')) + '</div>' +
                    '<div>' + rowsHtml + '</div>' +
                '</div>'
            );
        }

        if (entityType === 'page') {
            const blockDiffs = buildPageBlocksDiff(snapshotRaw, currentRaw);
            const addedN = blockDiffs.filter(function(b) { return b.kind === 'added'; }).length;
            const removedN = blockDiffs.filter(function(b) { return b.kind === 'removed'; }).length;
            const editedN = blockDiffs.filter(function(b) { return b.kind === 'edited'; }).length;
            statsEl.textContent = t('editor.diff_blocks_summary', { added: addedN, removed: removedN, edited: editedN });

            let rawPretty = snapshotRaw;
            try { rawPretty = JSON.stringify(JSON.parse(snapshotRaw || '[]'), null, 2); } catch {}
            paneRaw.textContent = rawPretty;

            if (blockDiffs.length === 0) {
                sections.push(
                    '<div class="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-6 text-center text-xs text-[var(--admin-text-muted)]">' +
                        escapeHtml(t('editor.diff_no_changes')) +
                    '</div>'
                );
            } else {
                const cardsHtml = blockDiffs.map(function(b) {
                    const badgeCls = b.kind === 'added'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : (b.kind === 'removed' ? 'bg-red-500/15 text-red-700 dark:text-red-300' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300');
                    const badgeLabel = b.kind === 'added'
                        ? t('editor.diff_block_added')
                        : (b.kind === 'removed' ? t('editor.diff_block_removed') : t('editor.diff_block_edited'));
                    const changeLines = (b.changes || []).map(function(ch) {
                        const fieldWordDiff = diffTextReadable(ch.before, ch.after);
                        const inlineHtml = fieldWordDiff.ops.map(function(seg) {
                            if (seg.op === 'add') return '<ins class="no-underline bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 px-0.5 rounded">' + escapeHtml(seg.text) + '</ins>';
                            if (seg.op === 'del') return '<del class="bg-red-500/15 text-red-700 dark:text-red-300 px-0.5 rounded">' + escapeHtml(seg.text) + '</del>';
                            return '<span>' + escapeHtml(seg.text) + '</span>';
                        }).join('');
                        return '<div class="text-xs pt-1.5 border-t border-[var(--admin-border)]/50"><span class="font-mono font-semibold text-[var(--admin-text-muted)] mr-2">' + escapeHtml(ch.field) + ':</span><span class="break-words text-[var(--admin-text)]">' + inlineHtml + '</span></div>';
                    }).join('');
                    return '<div class="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-3.5 space-y-2">' +
                        '<div class="flex items-center justify-between gap-2">' +
                            '<div class="flex items-center gap-2 min-w-0">' +
                                '<span class="px-2 py-0.5 rounded-md text-[11px] font-bold ' + badgeCls + '">' + escapeHtml(badgeLabel) + '</span>' +
                                '<span class="font-mono text-xs font-semibold text-[var(--admin-text)] truncate">' + escapeHtml(b.component) + '</span>' +
                            '</div>' +
                            '<span class="font-mono text-[11px] text-[var(--admin-text-muted)] shrink-0">@' + escapeHtml(b.slot) + '</span>' +
                        '</div>' +
                        changeLines +
                    '</div>';
                }).join('');
                sections.push('<div class="space-y-2.5">' + cardsHtml + '</div>');
            }
        } else {
            const diffRes = diffTextReadable(snapshotRaw, currentRaw);
            statsEl.textContent = '+' + diffRes.addedCount + ' / -' + diffRes.removedCount + ' ' + t('editor.diff_words_unit');
            paneRaw.textContent = snapshotRaw;

            if (!diffRes.changed && metaDiffs.length === 0) {
                sections.push(
                    '<div class="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-6 text-center text-xs text-[var(--admin-text-muted)]">' +
                        escapeHtml(t('editor.diff_no_changes')) +
                    '</div>'
                );
            } else {
                const bodyHtml = diffRes.ops.map(function(seg) {
                    if (seg.op === 'add') return '<ins class="no-underline bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 px-0.5 rounded">' + escapeHtml(seg.text) + '</ins>';
                    if (seg.op === 'del') return '<del class="bg-red-500/20 text-red-800 dark:text-red-200 px-0.5 rounded">' + escapeHtml(seg.text) + '</del>';
                    return '<span>' + escapeHtml(seg.text) + '</span>';
                }).join('');
                sections.push(
                    '<div class="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-4 font-mono text-xs leading-[1.75] whitespace-pre-wrap break-words text-[var(--admin-text)]">' +
                        bodyHtml +
                    '</div>'
                );
            }
        }

        paneReadable.innerHTML = sections.join('');

        const setTab = function(mode) {
            const isRaw = mode === 'raw';
            paneReadable.classList.toggle('hidden', isRaw);
            paneRaw.classList.toggle('hidden', !isRaw);
            tabReadable.className = 'px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ' +
                (!isRaw ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]' : 'text-[var(--admin-text-muted)]');
            tabRaw.className = 'px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ' +
                (isRaw ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]' : 'text-[var(--admin-text-muted)]');
        };
        setTab('readable');
        tabReadable.onclick = function() { setTab('readable'); };
        tabRaw.onclick = function() { setTab('raw'); };

        const close = function() { modal.classList.add('hidden'); };
        closeBtn.onclick = close;
        closeTopBtn.onclick = close;

        copyBtn.onclick = async function() {
            try {
                await navigator.clipboard.writeText(snapshotRaw);
                window.showToast && window.showToast(t('common.copied'), 'success');
            } catch {
                window.showToast && window.showToast(t('common.error'), 'error');
            }
        };

        if (typeof opts?.onRollback === 'function') {
            rollbackBtn.classList.remove('hidden');
            rollbackBtn.onclick = function() {
                close();
                opts.onRollback(versionId, vNum);
            };
        } else {
            rollbackBtn.classList.add('hidden');
            rollbackBtn.onclick = null;
        }

        modal.classList.remove('hidden');
    };

    window.copyEntitySharePreviewUrl = async function(entityType, entityId) {
        if (!entityId) return;
        const siteIdInput = document.querySelector('input[name="site_id"]');
        const siteId = siteIdInput ? siteIdInput.value : '';
        try {
            const resp = await fetch('/admin/api/preview-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ entity_type: entityType, entity_id: entityId, site_id: siteId })
            });
            const data = await resp.json().catch(function() { return null; });
            if (!resp.ok || !data || !data.success || !data.previewPath) {
                window.showToast && window.showToast((data && data.error) || t('common.error'), 'error');
                return;
            }
            const fullUrl = window.location.origin + data.previewPath;
            try {
                await navigator.clipboard.writeText(fullUrl);
                window.showToast && window.showToast(t('editor.share_preview_copied'), 'success');
            } catch {
                window.showConfirmDialog && window.showConfirmDialog({
                    title: t('editor.btn_share_preview'),
                    message: fullUrl,
                    icon: 'link',
                    onConfirm: function() {}
                });
            }
        } catch {
            window.showToast && window.showToast(t('common.error'), 'error');
        }
    };

    window.__walnutVcsDiff = {
        tokenizeWords: tokenizeWords,
        diffTextReadable: diffTextReadable,
        buildPageBlocksDiff: buildPageBlocksDiff,
        diffMetadataFields: diffMetadataFields
    };
})();
