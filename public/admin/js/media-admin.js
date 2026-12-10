(function() {
    'use strict';

    const STORAGE_VIEW_KEY = 'walnut_media_view_mode';
    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };

    const state = {
        siteId: '',
        currentFolder: '',
        viewMode: 'grid',
        sortBy: 'date_desc',
        searchQuery: '',
        folders: [],
        assets: [],
        selectedIds: new Set(),
        folderModalMode: 'create',
        folderModalTarget: '',
        moveTargetIds: []
    };

    function normalizeFolderPath(raw) {
        const cleaned = String(raw || '')
            .replace(/\\/g, '/')
            .replace(/[\x00-\x1f<>"]/g, '')
            .trim();
        if (!cleaned || cleaned === '/') return '';
        return cleaned
            .split('/')
            .map(function(s) { return s.trim(); })
            .filter(function(s) { return s && s !== '.' && s !== '..'; })
            .slice(0, 10)
            .join('/');
    }

    function getParentFolder(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? '' : norm.slice(0, idx);
    }

    function getFolderName(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return '';
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? norm : norm.slice(idx + 1);
    }

    function extractAssetFolder(asset) {
        if (asset && typeof asset.folder === 'string') return normalizeFolderPath(asset.folder);
        try {
            const meta = asset && asset.metadata
                ? (typeof asset.metadata === 'string' ? JSON.parse(asset.metadata) : asset.metadata)
                : {};
            return normalizeFolderPath(meta && meta.folder);
        } catch {
            return '';
        }
    }

    function expandFoldersList(folders, assets) {
        const set = new Set();
        const addPath = function(raw) {
            const norm = normalizeFolderPath(raw);
            if (!norm) return;
            const segs = norm.split('/');
            let acc = '';
            for (let i = 0; i < segs.length; i++) {
                acc = acc ? (acc + '/' + segs[i]) : segs[i];
                set.add(acc);
            }
        };
        (folders || []).forEach(addPath);
        (assets || []).forEach(function(a) { addPath(extractAssetFolder(a)); });
        return Array.from(set).sort(function(a, b) { return a.localeCompare(b); });
    }

    const escapeHtml = (window.__WALNUT_UTILS__ && window.__WALNUT_UTILS__.escapeHtml) || function(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };

    function formatSize(bytes) {
        const b = Number(bytes || 0);
        if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
        return (b / 1024).toFixed(1) + ' KB';
    }

    function formatDate(rawDt) {
        if (!rawDt) return '-';
        if (typeof window.formatSiteDateTime === 'function') return window.formatSiteDateTime(rawDt);
        const raw = String(rawDt).trim();
        if (!raw) return '-';
        const utcDt = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)
            ? raw.replace(' ', 'T') + 'Z'
            : raw;
        const d = new Date(utcDt);
        return Number.isNaN(d.getTime()) ? raw : d.toLocaleString();
    }

    function countFolderItems(folderPath) {
        const subCount = state.folders.filter(function(f) { return getParentFolder(f) === folderPath; }).length;
        const fileCount = state.assets.filter(function(a) { return extractAssetFolder(a) === folderPath; }).length;
        return subCount + fileCount;
    }

    function getFilteredSortedEntries() {
        const q = state.searchQuery.trim().toLowerCase();
        const cur = state.currentFolder;
        let folders;
        let assets;

        if (q) {
            folders = state.folders.filter(function(f) {
                return f.toLowerCase().includes(q) || getFolderName(f).toLowerCase().includes(q);
            });
            assets = state.assets.filter(function(a) {
                const folder = extractAssetFolder(a);
                const hay = (String(a.file_name || '') + ' ' + String(a.title || '') + ' ' + String(a.alt || '') + ' ' + folder).toLowerCase();
                return hay.includes(q);
            });
        } else {
            folders = state.folders.filter(function(f) { return getParentFolder(f) === cur; });
            assets = state.assets.filter(function(a) { return extractAssetFolder(a) === cur; });
        }

        const dirSort = folders.slice().sort(function(a, b) {
            return getFolderName(a).localeCompare(getFolderName(b));
        });

        const assetSort = assets.slice().sort(function(a, b) {
            if (state.sortBy === 'name_asc') {
                return String(a.file_name || '').localeCompare(String(b.file_name || ''));
            }
            if (state.sortBy === 'size_desc') {
                return Number(b.file_size || 0) - Number(a.file_size || 0);
            }
            return String(b.created_at || '').localeCompare(String(a.created_at || ''));
        });

        return { folders: dirSort, assets: assetSort, isSearching: Boolean(q) };
    }

    function syncUrlQuery(push) {
        try {
            const url = new URL(window.location.href);
            if (state.currentFolder) url.searchParams.set('folder', state.currentFolder);
            else url.searchParams.delete('folder');
            if (state.viewMode === 'list') url.searchParams.set('view', 'list');
            else url.searchParams.delete('view');
            if (push) window.history.pushState({ folder: state.currentFolder }, '', url.toString());
            else window.history.replaceState({ folder: state.currentFolder }, '', url.toString());
        } catch {}
    }

    function attachFolderDropBehavior(el, targetFolderPath) {
        if (!el) return;
        el.addEventListener('dragover', function(e) {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('application/x-walnut-media')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            el.classList.add('ring-2', 'ring-amber-500', 'bg-amber-50/70', 'dark:bg-amber-950/30');
        });
        el.addEventListener('dragleave', function() {
            el.classList.remove('ring-2', 'ring-amber-500', 'bg-amber-50/70', 'dark:bg-amber-950/30');
        });
        el.addEventListener('drop', async function(e) {
            el.classList.remove('ring-2', 'ring-amber-500', 'bg-amber-50/70', 'dark:bg-amber-950/30');
            if (!e.dataTransfer) return;
            const raw = e.dataTransfer.getData('application/x-walnut-media');
            if (!raw) return;
            e.preventDefault();
            e.stopPropagation();
            try {
                const payload = JSON.parse(raw);
                const ids = Array.isArray(payload.ids) ? payload.ids : [];
                if (ids.length > 0) {
                    await executeBatchMove(ids, targetFolderPath);
                }
            } catch {}
        });
    }

    function buildFileThumbHtml(asset, compact) {
        const url = escapeHtml(asset.public_url || '');
        const name = escapeHtml(asset.file_name || '');
        const iconSize = compact ? 'text-[20px]' : 'text-[42px]';
        const makeIcon = function(col, ico, txt) {
            if (compact) {
                return '<span class="material-symbols-outlined ' + iconSize + ' text-' + col + '-500">' + ico + '</span>';
            }
            return '<div class="flex flex-col items-center justify-center text-' + col + '-500">'
                + '<span class="material-symbols-outlined ' + iconSize + '">' + ico + '</span>'
                + '<span class="text-[10px] font-bold text-stone-600 dark:text-stone-300 uppercase font-mono mt-0.5">' + escapeHtml(txt) + '</span>'
                + '</div>';
        };
        if (asset.mime_type && asset.mime_type.startsWith('image/')) {
            const isSvg = asset.mime_type === 'image/svg+xml' || name.toLowerCase().endsWith('.svg');
            return isSvg
                ? '<img src="' + url + '" alt="' + name + '" class="w-full h-full object-contain ' + (compact ? 'p-1' : 'p-4') + ' bg-[var(--admin-chrome)]" loading="lazy" />'
                : '<img src="' + url + '" alt="' + name + '" class="w-full h-full object-cover ' + (compact ? '' : 'group-hover:scale-105 transition') + '" loading="lazy" />';
        }
        if (name.toLowerCase().endsWith('.pdf') || asset.mime_type === 'application/pdf') return makeIcon('red', 'picture_as_pdf', 'PDF');
        if ((asset.mime_type && asset.mime_type.startsWith('audio/')) || /\.(mp3|wav|ogg|m4a)$/i.test(name)) return makeIcon('purple', 'audio_file', 'AUDIO');
        if ((asset.mime_type && asset.mime_type.startsWith('video/')) || /\.(mp4|mov|webm)$/i.test(name)) return makeIcon('rose', 'video_file', 'VIDEO');
        if (/\.(zip|tar|gz|7z|rar)$/i.test(name)) return makeIcon('amber', 'folder_zip', 'ZIP');
        const ext = name.includes('.') ? name.split('.').pop() : '';
        return makeIcon('blue', 'description', ext);
    }

    function renderBreadcrumbs() {
        const nav = document.getElementById('media-breadcrumb');
        const upBtn = document.getElementById('media-nav-up-btn');
        if (!nav) return;

        if (upBtn) {
            upBtn.disabled = !state.currentFolder;
        }

        nav.innerHTML = '';
        const makeCrumb = function(label, folderPath, isRoot, isCurrent) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'inline-flex items-center space-x-1 px-2 py-1 rounded-md text-xs font-semibold transition cursor-pointer '
                + (isCurrent
                    ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]'
                    : 'text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] hover:bg-[var(--admin-surface-hover)]');
            if (isRoot) {
                const ico = document.createElement('span');
                ico.className = 'material-symbols-outlined text-[15px]';
                ico.textContent = 'home';
                btn.appendChild(ico);
            }
            const span = document.createElement('span');
            span.textContent = label;
            btn.appendChild(span);
            btn.onclick = function() { window.navigateMediaFolder(folderPath); };
            attachFolderDropBehavior(btn, folderPath);
            return btn;
        };

        const segs = state.currentFolder ? state.currentFolder.split('/').filter(Boolean) : [];
        nav.appendChild(makeCrumb(t('media.root_folder'), '', true, segs.length === 0));

        let acc = '';
        segs.forEach(function(seg, idx) {
            const sep = document.createElement('span');
            sep.className = 'material-symbols-outlined text-[14px] text-[var(--admin-text-muted)] select-none';
            sep.textContent = 'chevron_right';
            nav.appendChild(sep);

            acc = acc ? (acc + '/' + seg) : seg;
            nav.appendChild(makeCrumb(seg, acc, false, idx === segs.length - 1));
        });
    }

    function renderViewToggleButtons() {
        const gridBtn = document.getElementById('media-view-grid-btn');
        const listBtn = document.getElementById('media-view-list-btn');
        const activeCls = 'h-7 px-2 rounded-md text-xs font-semibold inline-flex items-center space-x-1 transition cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]';
        const inactiveCls = 'h-7 px-2 rounded-md text-xs font-semibold inline-flex items-center space-x-1 transition cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]';
        if (gridBtn) gridBtn.className = state.viewMode === 'grid' ? activeCls : inactiveCls;
        if (listBtn) listBtn.className = state.viewMode === 'list' ? activeCls : inactiveCls;
    }

    function startMediaDrag(e, assetId) {
        if (!e.dataTransfer) return;
        const ids = state.selectedIds.has(assetId) && state.selectedIds.size > 0
            ? Array.from(state.selectedIds)
            : [assetId];
        e.dataTransfer.setData('application/x-walnut-media', JSON.stringify({ ids: ids }));
        e.dataTransfer.effectAllowed = 'move';
    }

    function renderGridMode(host, data) {
        const grid = document.createElement('div');
        grid.id = 'media-grid-container';
        grid.className = 'grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4';

        data.folders.forEach(function(folderPath) {
            const name = getFolderName(folderPath);
            const itemCount = countFolderItems(folderPath);
            const card = document.createElement('div');
            card.className = 'media-folder-item group bg-[var(--admin-surface)] rounded-xl border border-[var(--admin-border)] hover:border-[var(--admin-accent)] overflow-hidden shadow-sm hover:shadow-md transition flex flex-col justify-between relative cursor-pointer select-none';
            card.setAttribute('data-folder-path', folderPath);

            card.innerHTML = ''
                + '<div class="absolute top-2 right-2 z-10 flex items-center space-x-1 opacity-0 group-hover:opacity-100 transition">'
                + '<button type="button" class="folder-rename-btn w-6 h-6 rounded-md bg-[var(--admin-surface)]/95 border border-[var(--admin-border)] text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] inline-flex items-center justify-center cursor-pointer" title="' + escapeHtml(t('media.btn_rename_folder')) + '">'
                + '<span class="material-symbols-outlined text-[13px]">edit</span></button>'
                + '<button type="button" class="folder-delete-btn w-6 h-6 rounded-md bg-[var(--admin-surface)]/95 border border-[var(--admin-border)] text-red-500 hover:bg-red-50 dark:hover:bg-red-950/60 inline-flex items-center justify-center cursor-pointer" title="' + escapeHtml(t('common.delete')) + '">'
                + '<span class="material-symbols-outlined text-[13px]">delete</span></button>'
                + '</div>'
                + '<div class="h-36 bg-amber-50/40 dark:bg-amber-950/20 flex flex-col items-center justify-center relative px-3">'
                + '<span class="material-symbols-outlined text-[52px] text-amber-500/90 dark:text-amber-400/90 group-hover:scale-105 transition">folder</span>'
                + '<span class="text-[10px] font-mono text-stone-500 dark:text-stone-400 mt-1">' + escapeHtml(t('media.folder_items_count', { count: itemCount })) + '</span>'
                + '</div>'
                + '<div class="p-2.5 border-t border-[var(--admin-border)]/60">'
                + '<div class="text-xs font-bold text-[var(--admin-text)] truncate" title="' + escapeHtml(folderPath) + '">' + escapeHtml(name) + '</div>'
                + '<div class="text-[10px] text-[var(--admin-text-muted)] font-mono truncate">/' + escapeHtml(folderPath) + '</div>'
                + '</div>';

            card.onclick = function() { window.navigateMediaFolder(folderPath); };
            card.querySelector('.folder-rename-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.openMediaRenameFolderModal(folderPath);
            });
            card.querySelector('.folder-delete-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.confirmDeleteMediaFolder(folderPath);
            });
            attachFolderDropBehavior(card, folderPath);
            grid.appendChild(card);
        });

        data.assets.forEach(function(asset) {
            const folder = extractAssetFolder(asset);
            const ext = asset.file_name && asset.file_name.includes('.') ? asset.file_name.split('.').pop() : '';
            const isChecked = state.selectedIds.has(asset.id);

            const card = document.createElement('div');
            card.id = 'media-card-' + asset.id;
            card.draggable = true;
            card.className = 'media-card-item group bg-[var(--admin-surface)] rounded-xl border overflow-hidden shadow-sm hover:shadow-md transition flex flex-col justify-between relative cursor-pointer '
                + (isChecked ? 'border-[var(--admin-accent)] ring-1 ring-[var(--admin-accent)]' : 'border-[var(--admin-border)]');

            const folderBadgeHtml = (data.isSearching && folder)
                ? '<div class="mt-1 inline-flex items-center space-x-0.5 text-[10px] font-mono text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/60 px-1.5 py-0.5 rounded truncate max-w-full"><span class="material-symbols-outlined text-[11px]">folder</span><span class="truncate">' + escapeHtml(folder) + '</span></div>'
                : '';

            card.innerHTML = ''
                + '<div class="absolute top-2 left-2 z-10">'
                + '<input type="checkbox" class="media-select-box w-4 h-4 rounded border-stone-300 dark:border-stone-600 bg-[var(--admin-surface)] text-amber-600 focus:ring-amber-500 cursor-pointer accent-amber-600 dark:accent-amber-500" '
                + 'data-id="' + escapeHtml(asset.id) + '" data-url="' + escapeHtml(asset.public_url) + '" data-name="' + escapeHtml(asset.file_name) + '" ' + (isChecked ? 'checked' : '') + ' />'
                + '</div>'
                + '<div class="h-36 bg-stone-100 dark:bg-stone-900 flex items-center justify-center overflow-hidden relative">'
                + buildFileThumbHtml(asset, false)
                + '<div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center space-x-2">'
                + '<span class="text-white text-xs font-bold bg-black/50 px-2 py-1 rounded">' + escapeHtml(t('media.click_to_zoom')) + '</span>'
                + '</div></div>'
                + '<div class="p-2.5">'
                + '<div class="text-xs font-bold text-stone-800 dark:text-stone-200 truncate" title="' + escapeHtml(asset.file_name) + '">' + escapeHtml(asset.file_name) + '</div>'
                + folderBadgeHtml
                + '<div class="flex justify-between items-center mt-1 text-[10px] text-stone-400 font-mono">'
                + '<span>' + escapeHtml(formatSize(asset.file_size)) + '</span>'
                + '<span class="uppercase">' + escapeHtml(ext) + '</span>'
                + '</div></div>';

            const cbWrap = card.querySelector('.media-select-box');
            if (cbWrap) {
                cbWrap.addEventListener('click', function(ev) { ev.stopPropagation(); });
                cbWrap.addEventListener('change', function() {
                    if (cbWrap.checked) state.selectedIds.add(asset.id);
                    else state.selectedIds.delete(asset.id);
                    window.updateBatchState();
                });
            }
            card.addEventListener('dragstart', function(ev) { startMediaDrag(ev, asset.id); });
            card.onclick = function() { window.openMediaModal(asset); };
            grid.appendChild(card);
        });

        host.appendChild(grid);
    }

    function renderListMode(host, data) {
        const wrap = document.createElement('div');
        wrap.id = 'media-list-container';
        wrap.className = 'bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-xl overflow-hidden shadow-2xs';

        const allVisibleSelected = data.assets.length > 0 && data.assets.every(function(a) { return state.selectedIds.has(a.id); });
        const table = document.createElement('table');
        table.id = 'media-list-table';
        table.className = 'w-full text-left border-collapse text-xs';
        table.innerHTML = '<thead class="bg-[var(--admin-chrome)] border-b border-[var(--admin-border)] text-[11px] font-semibold text-[var(--admin-text-muted)] uppercase">'
            + '<tr>'
            + '<th class="w-10 px-3 py-2.5 text-center"><input type="checkbox" id="media-list-select-all" class="w-4 h-4 rounded accent-amber-600 cursor-pointer" ' + (allVisibleSelected ? 'checked' : '') + ' /></th>'
            + '<th class="px-3 py-2.5">' + escapeHtml(t('media.col_name')) + '</th>'
            + '<th class="px-3 py-2.5 hidden md:table-cell">' + escapeHtml(t('media.col_location')) + '</th>'
            + '<th class="w-24 px-3 py-2.5 hidden sm:table-cell">' + escapeHtml(t('media.col_type')) + '</th>'
            + '<th class="w-24 px-3 py-2.5 hidden sm:table-cell text-right">' + escapeHtml(t('media.col_size')) + '</th>'
            + '<th class="w-40 px-3 py-2.5 hidden lg:table-cell">' + escapeHtml(t('media.col_modified')) + '</th>'
            + '<th class="w-36 px-3 py-2.5 text-right">' + escapeHtml(t('common.actions')) + '</th>'
            + '</tr></thead><tbody class="divide-y divide-[var(--admin-border)]"></tbody>';

        const tbody = table.querySelector('tbody');

        const masterCb = table.querySelector('#media-list-select-all');
        if (masterCb) {
            masterCb.addEventListener('change', function() {
                if (masterCb.checked) window.selectAllMedia();
                else window.deselectAllMedia();
            });
        }

        data.folders.forEach(function(folderPath) {
            const name = getFolderName(folderPath);
            const itemCount = countFolderItems(folderPath);
            const parent = getParentFolder(folderPath);
            const tr = document.createElement('tr');
            tr.className = 'media-folder-item hover:bg-[var(--admin-surface-hover)] transition-colors cursor-pointer select-none';
            tr.setAttribute('data-folder-path', folderPath);

            tr.innerHTML = ''
                + '<td class="px-3 py-2 text-center text-[var(--admin-text-muted)]"><span class="material-symbols-outlined text-[15px]">subdirectory_arrow_right</span></td>'
                + '<td class="px-3 py-2"><div class="flex items-center space-x-2.5 min-w-0">'
                + '<div class="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200/70 dark:border-amber-800/60 flex items-center justify-center shrink-0"><span class="material-symbols-outlined text-[20px] text-amber-500">folder</span></div>'
                + '<div class="min-w-0"><div class="font-bold text-[var(--admin-text)] truncate">' + escapeHtml(name) + '</div><div class="text-[10px] font-mono text-[var(--admin-text-muted)] sm:hidden">' + escapeHtml(t('media.folder_items_count', { count: itemCount })) + '</div></div>'
                + '</div></td>'
                + '<td class="px-3 py-2 hidden md:table-cell font-mono text-[11px] text-[var(--admin-text-muted)]">/' + escapeHtml(parent) + '</td>'
                + '<td class="px-3 py-2 hidden sm:table-cell text-[var(--admin-text-muted)]">' + escapeHtml(t('media.type_folder')) + '</td>'
                + '<td class="px-3 py-2 hidden sm:table-cell text-right font-mono text-[var(--admin-text-muted)]">' + escapeHtml(t('media.folder_items_count', { count: itemCount })) + '</td>'
                + '<td class="px-3 py-2 hidden lg:table-cell text-[var(--admin-text-muted)] font-mono text-[11px]">-</td>'
                + '<td class="px-3 py-2 text-right whitespace-nowrap space-x-1">'
                + '<button type="button" class="folder-rename-btn px-2 py-1 rounded-md border border-[var(--admin-border)] hover:bg-[var(--admin-canvas)] text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer" title="' + escapeHtml(t('media.btn_rename_folder')) + '"><span class="material-symbols-outlined text-[14px] align-middle">edit</span></button>'
                + '<button type="button" class="folder-delete-btn px-2 py-1 rounded-md border border-[var(--admin-border)] hover:bg-red-50 dark:hover:bg-red-950 text-red-500 cursor-pointer" title="' + escapeHtml(t('common.delete')) + '"><span class="material-symbols-outlined text-[14px] align-middle">delete</span></button>'
                + '</td>';

            tr.onclick = function() { window.navigateMediaFolder(folderPath); };
            tr.querySelector('.folder-rename-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.openMediaRenameFolderModal(folderPath);
            });
            tr.querySelector('.folder-delete-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.confirmDeleteMediaFolder(folderPath);
            });
            attachFolderDropBehavior(tr, folderPath);
            tbody.appendChild(tr);
        });

        data.assets.forEach(function(asset) {
            const folder = extractAssetFolder(asset);
            const ext = asset.file_name && asset.file_name.includes('.') ? asset.file_name.split('.').pop().toUpperCase() : 'FILE';
            const isChecked = state.selectedIds.has(asset.id);
            const tr = document.createElement('tr');
            tr.id = 'media-row-' + asset.id;
            tr.draggable = true;
            tr.className = 'media-card-item transition-colors cursor-pointer '
                + (isChecked ? 'bg-[var(--admin-accent-soft)]/40' : 'hover:bg-[var(--admin-surface-hover)]');

            tr.innerHTML = ''
                + '<td class="px-3 py-2 text-center"><input type="checkbox" class="media-select-box w-4 h-4 rounded accent-amber-600 cursor-pointer" data-id="' + escapeHtml(asset.id) + '" data-url="' + escapeHtml(asset.public_url) + '" data-name="' + escapeHtml(asset.file_name) + '" ' + (isChecked ? 'checked' : '') + ' /></td>'
                + '<td class="px-3 py-2"><div class="flex items-center space-x-2.5 min-w-0">'
                + '<div class="w-8 h-8 rounded-lg bg-stone-100 dark:bg-stone-900 border border-[var(--admin-border)] overflow-hidden flex items-center justify-center shrink-0">' + buildFileThumbHtml(asset, true) + '</div>'
                + '<div class="min-w-0"><div class="font-semibold text-[var(--admin-text)] truncate max-w-xs" title="' + escapeHtml(asset.file_name) + '">' + escapeHtml(asset.file_name) + '</div>'
                + (asset.alt ? '<div class="text-[10px] text-[var(--admin-text-muted)] truncate max-w-xs">' + escapeHtml(asset.alt) + '</div>' : '')
                + '</div></div></td>'
                + '<td class="px-3 py-2 hidden md:table-cell font-mono text-[11px] text-[var(--admin-text-muted)]">/' + escapeHtml(folder) + '</td>'
                + '<td class="px-3 py-2 hidden sm:table-cell font-mono text-[11px] text-[var(--admin-text-muted)]">' + escapeHtml(ext) + '</td>'
                + '<td class="px-3 py-2 hidden sm:table-cell text-right font-mono text-[11px] text-[var(--admin-text-muted)]">' + escapeHtml(formatSize(asset.file_size)) + '</td>'
                + '<td class="px-3 py-2 hidden lg:table-cell font-mono text-[11px] text-[var(--admin-text-muted)]">' + escapeHtml(formatDate(asset.created_at)) + '</td>'
                + '<td class="px-3 py-2 text-right whitespace-nowrap space-x-1">'
                + '<button type="button" class="row-copy-btn px-2 py-1 rounded-md border border-[var(--admin-border)] hover:bg-[var(--admin-canvas)] text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer" title="' + escapeHtml(t('common.copy')) + '"><span class="material-symbols-outlined text-[14px] align-middle">content_copy</span></button>'
                + '<button type="button" class="row-move-btn px-2 py-1 rounded-md border border-[var(--admin-border)] hover:bg-[var(--admin-canvas)] text-amber-500 cursor-pointer" title="' + escapeHtml(t('media.btn_batch_move')) + '"><span class="material-symbols-outlined text-[14px] align-middle">drive_file_move</span></button>'
                + '<button type="button" class="row-del-btn px-2 py-1 rounded-md border border-[var(--admin-border)] hover:bg-red-50 dark:hover:bg-red-950 text-red-500 cursor-pointer" title="' + escapeHtml(t('common.delete')) + '"><span class="material-symbols-outlined text-[14px] align-middle">delete</span></button>'
                + '</td>';

            const cb = tr.querySelector('.media-select-box');
            if (cb) {
                cb.addEventListener('click', function(ev) { ev.stopPropagation(); });
                cb.addEventListener('change', function() {
                    if (cb.checked) state.selectedIds.add(asset.id);
                    else state.selectedIds.delete(asset.id);
                    window.updateBatchState();
                });
            }
            tr.querySelector('.row-copy-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                navigator.clipboard.writeText(asset.public_url || '');
                window.showToast && window.showToast(t('common.copy_clipboard_success'), 'success');
            });
            tr.querySelector('.row-move-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.openMediaMoveFolderModal([asset.id]);
            });
            tr.querySelector('.row-del-btn')?.addEventListener('click', function(ev) {
                ev.stopPropagation();
                window.showConfirmDialog({
                    title: t('media.btn_delete_file'),
                    message: t('media.confirm_delete_named', { name: asset.file_name }),
                    icon: 'delete',
                    onConfirm: async function() {
                        try {
                            const res = await fetch('/admin/media/api/delete/' + encodeURIComponent(asset.id), { method: 'DELETE' });
                            const data = await res.json().catch(function() { return {}; });
                            if (!res.ok || data.success === false) {
                                window.showToast && window.showToast((data && data.error) || t('common.error'), 'error');
                                return;
                            }
                            await refreshMediaData();
                        } catch (e) {
                            window.showToast && window.showToast((e && e.message) || t('common.network_error'), 'error');
                        }
                    }
                });
            });
            tr.addEventListener('dragstart', function(ev) { startMediaDrag(ev, asset.id); });
            tr.onclick = function() { window.openMediaModal(asset); };
            tbody.appendChild(tr);
        });

        wrap.appendChild(table);
        host.appendChild(wrap);
    }

    function renderMediaExplorer() {
        const host = document.getElementById('media-explorer-host');
        const emptyEl = document.getElementById('media-empty-state');
        const badge = document.getElementById('media-filter-count');
        if (!host) return;

        renderBreadcrumbs();
        renderViewToggleButtons();

        const data = getFilteredSortedEntries();
        const totalVisible = data.folders.length + data.assets.length;

        if (badge) {
            badge.textContent = data.isSearching
                ? t('common.matching_records', { count: totalVisible })
                : t('common.total_records', { count: totalVisible });
        }

        host.innerHTML = '';
        if (totalVisible === 0) {
            if (emptyEl) {
                emptyEl.textContent = data.isSearching
                    ? t('common.no_matching_records')
                    : (state.currentFolder ? t('media.empty_folder') : t('media.empty'));
                emptyEl.classList.remove('hidden');
            }
        } else {
            if (emptyEl) emptyEl.classList.add('hidden');
            if (state.viewMode === 'list') renderListMode(host, data);
            else renderGridMode(host, data);
        }

        window.updateBatchState();
    }

    async function refreshMediaData() {
        const qs = state.siteId ? ('?site_id=' + encodeURIComponent(state.siteId)) : '';
        const res = await fetch('/admin/media/api/list' + qs, { headers: { 'Accept': 'application/json' } });
        const data = await res.json().catch(function() { return {}; });
        if (res.ok && data.success) {
            state.assets = data.assets || [];
            state.folders = expandFoldersList(data.folders || [], state.assets);
            if (state.currentFolder && !state.folders.includes(state.currentFolder)) {
                state.currentFolder = getParentFolder(state.currentFolder);
            }
            const validIds = new Set(state.assets.map(function(a) { return a.id; }));
            Array.from(state.selectedIds).forEach(function(id) {
                if (!validIds.has(id)) state.selectedIds.delete(id);
            });
            syncUrlQuery(false);
            renderMediaExplorer();
        }
    }

    async function executeBatchMove(ids, targetFolder) {
        const cleanIds = Array.from(new Set((ids || []).filter(Boolean)));
        if (cleanIds.length === 0) return;
        const normFolder = normalizeFolderPath(targetFolder);
        let movedTotal = 0;

        for (let i = 0; i < cleanIds.length; i += 50) {
            const chunk = cleanIds.slice(i, i + 50);
            const res = await fetch('/admin/media/api/batch-move', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: chunk, folder: normFolder, site_id: state.siteId || undefined })
            });
            const data = await res.json().catch(function() { return {}; });
            if (!res.ok || !data.success) {
                window.showToast && window.showToast(data.error || t('common.error'), 'error');
                return;
            }
            movedTotal += chunk.length;
        }

        cleanIds.forEach(function(id) { state.selectedIds.delete(id); });
        window.showToast && window.showToast(
            t('media.batch_move_success', { count: movedTotal, folder: normFolder ? ('/' + normFolder) : t('media.root_folder') }),
            'success'
        );
        await refreshMediaData();
    }

    window.navigateMediaFolder = function(folderPath, skipPush) {
        state.currentFolder = normalizeFolderPath(folderPath);
        state.selectedIds.clear();
        syncUrlQuery(!skipPush);
        renderMediaExplorer();
    };

    window.navigateMediaUp = function() {
        if (!state.currentFolder) return;
        window.navigateMediaFolder(getParentFolder(state.currentFolder));
    };

    window.setMediaViewMode = function(mode) {
        state.viewMode = mode === 'list' ? 'list' : 'grid';
        try { localStorage.setItem(STORAGE_VIEW_KEY, state.viewMode); } catch {}
        syncUrlQuery(false);
        renderMediaExplorer();
    };

    window.updateBatchState = function() {
        const checked = Array.from(document.querySelectorAll('.media-select-box:checked'));
        const toolbar = document.getElementById('batch-toolbar');
        const badge = document.getElementById('selected-count-badge');
        if (checked.length > 0) {
            if (toolbar) toolbar.classList.remove('hidden');
            if (badge) badge.innerText = t('media.selected_count', { count: checked.length });
        } else {
            if (toolbar) toolbar.classList.add('hidden');
        }
    };

    window.selectAllMedia = function() {
        document.querySelectorAll('.media-select-box').forEach(function(cb) {
            cb.checked = true;
            const id = cb.getAttribute('data-id');
            if (id) state.selectedIds.add(id);
        });
        renderMediaExplorer();
    };

    window.deselectAllMedia = function() {
        state.selectedIds.clear();
        document.querySelectorAll('.media-select-box').forEach(function(cb) { cb.checked = false; });
        renderMediaExplorer();
    };

    window.batchCopyUrls = function() {
        const checked = Array.from(document.querySelectorAll('.media-select-box:checked'));
        const urls = checked.map(function(cb) { return cb.getAttribute('data-url'); }).join('\n');
        navigator.clipboard.writeText(urls);
        window.showToast(t('media.batch_copy_urls_success', { count: checked.length }), 'success');
    };

    window.batchCopyMarkdown = function() {
        const checked = Array.from(document.querySelectorAll('.media-select-box:checked'));
        const mds = checked.map(function(cb) {
            return '![' + (cb.getAttribute('data-name') || 'image') + '](' + cb.getAttribute('data-url') + ')';
        }).join('\n');
        navigator.clipboard.writeText(mds);
        window.showToast(t('media.batch_copy_md_success', { count: checked.length }), 'success');
    };

    window.batchDeleteMediaSelected = function() {
        const checked = Array.from(document.querySelectorAll('.media-select-box:checked'));
        if (checked.length === 0) return;

        window.showConfirmDialog({
            title: t('common.confirm_delete_title'),
            message: t('media.confirm_batch_delete', { count: checked.length }),
            icon: 'delete_forever',
            onConfirm: async function() {
                try {
                    for (let i = 0; i < checked.length; i++) {
                        const id = checked[i].getAttribute('data-id');
                        if (id) {
                            const res = await fetch('/admin/media/api/delete/' + encodeURIComponent(id), { method: 'DELETE' });
                            const data = await res.json().catch(function() { return {}; });
                            if (!res.ok || data.success === false) {
                                window.showToast && window.showToast((data && data.error) || t('common.error'), 'error');
                                await refreshMediaData();
                                return;
                            }
                        }
                    }
                    state.selectedIds.clear();
                    await refreshMediaData();
                } catch (e) {
                    window.showToast && window.showToast((e && e.message) || t('common.network_error'), 'error');
                }
            }
        });
    };

    window.openMediaCreateFolderModal = function() {
        state.folderModalMode = 'create';
        state.folderModalTarget = state.currentFolder;
        const modal = document.getElementById('media-folder-modal');
        const heading = document.getElementById('media-folder-modal-heading');
        const parentRow = document.getElementById('media-folder-parent-row');
        const input = document.getElementById('media-folder-name-input');
        if (heading) heading.textContent = t('media.modal_create_folder_title');
        if (parentRow) {
            parentRow.textContent = t('media.parent_path_prefix') + (state.currentFolder ? ('/' + state.currentFolder) : ('/ (' + t('media.root_folder') + ')'));
        }
        if (input) input.value = '';
        if (modal) modal.classList.remove('hidden');
        setTimeout(function() { input && input.focus(); }, 30);
    };

    window.openMediaRenameFolderModal = function(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return;
        state.folderModalMode = 'rename';
        state.folderModalTarget = norm;
        const modal = document.getElementById('media-folder-modal');
        const heading = document.getElementById('media-folder-modal-heading');
        const parentRow = document.getElementById('media-folder-parent-row');
        const input = document.getElementById('media-folder-name-input');
        const parent = getParentFolder(norm);
        if (heading) heading.textContent = t('media.modal_rename_folder_title');
        if (parentRow) parentRow.textContent = t('media.parent_path_prefix') + (parent ? ('/' + parent) : '/');
        if (input) input.value = getFolderName(norm);
        if (modal) modal.classList.remove('hidden');
        setTimeout(function() { input && input.focus(); input && input.select(); }, 30);
    };

    window.closeMediaFolderModal = function() {
        const modal = document.getElementById('media-folder-modal');
        if (modal) modal.classList.add('hidden');
    };

    async function submitMediaFolderModal() {
        const input = document.getElementById('media-folder-name-input');
        const name = String(input ? input.value : '').trim();
        if (!name || name.includes('/') || name.includes('\\')) {
            window.showToast && window.showToast(t('media.invalid_folder_name'), 'warning');
            return;
        }
        const submitBtn = document.getElementById('media-folder-modal-submit');
        if (submitBtn) submitBtn.disabled = true;
        try {
            const isRename = state.folderModalMode === 'rename';
            const url = isRename ? '/admin/media/api/folders/rename' : '/admin/media/api/folders/create';
            const payload = isRename
                ? { oldPath: state.folderModalTarget, newName: name, site_id: state.siteId || undefined }
                : { parentPath: state.currentFolder, name: name, site_id: state.siteId || undefined };
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(function() { return {}; });
            if (!res.ok || !data.success) {
                window.showToast && window.showToast(data.error || t('common.error'), 'error');
                return;
            }
            window.closeMediaFolderModal();
            window.showToast && window.showToast(t('common.success'), 'success');
            await refreshMediaData();
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    window.confirmDeleteMediaFolder = function(folderPath) {
        const norm = normalizeFolderPath(folderPath);
        if (!norm) return;
        window.showConfirmDialog({
            title: t('media.modal_delete_folder_title'),
            message: t('media.confirm_delete_folder', { name: '/' + norm }),
            icon: 'folder_delete',
            onConfirm: async function() {
                const r = await window.walnutFetchJson('/admin/media/api/folders/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: norm, site_id: state.siteId || undefined })
                }, t('common.error'));
                if (r.ok) {
                    if (state.currentFolder === norm || state.currentFolder.startsWith(norm + '/')) {
                        state.currentFolder = r.data.parentPath || '';
                    }
                    window.showToast && window.showToast(t('common.success'), 'success');
                    await refreshMediaData();
                } else {
                    window.showToast && window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    window.openMediaMoveFolderModal = function(explicitIds) {
        const ids = Array.isArray(explicitIds) && explicitIds.length > 0
            ? explicitIds
            : Array.from(document.querySelectorAll('.media-select-box:checked')).map(function(cb) { return cb.getAttribute('data-id'); }).filter(Boolean);
        if (ids.length === 0) {
            window.showToast && window.showToast(t('common.no_nodes_selected'), 'warning');
            return;
        }
        state.moveTargetIds = ids;

        const modal = document.getElementById('media-move-folder-modal');
        const heading = document.getElementById('media-move-modal-heading');
        const tree = document.getElementById('media-move-folder-tree');
        const targetInp = document.getElementById('media-move-target-input');

        if (heading) heading.textContent = t('media.modal_move_title', { count: ids.length });
        if (targetInp) targetInp.value = state.currentFolder;

        if (tree) {
            tree.innerHTML = '';
            const addRow = function(label, folderPath, depth) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center space-x-2 hover:bg-[var(--admin-surface-hover)] text-[var(--admin-text)] transition cursor-pointer';
                btn.style.paddingLeft = (10 + depth * 16) + 'px';
                const ico = document.createElement('span');
                ico.className = 'material-symbols-outlined text-[15px] text-amber-500 shrink-0';
                ico.textContent = folderPath ? 'folder' : 'home';
                const txt = document.createElement('span');
                txt.className = 'truncate font-medium';
                txt.textContent = label;
                btn.appendChild(ico);
                btn.appendChild(txt);
                btn.onclick = function() {
                    if (targetInp) targetInp.value = folderPath;
                    tree.querySelectorAll('button').forEach(function(b) {
                        b.classList.remove('bg-[var(--admin-accent-soft)]', 'text-[var(--admin-accent-text)]');
                    });
                    btn.classList.add('bg-[var(--admin-accent-soft)]', 'text-[var(--admin-accent-text)]');
                };
                tree.appendChild(btn);
            };
            addRow('/ (' + t('media.root_folder') + ')', '', 0);
            state.folders.forEach(function(f) {
                const depth = f.split('/').length;
                addRow(getFolderName(f) + '  (/' + f + ')', f, depth);
            });
        }

        if (modal) modal.classList.remove('hidden');
    };

    window.closeMediaMoveFolderModal = function() {
        const modal = document.getElementById('media-move-folder-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.submitMediaMoveFolder = async function() {
        const targetInp = document.getElementById('media-move-target-input');
        const targetFolder = targetInp ? targetInp.value : '';
        window.closeMediaMoveFolderModal();
        await executeBatchMove(state.moveTargetIds, targetFolder);
    };

    window.openMediaModal = function(asset) {
        const modal = document.getElementById('media-detail-modal');
        const imgPrev = document.getElementById('modal-img-preview');
        const docPrev = document.getElementById('modal-doc-preview');

        const nameEl = document.getElementById('modal-file-name');
        const mimeEl = document.getElementById('modal-mime-type');
        const sizeEl = document.getElementById('modal-file-size');
        const dateEl = document.getElementById('modal-created-at');
        const keyEl = document.getElementById('modal-r2-key');

        if (nameEl) nameEl.innerText = asset.file_name;
        if (mimeEl) mimeEl.innerText = asset.mime_type;
        if (sizeEl) sizeEl.innerText = formatSize(asset.file_size);
        if (dateEl) dateEl.innerText = formatDate(asset.created_at);
        if (keyEl) keyEl.innerText = asset.r2_key || '';

        let assetMeta = {};
        try {
            assetMeta = asset.metadata ? (typeof asset.metadata === 'string' ? JSON.parse(asset.metadata) : asset.metadata) : {};
        } catch {}

        const metaTitleInput = document.getElementById('modal-meta-title');
        const metaAltInput = document.getElementById('modal-meta-alt');
        const editFilenameInput = document.getElementById('modal-edit-filename');
        const editFolderInput = document.getElementById('modal-edit-folder');
        const editIsPublicInput = document.getElementById('modal-edit-is-public');
        const quickPicks = document.getElementById('modal-folder-quick-picks');

        if (metaTitleInput) metaTitleInput.value = assetMeta.title || asset.title || '';
        if (metaAltInput) metaAltInput.value = assetMeta.alt || asset.alt || '';
        if (editFilenameInput) editFilenameInput.value = asset.file_name || '';
        if (editFolderInput) editFolderInput.value = extractAssetFolder(asset);
        if (editIsPublicInput) editIsPublicInput.checked = asset.is_public === undefined ? true : Boolean(Number(asset.is_public));

        if (quickPicks) {
            quickPicks.innerHTML = '';
            const makePick = function(label, val) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'px-2 py-0.5 rounded-md border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:border-amber-500 text-[10px] font-mono text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer';
                chip.textContent = label;
                chip.onclick = function() {
                    if (editFolderInput) editFolderInput.value = val;
                };
                quickPicks.appendChild(chip);
            };
            makePick('/ (' + t('media.root_folder') + ')', '');
            state.folders.slice(0, 20).forEach(function(f) { makePick('/' + f, f); });
        }

        const saveBtn = document.getElementById('modal-save-btn');
        if (saveBtn) {
            saveBtn.onclick = async function() {
                saveBtn.disabled = true;
                try {
                    const r = await window.walnutFetchJson('/admin/media/api/update/' + encodeURIComponent(asset.id), {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            title: metaTitleInput ? metaTitleInput.value : '',
                            alt: metaAltInput ? metaAltInput.value : '',
                            file_name: editFilenameInput ? editFilenameInput.value : asset.file_name,
                            folder: editFolderInput ? editFolderInput.value : '',
                            is_public: editIsPublicInput ? editIsPublicInput.checked : true
                        })
                    }, t('common.error'));
                    if (r.ok) {
                        window.showToast && window.showToast(t('media.save_meta_success'), 'success');
                        window.closeMediaModal();
                        await refreshMediaData();
                    } else {
                        window.showToast && window.showToast(r.error || t('common.error'), 'error');
                    }
                } finally {
                    saveBtn.disabled = false;
                }
            };
        }

        const urlInput = document.getElementById('modal-url-input');
        const mdInput = document.getElementById('modal-md-input');
        const htmlInput = document.getElementById('modal-html-input');
        const directLink = document.getElementById('modal-direct-link');
        const downloadLink = document.getElementById('modal-download-link');

        const isImg = asset.mime_type && asset.mime_type.startsWith('image/');
        if (urlInput) urlInput.value = asset.public_url;
        if (mdInput) mdInput.value = isImg ? '![' + asset.file_name + '](' + asset.public_url + ')' : '[' + asset.file_name + '](' + asset.public_url + ')';
        if (htmlInput) htmlInput.value = isImg ? '<img src="' + asset.public_url + '" alt="' + asset.file_name + '" />' : '<a href="' + asset.public_url + '" download>' + asset.file_name + '</a>';
        if (directLink) directLink.href = asset.public_url;
        if (downloadLink) {
            downloadLink.href = asset.public_url;
            downloadLink.download = asset.file_name;
        }

        if (isImg) {
            if (imgPrev) { imgPrev.src = asset.public_url; imgPrev.classList.remove('hidden'); }
            if (docPrev) docPrev.classList.add('hidden');
        } else {
            if (imgPrev) imgPrev.classList.add('hidden');
            if (docPrev) docPrev.classList.remove('hidden');
        }

        const deleteBtn = document.getElementById('modal-delete-btn');
        if (deleteBtn) {
            deleteBtn.onclick = function() {
                window.showConfirmDialog({
                    title: t('media.btn_delete_file'),
                    message: t('media.confirm_delete_named', { name: asset.file_name }),
                    icon: 'delete',
                    onConfirm: async function() {
                        try {
                            const res = await fetch('/admin/media/api/delete/' + encodeURIComponent(asset.id), { method: 'DELETE' });
                            const data = await res.json().catch(function() { return {}; });
                            if (!res.ok || data.success === false) {
                                window.showToast && window.showToast((data && data.error) || t('common.error'), 'error');
                                return;
                            }
                            window.closeMediaModal();
                            await refreshMediaData();
                        } catch (e) {
                            window.showToast && window.showToast((e && e.message) || t('common.network_error'), 'error');
                        }
                    }
                });
            };
        }

        if (modal) modal.classList.remove('hidden');
    };

    window.closeMediaModal = function() {
        const modal = document.getElementById('media-detail-modal');
        const imgPrev = document.getElementById('modal-img-preview');
        if (imgPrev) {
            imgPrev.classList.add('hidden');
            imgPrev.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        }
        if (modal) modal.classList.add('hidden');
    };

    window.copyModalInput = function(id) {
        const input = document.getElementById(id);
        if (input) {
            navigator.clipboard.writeText(input.value);
            window.showToast(t('common.copy_clipboard_success'), 'success');
        }
    };

    async function uploadFileListToCurrentFolder(fileList) {
        if (!fileList || fileList.length === 0) return;
        const statusEl = document.getElementById('upload-status');
        if (statusEl) {
            statusEl.classList.remove('hidden');
            statusEl.innerText = t('media.uploading', { count: fileList.length });
        }

        const fd = new FormData();
        if (state.currentFolder) {
            fd.append('folder', state.currentFolder);
        }
        for (let i = 0; i < fileList.length; i++) {
            const processedFile = typeof window.walnutConvertImageToWebp === 'function'
                ? await window.walnutConvertImageToWebp(fileList[i])
                : fileList[i];
            fd.append('files', processedFile);
            if (typeof window.walnutGenerateImageVariants === 'function') {
                const vars = await window.walnutGenerateImageVariants(processedFile);
                if (vars && vars.sm) fd.append('variant_sm_' + i, vars.sm);
                if (vars && vars.md) fd.append('variant_md_' + i, vars.md);
            }
        }

        const searchParams = new URLSearchParams(window.location.search);
        const siteIdParam = state.siteId || searchParams.get('site_id');
        const uploadUrl = '/admin/media/api/upload' + (siteIdParam ? '?site_id=' + encodeURIComponent(siteIdParam) : '');

        try {
            const res = await fetch(uploadUrl, { method: 'POST', body: fd });
            const data = await res.json().catch(function() { return {}; });
            if (res.ok && data.success) {
                window.showToast && window.showToast(t('media.upload_success'), 'success');
                if (statusEl) statusEl.classList.add('hidden');
                await refreshMediaData();
            } else {
                const errMsg = data.error || t('common.error');
                if (statusEl) statusEl.innerText = errMsg;
                window.showToast && window.showToast(errMsg, 'error');
            }
        } catch {
            if (statusEl) statusEl.innerText = t('common.network_error');
            window.showToast && window.showToast(t('common.network_error'), 'error');
        }
    }

    window.openBatchRenameModal = function() {
        const selected = Array.from(document.querySelectorAll('.media-select-box:checked'));
        if (selected.length === 0) {
            window.showToast && window.showToast(t('common.no_nodes_selected'), 'warning');
            return;
        }
        const modal = document.getElementById('media-batch-rename-modal');
        const countEl = document.getElementById('rename-modal-count');
        if (countEl) countEl.innerText = String(selected.length);
        if (modal) modal.classList.remove('hidden');
    };

    window.closeBatchRenameModal = function() {
        const modal = document.getElementById('media-batch-rename-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.submitBatchRename = async function() {
        const prefix = (document.getElementById('rename-prefix-input')?.value || '').trim();
        const replaceFrom = (document.getElementById('rename-from-input')?.value || '');
        const replaceTo = (document.getElementById('rename-to-input')?.value || '');

        const selected = Array.from(document.querySelectorAll('.media-select-box:checked'));
        const items = selected.map(function(box, idx) {
            const id = box.getAttribute('data-id');
            const oldName = box.getAttribute('data-name') || 'file';
            const ext = oldName.includes('.') ? oldName.substring(oldName.lastIndexOf('.')) : '';
            const base = oldName.includes('.') ? oldName.substring(0, oldName.lastIndexOf('.')) : oldName;

            let newBase = base;
            if (replaceFrom) newBase = newBase.split(replaceFrom).join(replaceTo);
            if (prefix) newBase = prefix + '_' + (idx + 1) + '_' + newBase;
            return { id: id, newName: newBase + ext };
        });

        for (let i = 0; i < items.length; i += 15) {
            const slice = items.slice(i, i + 15);
            const r = await window.walnutFetchJson('/admin/media/api/batch-rename', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: slice })
            }, t('common.error'));
            if (!r.ok) {
                window.showToast && window.showToast(r.error || t('common.error'), 'error');
                return;
            }
        }
        window.closeBatchRenameModal();
        window.showToast && window.showToast(t('common.success'), 'success');
        await refreshMediaData();
    };

    function initMediaExplorer() {
        const stateEl = document.getElementById('media-explorer-state');
        if (!stateEl || stateEl.dataset.initialized === '1') return;
        stateEl.dataset.initialized = '1';

        try {
            const parsed = JSON.parse(stateEl.textContent || '{}');
            state.siteId = parsed.siteId || '';
            state.currentFolder = normalizeFolderPath(parsed.currentFolder || '');
            state.assets = Array.isArray(parsed.assets) ? parsed.assets : [];
            state.folders = expandFoldersList(parsed.folders || [], state.assets);

            const urlView = new URLSearchParams(window.location.search).get('view');
            let savedView = null;
            try { savedView = localStorage.getItem(STORAGE_VIEW_KEY); } catch {}
            state.viewMode = urlView === 'list' || urlView === 'grid'
                ? urlView
                : (savedView === 'list' ? 'list' : (parsed.viewMode === 'list' ? 'list' : 'grid'));
        } catch {}

        const uploadInput = document.getElementById('media-upload-input');
        if (uploadInput) {
            uploadInput.addEventListener('change', async function(e) {
                await uploadFileListToCurrentFolder(e.target.files);
                uploadInput.value = '';
            });
        }

        const searchInput = document.getElementById('media-search-input');
        if (searchInput) {
            searchInput.addEventListener('input', function() {
                state.searchQuery = searchInput.value || '';
                renderMediaExplorer();
            });
        }

        const sortSelect = document.getElementById('media-sort-select');
        if (sortSelect) {
            sortSelect.addEventListener('change', function() {
                state.sortBy = sortSelect.value || 'date_desc';
                renderMediaExplorer();
            });
        }

        const folderSubmitBtn = document.getElementById('media-folder-modal-submit');
        if (folderSubmitBtn) folderSubmitBtn.onclick = submitMediaFolderModal;
        const folderNameInput = document.getElementById('media-folder-name-input');
        if (folderNameInput) {
            folderNameInput.addEventListener('keydown', function(e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submitMediaFolderModal();
                } else if (e.key === 'Escape') {
                    window.closeMediaFolderModal();
                }
            });
        }

        const dropzone = document.getElementById('media-dropzone-area');
        if (dropzone && !dropzone.dataset.mediaDropBound) {
            dropzone.dataset.mediaDropBound = '1';
            dropzone.addEventListener('dragover', function(e) {
                const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
                if (types.includes('Files') && !types.includes('application/x-walnut-media')) {
                    e.preventDefault();
                    dropzone.classList.add('ring-2', 'ring-dashed', 'ring-amber-500', 'bg-amber-50/30', 'dark:bg-amber-950/20');
                }
            });
            dropzone.addEventListener('dragleave', function() {
                dropzone.classList.remove('ring-2', 'ring-dashed', 'ring-amber-500', 'bg-amber-50/30', 'dark:bg-amber-950/20');
            });
            dropzone.addEventListener('drop', async function(e) {
                dropzone.classList.remove('ring-2', 'ring-dashed', 'ring-amber-500', 'bg-amber-50/30', 'dark:bg-amber-950/20');
                const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
                if (types.includes('Files') && !types.includes('application/x-walnut-media') && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    e.preventDefault();
                    await uploadFileListToCurrentFolder(e.dataTransfer.files);
                }
            });
        }

        if (!window.__walnutMediaPopstateBound) {
            window.__walnutMediaPopstateBound = true;
            window.addEventListener('popstate', function() {
                if (!document.getElementById('media-explorer-grid') && !document.getElementById('media-dropzone-area')) return;
                const urlFolder = new URLSearchParams(window.location.search).get('folder') || '';
                if (typeof window.navigateMediaFolder === 'function') {
                    window.navigateMediaFolder(urlFolder, true);
                }
            });
        }

        renderMediaExplorer();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initMediaExplorer);
    } else {
        initMediaExplorer();
    }
    document.addEventListener('htmx:afterSwap', initMediaExplorer);
})();
