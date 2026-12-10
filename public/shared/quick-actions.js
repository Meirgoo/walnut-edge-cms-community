(function() {
    'use strict';

    const rt = (window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {});
    if (rt.quickActionInitialized) return;
    rt.quickActionInitialized = true;

    const t = (k, params) => {
        const i18n = window.__EDGE_I18N__;
        return i18n && typeof i18n.t === 'function' ? i18n.t(k, params) : k;
    };

    if (typeof window.showToast !== 'function') {
        window.showToast = function(message, type = 'info') {
            let container = document.getElementById('walnut-toast-container');
            if (!container) {
                container = document.createElement('div');
                container.id = 'walnut-toast-container';
                container.className = 'fixed bottom-5 left-1/2 -translate-x-1/2 z-[99999] flex flex-col items-center space-y-2 pointer-events-none';
                document.body.appendChild(container);
            }

            const toast = document.createElement('div');
            const bgClass = type === 'success'
                ? 'bg-[#B45309] text-white'
                : (type === 'error'
                    ? 'bg-rose-600 text-white'
                    : (type === 'warning' ? 'bg-amber-500 text-white' : 'bg-stone-900 text-white'));

            toast.className = `pointer-events-auto px-4 py-2.5 rounded-2xl text-xs font-semibold shadow-2xl backdrop-blur-md flex items-center space-x-2 transition-all transform duration-200 translate-y-2 opacity-0 ${bgClass}`;
            const labelSpan = document.createElement('span');
            labelSpan.textContent = String(message ?? '');
            toast.appendChild(labelSpan);
            container.appendChild(toast);

            requestAnimationFrame(() => {
                toast.classList.remove('translate-y-2', 'opacity-0');
            });

            setTimeout(() => {
                toast.classList.add('opacity-0', 'translate-y-2');
                setTimeout(() => toast.remove(), 250);
            }, 3200);
        };
    }

    class EdgeQuickActionEngine {
        constructor() {
            this.state = null;
            this.activeModal = null;
            this.paletteActiveIndex = 0;
            this.availableCommands = [];
            this.init();
        }

        async init() {
            try {
                // Disable admin probing and UI injection inside preview iframes or preview query mode to prevent leaking admin state.
                const isPreviewSandboxed = (function() {
                    try {
                        if (window.self !== window.top) return true;
                        const params = new URLSearchParams(window.location.search);
                        if (params.has('edge_preview') || params.has('preview')) return true;
                        if (rt.previewMode) return true;
                    } catch (e) {
                        return true;
                    }
                    return false;
                })();

                if (isPreviewSandboxed) {
                    return;
                }

                const parseJsonSafe = async (res) => {
                    try {
                        const raw = await res.text();
                        return raw ? JSON.parse(raw) : null;
                    } catch {
                        return null;
                    }
                };

                const res = await fetch('/api/quick-actions/state', {
                    headers: { 'Accept': 'application/json' }
                });
                if (!res.ok) return;

                const data = await parseJsonSafe(res);
                if (!data || !data.authenticated) {
                    return;
                }

                this.state = data;
                rt.isAdmin = true;

                if (data.i18n && typeof data.i18n === 'object') {
                    const i18nStore = (window.__EDGE_I18N__ = window.__EDGE_I18N__ || {});
                    i18nStore.dict = i18nStore.dict || {};
                    for (const ns of Object.keys(data.i18n)) {
                        i18nStore.dict[ns] = Object.assign({}, i18nStore.dict[ns] || {}, data.i18n[ns]);
                    }
                    i18nStore.adminDict = i18nStore.dict;
                }

                // Load icon font stylesheet only for authenticated admins so anonymous visitors incur zero font-CSS overhead.
                if (document.head && !document.querySelector('link[href*="/shared/material-symbols.css"]')) {
                    const qaScript = document.querySelector('script[src*="/shared/quick-actions.js"]');
                    const qaQuery = qaScript && qaScript.src.includes('?') ? qaScript.src.slice(qaScript.src.indexOf('?')) : '';
                    const iconLink = document.createElement('link');
                    iconLink.rel = 'stylesheet';
                    iconLink.href = '/shared/material-symbols.css' + qaQuery;
                    document.head.appendChild(iconLink);
                }

                this.buildAvailableCommands();

                this.mountFloatingActionButton();

                this.bindShortcutListener();

            } catch (err) {
                console.debug('[QuickAction] Guest access, skipping engine activation.', err);
            }
        }

        buildAvailableCommands() {
            const catCreate = t('quick_actions.cat_creation') || 'Creation';
            const catNav = t('quick_actions.cat_navigation') || 'Navigation';
            const catOps = t('quick_actions.cat_operations') || 'Operations';
            const catComm = t('quick_actions.cat_commercial') || 'Commercial';
            const go = (url) => { window.location.href = url; };
            const purgeCacheReq = async (targetPath) => {
                try {
                    const res = await fetch('/api/quick-actions/purge-cache', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Admin-CSRF-Token': 'edge-admin-csrf-valid-token'
                        },
                        body: JSON.stringify({ path: targetPath || undefined, siteId: this.state?.siteId })
                    });
                    const raw = await res.text();
                    let data = {};
                    try { data = JSON.parse(raw || '{}'); } catch {}
                    if (!res.ok || data.success === false) {
                        window.showToast(data.error || t('quick_actions.req_error'), 'error');
                        return;
                    }
                    if (window.caches && caches.keys) {
                        const keys = await caches.keys();
                        await Promise.all(keys.map(k => caches.delete(k)));
                    }
                    window.showToast(t('quick_actions.cache_purged'), 'success');
                    setTimeout(() => window.location.reload(), 400);
                } catch {
                    window.showToast(t('quick_actions.req_error'), 'error');
                }
            };
            const triggerR2Backup = async () => {
                try {
                    const res = await fetch('/admin/root/backups/create', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Admin-CSRF-Token': 'edge-admin-csrf-valid-token'
                        },
                        body: JSON.stringify({ siteId: this.state?.siteId })
                    });
                    if (!res.ok) {
                        const errJson = (await res.text().then(t => t ? JSON.parse(t) : {}).catch(() => ({}))) || {};
                        window.showToast(t('quick_actions.backup_failed', { error: errJson.error || res.status }), 'error');
                        return;
                    }
                    window.showToast(t('quick_actions.backup_triggered'), 'success');
                } catch {
                    window.showToast(t('quick_actions.req_error'), 'error');
                }
            };

            this.availableCommands = [];

            this.availableCommands.push(
                {
                    cmd: '/micro',
                    label: t('quick_actions.record_micro'),
                    description: t('quick_actions.record_micro_desc'),
                    category: catCreate,
                    icon: 'eco',
                    handler: () => this.openMicroContentCard()
                },
                {
                    cmd: '/new-article',
                    label: t('quick_actions.cmd_new_article_label'),
                    description: t('quick_actions.cmd_new_article_desc'),
                    category: catCreate,
                    icon: 'edit_document',
                    handler: () => go('/admin/articles/new/article')
                },
                {
                    cmd: '/new-page',
                    label: t('quick_actions.cmd_new_page_label'),
                    description: t('quick_actions.cmd_new_page_desc'),
                    category: catCreate,
                    icon: 'note_add',
                    handler: () => go('/admin/pages/new')
                },
                {
                    cmd: '/upload',
                    label: t('quick_actions.cmd_upload_label'),
                    description: t('quick_actions.cmd_upload_desc'),
                    category: catCreate,
                    icon: 'cloud_upload',
                    handler: () => go('/admin/media')
                }
            );

            if (this.state?.isCommercial) {
                if (Array.isArray(this.state.commercial_commands)) {
                    for (const comm of this.state.commercial_commands) {
                        if (!this.availableCommands.some(c => c.cmd === comm.cmd)) {
                            const commLabel = comm.labelKey ? t(comm.labelKey) : (comm.label || comm.cmd);
                            const commDesc = comm.descriptionKey ? t(comm.descriptionKey) : (comm.description || '');
                            this.availableCommands.push({
                                cmd: comm.cmd,
                                label: commLabel,
                                description: `${t('quick_actions.commercial_ext')} ${commDesc}`,
                                category: catComm,
                                icon: 'workspace_premium',
                                handler: () => comm.action === 'D1_SNAPSHOT_EXPORT' ? triggerR2Backup() : this.dispatchCommercialAction(comm)
                            });
                        }
                    }
                }
                const caps = this.state?.capabilities || {};
                const extraCommercial = [
                    ...(caps.bulkLanding ? [['/bulk-landing', 'quick_actions.cmd_bulk_landing_label', 'quick_actions.cmd_bulk_landing_desc', 'auto_awesome', () => go('/admin/pages')]] : []),
                    ...(caps.backup ? [['/backup', 'quick_actions.cmd_d1_export_label', 'quick_actions.cmd_d1_export_desc', 'backup', triggerR2Backup]] : []),
                    ['/audit', 'quick_actions.cmd_audit_label', 'quick_actions.cmd_audit_desc', 'policy', () => go('/admin/audit')]
                ];
                for (const [cmd, lblKey, descKey, icon, handler] of extraCommercial) {
                    if (!this.availableCommands.some(c => c.cmd === cmd)) {
                        this.availableCommands.push({
                            cmd,
                            label: t(lblKey),
                            description: t(descKey),
                            category: catComm,
                            icon,
                            handler
                        });
                    }
                }
            }

            const navItems = [
                ['/admin', 'quick_actions.nav_admin', 'quick_actions.nav_admin_desc', 'dashboard', '/admin'],
                ['/topology', 'quick_actions.cmd_topology_label', 'quick_actions.cmd_topology_desc', 'hub', '/admin/graph'],
                ['/articles', 'quick_actions.nav_articles', 'quick_actions.nav_articles_desc', 'article', '/admin/articles'],
                ['/pages', 'quick_actions.cmd_pages_label', 'quick_actions.cmd_pages_desc', 'layers', '/admin/pages'],
                ['/datasets', 'quick_actions.cmd_datasets_label', 'quick_actions.cmd_datasets_desc', 'database', '/admin/datasets'],
                ['/themes', 'quick_actions.cmd_themes_label', 'quick_actions.cmd_themes_desc', 'palette', '/admin/themes'],
                ['/tasks', 'quick_actions.cmd_tasks_label', 'quick_actions.cmd_tasks_desc', 'schedule', '/admin/tasks'],
                ['/webhooks', 'quick_actions.cmd_webhooks_label', 'quick_actions.cmd_webhooks_desc', 'webhook', '/admin/webhooks'],
                ['/settings', 'quick_actions.nav_settings', 'quick_actions.nav_settings_desc', 'settings', '/admin/settings'],
                ['/profile', 'quick_actions.nav_users', 'quick_actions.nav_users_desc', 'person', '/admin/profile']
            ];
            for (const [cmd, lblKey, descKey, icon, url] of navItems) {
                this.availableCommands.push({
                    cmd,
                    label: t(lblKey),
                    description: t(descKey),
                    category: catNav,
                    icon,
                    handler: () => go(url)
                });
            }

            this.availableCommands.push(
                {
                    cmd: '/purge-cache',
                    label: t('quick_actions.cmd_purge_cache_label'),
                    description: t('quick_actions.cmd_purge_cache_desc'),
                    category: catOps,
                    icon: 'cleaning_services',
                    handler: () => purgeCacheReq()
                },
                {
                    cmd: '/export',
                    label: t('quick_actions.cmd_export_label'),
                    description: t('quick_actions.cmd_export_desc'),
                    category: catOps,
                    icon: 'download',
                    handler: () => go('/admin/articles')
                },
                {
                    cmd: '/theme',
                    label: t('quick_actions.cmd_theme_toggle_label'),
                    description: t('quick_actions.cmd_theme_toggle_desc'),
                    category: catOps,
                    icon: 'contrast',
                    handler: () => {
                        const isDark = document.documentElement.classList.contains('dark');
                        const nextMode = isDark ? 'light' : 'dark';
                        if (typeof window.applyThemeMode === 'function') {
                            window.applyThemeMode(nextMode);
                        } else {
                            localStorage.setItem('edge_theme_mode', nextMode);
                            document.documentElement.setAttribute('data-theme-mode', nextMode);
                            document.documentElement.classList.toggle('dark', nextMode === 'dark');
                        }
                        const modeLabel = t(nextMode === 'dark' ? 'quick_actions.theme_dark' : 'quick_actions.theme_light');
                        window.showToast(t('quick_actions.theme_switched', { mode: modeLabel }), 'success');
                    }
                }
            );
        }

        mountFloatingActionButton() {
            const legacyFab = document.getElementById('edge-quick-action-fab');
            if (legacyFab) legacyFab.remove();

            const bindBtn = (id, withTitle) => {
                const btn = document.getElementById(id);
                if (!btn || btn.dataset.qaBound === '1') return;
                btn.dataset.qaBound = '1';
                if (withTitle) {
                    btn.setAttribute('title', `${t('quick_actions.fab_title')} (${this.getDisplayShortcut()})`);
                }
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.toggleCommandPalette();
                });
            };
            bindBtn('sidebar-quick-action-btn', false);
            bindBtn('sidebar-quick-action-collapsed-btn', true);
            bindBtn('mobile-quick-action-btn', true);
            const kbdEl = document.getElementById('sidebar-quick-action-kbd');
            if (kbdEl) kbdEl.textContent = this.getDisplayShortcut();
        }

        getDisplayShortcut() {
            const raw = this.state?.shortcut || 'alt+k,cmd+k';
            const first = raw.split(',')[0].trim().toUpperCase();
            return first || 'ALT+K';
        }

        updateShortcut(newShortcut) {
            if (!this.state) this.state = {};
            this.state.shortcut = (newShortcut || '').trim() || 'alt+k,cmd+k';
            const display = this.getDisplayShortcut();
            const collapsedBtn = document.getElementById('sidebar-quick-action-collapsed-btn');
            if (collapsedBtn) collapsedBtn.setAttribute('title', `${t('quick_actions.fab_title')} (${display})`);
            const kbdEl = document.getElementById('sidebar-quick-action-kbd');
            if (kbdEl) kbdEl.textContent = display;
        }

        // Normalize via e.code to avoid macOS Option+letter producing special characters.
        normalizeEventKey(e) {
            if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.normalizeEventKey === 'function') {
                return window.__WALNUT_UTILS__.normalizeEventKey(e);
            }
            const code = e.code || '';
            if (/^Key([A-Z])$/.test(code)) return code.slice(3).toLowerCase();
            if (/^Digit([0-9])$/.test(code)) return code.slice(5);
            if (/^Numpad([0-9])$/.test(code)) return code.slice(6);
            if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
            const codeMap = {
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
            if (codeMap[code]) return codeMap[code];
            const rawKey = (e.key || '').toLowerCase();
            if (rawKey === ' ') return 'space';
            return rawKey;
        }

        bindShortcutListener() {
            const MODIFIER_NAMES = ['ctrl', 'control', 'alt', 'option', 'shift', 'cmd', 'meta', 'command', 'super'];

            window.addEventListener('keydown', (e) => {
                // Yield keydown events while the settings page shortcut recorder is active.
                if (rt.recordingShortcut) return;

                if (e.key === 'Escape' && this.activeModal) {
                    this.closeActiveModal();
                    return;
                }

                const configuredShortcuts = (this.state?.shortcut || 'alt+k,cmd+k')
                    .split(',')
                    .map(s => s.trim().toLowerCase())
                    .filter(Boolean);

                const pressedKey = this.normalizeEventKey(e);
                const rawKey = (e.key || '').toLowerCase();

                for (const rule of configuredShortcuts) {
                    const parts = rule.split('+').map(p => p.trim()).filter(Boolean);
                    if (parts.length === 0) continue;

                    const needsCtrl = parts.includes('ctrl') || parts.includes('control');
                    const needsAlt = parts.includes('alt') || parts.includes('option');
                    const needsShift = parts.includes('shift');
                    const needsCmd = parts.includes('cmd') || parts.includes('meta') || parts.includes('command') || parts.includes('super');

                    const nonModParts = parts.filter(p => !MODIFIER_NAMES.includes(p));
                    const targetKey = nonModParts[nonModParts.length - 1] || '';
                    if (!targetKey) continue;

                    const matchCtrl = Boolean(e.ctrlKey) === needsCtrl;
                    const matchAlt = Boolean(e.altKey) === needsAlt;
                    const matchShift = Boolean(e.shiftKey) === needsShift;
                    const matchCmd = Boolean(e.metaKey) === needsCmd;
                    const matchKey = pressedKey === targetKey || rawKey === targetKey;

                    const isFunctionKey = /^f([1-9]|1[0-2])$/.test(targetKey);
                    const hasModifier = needsCtrl || needsAlt || needsShift || needsCmd;

                    if (matchCtrl && matchAlt && matchShift && matchCmd && matchKey && (hasModifier || isFunctionKey)) {
                        e.preventDefault();
                        this.toggleCommandPalette();
                        return;
                    }
                }
            });
        }

        toggleCommandPalette() {
            if (this.activeModal) {
                this.closeActiveModal();
                return;
            }

            this.buildAvailableCommands();

            const modal = document.createElement('div');
            modal.id = 'edge-command-palette-modal';
            modal.className = 'fixed inset-0 z-[100000] bg-black/60 backdrop-blur-sm flex items-start justify-center pt-20 px-4 select-none';

            modal.innerHTML = `
                <div class="bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-2xl shadow-2xl max-w-xl w-full overflow-hidden flex flex-col max-h-[75vh] animate-in fade-in zoom-in-95 duration-150">
                    <div class="p-3.5 border-b border-[var(--admin-border)] flex items-center space-x-3 bg-[var(--admin-chrome)]">
                        <span class="material-symbols-outlined text-[18px] text-[var(--admin-text-muted)]">search</span>
                        <input
                            type="text"
                            id="edge-palette-input"
                            placeholder="${t('quick_actions.search_ph')}"
                            class="flex-1 bg-transparent border-0 outline-none text-sm font-medium text-[var(--admin-text)] placeholder-[var(--admin-text-muted)]"
                            autocomplete="off"
                        />
                        <span class="text-[10px] font-mono text-[var(--admin-text-muted)] bg-[var(--admin-surface)] border border-[var(--admin-border)] px-2 py-0.5 rounded-md">${t('quick_actions.esc_close')}</span>
                    </div>

                    <div id="edge-palette-results" class="overflow-y-auto p-2 space-y-1 divide-y divide-[var(--admin-border)]">
                    </div>

                    <div class="px-4 py-2 border-t border-[var(--admin-border)] bg-[var(--admin-chrome)] flex items-center justify-between text-[11px] text-[var(--admin-text-muted)]">
                        <span>${t('quick_actions.footer_hint')}</span>
                        <span class="font-mono text-[var(--admin-accent-text)] font-bold">Admin Active</span>
                    </div>
                </div>
            `;

            modal.addEventListener('click', (e) => {
                if (e.target === modal) this.closeActiveModal();
            });

            document.body.appendChild(modal);
            this.activeModal = modal;
            this.searchResults = [];
            this.isSearching = false;
            if (this.searchTimer) {
                clearTimeout(this.searchTimer);
                this.searchTimer = null;
            }

            const input = document.getElementById('edge-palette-input');
            input?.focus();

            this.renderPaletteResults('');

            input?.addEventListener('input', (e) => {
                const trimmed = (e.target.value || '').trim();
                if (this.searchTimer) {
                    clearTimeout(this.searchTimer);
                    this.searchTimer = null;
                }

                if (!trimmed || trimmed.startsWith('/')) {
                    this.searchResults = [];
                    this.isSearching = false;
                    this.renderPaletteResults(trimmed);
                    return;
                }

                this.isSearching = true;
                this.renderPaletteResults(trimmed);
                this.searchTimer = setTimeout(async () => {
                    try {
                        const res = await fetch(`/api/quick-actions/search?q=${encodeURIComponent(trimmed)}`);
                        let data = null;
                        if (res.ok) {
                            try {
                                const raw = await res.text();
                                data = raw ? JSON.parse(raw) : null;
                            } catch {
                                data = null;
                            }
                        }
                        if ((input.value || '').trim() !== trimmed) return;
                        this.searchResults = Array.isArray(data?.items) ? data.items : [];
                    } catch {
                        if ((input.value || '').trim() !== trimmed) return;
                        this.searchResults = [];
                    } finally {
                        if ((input.value || '').trim() === trimmed) {
                            this.isSearching = false;
                            this.renderPaletteResults(trimmed);
                        }
                    }
                }, 180);
            });

            input?.addEventListener('keydown', (e) => {
                const resultsContainer = document.getElementById('edge-palette-results');
                const items = resultsContainer?.querySelectorAll('.edge-palette-item') || [];

                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    this.paletteActiveIndex = (this.paletteActiveIndex + 1) % Math.max(1, items.length);
                    this.updatePaletteActiveItem(items);
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    this.paletteActiveIndex = (this.paletteActiveIndex - 1 + items.length) % Math.max(1, items.length);
                    this.updatePaletteActiveItem(items);
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const activeElem = items[this.paletteActiveIndex];
                    if (activeElem) {
                        activeElem.click();
                    }
                }
            });
        }

        escapeHtml(str) {
            return String(str || '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }

        async publishInlineMicro(contentRaw) {
            try {
                const res = await fetch('/api/quick-actions/micro', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Admin-CSRF-Token': 'edge-admin-csrf-valid-token'
                    },
                    body: JSON.stringify({
                        contentRaw,
                        status: 'published',
                        type: 'micro',
                        siteId: this.state?.siteId
                    })
                });
                const raw = await res.text();
                let json = {};
                try { json = JSON.parse(raw || '{}'); } catch {}
                if (!res.ok || json.error || json.success === false) {
                    window.showToast(t('quick_actions.save_failed', { error: json.error || res.statusText || 'Unknown error' }), 'error');
                    return;
                }
                window.showToast(t('quick_actions.save_success'), 'success');
            } catch {
                window.showToast(t('quick_actions.req_error'), 'error');
            }
        }

        renderPaletteResults(query) {
            const container = document.getElementById('edge-palette-results');
            if (!container) return;

            const trimmed = (query || '').trim();
            const lower = trimmed.toLowerCase();
            let entries = [];

            if (lower.startsWith('/micro ') && trimmed.slice(7).trim()) {
                const microText = trimmed.slice(7).trim();
                const preview = microText.length > 60 ? `${microText.slice(0, 60)}...` : microText;
                entries = [{
                    cmd: '/micro',
                    label: t('quick_actions.micro_inline_hint', { preview }),
                    description: t('quick_actions.record_micro'),
                    category: t('quick_actions.cat_creation') || 'Creation',
                    icon: 'eco',
                    handler: () => this.publishInlineMicro(microText)
                }];
            } else {
                const staticMatches = this.availableCommands.filter(item => {
                    if (!lower) return true;
                    const alias = (this.state?.bilingual_aliases?.[item.cmd] || '').toLowerCase();
                    return item.cmd.toLowerCase().includes(lower) ||
                           item.label.toLowerCase().includes(lower) ||
                           (item.description && item.description.toLowerCase().includes(lower)) ||
                           (alias && alias.includes(lower));
                });

                const searchCat = t('quick_actions.cat_search') || 'Search';
                const searchMatches = (!trimmed.startsWith('/') && Array.isArray(this.searchResults))
                    ? this.searchResults.map(item => ({
                        cmd: t(`quick_actions.search_type_${item.type}`) || item.type,
                        label: String(item.title || item.slug || item.id || ''),
                        description: String(item.slug || ''),
                        category: searchCat,
                        icon: item.type === 'article' ? 'article' : item.type === 'page' ? 'layers' : 'database',
                        handler: () => {
                            const target = String(item.editUrl || '');
                            if (target.startsWith('/admin/')) window.location.href = target;
                        }
                    }))
                    : [];

                entries = [...staticMatches, ...searchMatches];
            }

            if (entries.length === 0) {
                const emptyText = this.isSearching
                    ? t('quick_actions.searching')
                    : `${t('quick_actions.no_match')} "${this.escapeHtml(trimmed)}". /micro`;
                container.innerHTML = `
                    <div class="py-8 text-center text-xs text-stone-400 dark:text-stone-500">
                        ${emptyText}
                    </div>
                `;
                return;
            }

            this.paletteActiveIndex = 0;
            container.innerHTML = entries.map((cmd, i) => `
                <div
                    class="edge-palette-item px-3 py-2.5 rounded-xl cursor-pointer flex items-center justify-between text-xs transition ${i === 0 ? 'bg-stone-100 dark:bg-stone-800 font-semibold' : 'hover:bg-stone-50 dark:hover:bg-stone-800/60'}"
                    data-index="${i}"
                >
                    <div class="flex items-center space-x-3 min-w-0">
                        <span class="material-symbols-outlined text-[18px] text-stone-500 dark:text-stone-400 shrink-0">${this.escapeHtml(cmd.icon || 'terminal')}</span>
                        <div class="min-w-0">
                            <div class="text-stone-800 dark:text-stone-100 font-medium flex items-center space-x-2">
                                <span class="font-mono text-amber-600 dark:text-amber-400 font-bold shrink-0">${this.escapeHtml(cmd.cmd)}</span>
                                <span class="truncate">${this.escapeHtml(cmd.label)}</span>
                            </div>
                            ${cmd.description ? `<div class="text-[11px] text-stone-400 dark:text-stone-500 mt-0.5 truncate">${this.escapeHtml(cmd.description)}</div>` : ''}
                        </div>
                    </div>
                    <span class="text-[10px] text-stone-400 font-mono shrink-0 ml-2">${t('quick_actions.enter_exec')}</span>
                </div>
            `).join('');

            const items = container.querySelectorAll('.edge-palette-item');
            items.forEach((elem, index) => {
                elem.addEventListener('click', () => {
                    const matched = entries[index];
                    this.closeActiveModal();
                    if (matched && typeof matched.handler === 'function') {
                        matched.handler();
                    }
                });
            });
        }

        updatePaletteActiveItem(items) {
            items.forEach((item, idx) => {
                if (idx === this.paletteActiveIndex) {
                    item.classList.add('bg-stone-100', 'dark:bg-stone-800', 'font-semibold');
                    item.scrollIntoView({ block: 'nearest' });
                } else {
                    item.classList.remove('bg-stone-100', 'dark:bg-stone-800', 'font-semibold');
                }
            });
        }

        closeActiveModal() {
            if (this.searchTimer) {
                clearTimeout(this.searchTimer);
                this.searchTimer = null;
            }
            if (this.activeModal) {
                this.activeModal.remove();
                this.activeModal = null;
            }
        }

        openMicroContentCard() {
            this.closeActiveModal();

            const cardModal = document.createElement('div');
            cardModal.id = 'edge-micro-modal';
            cardModal.className = 'fixed inset-0 z-[100000] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 select-none';

            cardModal.innerHTML = `
                <div class="bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-800 rounded-3xl shadow-2xl max-w-lg w-full p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
                    <div class="flex items-center justify-between border-b border-stone-100 dark:border-stone-800 pb-3">
                        <div class="flex items-center space-x-2">
                            <span class="material-symbols-outlined text-[20px] text-amber-500">eco</span>
                            <h3 class="text-sm font-bold text-stone-900 dark:text-white">${this.escapeHtml(t('quick_actions.record_micro'))}</h3>
                        </div>
                        <button type="button" id="edge-quick-micro-close" class="text-stone-400 hover:text-stone-600 dark:hover:text-stone-200 text-lg cursor-pointer">&times;</button>
                    </div>

                    <div class="space-y-3">
                        <div>
                            <input
                                type="text"
                                id="edge-quick-micro-title"
                                placeholder="${this.escapeHtml(t('quick_actions.title_ph'))}"
                                class="w-full bg-stone-50 dark:bg-stone-950 border border-stone-200 dark:border-stone-800 rounded-xl px-3.5 py-2 text-xs font-semibold text-stone-800 dark:text-stone-100 outline-none focus:border-amber-500"
                            />
                        </div>

                        <div>
                            <textarea
                                id="edge-quick-micro-raw"
                                placeholder="${this.escapeHtml(t('quick_actions.body_ph'))}"
                                rows="5"
                                class="w-full bg-stone-50 dark:bg-stone-950 border border-stone-200 dark:border-stone-800 rounded-xl p-3.5 text-xs text-stone-800 dark:text-stone-100 outline-none focus:border-amber-500 resize-none leading-relaxed"
                            ></textarea>
                        </div>

                        <div class="flex items-center justify-between pt-1">
                            <div class="flex items-center space-x-2 text-xs">
                                <span class="text-stone-500 text-[11px]">${this.escapeHtml(t('editor.field_progress') || 'Progress')}:</span>
                                <input
                                    type="text"
                                    id="edge-quick-micro-progress"
                                    name="edge-quick-micro-progress"
                                    placeholder="${this.escapeHtml(t('editor.progress_placeholder') || '')}"
                                    class="w-36 bg-stone-100 dark:bg-stone-800 border border-[var(--admin-border)] rounded-lg px-2 py-1 text-xs text-stone-800 dark:text-stone-200 outline-none"
                                />
                            </div>

                            <div class="flex items-center space-x-2">
                                <button type="button" id="edge-quick-micro-cancel" class="h-8 px-3 rounded-lg text-xs font-semibold text-[var(--admin-text-muted)] hover:bg-[var(--admin-surface-hover)] transition cursor-pointer">${this.escapeHtml(t('common.cancel'))}</button>
                                <button type="button" id="edge-quick-micro-save" class="h-8 px-4 rounded-lg text-[13px] font-semibold bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] shadow-sm transition cursor-pointer flex items-center space-x-1">
                                    <span>${this.escapeHtml(t('quick_actions.save_thought'))}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            `;

            document.body.appendChild(cardModal);
            this.activeModal = cardModal;

            const textarea = document.getElementById('edge-quick-micro-raw');
            textarea?.focus();

            document.getElementById('edge-quick-micro-close')?.addEventListener('click', () => this.closeActiveModal());
            document.getElementById('edge-quick-micro-cancel')?.addEventListener('click', () => this.closeActiveModal());

            const doSave = async () => {
                const title = (document.getElementById('edge-quick-micro-title')?.value || '').trim();
                const content = (textarea?.value || '').trim();
                const progress = (document.getElementById('edge-quick-micro-progress')?.value || '').trim();
                const maturity = progress;

                if (!content) {
                    window.showToast(t('quick_actions.content_required'), 'warning');
                    textarea?.focus();
                    return;
                }

                const saveBtn = document.getElementById('edge-quick-micro-save');
                if (saveBtn) saveBtn.textContent = t('quick_actions.saving');

                try {
                    const res = await fetch('/api/quick-actions/micro', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Admin-CSRF-Token': 'edge-admin-csrf-valid-token'
                        },
                        body: JSON.stringify({
                            title,
                            contentRaw: content,
                            progress,
                            maturity,
                            siteId: this.state?.siteId
                        })
                    });

                    const raw = await res.text();
                    let json = {};
                    try { json = JSON.parse(raw || '{}'); } catch {}
                    if (!res.ok || json.error || json.success === false) {
                        window.showToast(t('quick_actions.save_failed', { error: json.error || res.statusText || 'Unknown error' }), 'error');
                        if (saveBtn) saveBtn.textContent = t('quick_actions.save_thought');
                        return;
                    }

                    window.showToast(t('quick_actions.save_success'), 'success');
                    this.closeActiveModal();
                } catch (e) {
                    window.showToast(t('quick_actions.req_error'), 'error');
                    if (saveBtn) saveBtn.textContent = t('quick_actions.save_thought');
                }
            };

            document.getElementById('edge-quick-micro-save')?.addEventListener('click', doSave);

            textarea?.addEventListener('keydown', (e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    doSave();
                }
            });
        }

        async dispatchCommercialAction(comm) {
            window.showToast(t('quick_actions.dispatching_cmd', { label: comm.label }), 'info');

            if (comm.action === 'D1_SNAPSHOT_EXPORT') {
                window.location.href = '/admin/settings';
                return;
            }
            if (comm.action === 'TRAFFIC_PULL_METRICS') {
                window.location.href = '/admin';
                return;
            }

            window.showToast(t('quick_actions.cmd_dispatched', { cmd: comm.cmd }), 'success');
        }

        onPageTransition() {
            if (!this.state || !this.state.authenticated) return;
            this.mountFloatingActionButton();
            this.buildAvailableCommands();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            rt.quickAction = new EdgeQuickActionEngine();
        });
    } else {
        rt.quickAction = new EdgeQuickActionEngine();
    }

    if (!window.__WALNUT_QA_LISTENERS_BOUND__) {
        window.__WALNUT_QA_LISTENERS_BOUND__ = true;
        document.addEventListener('htmx:afterSwap', () => {
            rt.quickAction?.onPageTransition();
        });
        document.addEventListener('htmx:load', () => {
            rt.quickAction?.onPageTransition();
        });
        window.addEventListener('popstate', () => {
            rt.quickAction?.onPageTransition();
        });
    }
})();
