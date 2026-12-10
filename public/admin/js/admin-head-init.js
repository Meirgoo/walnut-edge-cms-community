(function() {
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
