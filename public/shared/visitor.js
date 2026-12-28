(function() {
    'use strict';

    if (!window.__edgeMount) {
        const cleanups = new WeakMap();
        const cleanTree = (el) => {
            if (!el) return;
            const s = cleanups.get(el);
            if (s) {
                s.forEach((fn) => { try { fn(); } catch {} });
                cleanups.delete(el);
            }
            if (el.querySelectorAll) {
                el.querySelectorAll('[data-block-id],[data-edge-comp]').forEach((n) => {
                    const cs = cleanups.get(n);
                    if (cs) {
                        cs.forEach((fn) => { try { fn(); } catch {} });
                        cleanups.delete(n);
                    }
                });
            }
        };
        document.addEventListener('htmx:beforeCleanupElement', (e) => cleanTree(e && e.detail ? e.detail.elt : null));
        window.__edgeMount = function(scriptEl, fn) {
            if (typeof fn !== 'function') return;
            const el = scriptEl || document.currentScript;
            const root = el && el.closest ? (el.closest('[data-block-id],[data-edge-comp]') || el.parentElement) : null;
            if (!root) return;
            const $ = (q) => root.querySelector(q);
            const $$ = (q) => Array.from(root.querySelectorAll(q));
            const onCleanup = (cb) => {
                if (typeof cb !== 'function') return;
                let s = cleanups.get(root);
                if (!s) { s = new Set(); cleanups.set(root, s); }
                s.add(cb);
            };
            try { fn(root, $, $$, onCleanup); } catch (err) { console.error('[edgeMount]', err); }
        };
    }

    function getDeclaredSchemes() {
        const raw = window.__EDGE__ && Array.isArray(window.__EDGE__.color_schemes)
            ? window.__EDGE__.color_schemes
            : null;
        return raw && raw.length > 0 ? raw : ['light', 'dark'];
    }

    window.toggleThemeMode = function() {
        const schemes = getDeclaredSchemes();
        const supportsLight = schemes.indexOf('light') !== -1;
        const supportsDark = schemes.indexOf('dark') !== -1;
        if (supportsLight && !supportsDark) {
            document.documentElement.classList.remove('dark');
            document.documentElement.setAttribute('data-theme-mode', 'light');
            dispatchVisitorEvent('edge:theme-change', { mode: 'light', resolved: 'light' });
            return;
        }
        if (supportsDark && !supportsLight) {
            document.documentElement.classList.add('dark');
            document.documentElement.setAttribute('data-theme-mode', 'dark');
            dispatchVisitorEvent('edge:theme-change', { mode: 'dark', resolved: 'dark' });
            return;
        }
        const isDark = document.documentElement.classList.toggle('dark');
        const nextMode = isDark ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme-mode', nextMode);
        try {
            localStorage.setItem('edge_theme_mode', nextMode);
        } catch(e) {}
        dispatchVisitorEvent('edge:theme-change', { mode: nextMode, resolved: nextMode });
    };

    function dispatchVisitorEvent(name, detail) {
        try {
            window.dispatchEvent(new CustomEvent(name, { detail }));
        } catch(e) {}
    }

    function syncRouteStateFromDom() {
        try {
            const el = document.getElementById('edge-route-state');
            if (!el || !el.textContent) return;
            const parsed = JSON.parse(el.textContent);
            const edge = (window.__EDGE__ = window.__EDGE__ || {});
            if (parsed && typeof parsed === 'object') {
                if (parsed.site && typeof parsed.site === 'object') {
                    edge.site = Object.assign({}, edge.site || {}, parsed.site);
                }
                if (parsed.route) {
                    edge.route = parsed.route;
                    const nextLoc = parsed.route.requested_locale || parsed.route.locale || parsed.route.resolved_locale || (parsed.entity && parsed.entity.locale);
                    if (nextLoc && document.documentElement) {
                        document.documentElement.lang = nextLoc;
                        document.documentElement.setAttribute('data-page-locale', nextLoc);
                    }
                }
                if ('entity' in parsed) edge.entity = parsed.entity || null;
                if ('theme' in parsed) edge.theme = parsed.theme || null;
                if (Array.isArray(parsed.blocks)) edge.blocks = parsed.blocks;
            }
        } catch(e) {}
    }

    let activeProgressHandler = null;

    function initReadingProgress() {
        if (activeProgressHandler) {
            window.removeEventListener('scroll', activeProgressHandler);
            window.removeEventListener('resize', activeProgressHandler);
            activeProgressHandler = null;
        }
        const progressBars = document.querySelectorAll('[data-edge-reading-progress], #edge-reading-progress');
        if (!progressBars || progressBars.length === 0) return;
        const updateProgress = function() {
            const winScroll = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
            const docHeight = Math.max(
                document.body.scrollHeight || 0,
                document.documentElement.scrollHeight || 0
            );
            const winHeight = window.innerHeight || document.documentElement.clientHeight || 0;
            const scrollable = docHeight - winHeight;
            const scrolled = scrollable > 0 ? Math.min(100, Math.max(0, (winScroll / scrollable) * 100)) : 0;
            const widthVal = (Number.isFinite(scrolled) ? scrolled : 0) + '%';
            progressBars.forEach(function(bar) {
                bar.style.width = widthVal;
            });
        };
        activeProgressHandler = updateProgress;
        window.addEventListener('scroll', activeProgressHandler, { passive: true });
        window.addEventListener('resize', activeProgressHandler, { passive: true });
        updateProgress();
    }

    function initBoostGuard() {
        document.addEventListener('click', function(e) {
            const a = e.target && e.target.closest ? e.target.closest('a') : null;
            if (a && a.getAttribute) {
                const href = a.getAttribute('href') || '';
                if (href.startsWith('/admin')) {
                    a.setAttribute('hx-boost', 'false');
                }
            }
        }, true);
    }

    function isElementVisible(el) {
        if (!el || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return false;
        if (typeof el.checkVisibility === 'function') {
            return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        }
        let curr = el;
        while (curr && curr.nodeType === 1) {
            const cs = window.getComputedStyle(curr);
            if (!cs) break;
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
            if (parseFloat(cs.opacity) <= 0) return false;
            if (curr === el && parseFloat(cs.fontSize) <= 0) return false;
            curr = curr.parentElement;
        }
        return true;
    }

    function ensurePoweredByVisible() {
        const pb = window.__EDGE__ && window.__EDGE__.powered_by;
        if (!pb || pb.enabled !== true || !pb.url || !document.body) return;

        const targetHref = String(pb.url).trim();
        const normalizeUrl = (u) => String(u || '').replace(/\/+$/, '');
        const expectedNorm = normalizeUrl(targetHref);
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const hasVisibleLink = anchors.some((a) => {
            const rawHref = a.getAttribute('href') || '';
            const matches = rawHref === targetHref || normalizeUrl(rawHref) === expectedNorm || normalizeUrl(a.href) === expectedNorm;
            return matches && isElementVisible(a);
        });

        if (!hasVisibleLink) {
            const bar = document.createElement('div');
            bar.setAttribute('data-edge-powered-by', 'fallback');
            bar.style.cssText = 'text-align:center;padding:12px 16px;font-size:12px;line-height:1.4;opacity:0.8;';
            const link = document.createElement('a');
            link.href = targetHref;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = pb.label || 'Powered by Walnut Edge CMS';
            bar.appendChild(link);
            document.body.appendChild(bar);
        }
    }

    function sanitizeExtFragment(rawHtml) {
        const tpl = document.createElement('template');
        tpl.innerHTML = String(rawHtml || '');
        tpl.content.querySelectorAll('script,iframe,object,embed,style,base,meta,form,input,button,textarea,select').forEach((n) => n.remove());
        const urlAttrs = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'poster', 'data']);
        tpl.content.querySelectorAll('*').forEach((n) => {
            for (const attr of Array.from(n.attributes)) {
                const k = attr.name.toLowerCase();
                if (k.startsWith('on') || k === 'srcdoc') {
                    n.removeAttribute(attr.name);
                    continue;
                }
                if (urlAttrs.has(k)) {
                    const cleaned = String(attr.value || '').replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
                    if (/^(?:javascript|vbscript|data):/i.test(cleaned)) {
                        n.removeAttribute(attr.name);
                    }
                }
            }
        });
        return tpl.content;
    }

    function mountExtIslands() {
        const islands = document.querySelectorAll('[data-edge-ext-src]');
        if (!islands || islands.length === 0) return;
        islands.forEach((el) => {
            // Skip HTML fetch & <template> sanitization for mount-mode containers owned by extension embed.js.
            if (el.getAttribute('data-edge-ext-mode') === 'mount') return;
            const state = el.getAttribute('data-edge-ext-mounted');
            if (state === '1' || state === 'loading') return;
            const src = (el.getAttribute('data-edge-ext-src') || '').trim();
            // Enforce strict same-origin /ext/ path on client before fetching.
            if (!src.startsWith('/ext/') || src.startsWith('//') || /[\s"'<>]/.test(src)) return;

            el.setAttribute('data-edge-ext-mounted', 'loading');
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;

            fetch(src, {
                credentials: 'same-origin',
                headers: { Accept: 'application/json, text/html;q=0.9, text/plain;q=0.8' },
                signal: ctrl ? ctrl.signal : undefined
            })
                .then(async (res) => {
                    if (res.status === 503 && res.headers.get('x-edge-degraded') === '1') {
                        el.setAttribute('data-edge-ext-mounted', 'degraded');
                        el.hidden = true;
                        dispatchVisitorEvent('edge:ext-degraded', { src });
                        return;
                    }
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    const ct = (res.headers.get('content-type') || '').toLowerCase();
                    if (ct.includes('application/json')) {
                        const raw = await res.text();
                        let data = null;
                        try {
                            data = raw ? JSON.parse(raw) : null;
                        } catch {
                            throw new Error('Invalid JSON');
                        }
                        if (data && typeof data.html === 'string') {
                            el.replaceChildren(sanitizeExtFragment(data.html));
                        } else if (data && (typeof data.text === 'string' || typeof data.message === 'string')) {
                            el.textContent = String(data.text ?? data.message);
                        }
                    } else {
                        const text = await res.text();
                        if (ct.includes('text/html') || /<[a-z][\s\S]*>/i.test(text)) {
                            el.replaceChildren(sanitizeExtFragment(text));
                        } else {
                            el.textContent = text;
                        }
                    }
                    el.setAttribute('data-edge-ext-mounted', '1');
                })
                .catch(() => {
                    el.setAttribute('data-edge-ext-mounted', 'error');
                })
                .finally(() => {
                    if (timer) clearTimeout(timer);
                });
        });
    }

    let leftCurrentRoute = false;

    function dispatchPageLeaveOnce() {
        if (leftCurrentRoute) return;
        leftCurrentRoute = true;
        const edge = window.__EDGE__ || {};
        dispatchVisitorEvent('edge:page-leave', {
            site: edge.site || null,
            route: edge.route || null,
            entity: edge.entity || null,
            theme: edge.theme || null
        });
    }

    function schedulePoweredByCheck() {
        const run = () => {
            try { ensurePoweredByVisible(); } catch {}
        };
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(run, { timeout: 1000 });
        } else if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => setTimeout(run, 0));
        } else {
            setTimeout(run, 0);
        }
    }

    function runVisitorBoot() {
        leftCurrentRoute = false;
        syncRouteStateFromDom();
        initReadingProgress();
        schedulePoweredByCheck();
        mountExtIslands();
        const edge = window.__EDGE__ || {};
        dispatchVisitorEvent('edge:page-enter', {
            site: edge.site || null,
            route: edge.route || null,
            entity: edge.entity || null,
            theme: edge.theme || null,
            themeMode: document.documentElement.getAttribute('data-theme-mode') || 'light'
        });
    }

    initBoostGuard();
    document.addEventListener('htmx:beforeSwap', dispatchPageLeaveOnce);
    document.addEventListener('htmx:beforeCleanupElement', function(e) {
        const elt = e && e.detail ? e.detail.elt : null;
        if (!elt) return;
        if (elt === document.body || (elt.querySelector && elt.querySelector('#edge-route-state'))) {
            dispatchPageLeaveOnce();
        }
    });
    document.addEventListener('htmx:afterSwap', syncRouteStateFromDom);
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', runVisitorBoot);
    } else {
        runVisitorBoot();
    }
    document.addEventListener('htmx:afterSettle', runVisitorBoot);
})();
