(function() {
    'use strict';

    const CHANNEL_NAME = 'walnut_admin_session';
    const STORAGE_SYNC_KEY = 'walnut_admin_session_event';
    const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const prefetchedAssets = new Set();

    const t = function(key, params) {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    function getAssetVersionsMap() {
        try {
            const raw = document.body && typeof document.body.getAttribute === 'function'
                ? document.body.getAttribute('data-asset-versions')
                : '';
            if (raw && raw.startsWith('{')) return JSON.parse(raw);
        } catch {}
        return {};
    }

    function detectAssetVersionQuery() {
        try {
            const scripts = document.querySelectorAll('script[src*="?v="]');
            for (const s of scripts) {
                const src = s.getAttribute('src') || '';
                const idx = src.indexOf('?v=');
                if (idx !== -1) return src.slice(idx);
            }
        } catch {}
        return '';
    }

    const ROUTE_ASSET_RULES = [
        {
            pattern: /^\/admin\/articles\/(new|edit)(?:\/|$)/,
            assets: ['/shared/md-core.js', '/admin/js/md-preview.js', '/admin/js/editor.js', '/admin/js/editor-media-modal.js', '/admin/js/vcs-diff.js', '/admin/js/editor-vcs-meta.js', '/admin/js/content-transfer-modal.js']
        },
        {
            pattern: /^\/admin\/micros\/(new|edit)(?:\/|$)/,
            assets: ['/shared/md-core.js', '/admin/js/md-preview.js', '/admin/js/editor.js', '/admin/js/vcs-diff.js', '/admin/js/editor-vcs-meta.js']
        },
        {
            pattern: /^\/admin\/pages\/(new|edit)(?:\/|$)/,
            assets: ['/admin/js/page-editor-fields.js', '/admin/js/page-editor-gallery.js', '/admin/js/vcs-diff.js', '/admin/js/page-editor.js', '/admin/js/content-transfer-modal.js', '/admin/js/page-contract-modal.js']
        },
        { pattern: /^\/admin\/media(?:\/|$)/, assets: ['/admin/js/media-admin.js'] },
        { pattern: /^\/admin\/graph(?:\/|$)/, assets: ['/admin/js/wiki-graph.js'] },
        { pattern: /^\/admin\/themes(?:\/|$)/, assets: ['/admin/js/themes-admin.js'] },
        { pattern: /^\/admin\/datasets(?:\/|$)/, assets: ['/admin/js/datasets-schemas.js', '/admin/js/dataset-collection-editor.js'] },
        { pattern: /^\/admin\/trash(?:\/|$)/, assets: ['/admin/js/trash-admin.js'] },
        { pattern: /^\/admin\/(articles|pages|micros|audit|tasks)\/?$/, assets: ['/admin/js/admin-tables.js'] },
        { pattern: /^\/admin\/?$/, assets: ['/shared/admin-utils.js', '/admin/js/admin.js', '/shared/quick-actions.js'] }
    ];

    function getAssetsForAdminRoute(rawHref) {
        if (!rawHref || typeof rawHref !== 'string') return [];
        let pathname = '';
        try {
            const url = new URL(rawHref, window.location.origin);
            if (url.origin !== window.location.origin) return [];
            pathname = url.pathname || '';
        } catch {
            pathname = rawHref.split('?')[0];
        }
        if (!pathname.startsWith('/admin') || pathname === '/admin/logout') return [];
        const matched = [];
        for (const rule of ROUTE_ASSET_RULES) {
            if (rule.pattern.test(pathname)) {
                for (const asset of rule.assets) {
                    if (!matched.includes(asset)) matched.push(asset);
                }
            }
        }
        return matched;
    }

    function shouldSkipPrefetch() {
        try {
            const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (!conn) return false;
            if (conn.saveData) return true;
            const eff = String(conn.effectiveType || '').toLowerCase();
            return eff === '2g' || eff === 'slow-2g';
        } catch {
            return false;
        }
    }

    function preloadAdminRoute(rawHref) {
        if (shouldSkipPrefetch() || typeof document === 'undefined' || !document.head) return [];
        const assets = getAssetsForAdminRoute(rawHref);
        if (assets.length === 0) return [];
        const verMap = getAssetVersionsMap();
        const verQuery = detectAssetVersionQuery();
        const appended = [];
        for (const basePath of assets) {
            const fileHash = verMap[basePath];
            const fullHref = fileHash ? (basePath + '?v=' + fileHash) : (basePath + verQuery);
            if (prefetchedAssets.has(fullHref)) continue;
            prefetchedAssets.add(fullHref);
            const link = document.createElement('link');
            link.rel = 'prefetch';
            link.as = 'script';
            link.href = fullHref;
            document.head.appendChild(link);
            appended.push(fullHref);
        }
        return appended;
    }

    window.preloadAdminRoute = preloadAdminRoute;

    let channel = null;
    try {
        if (typeof BroadcastChannel === 'function') {
            channel = new BroadcastChannel(CHANNEL_NAME);
        }
    } catch {}

    function broadcastSessionEvent(type, extra) {
        const msg = Object.assign({ type: type, sender: TAB_ID, ts: Date.now() }, extra || {});
        if (channel) {
            try { channel.postMessage(msg); } catch {}
        }
        try {
            localStorage.setItem(STORAGE_SYNC_KEY, JSON.stringify(msg));
        } catch {}
        return msg;
    }

    function getCurrentTabContext() {
        const path = (window.location && window.location.pathname) || '';
        const body = document.body;
        const activeSiteId = body ? (body.getAttribute('data-active-site-id') || '') : '';
        return {
            path: path,
            isLoginPage: path === '/admin/login',
            activeSiteId: activeSiteId
        };
    }

    function hasUnsavedEditorChanges() {
        return Boolean(
            document.getElementById('editor-core') ||
            document.getElementById('page-edit-form') ||
            document.getElementById('dataset-edit-form')
        );
    }

    let verifyInFlight = null;
    async function probeServerSession() {
        if (verifyInFlight) return verifyInFlight;
        verifyInFlight = (async function() {
            try {
                const res = await fetch('/admin/api/session', {
                    method: 'GET',
                    credentials: 'same-origin',
                    headers: { 'Accept': 'application/json' },
                    cache: 'no-store'
                });
                if (res.status === 401) return { authenticated: false, status: 401 };
                if (!res.ok) return { authenticated: null, status: res.status };
                const data = await res.json().catch(function() { return {}; });
                return {
                    authenticated: Boolean(data && data.authenticated),
                    userId: String(data?.userId || ''),
                    siteId: String(data?.siteId || ''),
                    status: res.status
                };
            } catch {
                return { authenticated: null, status: 0 };
            } finally {
                verifyInFlight = null;
            }
        })();
        return verifyInFlight;
    }

    let redirectScheduled = false;
    function redirectToLogin(noticeKey) {
        if (redirectScheduled) return;
        redirectScheduled = true;
        if (window.showToast && noticeKey) {
            window.showToast(t(noticeKey), 'warning');
        }
        setTimeout(function() {
            window.location.replace('/admin/login');
        }, noticeKey ? 450 : 0);
    }

    async function handleIncomingSessionEvent(msg) {
        if (!msg || typeof msg !== 'object' || msg.sender === TAB_ID) return;
        const ctx = getCurrentTabContext();

        if (msg.type === 'login' || msg.type === 'session-active') {
            if (ctx.isLoginPage) {
                const probe = await probeServerSession();
                if (probe.authenticated === true) {
                    window.location.replace('/admin');
                }
                return;
            }
            if (msg.siteId && ctx.activeSiteId && msg.siteId !== ctx.activeSiteId) {
                const probe = await probeServerSession();
                if (probe.authenticated === false) {
                    redirectToLogin('common.session_signed_out_other_tab');
                } else if (probe.authenticated === true && probe.siteId && probe.siteId !== ctx.activeSiteId) {
                    if (hasUnsavedEditorChanges()) {
                        window.showToast && window.showToast(t('common.site_context_mismatch'), 'warning');
                    } else {
                        window.location.reload();
                    }
                }
            }
            return;
        }

        if (msg.type === 'logout' || msg.type === 'unauthorized') {
            if (ctx.isLoginPage) return;
            setTimeout(async function() {
                const probe = await probeServerSession();
                if (probe.authenticated === false) {
                    redirectToLogin('common.session_signed_out_other_tab');
                }
            }, 350);
            return;
        }

        if (msg.type === 'session-updated') {
            if (ctx.isLoginPage) return;
            const probe = await probeServerSession();
            if (probe.authenticated === false) {
                redirectToLogin('common.session_signed_out_other_tab');
            } else if (msg.reason === 'password-changed' && window.showToast) {
                window.showToast(t('common.session_password_changed'), 'info');
            }
            return;
        }

        if (msg.type === 'site-switched') {
            if (ctx.isLoginPage || !msg.siteId || msg.siteId === ctx.activeSiteId) return;
            setTimeout(async function() {
                const probe = await probeServerSession();
                if (probe.authenticated === false) {
                    redirectToLogin('common.session_signed_out_other_tab');
                    return;
                }
                if (probe.authenticated === true && probe.siteId && probe.siteId !== ctx.activeSiteId) {
                    if (hasUnsavedEditorChanges()) {
                        window.showToast && window.showToast(t('common.site_context_mismatch'), 'warning');
                    } else {
                        window.location.reload();
                    }
                }
            }, 250);
        }
    }

    if (channel) {
        channel.onmessage = function(ev) {
            handleIncomingSessionEvent(ev && ev.data);
        };
    }

    window.addEventListener('storage', function(ev) {
        if (ev.key === STORAGE_SYNC_KEY && ev.newValue) {
            try {
                handleIncomingSessionEvent(JSON.parse(ev.newValue));
            } catch {}
        }
    });

    window.submitAdminSiteSwitch = function(siteId) {
        const cleanId = String(siteId || '').trim();
        const input = document.getElementById('site-switcher-input');
        const form = document.getElementById('site-switcher-form');
        if (!input || !form) return;
        input.value = cleanId;
        if (cleanId) broadcastSessionEvent('site-switched', { siteId: cleanId });
        form.submit();
    };

    function bindRoutePreloaderAndSessionHooks() {
        const ctx = getCurrentTabContext();
        if (!ctx.isLoginPage && ctx.activeSiteId) {
            broadcastSessionEvent('session-active', { siteId: ctx.activeSiteId });
        }

        if (window.__walnutSessionSyncBound) return;
        window.__walnutSessionSyncBound = true;

        let hoverTimer = null;
        document.addEventListener('pointerover', function(e) {
            const link = e.target && e.target.closest ? e.target.closest('a[href^="/admin"]') : null;
            if (!link) return;
            const href = link.getAttribute('href') || '';
            if (!href || href === '/admin/logout') return;
            clearTimeout(hoverTimer);
            hoverTimer = setTimeout(function() {
                preloadAdminRoute(href);
            }, 100);
        });
        document.addEventListener('pointerout', function(e) {
            const link = e.target && e.target.closest ? e.target.closest('a[href^="/admin"]') : null;
            if (link && hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
        });
        document.addEventListener('focusin', function(e) {
            const link = e.target && e.target.closest ? e.target.closest('a[href^="/admin"]') : null;
            if (link) {
                const href = link.getAttribute('href') || '';
                if (href && href !== '/admin/logout') preloadAdminRoute(href);
                return;
            }
            if (getCurrentTabContext().isLoginPage && e.target && e.target.closest && e.target.closest('form[hx-post="/admin/api/login"]')) {
                preloadAdminRoute('/admin');
            }
        });

        document.addEventListener('click', function(e) {
            const logoutLink = e.target && e.target.closest ? e.target.closest('a[href="/admin/logout"]') : null;
            if (logoutLink) {
                broadcastSessionEvent('logout');
            }
        });

        document.addEventListener('walnut:session-sync', function(e) {
            const detail = (e && e.detail) || {};
            broadcastSessionEvent(detail.type || 'session-updated', detail);
        });

        document.addEventListener('htmx:responseError', function(e) {
            const xhr = e && e.detail && e.detail.xhr;
            if (xhr && xhr.status === 401 && !getCurrentTabContext().isLoginPage) {
                broadcastSessionEvent('unauthorized');
                redirectToLogin('common.session_signed_out_other_tab');
            }
        });

        let lastSessionProbeAt = 0;
        document.addEventListener('visibilitychange', function() {
            if (document.visibilityState === 'visible' && !getCurrentTabContext().isLoginPage) {
                const now = Date.now();
                if (now - lastSessionProbeAt < 30_000) return;
                lastSessionProbeAt = now;
                probeServerSession().then(function(probe) {
                    if (probe.authenticated === false) {
                        redirectToLogin('common.session_signed_out_other_tab');
                    }
                });
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindRoutePreloaderAndSessionHooks);
    } else {
        bindRoutePreloaderAndSessionHooks();
    }

    window.__walnutSessionSync = {
        CHANNEL_NAME: CHANNEL_NAME,
        getAssetsForAdminRoute: getAssetsForAdminRoute,
        preloadAdminRoute: preloadAdminRoute,
        broadcastSessionEvent: broadcastSessionEvent,
        handleIncomingSessionEvent: handleIncomingSessionEvent
    };
})();
