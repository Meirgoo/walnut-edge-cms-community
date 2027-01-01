(function() {
    'use strict';

    const t = window.__WALNUT_UTILS__.t;

    window.$ = function(selector) { return document.querySelector(selector); };
    window.$$ = function(selector) { return document.querySelectorAll(selector); };
    window.escapeAdminHtml = window.escapeAdminHtml || window.__WALNUT_UTILS__.escapeHtml;

    let activeConfirmCleanup = null;

    window.showConfirmDialog = function(opts) {
        if (activeConfirmCleanup) {
            activeConfirmCleanup();
        }
        opts = opts || {};
        const modal = document.getElementById('global-confirm-modal');
        const titleElem = document.getElementById('confirm-modal-title');
        const msgElem = document.getElementById('confirm-modal-msg');
        const okBtn = document.getElementById('confirm-modal-ok');
        const cancelBtn = document.getElementById('confirm-modal-cancel');
        const iconElem = document.getElementById('confirm-modal-icon');

        if (titleElem) titleElem.innerText = opts.title || t('common.prompt_confirm');
        if (msgElem) msgElem.innerText = opts.message || '';
        if (iconElem && opts.icon) iconElem.innerText = opts.icon;
        if (cancelBtn) cancelBtn.classList.toggle('hidden', Boolean(opts.hideCancel));

        const isDestructive = opts.variant === 'destructive' || opts.icon === 'delete' || opts.icon === 'delete_forever' || opts.icon === 'warning';
        if (okBtn) {
            okBtn.className = isDestructive
                ? 'bg-red-600 hover:bg-red-700 text-white px-4 py-1.5 rounded-lg text-xs font-bold shadow-sm cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500'
                : 'bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] px-4 py-1.5 rounded-lg text-xs font-bold shadow-sm cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--admin-accent)]';
        }

        if (modal) modal.classList.remove('hidden');

        // Focus Cancel on destructive dialogs so accidental Enter presses cannot confirm deletion.
        setTimeout(function() {
            const targetBtn = isDestructive && cancelBtn && !opts.hideCancel ? cancelBtn : okBtn;
            if (targetBtn && typeof targetBtn.focus === 'function') targetBtn.focus();
        }, 0);

        const finishClose = function() {
            cleanup();
            if (opts.onClose) opts.onClose();
        };

        var handleKey = function(e) {
            if (e.repeat) return;
            if (e.key === 'Escape') finishClose();
        };

        const cleanup = function() {
            activeConfirmCleanup = null;
            if (modal) {
                modal.classList.add('hidden');
                modal.onclick = null;
            }
            if (okBtn) okBtn.onclick = null;
            if (cancelBtn) {
                cancelBtn.onclick = null;
                cancelBtn.classList.remove('hidden');
            }
            document.removeEventListener('keydown', handleKey);
        };
        activeConfirmCleanup = cleanup;

        if (okBtn) {
            okBtn.onclick = function() {
                cleanup();
                if (opts.onConfirm) opts.onConfirm();
                else if (opts.onClose) opts.onClose();
            };
        }

        if (cancelBtn) cancelBtn.onclick = finishClose;
        if (modal) {
            modal.onclick = function(e) {
                if (e.target === modal) finishClose();
            };
        }
        document.addEventListener('keydown', handleKey);
    };

    // Zero out HTMX swap delay and sync <main> navigation swaps without cancelling sibling API/modal requests on <body>.
    if (window.htmx) {
        window.htmx.config.defaultSwapDelay = 0;
    }
    const adminMain = (typeof document !== 'undefined' && typeof document.querySelector === 'function')
        ? document.querySelector('main.admin-ambient-canvas')
        : null;
    if (adminMain && !adminMain.hasAttribute('hx-sync')) {
        adminMain.setAttribute('hx-sync', 'this:replace');
    }

    document.addEventListener('htmx:confirm', function(evt) {
        if (evt.detail && evt.detail.question) {
            evt.preventDefault();
            window.showConfirmDialog({
                title: t('common.prompt_confirm'),
                message: evt.detail.question,
                icon: 'help',
                onConfirm: function() {
                    evt.detail.issueRequest(true);
                }
            });
        }
    });

    document.addEventListener('showToast', function(evt) {
        if (evt.detail && window.showToast) {
            const msg = typeof evt.detail === 'string' ? evt.detail : (evt.detail.message || evt.detail.msg || '');
            const type = typeof evt.detail === 'object' ? (evt.detail.type || 'success') : 'success';
            if (msg) window.showToast(msg, type);
        }
    });

    // Lazy-load the canvas OG generator + media picker bundle on first user click.
    let ogScriptLoadingPromise = null;
    function loadOgCardGeneratorScript() {
        if (!ogScriptLoadingPromise) {
            ogScriptLoadingPromise = new Promise(function(resolve, reject) {
                const adminScript = document.querySelector('script[src*="/admin/js/admin.js"]');
                const q = adminScript && adminScript.src.includes('?') ? adminScript.src.slice(adminScript.src.indexOf('?')) : '';
                const s = document.createElement('script');
                s.src = '/admin/js/og-card-generator.js' + q;
                s.onload = resolve;
                s.onerror = function() {
                    ogScriptLoadingPromise = null;
                    reject(new Error('Failed to load og-card-generator.js'));
                };
                document.head.appendChild(s);
            });
        }
        return ogScriptLoadingPromise;
    }

    ['openOgCardGeneratorModal', 'openMediaPickerForInput'].forEach(function(fnName) {
        if (typeof window[fnName] !== 'function') {
            const stub = function() {
                const args = arguments;
                return loadOgCardGeneratorScript().then(function() {
                    if (typeof window[fnName] === 'function' && !window[fnName].__isLazyStub) {
                        return window[fnName].apply(window, args);
                    }
                }).catch(function(err) {
                    if (window.showToast) window.showToast(err.message || t('common.error'), 'error');
                });
            };
            stub.__isLazyStub = true;
            window[fnName] = stub;
        }
    });

    function isSidebarCollapsedMode(sidebar) {
        if (!sidebar) return false;
        if (sidebar.classList.contains('mobile-drawer-open')) return false;
        return sidebar.classList.contains('sidebar-collapsed') || document.documentElement.classList.contains('is-sidebar-collapsed');
    }

    const SIDEBAR_TOOLTIP_SELECTOR = [
        '#admin-sidebar a.sidebar-item',
        '#admin-sidebar .sidebar-collapsed-only',
        '#admin-sidebar .sidebar-footer-collapsed a',
        '#admin-sidebar .sidebar-footer-collapsed button',
        '#collapsed-site-switcher-btn',
        '#sidebar-quick-action-collapsed-btn'
    ].join(', ');

    function prepareSidebarTooltipTargets(root) {
        const scope = root && root.querySelectorAll ? root : document;
        scope.querySelectorAll(SIDEBAR_TOOLTIP_SELECTOR).forEach(function(el) {
            const rawTitle = el.getAttribute('title');
            if (rawTitle && rawTitle.trim()) {
                el.setAttribute('data-sidebar-tooltip', rawTitle.trim());
                el.removeAttribute('title');
            }
        });
    }

    function ensureSidebarTooltipEl() {
        let tip = document.getElementById('walnut-sidebar-tooltip');
        if (!tip) {
            tip = document.createElement('div');
            tip.id = 'walnut-sidebar-tooltip';
            tip.setAttribute('role', 'tooltip');
            tip.className = 'hidden fixed z-[99999] pointer-events-none px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shadow-lg border bg-[var(--admin-surface)] text-[var(--admin-text)] border-[var(--admin-border)]';
        }
        // Portal onto body so #admin-sidebar overflow-hidden and Cosmic backdrop-filter never clip or shift fixed coordinates.
        if (tip.parentElement !== document.body) {
            document.body.appendChild(tip);
        }
        return tip;
    }

    let activeSidebarTooltipTarget = null;

    window.hideSidebarTooltip = function() {
        activeSidebarTooltipTarget = null;
        const tip = document.getElementById('walnut-sidebar-tooltip');
        if (tip) {
            tip.classList.add('hidden');
            tip.textContent = '';
        }
    };

    function showSidebarTooltip(target) {
        const sidebar = document.getElementById('admin-sidebar');
        if (!target || !isSidebarCollapsedMode(sidebar)) {
            window.hideSidebarTooltip();
            return;
        }
        const rawTitle = target.getAttribute('title');
        if (rawTitle && rawTitle.trim()) {
            target.setAttribute('data-sidebar-tooltip', rawTitle.trim());
            target.removeAttribute('title');
        }
        const label = (target.getAttribute('data-sidebar-tooltip') || '').trim();
        if (!label) {
            window.hideSidebarTooltip();
            return;
        }
        activeSidebarTooltipTarget = target;
        const tip = ensureSidebarTooltipEl();
        tip.textContent = label;
        tip.classList.remove('hidden');

        const targetRect = target.getBoundingClientRect();
        const sidebarRect = sidebar.getBoundingClientRect();
        const tipW = tip.offsetWidth || 120;
        const tipH = tip.offsetHeight || 28;
        // Anchor along the settled icon rail edge rather than an animating expanded sidebar width.
        const railRight = (sidebarRect.width > 0 && sidebarRect.width <= 80)
            ? sidebarRect.right
            : targetRect.right;
        const left = Math.max(8, Math.min(Math.round(railRight + 10), Math.max(8, window.innerWidth - tipW - 8)));
        const top = Math.max(8, Math.min(Math.round(targetRect.top + targetRect.height / 2 - tipH / 2), Math.max(8, window.innerHeight - tipH - 8)));
        tip.style.left = left + 'px';
        tip.style.top = top + 'px';
    }

    function bindSidebarTooltipEvents() {
        prepareSidebarTooltipTargets(document);
        if (window.__walnutSidebarTooltipBound) return;
        window.__walnutSidebarTooltipBound = true;

        document.addEventListener('mouseover', function(e) {
            const target = e.target && e.target.closest ? e.target.closest(SIDEBAR_TOOLTIP_SELECTOR) : null;
            if (!target) return;
            if (activeSidebarTooltipTarget === target) return;
            showSidebarTooltip(target);
        });

        document.addEventListener('mouseout', function(e) {
            if (!activeSidebarTooltipTarget) return;
            const related = e.relatedTarget;
            if (related && activeSidebarTooltipTarget.contains && activeSidebarTooltipTarget.contains(related)) return;
            const fromTarget = e.target && e.target.closest ? e.target.closest(SIDEBAR_TOOLTIP_SELECTOR) : null;
            if (fromTarget === activeSidebarTooltipTarget) {
                window.hideSidebarTooltip();
            }
        });

        document.addEventListener('focusin', function(e) {
            const target = e.target && e.target.closest ? e.target.closest(SIDEBAR_TOOLTIP_SELECTOR) : null;
            if (target) showSidebarTooltip(target);
        });

        document.addEventListener('focusout', function(e) {
            if (!activeSidebarTooltipTarget) return;
            const related = e.relatedTarget;
            if (related && activeSidebarTooltipTarget.contains && activeSidebarTooltipTarget.contains(related)) return;
            window.hideSidebarTooltip();
        });

        document.addEventListener('click', function() { window.hideSidebarTooltip(); });
        document.addEventListener('scroll', function() { window.hideSidebarTooltip(); }, true);
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') window.hideSidebarTooltip();
        });
        document.addEventListener('htmx:beforeSwap', function() { window.hideSidebarTooltip(); });
    }

    function resetSiteDropdownMenu() {
        const menu = document.getElementById('site-dropdown-menu');
        const wrapper = document.getElementById('site-dropdown-wrapper');
        if (!menu) return;
        menu.classList.add('hidden');
        if (wrapper && menu.parentElement !== wrapper) {
            wrapper.appendChild(menu);
        }
        menu.style.position = '';
        menu.style.left = '';
        menu.style.right = '';
        menu.style.top = '';
        menu.style.width = '';
        menu.style.marginTop = '';
        menu.style.zIndex = '';
    }

    window.setSidebarCollapse = function(collapsed) {
        const sidebar = document.getElementById('admin-sidebar');
        const toggleIcon = document.querySelector('#sidebar-toggle-btn .material-symbols-outlined');
        if (window.hideSidebarTooltip) window.hideSidebarTooltip();
        resetSiteDropdownMenu();
        if (collapsed) {
            document.documentElement.classList.add('is-sidebar-collapsed');
            if (sidebar) sidebar.classList.add('sidebar-collapsed');
            if (toggleIcon) toggleIcon.textContent = 'menu';
        } else {
            document.documentElement.classList.remove('is-sidebar-collapsed');
            if (sidebar) sidebar.classList.remove('sidebar-collapsed');
            if (toggleIcon) toggleIcon.textContent = 'menu_open';
        }
    };

    function ensureMobileDrawerBackdrop(hostParent) {
        let backdrop = document.getElementById('mobile-drawer-backdrop');
        if (!backdrop) {
            backdrop = document.createElement('div');
            backdrop.id = 'mobile-drawer-backdrop';
            backdrop.className = 'hidden fixed inset-0 z-50 bg-black/45';
            backdrop.addEventListener('click', function() {
                window.closeMobileDrawers();
            });
        }
        const targetParent = hostParent || document.body;
        if (backdrop.parentElement !== targetParent) {
            targetParent.appendChild(backdrop);
        }
        return backdrop;
    }

    window.closeMobileDrawers = function() {
        const leftSb = document.getElementById('admin-sidebar');
        if (leftSb) leftSb.classList.remove('mobile-drawer-open');
        const rightSb = document.getElementById('editor-inspector-sidebar');
        if (rightSb) rightSb.classList.remove('mobile-inspector-open');
        const pageRightSb = document.getElementById('page-inspector-sidebar');
        if (pageRightSb) pageRightSb.classList.remove('mobile-inspector-open');
        const backdrop = document.getElementById('mobile-drawer-backdrop');
        if (backdrop) backdrop.classList.add('hidden');
        if (document.body) document.body.classList.remove('walnut-drawer-open');
        if (window.walnutBodyLock) window.walnutBodyLock.unlock('mobile-drawer');
    };

    window.__walnutEnsureMobileDrawerBackdrop = ensureMobileDrawerBackdrop;

    if (typeof document !== 'undefined' && !window.__walnutMobileDrawerEscBound) {
        window.__walnutMobileDrawerEscBound = true;
        document.addEventListener('keydown', function(e) {
            if (e.key !== 'Escape') return;
            const leftSb = document.getElementById('admin-sidebar');
            const rightSb = document.getElementById('editor-inspector-sidebar');
            const pageRightSb = document.getElementById('page-inspector-sidebar');
            if ((leftSb && leftSb.classList.contains('mobile-drawer-open'))
                || (rightSb && rightSb.classList.contains('mobile-inspector-open'))
                || (pageRightSb && pageRightSb.classList.contains('mobile-inspector-open'))) {
                window.closeMobileDrawers();
            }
        });
    }

    window.toggleMobileSidebarDrawer = function() {
        const leftSb = document.getElementById('admin-sidebar');
        if (!leftSb) return;
        const willOpen = !leftSb.classList.contains('mobile-drawer-open');
        window.closeMobileDrawers();
        if (willOpen) {
            leftSb.classList.add('mobile-drawer-open');
            ensureMobileDrawerBackdrop(document.body).classList.remove('hidden');
            if (document.body) document.body.classList.add('walnut-drawer-open');
            if (window.walnutBodyLock) window.walnutBodyLock.lock('mobile-drawer');
        }
    };

    window.toggleAdminSidebar = function() {
        if (window.innerWidth < 768) {
            window.toggleMobileSidebarDrawer();
            return;
        }
        // Lock left sidebar in collapsed icon-rail mode between 768px and 1279px.
        if (window.innerWidth < 1280) {
            return;
        }
        const sidebar = document.getElementById('admin-sidebar');
        if (!sidebar) return;
        const isNowCollapsed = !sidebar.classList.contains('sidebar-collapsed');
        window.setSidebarCollapse(isNowCollapsed);
        try {
            localStorage.setItem('walnut_sidebar_collapsed', isNowCollapsed ? 'true' : 'false');
        } catch {}
    };

    window.setAdminPalette = function(nextPalette) {
        const valid = ['walnut', 'monochrome', 'cosmic'];
        const p = valid.indexOf(nextPalette) !== -1 ? nextPalette : 'walnut';
        if (document.documentElement && document.documentElement.dataset) {
            document.documentElement.dataset.palette = p;
        }
        try { localStorage.setItem('edge_admin_palette', p); } catch {}
        document.querySelectorAll('.palette-dot-btn').forEach(function(btn) {
            if (btn && btn.classList) {
                btn.classList.toggle('is-selected', typeof btn.getAttribute === 'function' && btn.getAttribute('data-palette-dot') === p);
            }
        });
    };

    window.highlightActiveSidebarItem = function() {
        const path = (window.location && window.location.pathname) || '';
        const links = document.querySelectorAll('#admin-sidebar a.sidebar-item[href^="/admin"]');
        let bestMatch = null;
        let bestLen = -1;
        links.forEach(function(link) {
            if (!link) return;
            const href = typeof link.getAttribute === 'function' ? (link.getAttribute('href') || '') : '';
            if (link.classList) {
                link.classList.remove('is-active', 'font-semibold');
                link.classList.add('font-medium');
            }
            if (href === '/admin') {
                if (path === '/admin' || path === '/admin/') {
                    bestMatch = link;
                    bestLen = 6;
                }
            } else if (href && (path === href || path.startsWith(href + '/'))) {
                if (href.length > bestLen) {
                    bestMatch = link;
                    bestLen = href.length;
                }
            }
        });
        if (bestMatch && bestMatch.classList) {
            bestMatch.classList.remove('font-medium');
            bestMatch.classList.add('is-active', 'font-semibold');
        }
    };

    function syncSidebarTimezoneOffset() {
        try {
            const sbEl = document.getElementById('admin-sidebar');
            const tzOffsetEl = document.getElementById('sidebar-tz-offset');
            if (sbEl && tzOffsetEl && sbEl.getAttribute('data-user-has-tz') !== 'true') {
                const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (browserTz) {
                    const offsetMins = -new Date().getTimezoneOffset();
                    const sign = offsetMins >= 0 ? '+' : '-';
                    const absMins = Math.abs(offsetMins);
                    const hrs = Math.floor(absMins / 60);
                    const mins = absMins % 60;
                    tzOffsetEl.textContent = 'UTC' + sign + hrs + (mins > 0 ? ':' + String(mins).padStart(2, '0') : '');
                }
            }
        } catch {}
    }

    function initSidebar() {
        const sidebar = document.getElementById('admin-sidebar');
        if (!sidebar) return;
        const isEditorRoute = /^\/admin\/(articles|pages|micros?)\/(new|edit)(\/|$)/.test(window.location.pathname);
        const cachedCollapsed = localStorage.getItem('walnut_sidebar_collapsed');
        const shouldCollapse = isEditorRoute || window.innerWidth < 1280 ? true : (cachedCollapsed === 'true');
        window.setSidebarCollapse(shouldCollapse);
        bindSidebarTooltipEvents();
        window.highlightActiveSidebarItem();
        window.setAdminPalette(document.documentElement.dataset.palette || 'walnut');
        syncSidebarTimezoneOffset();

        const sbEl = document.getElementById('admin-sidebar');
        if (sbEl && !sbEl.__walnutMobileNavCloseBound && typeof sbEl.addEventListener === 'function') {
            sbEl.__walnutMobileNavCloseBound = '1';
            sbEl.addEventListener('click', function(e) {
                if (window.innerWidth >= 768) return;
                const navLink = e.target && e.target.closest ? e.target.closest('a.sidebar-item') : null;
                if (navLink) window.closeMobileDrawers();
            });
        }
        if (!window.__walnutMobileDrawerKeyBound) {
            window.__walnutMobileDrawerKeyBound = true;
            document.addEventListener('keydown', function(e) {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                    const leftOpen = document.getElementById('admin-sidebar')?.classList.contains('mobile-drawer-open');
                    const rightOpen = document.getElementById('editor-inspector-sidebar')?.classList.contains('mobile-inspector-open')
                        || document.getElementById('page-inspector-sidebar')?.classList.contains('mobile-inspector-open');
                    if (leftOpen || rightOpen) window.closeMobileDrawers();
                    return;
                }
                if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'b') {
                    const active = document.activeElement;
                    const tag = active && active.tagName ? active.tagName.toUpperCase() : '';
                    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (active && active.isContentEditable)) {
                        return;
                    }
                    if (typeof window.toggleAdminSidebar === 'function' && window.innerWidth >= 1280) {
                        e.preventDefault();
                        window.toggleAdminSidebar();
                    }
                }
            });
        }
        restoreSidebarNavScroll();
        if (!window.__walnutSidebarScrollBound) {
            window.__walnutSidebarScrollBound = true;
            // Save sidebar scroll via visibilitychange/pagehide instead of beforeunload so browser bfcache stays intact.
            const persistSidebarNavScroll = function() {
                try {
                    const nav = document.querySelector('#admin-sidebar nav');
                    if (nav) sessionStorage.setItem('walnut_sidebar_scroll', String(nav.scrollTop || 0));
                } catch {}
            };
            document.addEventListener('visibilitychange', function() {
                if (document.visibilityState === 'hidden') persistSidebarNavScroll();
            });
            window.addEventListener('pagehide', persistSidebarNavScroll);
            document.addEventListener('htmx:beforeSwap', persistSidebarNavScroll);
        }
    }

    function restoreSidebarNavScroll() {
        try {
            const raw = sessionStorage.getItem('walnut_sidebar_scroll');
            if (!raw) return;
            const val = Number(raw);
            const nav = document.querySelector('#admin-sidebar nav');
            if (nav && Number.isFinite(val) && val > 0) nav.scrollTop = val;
        } catch {}
    }

    document.addEventListener('htmx:afterSwap', function() {
        prepareSidebarTooltipTargets(document);
        if (window.hideSidebarTooltip) window.hideSidebarTooltip();
        window.highlightActiveSidebarItem();
        syncSidebarTimezoneOffset();
        restoreSidebarNavScroll();
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initSidebar);
    } else {
        initSidebar();
    }

    let resizeTimer;
    let lastWindowWidth = window.innerWidth;
    window.addEventListener('resize', function() {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function() {
            const w = window.innerWidth;
            const sidebar = document.getElementById('admin-sidebar');
            if (window.hideSidebarTooltip) window.hideSidebarTooltip();
            if (w >= 1024) {
                window.closeMobileDrawers();
            } else if (w >= 768) {
                const leftSb = document.getElementById('admin-sidebar');
                if (leftSb && leftSb.classList.contains('mobile-drawer-open')) {
                    leftSb.classList.remove('mobile-drawer-open');
                    const rightSb = document.getElementById('editor-inspector-sidebar');
                    const pageRightSb = document.getElementById('page-inspector-sidebar');
                    const hasRightOpen = (rightSb && rightSb.classList.contains('mobile-inspector-open'))
                        || (pageRightSb && pageRightSb.classList.contains('mobile-inspector-open'));
                    if (!hasRightOpen) {
                        const bd = document.getElementById('mobile-drawer-backdrop');
                        if (bd) bd.classList.add('hidden');
                    }
                }
            }
            if (w < 1280 && lastWindowWidth >= 1280 && sidebar && !sidebar.classList.contains('sidebar-collapsed')) {
                window.setSidebarCollapse(true);
            }
            lastWindowWidth = w;
        }, 120);
    });

    window.openNewMicroModal = function() {
        const existing = document.getElementById('new-micro-modal');
        if (existing) { existing.classList.remove('hidden'); return; }

        const modal = document.createElement('div');
        modal.id = 'new-micro-modal';
        modal.className = 'fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-[var(--admin-surface)] rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-[var(--admin-border)] space-y-4">
                <div class="flex justify-between items-center border-b border-[var(--admin-border)] pb-3">
                    <h3 class="text-sm font-bold text-[var(--admin-text)] flex items-center space-x-1.5">
                        <span class="material-symbols-outlined text-[var(--admin-accent-text)] text-[18px]">edit_note</span>
                        <span>${t('micro.btn_new_node')}</span>
                    </h3>
                    <button type="button" onclick="document.getElementById('new-micro-modal').classList.add('hidden')" class="text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer">
                        <span class="material-symbols-outlined text-[18px]">close</span>
                    </button>
                </div>
                <div class="space-y-3 text-xs">
                    <div>
                        <label class="block font-bold text-[var(--admin-text-muted)] mb-1">${t('micro.field_title_opt')}</label>
                        <input type="text" id="micro-title-input" placeholder="${t('micro.placeholder_title')}" class="w-full h-8 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-3 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" />
                    </div>
                    <div>
                        <label class="block font-bold text-[var(--admin-text-muted)] mb-1">${t('micro.field_content_opt')}</label>
                        <textarea id="micro-raw-input" rows="4" placeholder="${t('micro.placeholder_content')}" class="w-full bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg p-3 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)] resize-none"></textarea>
                    </div>
                    <div>
                        <label class="block font-bold text-[var(--admin-text-muted)] mb-1">${t('micro.field_link_opt')}</label>
                        <input type="url" id="micro-link-input" placeholder="https://..." class="w-full h-8 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-3 text-xs font-mono text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]" />
                    </div>
                </div>
                <div class="flex justify-end space-x-2 pt-3 border-t border-[var(--admin-border)]">
                    <button type="button" onclick="document.getElementById('new-micro-modal').classList.add('hidden')" class="h-8 px-3.5 rounded-lg text-xs font-semibold text-[var(--admin-text-muted)] hover:bg-[var(--admin-surface-hover)] cursor-pointer">${t('common.cancel')}</button>
                    <button type="button" id="confirm-save-micro-btn" class="h-8 px-4 rounded-lg text-[13px] font-semibold bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] shadow-sm cursor-pointer">${t('micro.btn_save_micro')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        document.getElementById('confirm-save-micro-btn').onclick = async function() {
            const title = (document.getElementById('micro-title-input').value || '').trim();
            const content = (document.getElementById('micro-raw-input').value || '').trim();
            const link = (document.getElementById('micro-link-input').value || '').trim();

            if (!title && !content && !link) {
                if (window.showToast) window.showToast(t('editor.at_least_one_field'), 'warning');
                return;
            }

            const fd = new FormData();
            const siteSwitcherEl = document.getElementById('site-switcher-input');
            const currentSiteId = siteSwitcherEl ? (siteSwitcherEl.value || '').trim() : '';
            if (currentSiteId) fd.append('site_id', currentSiteId);
            fd.append('type', 'micro');
            fd.append('title', title);
            fd.append('content_raw', content);
            fd.append('meta_source_url', link);
            fd.append('progress', '');
            fd.append('status', 'draft');

            const r = await window.walnutFetchJson('/admin/api/save', {
                method: 'POST',
                headers: { 'Accept': 'application/json' },
                body: fd
            }, t('common.error'));
            if (r.ok) {
                modal.classList.add('hidden');
                if (window.showToast) window.showToast(t('micro.save_micro_success'), 'success');
                setTimeout(function() { window.location.reload(); }, 300);
            } else {
                if (window.showToast) window.showToast(r.error || t('common.error'), 'error');
            }
        };
    };

    window.convertMicroToArticle = function(id) {
        if (!id) return;
        if (typeof window.showConfirmDialog === 'function') {
            window.showConfirmDialog({
                title: t('micro.btn_convert_to_article'),
                message: t('micro.confirm_convert_to_article'),
                icon: 'article',
                onConfirm: async function() {
                    const r = await window.walnutFetchJson('/admin/micros/api/convert-to-article/' + encodeURIComponent(id), {
                        method: 'POST',
                        headers: { 'Accept': 'application/json' }
                    }, t('common.error'));
                    if (r.ok && r.data && r.data.articleId) {
                        if (window.showToast) window.showToast(t('micro.convert_success'), 'success');
                        setTimeout(function() {
                            window.location.href = '/admin/articles/edit/' + encodeURIComponent(r.data.articleId);
                        }, 400);
                    } else {
                        if (window.showToast) window.showToast(t('micro.convert_failed', { reason: r.error || 'Unknown error' }), 'error');
                    }
                }
            });
        }
    };

    function injectSrcdocHtml(iframe, rawHtml) {
        const originAttr = String(window.location.origin).replace(/"/g, '&quot;');
        const injectedHead = `<base href="${originAttr}/"><meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none';">`;
        const readOnlyGuardScript = '<script>document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a");if(a){e.preventDefault();}},true);document.addEventListener("submit",function(e){e.preventDefault();},true);</' + 'script>';
        let cleanHtml = String(rawHtml || '')
            .replace(/<base\b[^>]*>/gi, '')
            .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');
        if (/<head\b[^>]*>/i.test(cleanHtml)) {
            cleanHtml = cleanHtml.replace(/<head\b[^>]*>/i, (m) => m + injectedHead + readOnlyGuardScript);
        } else {
            cleanHtml = injectedHead + readOnlyGuardScript + cleanHtml;
        }
        iframe.removeAttribute('src');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.srcdoc = cleanHtml;
    }

    window.renderInMemorySandboxedPreview = async function(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const modal = document.getElementById('sandboxed-preview-modal');
        const iframe = document.getElementById('sandboxed-preview-iframe');
        const titleElem = document.getElementById('sandboxed-preview-title');
        const urlElem = document.getElementById('sandboxed-preview-url');
        const extLink = document.getElementById('sandboxed-preview-external-link');
        if (!modal || !iframe) return;

        if (titleElem) titleElem.innerText = cfg.title || (t('common.preview') || 'Preview');
        if (urlElem) urlElem.innerText = cfg.displayPath || '/';
        if (extLink) extLink.classList.add('hidden');

        window.setPreviewViewport('100%');
        const reqId = (Number(iframe.dataset.previewSeq || '0') || 0) + 1;
        iframe.dataset.previewSeq = String(reqId);
        iframe.removeAttribute('src');
        iframe.removeAttribute('onload');
        iframe.onload = null;
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.srcdoc = '<!doctype html><html><body style="font-family:sans-serif;padding:2rem;color:#78716c;font-size:13px;">Loading preview...</body></html>';
        modal.classList.remove('hidden');

        try {
            const res = await window.walnutFetchJson('/admin/preview/render', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(cfg.payload || {})
            }, t('common.network_error') || 'Preview load failed');
            if (iframe.dataset.previewSeq !== String(reqId) || modal.classList.contains('hidden')) return;
            if (!res.ok || !res.data || !res.data.success) {
                iframe.srcdoc = '';
                if (window.showToast) window.showToast((res && res.error) || t('common.error'), 'error');
                return;
            }
            if (urlElem && res.data.path) urlElem.innerText = res.data.path;
            injectSrcdocHtml(iframe, res.data.html || '');
        } catch {
            if (iframe.dataset.previewSeq !== String(reqId) || modal.classList.contains('hidden')) return;
            iframe.srcdoc = '';
            if (window.showToast) window.showToast(t('common.network_error') || 'Preview load failed', 'error');
        }
    };

    window.openSandboxedPreview = function(path, title) {
        if (!path) return;
        const modal = document.getElementById('sandboxed-preview-modal');
        const iframe = document.getElementById('sandboxed-preview-iframe');
        const titleElem = document.getElementById('sandboxed-preview-title');
        const urlElem = document.getElementById('sandboxed-preview-url');
        const extLink = document.getElementById('sandboxed-preview-external-link');

        let normPath = path;
        if (!normPath.startsWith('http://') && !normPath.startsWith('https://')) {
            normPath = normPath.startsWith('/') ? normPath : '/' + normPath;
        }

        const sep = normPath.includes('?') ? '&' : '?';
        const previewUrl = normPath.includes('edge_preview=') ? normPath : (normPath + sep + 'edge_preview=1');

        if (!modal || !iframe) {
            window.open(previewUrl, '_blank', 'noopener,noreferrer');
            return;
        }

        if (titleElem) titleElem.innerText = title || (t('common.preview') || 'Preview');
        if (urlElem) urlElem.innerText = normPath;
        if (extLink) {
            extLink.classList.remove('hidden');
            extLink.href = previewUrl;
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(previewUrl, window.location.origin);
        } catch {
            return;
        }
        if (parsedUrl.origin !== window.location.origin || parsedUrl.pathname.startsWith('/admin') || parsedUrl.pathname.startsWith('/api')) {
            if (window.showToast) {
                window.showToast(t('preview.admin_blocked') || 'Admin access blocked in preview mode', 'error');
            }
            return;
        }

        window.setPreviewViewport('100%');
        const reqId = (Number(iframe.dataset.previewSeq || '0') || 0) + 1;
        iframe.dataset.previewSeq = String(reqId);
        iframe.removeAttribute('onload');
        iframe.onload = null;
        iframe.srcdoc = '<!doctype html><html><body style="font-family:sans-serif;padding:2rem;color:#78716c;font-size:13px;">Loading preview...</body></html>';
        modal.classList.remove('hidden');

        // Render fetched preview HTML inside an opaque-origin sandboxed srcdoc frame so theme/user scripts cannot reach admin cookies or parent DOM.
        fetch(parsedUrl.pathname + parsedUrl.search, {
            credentials: 'same-origin',
            headers: { 'X-Edge-Preview': '1' }
        }).then(async function(res) {
            if (iframe.dataset.previewSeq !== String(reqId) || modal.classList.contains('hidden')) return;
            try {
                const finalUrl = new URL(res.url || parsedUrl.href, window.location.origin);
                if (finalUrl.origin !== window.location.origin || finalUrl.pathname.startsWith('/admin') || finalUrl.pathname.startsWith('/api')) {
                    iframe.srcdoc = '';
                    if (window.showToast) {
                        window.showToast(t('preview.admin_blocked') || 'Admin access blocked in preview mode', 'error');
                    }
                    return;
                }
            } catch {
                return;
            }
            const rawHtml = await res.text();
            if (iframe.dataset.previewSeq !== String(reqId) || modal.classList.contains('hidden')) return;
            injectSrcdocHtml(iframe, rawHtml);
        }).catch(function() {
            if (iframe.dataset.previewSeq !== String(reqId) || modal.classList.contains('hidden')) return;
            iframe.srcdoc = '';
            if (window.showToast) {
                window.showToast(t('common.network_error') || 'Preview load failed', 'error');
            }
        });
    };

    window.closeSandboxedPreview = function() {
        const modal = document.getElementById('sandboxed-preview-modal');
        const iframe = document.getElementById('sandboxed-preview-iframe');
        if (modal) modal.classList.add('hidden');
        if (iframe) {
            iframe.dataset.previewSeq = String((Number(iframe.dataset.previewSeq || '0') || 0) + 1);
            iframe.onload = null;
            iframe.removeAttribute('srcdoc');
            iframe.src = 'about:blank';
        }
    };

    window.setPreviewViewport = function(width) {
        const iframe = document.getElementById('sandboxed-preview-iframe');
        if (!iframe) return;
        iframe.style.maxWidth = width;

        const btnDesktop = document.getElementById('preview-vp-desktop');
        const btnTablet = document.getElementById('preview-vp-tablet');
        const btnMobile = document.getElementById('preview-vp-mobile');
        [btnDesktop, btnTablet, btnMobile].forEach(function(btn) {
            if (btn) {
                btn.classList.remove('bg-white', 'dark:bg-stone-800', 'shadow-sm');
                btn.classList.add('hover:bg-white/50', 'dark:hover:bg-stone-800/50');
            }
        });

        let activeBtn = btnDesktop;
        if (width === '768px') activeBtn = btnTablet;
        if (width === '375px') activeBtn = btnMobile;
        if (activeBtn) {
            activeBtn.classList.remove('hover:bg-white/50', 'dark:hover:bg-stone-800/50');
            activeBtn.classList.add('bg-white', 'dark:bg-stone-800', 'shadow-sm');
        }
    };

    window.getAdminThemeMode = function() {
        return localStorage.getItem('edge_theme_mode') || 'system';
    };

    window.applyThemeMode = function(mode) {
        mode = mode || window.getAdminThemeMode();
        localStorage.setItem('edge_theme_mode', mode);

        let isDark;
        if (mode === 'dark') {
            isDark = true;
        } else if (mode === 'light') {
            isDark = false;
        } else {
            isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        }

        document.documentElement.classList.toggle('dark', isDark);
        document.documentElement.setAttribute('data-theme-mode', mode);
    };

    window.toggleAdminThemeMode = function() {
        const cur = window.getAdminThemeMode();
        const next = cur === 'system' ? 'light' : (cur === 'light' ? 'dark' : 'system');
        window.applyThemeMode(next);
        const labelMap = {
            system: t('common.theme_system'),
            light: t('common.theme_light'),
            dark: t('common.theme_dark')
        };
        const toastMsg = t('common.theme_switched_toast', { mode: labelMap[next] });
        const finalMsg = (toastMsg && toastMsg !== 'common.theme_switched_toast')
            ? toastMsg
            : t('settings.theme_switched_toast', { mode: labelMap[next] });
        if (window.showToast) window.showToast(finalMsg, 'info');
    };

    function initThemeSystemSync() {
        window.applyThemeMode();

        const paletteSelect = document.getElementById('profile-palette-select');
        if (paletteSelect) {
            const currentPalette = document.documentElement.dataset.palette || localStorage.getItem('edge_admin_palette') || 'walnut';
            if (paletteSelect.value !== currentPalette) {
                paletteSelect.value = currentPalette;
            }
        }

        if (!window.__walnutThemeSyncBound) {
            window.__walnutThemeSyncBound = true;
            if (window.matchMedia) {
                window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function() {
                    if (window.getAdminThemeMode() === 'system') {
                        window.applyThemeMode('system');
                    }
                });
            }
        }
    }

    let __qrCodeLoadPromise = null;
    function ensureQrCodeLoaded() {
        if (window.WalnutQrCode && typeof window.WalnutQrCode.render === 'function') {
            return Promise.resolve(true);
        }
        if (__qrCodeLoadPromise) return __qrCodeLoadPromise;
        __qrCodeLoadPromise = new Promise(function(resolve) {
            const adminScript = document.querySelector('script[src*="/admin/js/admin.js"]');
            const verMatch = adminScript ? String(adminScript.getAttribute('src') || '').match(/\?([^#]+)/) : null;
            const script = document.createElement('script');
            script.src = '/admin/js/qr-code.js' + (verMatch ? '?' + verMatch[1] : '');
            script.defer = true;
            script.onload = function() { resolve(Boolean(window.WalnutQrCode)); };
            script.onerror = function() { resolve(false); };
            document.head.appendChild(script);
        });
        return __qrCodeLoadPromise;
    }

    window.authorizeEpubReader = async function(btn) {
        if (!btn) return;
        const siteId = btn.dataset.siteId || (document.body?.dataset?.activeSiteId) || '';
        const appName = btn.dataset.app || 'grain';
        const callbackUrl = btn.dataset.callback || '';
        const deviceInput = document.getElementById('epub-device-name');
        const deviceName = deviceInput ? String(deviceInput.value || '').trim() : '';
        const span = btn.querySelector('span:last-child');
        btn.disabled = true;
        if (span && btn.dataset.labelLoading) span.innerText = btn.dataset.labelLoading;
        try {
            const r = await window.walnutFetchJson('/api/ecosystem/pair', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Edge-Ecosystem-Version': '1' },
                body: JSON.stringify({ siteId: siteId, app: appName, deviceName: deviceName || undefined, protocol_version: 1 })
            }, 'Pairing failed');
            const json = r.data || {};
            if (!r.ok || !json.code) {
                window.showToast && window.showToast(r.error || json.error || 'Pairing failed', 'error');
                return;
            }
            const origin = window.location && window.location.origin ? window.location.origin : '';
            const resBox = document.getElementById('epub-pair-result');
            const codeEl = document.getElementById('epub-pair-code');
            const originEl = document.getElementById('epub-pair-origin');
            const qrEl = document.getElementById('epub-pair-qr');
            const countdownEl = document.getElementById('epub-pair-countdown');
            if (codeEl) codeEl.textContent = json.code;
            if (originEl) originEl.textContent = origin;
            const protocolVersion = Number(json.protocol_version || 1);
            if (qrEl) {
                await ensureQrCodeLoaded();
            }
            if (qrEl && window.WalnutQrCode && typeof window.WalnutQrCode.render === 'function') {
                let qrTarget = '';
                try {
                    const landingUrl = new URL('/connect/grain', origin || window.location.href);
                    landingUrl.searchParams.set('code', json.code);
                    landingUrl.searchParams.set('v', String(protocolVersion));
                    qrTarget = landingUrl.toString();
                } catch {
                    qrTarget = (origin || '') + '/connect/grain?code=' + encodeURIComponent(json.code) + '&v=' + encodeURIComponent(String(protocolVersion));
                }
                try {
                    window.WalnutQrCode.render(qrEl, qrTarget, { size: 176, margin: 3 });
                } catch {
                    qrEl.innerHTML = '';
                }
            }
            if (window.__walnutPairTimer) {
                clearInterval(window.__walnutPairTimer);
                window.__walnutPairTimer = null;
            }
            let remainingSec = Number(json.expiresInSeconds || 60);
            const renderCountdown = function() {
                if (!countdownEl) return;
                countdownEl.textContent = remainingSec > 0
                    ? t('connect.epub_countdown_valid', { seconds: remainingSec })
                    : t('connect.epub_countdown_expired');
            };
            renderCountdown();
            window.__walnutPairTimer = setInterval(function() {
                remainingSec -= 1;
                if (!document.getElementById('epub-pair-countdown') || remainingSec <= 0) {
                    remainingSec = 0;
                    renderCountdown();
                    clearInterval(window.__walnutPairTimer);
                    window.__walnutPairTimer = null;
                    return;
                }
                renderCountdown();
            }, 1000);
            if (resBox) resBox.classList.remove('hidden');
            const isMobileUa = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
            const defaultGrainCb = appName === 'grain' ? 'grain://connect/callback' : '';
            const rawTargetCb = callbackUrl || defaultGrainCb;
            const hasExplicitCb = Boolean(callbackUrl);
            if (rawTargetCb) {
                try {
                    const cbParsed = new URL(rawTargetCb);
                    const cbProto = cbParsed.protocol.toLowerCase();
                    const cbHost = cbParsed.hostname.toLowerCase();
                    const cbIsLocal = cbHost === 'localhost' || cbHost === '127.0.0.1';
                    if (cbProto === 'grain:' || cbProto === 'https:' || (cbIsLocal && cbProto === 'http:')) {
                        const cbMsg = document.getElementById('epub-callback-msg');
                        const cbTipText = document.getElementById('epub-callback-tip-text');
                        const cbLink = document.getElementById('epub-callback-link');
                        cbParsed.searchParams.set('code', json.code);
                        if (!cbParsed.searchParams.has('v')) {
                            cbParsed.searchParams.set('v', String(protocolVersion));
                        }
                        if (origin && !cbParsed.searchParams.has('origin')) {
                            cbParsed.searchParams.set('origin', origin);
                        }
                        const finalCbUrl = cbParsed.toString();
                        const shouldAutoLaunch = hasExplicitCb || isMobileUa;
                        if (cbTipText) {
                            cbTipText.textContent = shouldAutoLaunch
                                ? t('connect.epub_callback_tip')
                                : t('connect.epub_deeplink_tip');
                        }
                        if (cbMsg) cbMsg.classList.remove('hidden');
                        if (cbLink) {
                            cbLink.setAttribute('href', finalCbUrl);
                            cbLink.classList.remove('hidden');
                        }
                        if (shouldAutoLaunch) {
                            setTimeout(function() {
                                window.location.href = finalCbUrl;
                            }, 900);
                        }
                    }
                } catch {}
            }
        } catch {
            window.showToast && window.showToast('Network error', 'error');
        } finally {
            btn.disabled = false;
            if (span && btn.dataset.labelDefault) span.innerText = btn.dataset.labelDefault;
        }
    };

    document.addEventListener('click', function(e) {
        const schemaBox = document.getElementById('dropdown-box-dataset-schema');
        const schemaMenu = document.getElementById('dropdown-menu-dataset-schema');
        if (schemaBox && schemaMenu && !schemaBox.contains(e.target)) {
            schemaMenu.classList.add('hidden');
        }
    });

    const unlockFoucCloak = function(root) {
        const target = root || document;
        target.querySelectorAll?.('[data-cloak], [walnut-cloak], .walnut-cloak').forEach(function(el) {
            el.removeAttribute('data-cloak');
            el.removeAttribute('walnut-cloak');
            el.classList.remove('walnut-cloak');
        });
    };
    window.unlockFoucCloak = unlockFoucCloak;

    window.switchSettingsTab = function(tabKey) {
        const valid = ['basic', 'seo', 'commercial', 'ecosystem', 'backup'];
        let active = valid.includes(tabKey) ? tabKey : 'basic';
        const targetBtn = document.getElementById('settings-tab-btn-' + active);
        if (!targetBtn || targetBtn.classList.contains('hidden')) {
            active = 'basic';
        }
        const actionTabs = ['ecosystem', 'backup'];
        valid.forEach(function(key) {
            const panel = document.getElementById('settings-panel-' + key);
            const btn = document.getElementById('settings-tab-btn-' + key);
            if (panel) panel.classList.toggle('hidden', key !== active);
            if (btn) {
                const hiddenCls = btn.classList.contains('hidden') ? ' hidden' : '';
                btn.className = (key === active
                    ? 'settings-tab-btn pb-2.5 text-xs font-semibold border-b-2 border-[var(--admin-accent)] text-[var(--admin-text)] whitespace-nowrap cursor-pointer transition-colors'
                    : 'settings-tab-btn pb-2.5 text-xs font-medium border-b-2 border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] whitespace-nowrap cursor-pointer transition-colors') + hiddenCls;
            }
        });
        const saveBtn = document.getElementById('settings-top-save-btn');
        if (saveBtn) saveBtn.classList.toggle('hidden', actionTabs.includes(active));
        try {
            const url = new URL(window.location.href);
            url.searchParams.set('tab', active);
            window.history.replaceState({}, '', url.toString());
        } catch {}
    };

    window.syncSiteSupportedLocales = function() {
        const defaultInput = document.getElementById('settings-locale-input');
        const hiddenInput = document.getElementById('settings-supported-locales-input');
        const grid = document.getElementById('settings-supported-locales-grid');
        if (!hiddenInput || !grid) return;
        const defaultCode = (defaultInput ? defaultInput.value : '') || 'zh-CN';
        const enabled = [];
        grid.querySelectorAll('input[data-supported-locale-cb]').forEach(function(cb) {
            const code = cb.getAttribute('data-supported-locale-cb') || cb.value || '';
            const isDef = code === defaultCode;
            if (isDef) {
                cb.checked = true;
                cb.disabled = true;
            } else {
                cb.disabled = false;
            }
            const pill = cb.closest('label');
            if (pill) {
                pill.classList.toggle('border-[var(--admin-accent-border)]', isDef);
                pill.classList.toggle('bg-[var(--admin-accent-soft)]', isDef);
            }
            if (cb.checked && code && !enabled.includes(code)) {
                enabled.push(code);
            }
        });
        if (defaultCode && !enabled.includes(defaultCode)) {
            enabled.unshift(defaultCode);
        }
        hiddenInput.value = enabled.join(',');
        const menu = document.getElementById('dropdown-menu-locale');
        if (menu) {
            menu.querySelectorAll('[data-value]').forEach(function(opt) {
                const val = opt.getAttribute('data-value') || '';
                opt.classList.toggle('hidden', val !== '' && !enabled.includes(val));
            });
        }
    };

    function initSettingsTabFromQuery() {
        if (!document.getElementById('settings-panel-basic')) return;
        const tab = new URLSearchParams(window.location.search).get('tab');
        if (tab && document.getElementById('settings-panel-' + tab)) {
            const btn = document.getElementById('settings-tab-btn-' + tab);
            if (btn && !btn.classList.contains('hidden')) {
                window.switchSettingsTab(tab);
            }
        }
    }
    document.addEventListener('DOMContentLoaded', initSettingsTabFromQuery);
    document.addEventListener('htmx:afterSettle', initSettingsTabFromQuery);
    document.addEventListener('change', function(e) {
        const tgt = e.target;
        if (tgt && (tgt.id === 'settings-locale-input' || tgt.hasAttribute('data-supported-locale-cb'))) {
            if (typeof window.syncSiteSupportedLocales === 'function') window.syncSiteSupportedLocales();
        }
    });

    window.filterDashboardTimeline = function(filterKey) {
        const target = filterKey || 'all';
        document.querySelectorAll('.timeline-filter-btn').forEach(function(btn) {
            const isActive = btn.getAttribute('data-filter') === target;
            btn.className = isActive
                ? 'timeline-filter-btn h-full px-2.5 rounded-md bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-semibold transition-colors cursor-pointer'
                : 'timeline-filter-btn h-full px-2.5 rounded-md text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] font-medium transition-colors cursor-pointer';
        });
        const list = document.getElementById('dashboard-timeline-list') || document;
        list.querySelectorAll('.dashboard-timeline-item').forEach(function(row) {
            const cat = row.getAttribute('data-category') || 'content';
            const mod = row.getAttribute('data-feed-module') || 'article';
            const show = target === 'all' || (target === 'system' ? cat === 'system' : mod === target);
            row.style.display = show ? '' : 'none';
        });
    };

    window.rebuildDirtyRoutes = async function(btn) {
        if (btn) {
            btn.disabled = true;
            btn.style.opacity = '0.7';
        }
        try {
            const r = await window.walnutFetchJson('/admin/api/rebuild-dirty-routes', { method: 'POST' }, t('common.error'));
            if (r.ok) {
                if (window.showToast) window.showToast(r.data.message || t('common.success'), 'success');
                setTimeout(function() { window.location.reload(); }, 450);
            } else {
                if (window.showToast) window.showToast(r.error || t('common.error'), 'error');
                if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
            }
        } catch {
            if (window.showToast) window.showToast(t('common.network_error'), 'error');
            if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
        }
    };

    window.reencryptVaultSecrets = async function(btn) {
        const siteId = (btn && btn.getAttribute('data-site-id')) || '';
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.style.opacity = '0.6';
        }
        try {
            const out = await window.walnutFetchJson('/admin/settings/api/vault-reencrypt', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(siteId ? { 'X-Walnut-Site-Id': siteId } : {})
                },
                body: JSON.stringify({ siteId })
            });
            const data = out && out.data ? out.data : {};
            if (out && out.ok && data.success) {
                const msgTpl = t('settings.vault_reencrypt_success') || 'Re-encrypted {migrated} secret(s)';
                const msg = msgTpl
                    .replace(/\{migrated\}/g, String(data.migratedCount || 0))
                    .replace(/\{skipped\}/g, String(data.skippedAlreadyCurrent || 0));
                if (window.showToast) window.showToast(msg, 'success');
                setTimeout(function() { window.location.reload(); }, 500);
            } else {
                const errTpl = t('settings.vault_reencrypt_failed') || 'Failed: {reason}';
                const errMsg = errTpl.replace(/\{reason\}/g, String(data.error || t('common.error')));
                if (window.showToast) window.showToast(errMsg, 'error');
                if (btn) {
                    btn.disabled = false;
                    btn.style.opacity = '1';
                    btn.innerHTML = origHtml;
                }
            }
        } catch {
            if (window.showToast) window.showToast(t('common.network_error'), 'error');
            if (btn) {
                btn.disabled = false;
                btn.style.opacity = '1';
                btn.innerHTML = origHtml;
            }
        }
    };

    window.switchMasterSite = function(btn) {
        if (!btn) return;
        const siteId = btn.getAttribute('data-site-id') || '';
        const domain = btn.getAttribute('data-domain') || '';
        if (!siteId || typeof window.showConfirmDialog !== 'function') return;
        const rawMsg = t('settings.confirm_switch_master_msg') || 'Switch master site?';
        const msg = rawMsg.replace(/\{domain\}/g, domain || siteId);
        window.showConfirmDialog({
            title: t('settings.confirm_switch_master_title') || 'Switch Master Site',
            message: msg,
            icon: 'verified_user',
            onConfirm: async function() {
                try {
                    const res = await fetch('/admin/root/sites/switch-master', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Walnut-Site-Id': siteId
                        },
                        body: JSON.stringify({ targetSiteId: siteId })
                    });
                    const data = await res.json().catch(function() { return {}; });
                    if (res.ok && data.success) {
                        if (window.showToast) window.showToast(t('settings.switch_master_success') || t('common.success'), 'success');
                        setTimeout(function() { window.location.reload(); }, 450);
                    } else {
                        if (window.showToast) window.showToast(data.error || t('settings.switch_master_failed') || t('common.error'), 'error');
                    }
                } catch {
                    if (window.showToast) window.showToast(t('common.network_error'), 'error');
                }
            }
        });
    };

    document.addEventListener('DOMContentLoaded', function() {
        const adminMainEl = document.querySelector('main.admin-ambient-canvas');
        if (adminMainEl && !adminMainEl.hasAttribute('hx-sync')) {
            adminMainEl.setAttribute('hx-sync', 'this:replace');
        }
        const claimedDomain = document.body && document.body.getAttribute('data-auto-claimed-domain');
        if (claimedDomain) {
            document.body.removeAttribute('data-auto-claimed-domain');
            if (window.showToast) {
                window.showToast(t('common.domain_auto_claimed_toast', { domain: claimedDomain }), 'info');
            }
        }
        unlockFoucCloak();
        initThemeSystemSync();
    });
    if (typeof document.addEventListener === 'function' && !window.__walnutAdminAfterSettleBound) {
        window.__walnutAdminAfterSettleBound = true;
        document.addEventListener('htmx:afterSettle', function() {
            initThemeSystemSync();
        });
    }

    window.toggleWizardInitMode = function(mode) {
        const cp = document.getElementById('wizard-clone-panel');
        const sp = document.getElementById('wizard-snapshot-panel');
        if (cp) cp.classList.toggle('hidden', mode !== 'clone');
        if (sp) sp.classList.toggle('hidden', mode !== 'snapshot');
    };

    window.toggleSiteDropdown = function(btn, fromCollapsed, event) {
        if (event) event.stopPropagation();
        var menu = document.getElementById('site-dropdown-menu');
        var wrapper = document.getElementById('site-dropdown-wrapper');
        if (!menu || !btn) return;

        var isHidden = menu.classList.contains('hidden');
        if (!isHidden) {
            menu.classList.add('hidden');
            return;
        }

        if (fromCollapsed) {
            if (menu.parentElement !== document.body) {
                document.body.appendChild(menu);
            }
            var rect = btn.getBoundingClientRect();
            menu.style.position = 'fixed';
            menu.style.left = (rect.right + 8) + 'px';
            menu.style.right = 'auto';
            menu.style.top = Math.max(8, Math.min(rect.top, window.innerHeight - 240)) + 'px';
            menu.style.width = '220px';
            menu.style.marginTop = '0';
            menu.style.zIndex = '9999';
        } else {
            if (wrapper && menu.parentElement !== wrapper) {
                wrapper.appendChild(menu);
            }
            menu.style.position = '';
            menu.style.left = '';
            menu.style.right = '';
            menu.style.top = '';
            menu.style.width = '';
            menu.style.marginTop = '';
            menu.style.zIndex = '';
        }

        menu.classList.remove('hidden');
        if (!window.__edgeSiteDropdownBound) {
            window.__edgeSiteDropdownBound = true;
            document.addEventListener('click', function(ev) {
                var m = document.getElementById('site-dropdown-menu');
                if (!m || m.classList.contains('hidden')) return;
                var w = document.getElementById('site-dropdown-wrapper');
                var cBtn = document.getElementById('collapsed-site-switcher-btn');
                if (m.contains(ev.target)) return;
                if (w && w.contains(ev.target)) return;
                if (cBtn && cBtn.contains(ev.target)) return;
                m.classList.add('hidden');
            });
        }
    };

    function syncSettingsInternalModeUi() {
        var modeInput = document.getElementById('settings-site-mode-input');
        var panel = document.getElementById('internal-mode-config-panel');
        if (modeInput && panel) {
            panel.classList.toggle('hidden', modeInput.value !== 'internal');
        }
        var statusInput = document.getElementById('settings-internal-status-input');
        if (statusInput) {
            var isRedirect = statusInput.value === '301' || statusInput.value === '302';
            var redirectGroup = document.getElementById('internal-redirect-group');
            var pageGroup = document.getElementById('internal-page-group');
            var warn301 = document.getElementById('internal-status-301-warning');
            if (redirectGroup) redirectGroup.classList.toggle('hidden', !isRedirect);
            if (pageGroup) pageGroup.classList.toggle('hidden', isRedirect);
            if (warn301) warn301.classList.toggle('hidden', statusInput.value !== '301');
        }
        var canonicalStatusInput = document.getElementById('settings-canonical-redirect-status-input');
        var canonicalWarn301 = document.getElementById('canonical-redirect-301-warning');
        if (canonicalStatusInput && canonicalWarn301) {
            canonicalWarn301.classList.toggle('hidden', canonicalStatusInput.value !== '301');
        }
    }

    document.addEventListener('change', function(ev) {
        var target = ev.target;
        if (!target || !target.id) return;
        if (
            target.id === 'settings-site-mode-input' ||
            target.id === 'dropdown-box-site-mode' ||
            target.id === 'settings-internal-status-input' ||
            target.id === 'dropdown-box-internal-status' ||
            target.id === 'settings-canonical-redirect-status-input' ||
            target.id === 'dropdown-box-canonical-redirect-status'
        ) {
            syncSettingsInternalModeUi();
        }
    });
    document.addEventListener('htmx:afterSettle', syncSettingsInternalModeUi);
    if (document.readyState !== 'loading') syncSettingsInternalModeUi();
    else document.addEventListener('DOMContentLoaded', syncSettingsInternalModeUi);

    window.inspectEdgeSpecialRouteSlug = function(rawVal, fullPath) {
        const trFn = (typeof window.__EDGE_I18N__?.t === 'function')
            ? function(k, p) { return window.__EDGE_I18N__.t(k, p); }
            : function(k) { return k; };

        const rules = window.WalnutContentRules;
        if (rules && typeof rules.inspectSpecialRouteRule === 'function') {
            const extraLocales = Array.isArray(window.__EDGE_SITE_LOCALES__) ? window.__EDGE_SITE_LOCALES__ : undefined;
            const check = rules.inspectSpecialRouteRule(rawVal || fullPath || '/', null, extraLocales);
            return {
                level: check.level,
                message: check.i18nKey ? trFn(check.i18nKey, check.i18nParams) : ''
            };
        }
        return { level: 'none', message: '' };
    };

    window.renderEdgeSpecialRouteHint = function(hintEl, inputEl, checkResult) {
        if (!hintEl) return;
        if (!checkResult || checkResult.level === 'none') {
            hintEl.className = 'hidden text-[11px] px-2.5 py-2 rounded-lg border font-medium leading-relaxed';
            hintEl.textContent = '';
            if (inputEl) inputEl.classList.remove('border-red-500', 'dark:border-red-500', 'border-amber-400', 'dark:border-amber-500', 'border-[var(--admin-accent-border)]');
            return;
        }
        const isForbidden = checkResult.level === 'forbidden';
        hintEl.className = isForbidden
            ? 'text-[11px] px-2.5 py-1.5 rounded-lg border font-semibold leading-relaxed hint-special-forbidden'
            : 'text-[11px] px-2.5 py-1.5 rounded-lg border font-medium leading-relaxed hint-special-warning';
        hintEl.textContent = checkResult.message;
        if (inputEl) {
            inputEl.classList.toggle('border-red-500', isForbidden);
            inputEl.classList.toggle('border-[var(--admin-accent-border)]', !isForbidden);
        }
    };

    window.restoreDefaultRobotsTxt = function() {
        const el = document.getElementById('settings-robots-txt-input');
        if (el) el.value = '';
        if (window.showToast) {
            window.showToast(t('settings.robots_restored_toast'), 'info');
        }
    };

    window.generateIndexNowKey = function() {
        const el = document.getElementById('settings-indexnow-key-input');
        if (!el) return;
        const bytes = new Uint8Array(16);
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            window.crypto.getRandomValues(bytes);
        } else {
            for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
        }
        el.value = Array.from(bytes, function(b) { return b.toString(16).padStart(2, '0'); }).join('');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        if (window.showToast) {
            window.showToast(t('settings.indexnow_key_generated_toast'), 'info');
        }
    };

    window.walnutShowSaveNotices = function(notices) {
        if (!Array.isArray(notices) || notices.length === 0 || !window.showToast) return;
        for (const item of notices) {
            const raw = String(item || '').trim();
            if (!raw) continue;
            if (raw === 'page_slot_added') window.showToast(t('pages.notice_slot_added'), 'info');
            else if (raw === 'page_slot_stripped') window.showToast(t('pages.notice_slot_stripped'), 'warning');
            else if (raw.indexOf('custom_js_stripped:') === 0) {
                window.showToast(t('pages.notice_custom_js_stripped', { components: raw.slice(19) }), 'warning');
            } else if (raw === 'status_to_published') window.showToast(t('editor.notice_status_to_published'), 'info');
            else if (raw === 'status_to_scheduled') window.showToast(t('editor.notice_status_to_scheduled'), 'info');
        }
    };

    window.regenerateAccessPassword = function() {
        const input = document.getElementById('article-access-password-input');
        if (!input) return;
        let code = '';
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const maxUnbiased = 0x100000000 - (0x100000000 % 900000);
            const buf = new Uint32Array(1);
            let val = 0;
            do {
                window.crypto.getRandomValues(buf);
                val = buf[0];
            } while (val >= maxUnbiased);
            code = String(100000 + (val % 900000));
        } else {
            code = String(100000 + (Date.now() % 900000));
        }
        input.value = code;
        input.setAttribute('data-has-existing', 'false');
        if (window.showToast) {
            window.showToast(t('editor.access_password_generated_toast', { code: code }), 'info');
        }
        return code;
    };

    window.handleScheduledTimeChange = function(val) {
        const cleanVal = String(val || '').trim();
        const statusInput = document.getElementById('form-status-input');
        const pubInput = document.querySelector('input[name="published_at"]');
        if (pubInput && cleanVal && statusInput && statusInput.value === 'scheduled') {
            pubInput.value = cleanVal;
        }
    };

    window.handleContentStatusChange = function(val) {
        const statusInput = document.getElementById('form-status-input');
        if (statusInput) statusInput.value = val;
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.syncPublishScheduleUi === 'function') {
            window.__WALNUT_UTILS__.syncPublishScheduleUi();
        }
        const scheduledBox = document.getElementById('field-box-scheduled-at');
        if (scheduledBox) {
            scheduledBox.classList.toggle('hidden', val !== 'scheduled');
            if (val === 'scheduled') {
                const schedInput = scheduledBox.querySelector('input[name="scheduled_at_display"]');
                const pubInput = document.querySelector('input[name="published_at"]');
                if (schedInput && !schedInput.value && pubInput && pubInput.value) {
                    schedInput.value = pubInput.value;
                }
            }
        }
    };

    window.handleContentVisibilityChange = function(val) {
        const visInput = document.getElementById('form-visibility-input');
        if (visInput) visInput.value = val;
        const box = document.getElementById('access-password-box') || document.getElementById('article-password-box');
        const pwInput = document.getElementById('article-access-password-input');
        if (box) {
            const isPassword = val === 'password';
            box.classList.toggle('hidden', !isPassword);
            if (isPassword && pwInput && pwInput.getAttribute('data-has-existing') !== 'true' && !pwInput.value.trim()) {
                window.regenerateAccessPassword();
            }
        }
    };

    window.extractSlugLastSegmentForTransGroup = function(rawSlug) {
        const segments = String(rawSlug || '').trim().split('/').filter(Boolean);
        const last = segments.length > 0 ? segments[segments.length - 1] : '';
        return last
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 64);
    };

    window.walnutConvertImageToWebp = function(file) {
        if (!file || !file.type || !file.type.startsWith('image/') || file.type === 'image/webp' || file.type === 'image/svg+xml' || file.type === 'image/gif') {
            return Promise.resolve(file);
        }
        if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') {
            return Promise.resolve(file);
        }
        return new Promise(function(resolve) {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = function() {
                URL.revokeObjectURL(url);
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.width;
                    canvas.height = img.height;
                    const ctx = canvas.getContext('2d');
                    if (!ctx || typeof canvas.toBlob !== 'function') return resolve(file);
                    ctx.drawImage(img, 0, 0);
                    canvas.toBlob(function(blob) {
                        if (!blob) return resolve(file);
                        const rawName = file.name || ('image-' + Date.now() + '.png');
                        const baseName = rawName.substring(0, rawName.lastIndexOf('.')) || rawName;
                        resolve(new File([blob], baseName + '.webp', { type: 'image/webp' }));
                    }, 'image/webp', 0.85);
                } catch {
                    resolve(file);
                }
            };
            img.onerror = function() {
                URL.revokeObjectURL(url);
                resolve(file);
            };
            img.src = url;
        });
    };

    window.walnutGenerateImageVariants = function(file) {
        if (!file || !file.type || !file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.type === 'image/gif') {
            return Promise.resolve({});
        }
        if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') {
            return Promise.resolve({});
        }
        return new Promise(function(resolve) {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = async function() {
                URL.revokeObjectURL(url);
                const renderWidth = function(maxW) {
                    return new Promise(function(resBlob) {
                        try {
                            if (img.width <= maxW + 40) return resBlob(null);
                            const ratio = maxW / img.width;
                            const canvas = document.createElement('canvas');
                            canvas.width = maxW;
                            canvas.height = Math.max(1, Math.round(img.height * ratio));
                            const ctx = canvas.getContext('2d');
                            if (!ctx || typeof canvas.toBlob !== 'function') return resBlob(null);
                            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                            canvas.toBlob(function(blob) {
                                if (!blob || blob.size >= file.size) return resBlob(null);
                                const rawName = file.name || 'image';
                                const base = rawName.substring(0, rawName.lastIndexOf('.')) || rawName;
                                resBlob(new File([blob], base + '__w' + maxW + '.webp', { type: 'image/webp' }));
                            }, 'image/webp', 0.82);
                        } catch {
                            resBlob(null);
                        }
                    });
                };
                const [sm, md] = await Promise.all([renderWidth(480), renderWidth(960)]);
                resolve({ sm: sm || undefined, md: md || undefined });
            };
            img.onerror = function() {
                URL.revokeObjectURL(url);
                resolve({});
            };
            img.src = url;
        });
    };
})();
