(function() {
    'use strict';

    const t = function(k, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(k, params) : k;
    };

    let currentOptions = {};
    let bgImageObj = null;

    function ensureModalDoms() {
        if (!document.getElementById('og-card-generator-modal')) {
            const modal = document.createElement('div');
            modal.id = 'og-card-generator-modal';
            modal.className = 'hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4';
            modal.innerHTML = `
                <div class="bg-white dark:bg-stone-800 rounded-3xl max-w-2xl w-full p-6 shadow-2xl border border-stone-200 dark:border-stone-700 space-y-4 max-h-[90vh] overflow-y-auto">
                    <div class="flex justify-between items-center border-b border-stone-100 dark:border-stone-700 pb-3">
                        <div class="flex items-center space-x-2">
                            <span class="material-symbols-outlined text-amber-600 text-[22px]">palette</span>
                            <h3 class="font-black text-sm text-stone-900 dark:text-white uppercase tracking-wider">${t('editor.og_modal_title')}</h3>
                        </div>
                        <button type="button" onclick="window.closeOgCardModal()" class="p-1 rounded-lg text-stone-400 hover:text-stone-700 dark:hover:text-white cursor-pointer">
                            <span class="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>

                    <div class="rounded-2xl overflow-hidden border border-stone-200 dark:border-stone-700 bg-stone-900 shadow-inner flex items-center justify-center">
                        <canvas id="og-preview-canvas" width="1200" height="630" class="w-full h-auto max-h-64 object-contain"></canvas>
                    </div>

                    <div class="space-y-3 text-xs">
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                                <label class="block font-bold text-stone-700 dark:text-stone-300 mb-1">${t('editor.og_field_title')}</label>
                                <input type="text" id="og-modal-title" class="w-full bg-stone-50 dark:bg-stone-900 border border-stone-200 dark:border-stone-700 rounded-xl px-3 py-2 text-xs font-bold text-stone-900 dark:text-white outline-none focus:border-amber-500" />
                            </div>
                            <div>
                                <label class="block font-bold text-stone-700 dark:text-stone-300 mb-1">${t('editor.og_field_site')}</label>
                                <input type="text" id="og-modal-site" value="WALNUT CMS" class="w-full bg-stone-50 dark:bg-stone-900 border border-stone-200 dark:border-stone-700 rounded-xl px-3 py-2 text-xs font-mono text-stone-900 dark:text-white outline-none focus:border-amber-500" />
                            </div>
                        </div>

                        <div>
                            <label class="block font-bold text-stone-700 dark:text-stone-300 mb-1">${t('editor.og_field_desc')}</label>
                            <textarea id="og-modal-desc" rows="2" class="w-full bg-stone-50 dark:bg-stone-900 border border-stone-200 dark:border-stone-700 rounded-xl p-2.5 text-xs text-stone-800 dark:text-stone-100 outline-none focus:border-amber-500 resize-none leading-relaxed"></textarea>
                        </div>

                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                                <label class="block font-bold text-stone-700 dark:text-stone-300 mb-1">${t('editor.og_field_theme')}</label>
                                <edge-select id="og-modal-theme" class="w-full bg-stone-50 dark:bg-stone-900 border border-stone-200 dark:border-stone-700 rounded-xl px-3 py-2 text-xs text-stone-800 dark:text-stone-100 outline-none focus:border-amber-500">
                                    <option value="dark_slate">${t('editor.og_theme_dark_slate')}</option>
                                    <option value="emerald_glow">${t('editor.og_theme_emerald_glow')}</option>
                                    <option value="indigo_modern">${t('editor.og_theme_indigo_modern')}</option>
                                    <option value="sunset_gradient">${t('editor.og_theme_sunset_gradient')}</option>
                                    <option value="custom_bg">${t('editor.og_theme_custom_bg')}</option>
                                </edge-select>
                            </div>
                            <div id="og-custom-bg-box" class="hidden">
                                <label class="block font-bold text-stone-700 dark:text-stone-300 mb-1">${t('editor.og_field_custom_bg')}</label>
                                <div class="flex space-x-1">
                                    <input type="text" id="og-modal-bg-url" placeholder="https://.../bg.jpg" class="flex-1 bg-stone-50 dark:bg-stone-900 border border-stone-200 dark:border-stone-700 rounded-xl px-3 py-2 text-xs font-mono outline-none focus:border-amber-500" />
                                    <button type="button" onclick="window.openMediaPickerForOgBg()" class="bg-stone-200 dark:bg-stone-700 hover:bg-stone-300 text-stone-700 dark:text-white px-2.5 rounded-xl font-bold text-xs shrink-0 cursor-pointer">${t('editor.btn_pick_media')}</button>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="flex items-center justify-end space-x-3 pt-3 border-t border-stone-100 dark:border-stone-700">
                        <button type="button" onclick="window.closeOgCardModal()" class="px-4 py-2 text-xs font-bold text-stone-500 hover:text-stone-700 dark:hover:text-white cursor-pointer">${t('common.cancel')}</button>
                        <button type="button" id="og-generate-upload-btn" onclick="window.generateAndUploadOgCard()" class="bg-[#B45309] hover:bg-[#92400E] text-white px-5 py-2 rounded-xl text-xs font-black shadow-md transition flex items-center space-x-1 cursor-pointer">
                            <span class="material-symbols-outlined text-[16px]">cloud_upload</span>
                            <span>${t('editor.og_btn_generate_upload')}</span>
                        </button>
                    </div>
                </div>
            `;
            document.body.appendChild(modal);
            bindModalEvents();
        }

        if (!document.getElementById('media-picker-standalone-modal')) {
            const picker = document.createElement('div');
            picker.id = 'media-picker-standalone-modal';
            picker.className = 'hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4';
            picker.innerHTML = `
                <div class="bg-[var(--admin-surface)] rounded-2xl max-w-3xl w-full p-5 shadow-2xl border border-[var(--admin-border)] space-y-3 max-h-[85vh] flex flex-col">
                    <div class="flex justify-between items-center border-b border-[var(--admin-border)] pb-3 shrink-0">
                        <div class="flex items-center space-x-2">
                            <span class="material-symbols-outlined text-amber-600 text-[20px]">perm_media</span>
                            <h3 class="font-black text-sm text-[var(--admin-text)]">${t('editor.media_picker_title')}</h3>
                        </div>
                        <button type="button" onclick="document.getElementById('media-picker-standalone-modal')?.classList.add('hidden')" class="p-1 rounded-lg text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer">
                            <span class="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-2 shrink-0">
                        <div class="flex items-center space-x-1.5 min-w-0 flex-1 overflow-x-auto thin-scrollbar">
                            <button type="button" id="standalone-picker-up-btn" class="w-6 h-6 rounded border border-[var(--admin-border)] bg-[var(--admin-canvas)] text-[var(--admin-text-muted)] disabled:opacity-40 inline-flex items-center justify-center cursor-pointer shrink-0" disabled>
                                <span class="material-symbols-outlined text-[14px]">arrow_upward</span>
                            </button>
                            <nav id="standalone-picker-breadcrumb" class="flex items-center flex-wrap gap-1 text-[11px] min-w-0"></nav>
                        </div>
                        <div class="flex items-center space-x-1.5 shrink-0">
                            <input type="text" id="standalone-picker-search" placeholder="${t('editor.image_media_search_ph')}" class="h-7 w-40 px-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-canvas)] text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" />
                            <div class="inline-flex items-center p-0.5 rounded-lg bg-[var(--admin-canvas)] border border-[var(--admin-border)]">
                                <button type="button" id="standalone-picker-view-grid" class="h-6 px-1.5 rounded text-xs cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]"><span class="material-symbols-outlined text-[14px] align-middle">grid_view</span></button>
                                <button type="button" id="standalone-picker-view-list" class="h-6 px-1.5 rounded text-xs cursor-pointer text-[var(--admin-text-muted)]"><span class="material-symbols-outlined text-[14px] align-middle">view_list</span></button>
                            </div>
                        </div>
                    </div>
                    <div id="media-picker-grid" class="flex-1 overflow-y-auto thin-scrollbar grid grid-cols-3 sm:grid-cols-4 gap-3 p-1 content-start">
                        <div class="col-span-full py-8 text-center text-stone-400 text-xs">${t('editor.media_picker_loading')}</div>
                    </div>
                </div>
            `;
            document.body.appendChild(picker);
        }
    }

    function bindModalEvents() {
        const titleInp = document.getElementById('og-modal-title');
        const descInp = document.getElementById('og-modal-desc');
        const siteInp = document.getElementById('og-modal-site');
        const themeSelect = document.getElementById('og-modal-theme');
        const bgUrlInp = document.getElementById('og-modal-bg-url');

        [titleInp, descInp, siteInp].forEach(function(el) {
            el?.addEventListener('input', drawCanvas);
        });

        themeSelect?.addEventListener('change', function() {
            const isCustom = this.value === 'custom_bg';
            const customBox = document.getElementById('og-custom-bg-box');
            if (customBox) {
                if (isCustom) customBox.classList.remove('hidden');
                else customBox.classList.add('hidden');
            }
            if (!isCustom) {
                bgImageObj = null;
            }
            drawCanvas();
        });

        bgUrlInp?.addEventListener('change', function() {
            loadCustomBg(this.value);
        });
    }

    function loadCustomBg(url) {
        if (!url) {
            bgImageObj = null;
            drawCanvas();
            return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function() {
            bgImageObj = img;
            drawCanvas();
        };
        img.onerror = function() {
            bgImageObj = null;
            drawCanvas();
        };
        img.src = url;
    }

    function drawCanvas() {
        const canvas = document.getElementById('og-preview-canvas');
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const w = 1200;
        const h = 630;
        const title = (document.getElementById('og-modal-title')?.value || 'Walnut Digital Garden').trim();
        const site = (document.getElementById('og-modal-site')?.value || 'WALNUT CMS').trim();
        const desc = (document.getElementById('og-modal-desc')?.value || '').trim();
        const theme = document.getElementById('og-modal-theme')?.value || 'dark_slate';

        ctx.clearRect(0, 0, w, h);

        if (theme === 'custom_bg' && bgImageObj) {
            ctx.drawImage(bgImageObj, 0, 0, w, h);
            ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
            ctx.fillRect(0, 0, w, h);
        } else if (theme === 'emerald_glow') {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#064e3b');
            grad.addColorStop(1, '#022c22');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);
        } else if (theme === 'indigo_modern') {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#1e1b4b');
            grad.addColorStop(1, '#0f172a');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);
        } else if (theme === 'sunset_gradient') {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#831843');
            grad.addColorStop(0.5, '#4c1d95');
            grad.addColorStop(1, '#0f172a');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);
        } else {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#0f172a');
            grad.addColorStop(1, '#1e293b');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);
        }

        ctx.save();
        ctx.fillStyle = 'rgba(16, 185, 129, 0.15)';
        ctx.beginPath();
        ctx.arc(1050, 100, 260, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
        ctx.beginPath();
        ctx.arc(150, 520, 220, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();

        ctx.fillStyle = '#34d399';
        ctx.font = '900 28px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillText(site.toUpperCase(), 90, 110);

        ctx.fillStyle = '#10b981';
        ctx.fillRect(90, 135, 60, 4);

        ctx.fillStyle = '#ffffff';
        ctx.font = '900 56px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const maxWidth = 1020;
        const lineHeight = 72;
        let y = 240;

        const words = title.split('');
        let currentLine = '';
        let lineCount = 0;

        for (let i = 0; i < words.length; i++) {
            const testLine = currentLine + words[i];
            const metrics = ctx.measureText(testLine);
            if (metrics.width > maxWidth && i > 0) {
                ctx.fillText(currentLine, 90, y);
                currentLine = words[i];
                y += lineHeight;
                lineCount++;
                if (lineCount >= 2 && i < words.length - 1) {
                    currentLine += '...';
                    break;
                }
            } else {
                currentLine = testLine;
            }
        }
        ctx.fillText(currentLine, 90, y);

        if (desc) {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '400 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            const descMaxW = 1000;
            const descLineH = 38;
            let descY = y + 70;
            const descChars = desc.split('');
            let dLine = '';
            let dCount = 0;

            for (let j = 0; j < descChars.length; j++) {
                const test = dLine + descChars[j];
                if (ctx.measureText(test).width > descMaxW && j > 0) {
                    ctx.fillText(dLine, 90, descY);
                    dLine = descChars[j];
                    descY += descLineH;
                    dCount++;
                    if (dCount >= 2) break;
                } else {
                    dLine = test;
                }
            }
            if (dCount < 2) {
                ctx.fillText(dLine, 90, descY);
            }
        }

        ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
        ctx.font = '600 18px monospace';
        ctx.fillText('POWERED BY WALNUT CMS', 890, 570);
    }

    window.openOgCardGeneratorModal = function(options) {
        ensureModalDoms();
        currentOptions = options || {};

        const titleSource = currentOptions.titleInputId ? document.getElementById(currentOptions.titleInputId)?.value : '';
        const summarySource = currentOptions.summaryInputId ? document.getElementById(currentOptions.summaryInputId)?.value : '';

        const titleInp = document.getElementById('og-modal-title');
        const descInp = document.getElementById('og-modal-desc');

        if (titleInp) titleInp.value = titleSource || 'Walnut Digital Garden';
        if (descInp) descInp.value = summarySource || '';

        const modal = document.getElementById('og-card-generator-modal');
        if (modal) modal.classList.remove('hidden');

        setTimeout(drawCanvas, 50);
    };

    window.closeOgCardModal = function() {
        const modal = document.getElementById('og-card-generator-modal');
        if (modal) modal.classList.add('hidden');
        const bgUrlInp = document.getElementById('og-modal-bg-url');
        if (bgUrlInp && bgUrlInp.__walnutBgChangeListener) {
            bgUrlInp.removeEventListener('change', bgUrlInp.__walnutBgChangeListener);
            bgUrlInp.removeEventListener('input', bgUrlInp.__walnutBgChangeListener);
            bgUrlInp.__walnutBgChangeListener = null;
        }
    };

    window.generateAndUploadOgCard = async function() {
        const canvas = document.getElementById('og-preview-canvas');
        const btn = document.getElementById('og-generate-upload-btn');
        if (!canvas) return;

        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<span class="material-symbols-outlined text-[16px] animate-spin">refresh</span><span>' + t('editor.og_btn_generating') + '</span>';
        }

        canvas.toBlob(async function(blob) {
            if (!blob) {
                if (window.showToast) window.showToast(t('common.error'), 'error');
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = '<span class="material-symbols-outlined text-[16px]">cloud_upload</span><span>' + t('editor.og_btn_generate_upload') + '</span>';
                }
                return;
            }

            try {
                const rawName = `og-card-${Date.now().toString(36)}.png`;
                const rawFile = new File([blob], rawName, { type: 'image/png' });
                const processedFile = typeof window.walnutConvertImageToWebp === 'function'
                    ? await window.walnutConvertImageToWebp(rawFile)
                    : rawFile;
                const formData = new FormData();
                formData.append('file', processedFile, processedFile.name || rawName);
                if (typeof window.walnutGenerateImageVariants === 'function') {
                    const vars = await window.walnutGenerateImageVariants(processedFile);
                    if (vars && vars.sm) formData.append('variant_sm', vars.sm);
                    if (vars && vars.md) formData.append('variant_md', vars.md);
                }

                const r = await window.walnutFetchJson('/admin/api/upload', {
                    method: 'POST',
                    body: formData
                }, t('common.error'));
                const data = r.data || {};

                if (r.ok && data.url) {
                    const targetInput = currentOptions.targetInputId ? document.getElementById(currentOptions.targetInputId) : null;
                    if (targetInput) {
                        targetInput.value = data.url;
                    }
                    const previewImg = currentOptions.previewImgId ? document.getElementById(currentOptions.previewImgId) : null;
                    if (previewImg) {
                        previewImg.src = data.url;
                        previewImg.classList.remove('hidden');
                    }
                    window.closeOgCardModal();
                    if (window.showToast) window.showToast(t('editor.og_upload_success'), 'success');
                } else {
                    if (window.showToast) window.showToast('❌ ' + (data.error || t('common.error')), 'error');
                }
            } catch (e) {
                if (window.showToast) window.showToast('❌ ' + t('common.network_error'), 'error');
            } finally {
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = '<span class="material-symbols-outlined text-[16px]">cloud_upload</span><span>' + t('editor.og_btn_generate_upload') + '</span>';
                }
            }
        }, 'image/png');
    };

    window.openMediaPickerForInput = async function(targetInputId, previewImgId) {
        ensureModalDoms();
        const modal = document.getElementById('media-picker-standalone-modal');
        const grid = document.getElementById('media-picker-grid');
        if (!modal || !grid) return;

        modal.classList.remove('hidden');
        grid.innerHTML = '<div class="col-span-full py-8 text-center text-stone-400 text-xs">' + t('editor.media_picker_loading') + '</div>';

        const u = window.__WALNUT_UTILS__ || {};
        const normFolder = u.normalizeFolderPath || function(raw) { return String(raw || '').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, ''); };
        const parentOf = u.parentFolderPath || function(p) { const n = normFolder(p); const i = n.lastIndexOf('/'); return i === -1 ? '' : n.slice(0, i); };
        const baseOf = u.folderBaseName || function(p) { const n = normFolder(p); const i = n.lastIndexOf('/'); return i === -1 ? n : n.slice(i + 1); };

        try {
            const escHtml = (s) => (window.escapeAdminHtml ? window.escapeAdminHtml(s) : String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
            const r = await window.walnutFetchJson('/admin/media/api/list', undefined, t('common.error'));
            if (!r.ok) {
                grid.innerHTML = '<div class="col-span-full py-8 text-center text-red-500 text-xs">' + escHtml(r.error || t('common.error')) + '</div>';
                return;
            }
            const data = r.data || {};
            const assets = (data.assets || []).filter(function(a) {
                return a.mime_type && a.mime_type.startsWith('image/');
            });
            const allFolders = typeof u.expandFolderPaths === 'function'
                ? u.expandFolderPaths(data.folders || [], assets)
                : Array.from(new Set(assets.map(function(a) { return normFolder(a.folder); }).filter(Boolean))).sort();

            let currentFolder = '';
            let viewMode = 'grid';
            try {
                if (localStorage.getItem('walnut_picker_view_mode') === 'list') viewMode = 'list';
            } catch {}

            const searchInp = document.getElementById('standalone-picker-search');
            const upBtn = document.getElementById('standalone-picker-up-btn');
            const breadcrumb = document.getElementById('standalone-picker-breadcrumb');
            const gridBtn = document.getElementById('standalone-picker-view-grid');
            const listBtn = document.getElementById('standalone-picker-view-list');
            if (searchInp) searchInp.value = '';

            const pickAsset = function(asset) {
                const targetInput = document.getElementById(targetInputId);
                if (targetInput) {
                    targetInput.value = asset.public_url;
                    if (typeof Event === 'function' && typeof targetInput.dispatchEvent === 'function') {
                        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
                        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                }
                const previewImg = document.getElementById(previewImgId);
                if (previewImg) {
                    previewImg.src = asset.public_url;
                    previewImg.classList.remove('hidden');
                }
                modal.classList.add('hidden');
                if (window.showToast) window.showToast(t('editor.media_picker_selected'), 'success');
            };

            const renderStandalone = function() {
                if (upBtn) upBtn.disabled = !currentFolder;
                if (gridBtn && listBtn) {
                    const act = 'h-6 px-1.5 rounded text-xs cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]';
                    const idle = 'h-6 px-1.5 rounded text-xs cursor-pointer text-[var(--admin-text-muted)]';
                    gridBtn.className = viewMode === 'grid' ? act : idle;
                    listBtn.className = viewMode === 'list' ? act : idle;
                }
                if (breadcrumb) {
                    breadcrumb.innerHTML = '';
                    const addC = function(label, path, isCur) {
                        const b = document.createElement('button');
                        b.type = 'button';
                        b.className = 'px-1.5 py-0.5 rounded font-semibold cursor-pointer ' + (isCur ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)]' : 'text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]');
                        b.textContent = label;
                        b.onclick = function() { currentFolder = path; renderStandalone(); };
                        breadcrumb.appendChild(b);
                    };
                    const segs = currentFolder ? currentFolder.split('/') : [];
                    addC(t('editor.media_root_folder'), '', segs.length === 0);
                    let acc = '';
                    segs.forEach(function(seg, i) {
                        const sep = document.createElement('span');
                        sep.textContent = '/';
                        sep.className = 'text-[var(--admin-text-muted)]';
                        breadcrumb.appendChild(sep);
                        acc = acc ? (acc + '/' + seg) : seg;
                        const target = acc;
                        addC(seg, target, i === segs.length - 1);
                    });
                }

                const q = searchInp ? String(searchInp.value || '').trim().toLowerCase() : '';
                const childFolders = q
                    ? allFolders.filter(function(f) { return f.toLowerCase().includes(q); })
                    : allFolders.filter(function(f) { return parentOf(f) === currentFolder; });
                const curAssets = assets.filter(function(a) {
                    const af = normFolder(a.folder);
                    if (!q) return af === currentFolder;
                    return (String(a.file_name || '') + ' ' + String(a.alt || '') + ' ' + af).toLowerCase().includes(q);
                });

                grid.className = viewMode === 'list'
                    ? 'flex-1 overflow-y-auto thin-scrollbar flex flex-col gap-1.5 p-1 content-start'
                    : 'flex-1 overflow-y-auto thin-scrollbar grid grid-cols-3 sm:grid-cols-4 gap-3 p-1 content-start';
                grid.innerHTML = '';

                if (childFolders.length === 0 && curAssets.length === 0) {
                    const empty = document.createElement('div');
                    empty.className = 'col-span-full py-8 text-center text-stone-400 text-xs';
                    empty.textContent = currentFolder && !q ? t('editor.media_picker_empty_folder') : t('editor.media_picker_empty');
                    grid.appendChild(empty);
                    return;
                }

                const esc = (s) => (window.escapeAdminHtml ? window.escapeAdminHtml(s) : String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
                childFolders.forEach(function(fPath) {
                    const fEl = document.createElement('button');
                    fEl.type = 'button';
                    if (viewMode === 'list') {
                        fEl.className = 'w-full px-3 py-2 rounded-xl border border-[var(--admin-border)] bg-[var(--admin-chrome)]/40 hover:border-amber-500 flex items-center space-x-2.5 text-left cursor-pointer';
                        fEl.innerHTML = '<span class="material-symbols-outlined text-[20px] text-amber-500">folder</span><span class="text-xs font-semibold text-[var(--admin-text)] truncate">' + esc(baseOf(fPath)) + '</span>';
                    } else {
                        fEl.className = 'rounded-xl border border-[var(--admin-border)] bg-amber-50/40 dark:bg-amber-950/20 hover:border-amber-500 aspect-video flex flex-col items-center justify-center p-2 cursor-pointer';
                        fEl.innerHTML = '<span class="material-symbols-outlined text-[32px] text-amber-500">folder</span><span class="text-xs font-semibold text-[var(--admin-text)] truncate max-w-full mt-1">' + esc(baseOf(fPath)) + '</span>';
                    }
                    fEl.onclick = function() { currentFolder = fPath; renderStandalone(); };
                    grid.appendChild(fEl);
                });

                curAssets.forEach(function(asset) {
                    const item = document.createElement('button');
                    item.type = 'button';
                    if (viewMode === 'list') {
                        item.className = 'w-full px-3 py-2 rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:border-amber-500 flex items-center justify-between gap-2 text-left cursor-pointer';
                        const left = document.createElement('div');
                        left.className = 'flex items-center space-x-2.5 min-w-0';
                        const img = document.createElement('img');
                        img.src = asset.public_url;
                        img.alt = asset.file_name;
                        img.className = 'w-9 h-9 rounded-lg object-cover shrink-0';
                        const nameEl = document.createElement('span');
                        nameEl.className = 'text-xs font-semibold text-[var(--admin-text)] truncate';
                        nameEl.textContent = asset.file_name;
                        left.appendChild(img);
                        left.appendChild(nameEl);
                        item.appendChild(left);
                    } else {
                        item.className = 'group relative rounded-xl overflow-hidden border border-[var(--admin-border)] aspect-video bg-stone-100 dark:bg-stone-900 cursor-pointer hover:border-amber-500 transition';
                        const img = document.createElement('img');
                        img.src = asset.public_url;
                        img.alt = asset.file_name;
                        img.className = 'w-full h-full object-cover group-hover:scale-105 transition';
                        const overlay = document.createElement('div');
                        overlay.className = 'absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center p-2 text-center';
                        const lbl = document.createElement('span');
                        lbl.className = 'text-white text-[10px] font-bold truncate max-w-full';
                        lbl.textContent = asset.file_name;
                        overlay.appendChild(lbl);
                        item.appendChild(img);
                        item.appendChild(overlay);
                    }
                    item.onclick = function() { pickAsset(asset); };
                    grid.appendChild(item);
                });
            };

            if (upBtn) upBtn.onclick = function() { if (currentFolder) { currentFolder = parentOf(currentFolder); renderStandalone(); } };
            if (searchInp) searchInp.oninput = renderStandalone;
            if (gridBtn) gridBtn.onclick = function() { viewMode = 'grid'; try { localStorage.setItem('walnut_picker_view_mode', 'grid'); } catch {} renderStandalone(); };
            if (listBtn) listBtn.onclick = function() { viewMode = 'list'; try { localStorage.setItem('walnut_picker_view_mode', 'list'); } catch {} renderStandalone(); };

            renderStandalone();
        } catch (e) {
            grid.innerHTML = '<div class="col-span-full py-8 text-center text-red-500 text-xs">' + t('editor.media_picker_error') + '</div>';
        }
    };

    window.openMediaPickerForOgBg = function() {
        const bgUrlInp = document.getElementById('og-modal-bg-url');
        if (bgUrlInp && !bgUrlInp.__walnutBgChangeListener) {
            const onBgChange = function() {
                loadCustomBg(bgUrlInp.value);
            };
            bgUrlInp.__walnutBgChangeListener = onBgChange;
            bgUrlInp.addEventListener('change', onBgChange);
            bgUrlInp.addEventListener('input', onBgChange);
        }
        window.openMediaPickerForInput('og-modal-bg-url');
    };
})();
