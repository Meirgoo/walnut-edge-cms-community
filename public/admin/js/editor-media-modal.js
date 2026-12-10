(function() {
    'use strict';

    const t = function(k, params) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.t === "function") {
            return window.__WALNUT_UTILS__.t(k, params);
        }
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === "function" ? fn(k, params) : k;
    };

    const replaceEditorRangePreserveScroll = function(editor, start, end, replacement, caretStart, caretEnd) {
        const fn = window.__walnutEditorApi && window.__walnutEditorApi.replaceRange;
        if (typeof fn === "function") return fn(editor, start, end, replacement, caretStart, caretEnd);
    };
    let savedInsertRange = null;
    let currentModalMode = 'image';
    let currentModalPanel = 'picker';
    let currentImageLayout = 'default';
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

    const normalizePickerFolder = function(raw) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.normalizeFolderPath === 'function') {
            return window.__WALNUT_UTILS__.normalizeFolderPath(raw);
        }
        const cleaned = String(raw || '').replace(/\\/g, '/').replace(/[\x00-\x1f<>"]/g, '').trim();
        if (!cleaned || cleaned === '/') return '';
        return cleaned.split('/').map(function(s) { return s.trim(); }).filter(function(s) { return s && s !== '.' && s !== '..'; }).slice(0, 10).join('/');
    };
    const getPickerParentFolder = function(folderPath) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.parentFolderPath === 'function') {
            return window.__WALNUT_UTILS__.parentFolderPath(folderPath);
        }
        const norm = normalizePickerFolder(folderPath);
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? '' : norm.slice(0, idx);
    };
    const getPickerFolderName = function(folderPath) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.folderBaseName === 'function') {
            return window.__WALNUT_UTILS__.folderBaseName(folderPath);
        }
        const norm = normalizePickerFolder(folderPath);
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? norm : norm.slice(idx + 1);
    };
    const expandPickerFolders = function(folders, assets) {
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.expandFolderPaths === 'function') {
            return window.__WALNUT_UTILS__.expandFolderPaths(folders, assets);
        }
        const set = new Set();
        const addPath = function(raw) {
            const norm = normalizePickerFolder(raw);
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
    };

    function escHtmlAttrModal(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeImageDimInput(raw) {
        const clean = String(raw || '').trim();
        if (!clean) return '';
        if (/^(?:\d+(?:\.\d+)?(?:px|%|rem|em|vw)?|auto)$/i.test(clean)) return clean;
        return '';
    }

    function getImageSizeAndLayoutOptions() {
        const wEl = document.getElementById('editor-image-width');
        const hEl = document.getElementById('editor-image-height');
        return {
            width: normalizeImageDimInput(wEl ? wEl.value : ''),
            height: normalizeImageDimInput(hEl ? hEl.value : ''),
            layout: currentImageLayout || 'default'
        };
    }

    function buildSingleImageTagHtml(url, label, width, height, extraClass, alignVal) {
        const attrs = ['src="' + escHtmlAttrModal(String(url || '').trim()) + '"'];
        const cleanAlt = String(label || '').replace(/[\r\n]+/g, ' ').trim();
        attrs.push('alt="' + escHtmlAttrModal(cleanAlt) + '"');
        const styles = [];
        if (width) {
            if (/^\d+(?:\.\d+)?(?:px)?$/i.test(width)) {
                attrs.push('width="' + escHtmlAttrModal(width.replace(/px$/i, '')) + '"');
            } else {
                styles.push('width:' + width);
            }
        }
        if (height) {
            if (/^\d+(?:\.\d+)?(?:px)?$/i.test(height)) {
                attrs.push('height="' + escHtmlAttrModal(height.replace(/px$/i, '')) + '"');
            } else {
                styles.push('height:' + height);
            }
        }
        if (alignVal) attrs.push('align="' + escHtmlAttrModal(alignVal) + '"');
        if (extraClass) attrs.push('class="' + escHtmlAttrModal(extraClass) + '"');
        if (styles.length > 0) attrs.push('style="' + escHtmlAttrModal(styles.join(';')) + '"');
        return '<img ' + attrs.join(' ') + ' />';
    }

    function buildImageInsertionSnippet(items) {
        if (!items || !items.length) return '';
        const opts = getImageSizeAndLayoutOptions();
        const hasDims = Boolean(opts.width || opts.height);
        const layout = opts.layout;

        if (!hasDims && layout === 'default') {
            return items.map(function(it) {
                return buildMarkdownTokenForMode('image', it.url, it.label);
            }).join('\n');
        }

        if (layout === 'grid') {
            const innerTags = items.map(function(it) {
                return '  ' + buildSingleImageTagHtml(it.url, it.label, opts.width, opts.height, '', '');
            }).join('\n');
            return '<div class="walnut-img-grid">\n' + innerTags + '\n</div>';
        }

        return items.map(function(it) {
            if (layout === 'center') {
                return '<p align="center">' + buildSingleImageTagHtml(it.url, it.label, opts.width, opts.height, '', '') + '</p>';
            }
            if (layout === 'left' || layout === 'right') {
                return buildSingleImageTagHtml(it.url, it.label, opts.width, opts.height, 'walnut-img-' + layout, layout);
            }
            return buildSingleImageTagHtml(it.url, it.label, opts.width, opts.height, '', '');
        }).join('\n');
    }

    function refreshImageSyntaxAndButtons() {
        const syntaxBadge = document.getElementById('editor-insert-syntax-badge');
        const opts = getImageSizeAndLayoutOptions();
        const useHtml = currentModalMode === 'image' && (Boolean(opts.width || opts.height) || opts.layout !== 'default');
        if (syntaxBadge) {
            if (currentModalMode === 'link') {
                syntaxBadge.textContent = '[text](url)';
            } else if (opts.layout === 'grid') {
                syntaxBadge.textContent = '<div class="walnut-img-grid">...</div>';
            } else if (opts.layout === 'center') {
                syntaxBadge.textContent = '<p align="center"><img ... /></p>';
            } else if (useHtml) {
                syntaxBadge.textContent = '<img src="..."' + (opts.width ? ' width="' + opts.width + '"' : '') + ' />';
            } else {
                syntaxBadge.textContent = '![alt](url)';
            }
        }

        const wVal = document.getElementById('editor-image-width') ? String(document.getElementById('editor-image-width').value || '').trim() : '';
        const presetGroup = document.getElementById('editor-image-size-presets');
        if (presetGroup) {
            presetGroup.querySelectorAll('button[data-size-preset]').forEach(function(btn) {
                const isActive = (btn.getAttribute('data-size-preset') || '') === wVal;
                btn.className = isActive
                    ? 'h-7 px-2 rounded-md border border-[var(--admin-accent-border)] bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-medium cursor-pointer transition'
                    : 'h-7 px-2 rounded-md border border-[var(--admin-border)] bg-[var(--admin-surface)] text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] font-medium cursor-pointer transition';
            });
        }
        const layoutGroup = document.getElementById('editor-image-layout-group');
        if (layoutGroup) {
            layoutGroup.querySelectorAll('button[data-layout]').forEach(function(btn) {
                const isActive = (btn.getAttribute('data-layout') || 'default') === currentImageLayout;
                btn.className = isActive
                    ? 'h-6 px-2 rounded-md font-medium cursor-pointer transition bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]'
                    : 'h-6 px-2 rounded-md font-medium cursor-pointer transition text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]';
            });
        }
    }

    window.setEditorImageSizePreset = function(sizeVal) {
        const wEl = document.getElementById('editor-image-width');
        const hEl = document.getElementById('editor-image-height');
        if (wEl) wEl.value = sizeVal || '';
        if (!sizeVal && hEl) hEl.value = '';
        refreshImageSyntaxAndButtons();
    };

    window.setEditorImageLayout = function(layout) {
        currentImageLayout = ['center', 'left', 'right', 'grid'].includes(layout) ? layout : 'default';
        refreshImageSyntaxAndButtons();
    };

    window.onEditorImageOptionInput = function() {
        refreshImageSyntaxAndButtons();
    };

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
            if (typeof window.walnutGenerateImageVariants === 'function') {
                const vars = await window.walnutGenerateImageVariants(processed);
                if (vars && vars.sm) fd.append('variant_sm_' + i, vars.sm);
                if (vars && vars.md) fd.append('variant_md_' + i, vars.md);
            }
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
        const optionsBar = document.getElementById('editor-image-options-bar');
        if (optionsBar) optionsBar.classList.toggle('hidden', isLink);
        refreshImageSyntaxAndButtons();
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
        currentImageLayout = 'default';
        const widthEl = document.getElementById('editor-image-width');
        const heightEl = document.getElementById('editor-image-height');
        if (widthEl) widthEl.value = '';
        if (heightEl) heightEl.value = '';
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
        const modeUsed = currentModalMode;
        const snippet = modeUsed === 'link'
            ? buildMarkdownTokenForMode('link', url, label)
            : buildImageInsertionSnippet([{ url: url, label: label }]);
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(snippet);
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: 1 }), 'success');
        }
    };

    window.insertSelectedMediaFromModal = function() {
        let snippet = '';
        let count = 0;
        if (currentModalMode === 'link') {
            if (!selectedInternalPathsOrder.length) return;
            const routeMap = {};
            getSiteInternalRouteItems().forEach(function(r) {
                if (r && r.path) routeMap[String(r.path).trim()] = r;
            });
            const lines = [];
            selectedInternalPathsOrder.forEach(function(p) {
                const r = routeMap[p];
                if (r) lines.push(buildMarkdownTokenForMode('link', r.path, r.title || ''));
            });
            count = lines.length;
            snippet = lines.join('\n');
        } else {
            if (!selectedMediaIdsOrder.length) return;
            const assetMap = {};
            editorImageMediaItems.forEach(function(item) {
                if (item && item.id) assetMap[item.id] = item;
            });
            const items = [];
            selectedMediaIdsOrder.forEach(function(id) {
                const asset = assetMap[id];
                if (asset && asset.public_url) {
                    items.push({ url: asset.public_url, label: asset.alt || '' });
                }
            });
            count = items.length;
            snippet = buildImageInsertionSnippet(items);
        }
        if (!snippet || !count) return;
        const modeUsed = currentModalMode;
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(snippet);
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: count }), 'success');
        }
    };

    window.insertBatchTableLinksFromModal = function() {
        const items = [];
        for (let i = 0; i < batchExcelRows.length; i++) {
            const row = batchExcelRows[i];
            const cleanUrl = row ? String(row.url || '').trim() : '';
            if (!cleanUrl) continue;
            items.push({ url: cleanUrl, label: row.label || '' });
        }
        if (!items.length) return;
        const modeUsed = currentModalMode;
        const snippet = modeUsed === 'link'
            ? items.map(function(it) { return buildMarkdownTokenForMode('link', it.url, it.label); }).join('\n')
            : buildImageInsertionSnippet(items);
        window.closeEditorImageModal();
        insertMarkdownAtSavedRange(snippet);
        if (window.showToast) {
            window.showToast(t(modeUsed === 'link' ? 'editor.link_inserted_count' : 'editor.image_inserted_count', { count: items.length }), 'success');
        }
    };
    window.__walnutEditorMediaModal = {
        reset: function() {
            savedInsertRange = null;
            selectedMediaIdsOrder = [];
            selectedInternalPathsOrder = [];
            mediaListFetchAttempted = false;
            batchExcelRows = [{ url: "", label: "" }];
        }
    };
})();
