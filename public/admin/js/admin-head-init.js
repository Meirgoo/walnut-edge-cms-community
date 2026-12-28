(function() {
    // Lock admin color palette before first paint to prevent FOUC across palette switches.
    try {
        const rawPalette = localStorage.getItem('edge_admin_palette') || 'walnut';
        const validPalettes = ['walnut', 'monochrome', 'cosmic'];
        document.documentElement.dataset.palette = validPalettes.indexOf(rawPalette) !== -1 ? rawPalette : 'walnut';
    } catch(e){}

    const i18nStore = (window.__EDGE_I18N__ = window.__EDGE_I18N__ || {});
    i18nStore.dict = i18nStore.dict || {};
    i18nStore.adminDict = i18nStore.dict;
    document.addEventListener('htmx:load', function() {
        i18nStore.adminDict = i18nStore.dict;
    });

    if (!window.switchAdminLocale) {
        window.switchAdminLocale = async function(locale, fixedRedirect) {
            const targetRedirect = fixedRedirect || (window.location.pathname + window.location.search);
            const metaCsrf = document.querySelector('meta[name="walnut-csrf-token"]');
            const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
            if (metaCsrf && metaCsrf.content) {
                headers['X-Admin-CSRF-Token'] = metaCsrf.content;
            }
            try {
                const res = await fetch('/admin/switch-locale', {
                    method: 'POST',
                    headers: headers,
                    credentials: 'same-origin',
                    body: JSON.stringify({ locale: locale, redirect: targetRedirect })
                });
                if (res.ok) {
                    const data = await res.json().catch(function() { return null; });
                    window.location.href = (data && data.redirect) ? data.redirect : targetRedirect;
                    return;
                }
            } catch (e) {}
            window.location.href = targetRedirect;
        };
    }

    const isAuthStandalone = /^\/admin\/(login|setup)(\/|$)/.test(window.location.pathname);
    if (isAuthStandalone) return;

    // Lock sidebar collapsed state before first paint to prevent initial layout jump.
    try {
        const isEditorRoute = /^\/admin\/(articles|pages|micros?)\/(new|edit)(\/|$)/.test(window.location.pathname);
        const cachedCollapsed = localStorage.getItem('walnut_sidebar_collapsed');
        const shouldCollapse = isEditorRoute ? true : (cachedCollapsed !== null ? cachedCollapsed === 'true' : (window.innerWidth < 1280));
        if (shouldCollapse) {
            document.documentElement.classList.add('is-sidebar-collapsed');
        } else {
            document.documentElement.classList.remove('is-sidebar-collapsed');
        }
    } catch(e){}

    // Pre-inject persisted hidden table column rules before render; refreshable so toggleTableColumn stays unblocked.
    window.applyEdgeColsPreload = function() {
        try {
            let colsCss = '';
            const safeIdent = /^[a-z0-9_-]+$/i;
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith('walnut_') && k.endsWith('_cols_v2')) {
                    const tableKey = k.slice(7, -8);
                    if (!safeIdent.test(tableKey)) continue;
                    const tableId = tableKey + '-table';
                    try {
                        const pref = JSON.parse(localStorage.getItem(k));
                        if (pref && typeof pref === 'object') {
                            for (const col in pref) {
                                if (!Object.prototype.hasOwnProperty.call(pref, col) || !safeIdent.test(col)) continue;
                                if (pref[col] === false) {
                                    colsCss += '#' + tableId + ' [data-col="' + col + '"] { display: none !important; }\n';
                                }
                            }
                        }
                    } catch(e){}
                }
            }
            let styleEl = document.getElementById('edge-cols-preload');
            if (colsCss) {
                if (!styleEl) {
                    styleEl = document.createElement('style');
                    styleEl.id = 'edge-cols-preload';
                    document.head.appendChild(styleEl);
                }
                styleEl.textContent = colsCss;
            } else if (styleEl) {
                styleEl.remove();
            }
        } catch(e){}
    };
    window.applyEdgeColsPreload();
})();
