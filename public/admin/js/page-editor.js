(function() {
    'use strict';

    const t = (k, params) => {
        if (!k) return '';
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        if (typeof fn === 'function') {
            const res = fn(k, params);
            if (res) return res;
        }
        return k;
    };

    const THEME_COMPONENTS_MAP = {};
    const THEME_TEMPLATES_MAP = {};
    let PAGE_DATASETS_DATA = { collections: [], schemas: [], externalExtensions: [], extIslandEnabled: false, slotQuotas: {} };
    let currentBlocks = [];

    const BUILTIN_COMP_GROUP_KEYS = {
        content: 'pages.comp_group_content',
        style: 'pages.comp_group_style',
        advanced: 'pages.comp_group_advanced'
    };

    function normalizeExplicitGroup(rawGroup) {
        const g = typeof rawGroup === 'string' ? rawGroup.trim() : '';
        return (g && g !== 'General') ? g : '';
    }

    function resolveCompGroupLabel(groupKey) {
        const key = String(groupKey || '').trim();
        const i18nKey = BUILTIN_COMP_GROUP_KEYS[key.toLowerCase()];
        return i18nKey ? t(i18nKey) : key;
    }

    function buildBlockTabDefinitions(schema) {
        const fields = Array.isArray(schema && schema.fields) ? schema.fields : [];
        const allowCustomJs = schema && schema.allow_custom_js === true;
        const hasExplicitGroup = fields.some(function(f) {
            return f && normalizeExplicitGroup(f.group) !== '';
        });

        if (!hasExplicitGroup && !allowCustomJs) {
            return [];
        }

        const tabs = [];
        if (!hasExplicitGroup) {
            tabs.push({ key: 'props', label: t('pages.comp_tab_props'), kind: 'fields', fields: fields });
        } else {
            const buckets = new Map();
            fields.forEach(function(f) {
                if (!f) return;
                const raw = normalizeExplicitGroup(f.group);
                const lower = raw.toLowerCase();
                const bucketKey = !raw
                    ? 'content'
                    : (BUILTIN_COMP_GROUP_KEYS[lower] ? lower : raw);
                if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
                buckets.get(bucketKey).push(f);
            });
            if (buckets.has('content')) {
                tabs.push({ key: 'content', label: resolveCompGroupLabel('content'), kind: 'fields', fields: buckets.get('content') });
            }
            buckets.forEach(function(groupFields, bucketKey) {
                if (bucketKey === 'content') return;
                tabs.push({ key: bucketKey, label: resolveCompGroupLabel(bucketKey), kind: 'fields', fields: groupFields });
            });
        }

        if (allowCustomJs) {
            tabs.push({ key: 'custom_js', label: t('pages.comp_tab_custom_js'), kind: 'custom_js' });
        }
        return tabs;
    }

    function mergeComponentFields(comp, meta) {
        const uiList = Array.isArray(comp.ui_schema) && comp.ui_schema.length > 0
            ? comp.ui_schema
            : (Array.isArray(meta.ui_schema) ? meta.ui_schema : []);

        const schemaFields = (comp.schema && Array.isArray(comp.schema.fields) && comp.schema.fields.length > 0)
            ? comp.schema.fields
            : (Array.isArray(comp.fields) && comp.fields.length > 0
                ? comp.fields
                : ((meta.schema && Array.isArray(meta.schema.fields)) ? meta.schema.fields : (Array.isArray(meta.fields) ? meta.fields : [])));

        const fallback = comp.lowlevel_fallback || meta.lowlevel_fallback || comp.default_props || meta.default_props || {};
        const map = new Map();

        schemaFields.forEach(function(sf) {
            const key = sf.key || sf.name || sf.id;
            if (!key) return;
            const type = sf.type || 'text';
            map.set(key, {
                key: key,
                label: sf.label || sf.title || sf.name || key,
                type: type,
                widget: sf.widget || (type === 'array' ? 'list' : (type === 'boolean' ? 'switch' : type)),
                default: sf.default !== undefined ? sf.default : (fallback[key] !== undefined ? fallback[key] : (type === 'array' ? [] : '')),
                placeholder: sf.placeholder || '',
                group: normalizeExplicitGroup(sf.group),
                options: Array.isArray(sf.options) ? sf.options : undefined,
                item_fields: sf.item_fields || sf.itemFields,
                item_schema: sf.item_schema || sf.items
            });
        });

        uiList.forEach(function(uf) {
            const key = uf.key || uf.name || uf.id;
            if (!key) return;
            const prev = map.get(key);
            if (prev) {
                const widget = uf.widget || prev.widget || (prev.type === 'boolean' ? 'switch' : prev.type);
                map.set(key, {
                    ...prev,
                    ...uf,
                    key: key,
                    label: uf.label || prev.label || key,
                    type: prev.type || uf.type || (widget === 'switch' ? 'boolean' : 'text'),
                    widget: widget,
                    default: uf.default !== undefined ? uf.default : prev.default,
                    placeholder: uf.placeholder || prev.placeholder || ((typeof prev.default === 'string' || typeof prev.default === 'number') ? String(prev.default) : ''),
                    group: normalizeExplicitGroup(uf.group) || prev.group || '',
                    options: Array.isArray(uf.options) && uf.options.length > 0 ? uf.options : prev.options,
                    item_fields: uf.item_fields || uf.itemFields || prev.item_fields,
                    item_schema: uf.item_schema || uf.items || prev.item_schema
                });
            } else {
                const widget = uf.widget || uf.type || 'text';
                const defVal = uf.default !== undefined ? uf.default : (fallback[key] !== undefined ? fallback[key] : (widget === 'switch' ? false : (widget === 'list' || widget === 'array' ? [] : '')));
                map.set(key, {
                    ...uf,
                    key: key,
                    label: uf.label || uf.title || key,
                    type: uf.type || (widget === 'switch' ? 'boolean' : (widget === 'list' || widget === 'array' ? 'array' : 'text')),
                    widget: widget,
                    default: defVal,
                    placeholder: uf.placeholder || ((typeof defVal === 'string' || typeof defVal === 'number') ? String(defVal) : ''),
                    group: normalizeExplicitGroup(uf.group),
                    options: Array.isArray(uf.options) ? uf.options : undefined,
                    item_fields: uf.item_fields || uf.itemFields,
                    item_schema: uf.item_schema || uf.items
                });
            }
        });

        // Infer editable fields from lowlevel_fallback when schema.fields is omitted.
        if (map.size === 0 && fallback && typeof fallback === 'object') {
            Object.keys(fallback).forEach(function(key) {
                if (key === 'items' || key.includes('_html')) return;
                const val = fallback[key];
                const valType = Array.isArray(val) ? 'array' : (typeof val === 'boolean' ? 'boolean' : (typeof val === 'number' ? 'number' : 'text'));
                map.set(key, {
                    key: key,
                    label: key.replace(/_/g, ' ').replace(/\b\w/g, function(l) { return l.toUpperCase(); }),
                    type: valType,
                    widget: valType === 'array' ? 'list' : (valType === 'boolean' ? 'switch' : (valType === 'number' ? 'number' : (String(val).length > 35 ? 'textarea' : 'text'))),
                    default: val,
                    placeholder: '',
                    group: ''
                });
            });
        }

        return Array.from(map.values()).filter(function(f) {
            const k = String(f.key || f.name || f.id || '');
            return k !== 'powered_by';
        });
    }

    function initThemeMetadata() {
        const rawComps = document.getElementById('theme-components-data')?.textContent;
        if (rawComps) {
            try {
                const list = JSON.parse(rawComps);
                if (Array.isArray(list)) {
                    list.forEach(function(comp) {
                        const meta = (typeof comp.metadata === 'string' ? JSON.parse(comp.metadata) : comp.metadata) || {};
                        const slug = comp.slug || comp.componentType || meta.slug || (comp.type !== 'component' ? comp.type : null) || (meta.type !== 'component' ? meta.type : null) || comp.id;
                        if (!slug || slug === 'component') return;

                        const title = comp.title || comp.name || meta.title || meta.name || slug;
                        const icon = comp.icon || meta.icon || 'widgets';
                        const summary = comp.summary || comp.description || meta.summary || meta.description || '';
                        const category = comp.category || meta.category || t('pages.comp_general_category');
                        const fields = mergeComponentFields(comp, meta);
                        const rawSlots = comp.slots || meta.slots || (comp.slot ? [comp.slot] : (meta.slot ? [meta.slot] : ['main']));
                        const slots = Array.isArray(rawSlots) && rawSlots.length > 0 ? rawSlots : ['main'];
                        const rawDataSlots = Array.isArray(comp.data_slots)
                            ? comp.data_slots
                            : (Array.isArray(meta.data_slots)
                                ? meta.data_slots
                                : (comp.schema && Array.isArray(comp.schema.data_slots)
                                    ? comp.schema.data_slots
                                    : (meta.schema && Array.isArray(meta.schema.data_slots) ? meta.schema.data_slots : [])));
                        const dataSlots = rawDataSlots.filter(function(ds) { return ds && typeof ds.key === 'string' && ds.key.trim(); });
                        const allowCustomJs = comp.allow_custom_js === true || meta.allow_custom_js === true;

                        const schemaObj = {
                            name: slug,
                            slug: slug,
                            title: title,
                            icon: icon,
                            summary: summary,
                            category: category,
                            allow_custom_js: allowCustomJs,
                            fields: fields,
                            slots: slots,
                            data_slots: dataSlots
                        };

                        THEME_COMPONENTS_MAP[slug] = schemaObj;
                        THEME_COMPONENTS_MAP[slug.toLowerCase()] = schemaObj;
                        if (meta.type) THEME_COMPONENTS_MAP[meta.type] = schemaObj;
                    });
                }
            } catch (e) {
                console.warn('[PageEditor] Failed to parse theme components:', e);
            }
        }

        const rawTpls = document.getElementById('theme-templates-data')?.textContent;
        if (rawTpls) {
            try {
                const tpls = JSON.parse(rawTpls);
                if (Array.isArray(tpls)) {
                    tpls.forEach(function(tpl) {
                        const id = tpl.id || tpl.slug;
                        const slug = tpl.slug || tpl.id;
                        const item = {
                            id: id,
                            slug: slug,
                            title: tpl.title || tpl.name || slug,
                            layout: tpl.layout || 'default',
                            blocks: Array.isArray(tpl.blocks) ? tpl.blocks : []
                        };
                        if (id) THEME_TEMPLATES_MAP[id] = item;
                        if (slug) THEME_TEMPLATES_MAP[slug] = item;
                    });
                }
            } catch (e) {
                console.warn('[PageEditor] Failed to parse theme templates:', e);
            }
        }

        const rawDatasets = document.getElementById('page-datasets-data')?.textContent;
        if (rawDatasets) {
            try {
                const parsed = JSON.parse(rawDatasets);
                PAGE_DATASETS_DATA = {
                    collections: Array.isArray(parsed.collections) ? parsed.collections : [],
                    schemas: Array.isArray(parsed.schemas) ? parsed.schemas : [],
                    externalExtensions: Array.isArray(parsed.externalExtensions) ? parsed.externalExtensions : [],
                    extIslandEnabled: Boolean(parsed.extIslandEnabled),
                    slotQuotas: (parsed.slotQuotas && typeof parsed.slotQuotas === 'object') ? parsed.slotQuotas : {}
                };
            } catch (e) {
                console.warn('[PageEditor] Failed to parse page datasets metadata:', e);
            }
        }
    }

    function getComponentSchema(compName) {
        if (!compName) return { name: '', slug: '', title: '', icon: 'widgets', summary: '', category: 'General', fields: [] };
        const lower = String(compName).toLowerCase();
        if (lower === '@ext:island' || lower === 'ext:island') {
            if (PAGE_DATASETS_DATA.extIslandEnabled) {
                const extList = PAGE_DATASETS_DATA.externalExtensions || [];
                const slugField = extList.length > 0
                    ? {
                        key: 'slug',
                        label: t('pages.ext_island_slug'),
                        widget: 'select',
                        type: 'select',
                        options: extList.map(function(ext) {
                            return { value: ext.slug, label: (ext.name || ext.slug) + ' (' + ext.slug + ')' };
                        }),
                        default: extList[0].slug
                    }
                    : {
                        key: 'slug',
                        label: t('pages.ext_island_slug'),
                        type: 'text',
                        placeholder: 'tag-worker',
                        default: ''
                    };
                return {
                    name: '@ext:island',
                    slug: '@ext:island',
                    title: t('pages.ext_island_title'),
                    icon: 'extension',
                    summary: t('pages.ext_island_desc'),
                    category: 'System',
                    slots: ['main', 'sidebar', 'footer', 'header', 'subnav'],
                    fields: [
                        slugField,
                        {
                            key: 'mode',
                            label: t('pages.ext_island_mode'),
                            widget: 'select',
                            type: 'select',
                            options: [
                                { value: 'html', label: 'HTML Fragment (Default)' },
                                { value: 'mount', label: 'Custom Mount (Shadow DOM / Web Component)' }
                            ],
                            default: 'html'
                        },
                        { key: 'path', label: t('pages.ext_island_path'), type: 'text', placeholder: '/widget', default: '/widget' },
                        { key: 'params', label: t('pages.ext_island_params'), type: 'text', placeholder: '{"limit":5}', default: '' }
                    ]
                };
            }
            return {
                name: compName,
                slug: compName,
                title: compName,
                icon: 'extension',
                summary: '',
                category: 'System',
                fields: []
            };
        }
        if (THEME_COMPONENTS_MAP[compName]) return THEME_COMPONENTS_MAP[compName];
        if (THEME_COMPONENTS_MAP[lower]) return THEME_COMPONENTS_MAP[lower];

        for (const k in THEME_COMPONENTS_MAP) {
            if (k.toLowerCase() === lower || k.replace(/[-_]/g, '') === lower.replace(/[-_]/g, '')) {
                return THEME_COMPONENTS_MAP[k];
            }
        }
        return {
            name: compName,
            slug: compName,
            title: compName,
            icon: 'error',
            summary: '',
            category: 'Theme',
            isMissing: true,
            fields: []
        };
    }

    function parseBlocksFromTextarea() {
        const textarea = document.getElementById('page-content-core');
        if (!textarea) return [];
        const val = (textarea.value || '').trim();
        if (!val) return [];
        try {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && Array.isArray(parsed.blocks)) return parsed.blocks;
            return [];
        } catch (e) {
            return [];
        }
    }

    function syncBlocksToTextarea() {
        const textarea = document.getElementById('page-content-core');
        if (textarea) {
            textarea.value = JSON.stringify(currentBlocks, null, 2);
        }
    }

    const DEFAULT_SLOT_QUOTAS = {
        header: 1,
        footer: 1,
        sidebar: 3,
        subnav: 2,
        main: Infinity
    };

    function getActiveTemplateObj() {
        const pageTypeInput = document.getElementById('form-page-type');
        const currentPageType = pageTypeInput ? pageTypeInput.value : 'single';
        if (currentPageType !== 'single') return null;
        const tplInput = document.getElementById('form-template-page-id');
        const tplId = tplInput ? tplInput.value : '';
        return (tplId && THEME_TEMPLATES_MAP[tplId]) ? THEME_TEMPLATES_MAP[tplId] : null;
    }

    function resolveEditorBlockSlot(block) {
        if (!block) return 'main';
        const comp = String(block.component || block.componentSlug || block.componentType || block.type || block.id || '');
        if (comp === '@slot:page_content' || comp === 'slot:page_content') return 'main';
        if (block.target_slot) return block.target_slot;
        if (block.slot) return block.slot;
        const schema = getComponentSchema(comp);
        if (schema && Array.isArray(schema.slots) && schema.slots.length > 0) {
            return schema.slots[0];
        }
        return 'main';
    }

    const getFieldsMod = () => (window.__EDGE_RUNTIME__ && window.__EDGE_RUNTIME__.pageEditorFields) || {};

    const expandedBlockIds = new Set();
    const blockActiveTabMap = new Map();

    function escapeHtmlText(str) {
        return window.escapeAdminHtml(str);
    }

    window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {};
    window.__EDGE_RUNTIME__.pageEditorHost = {
        THEME_COMPONENTS_MAP,
        DEFAULT_SLOT_QUOTAS,
        getPageDatasetsData: () => PAGE_DATASETS_DATA,
        getCurrentBlocks: () => currentBlocks,
        getActiveTemplateObj,
        resolveEditorBlockSlot,
        escapeHtmlText
    };

    function getBlockSnippet(block, schema) {
        const props = block.props || {};
        const keys = ['title', 'headline', 'brand_name', 'subtitle', 'description', 'cta_text', 'copyright'];
        for (const k of keys) {
            if (typeof props[k] === 'string' && props[k].trim()) return props[k].trim();
        }
        for (const v of Object.values(props)) {
            if (typeof v === 'string' && v.trim() && !v.startsWith('{') && !v.startsWith('[')) return v.trim();
        }
        return schema.summary || '';
    }

    window.renderVisualBlocks = function() {
        const container = document.getElementById('visual-blocks-container');
        const emptyTip = document.getElementById('visual-blocks-empty');
        if (!container) return;

        container.innerHTML = '';

        const activeTpl = getActiveTemplateObj();
        const tplBlocks = (activeTpl && Array.isArray(activeTpl.blocks)) ? activeTpl.blocks : [];

        const slotOccupancy = {};
        let tplHasMainBlocks = false;
        let tplHasPageContentSlot = false;

        tplBlocks.forEach(function(tb) {
            const cName = String(tb.component || tb.type || tb.id || '');
            if (cName === '@slot:page_content' || cName === 'slot:page_content') {
                tplHasPageContentSlot = true;
                return;
            }
            const tSlot = resolveEditorBlockSlot(tb);
            slotOccupancy[tSlot] = (slotOccupancy[tSlot] || 0) + 1;
            if (tSlot === 'main') tplHasMainBlocks = true;
        });

        if (tplBlocks.length > 0) {
            const tplBanner = document.createElement('div');
            tplBanner.className = 'p-3.5 rounded-2xl bg-[var(--admin-chrome)] border border-[var(--admin-border)] space-y-2';
            tplBanner.innerHTML = `
                <div class="flex items-center justify-between text-xs">
                    <div class="flex items-center space-x-2 font-black text-[var(--admin-text)]">
                        <span class="material-symbols-outlined text-[16px] text-[var(--admin-text-muted)]">lock</span>
                        <span>${escapeHtmlText(t('pages.inherited_from_template'))}: ${escapeHtmlText(activeTpl.title || '')} (${escapeHtmlText(t('pages.readonly_skeleton'))})</span>
                    </div>
                </div>
                <div class="flex flex-wrap gap-2 pt-1">
                    ${tplBlocks.map(function(tb) {
                        const cSlug = String(tb.component || tb.type || tb.id || '');
                        if (cSlug === '@slot:page_content' || cSlug === 'slot:page_content') {
                            return `<span class="px-2.5 py-1 rounded-lg bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] text-[11px] font-mono font-bold border border-[var(--admin-accent-border)]">${escapeHtmlText(t('pages.slot_page_content_badge'))}</span>`;
                        }
                        const tSlot = resolveEditorBlockSlot(tb);
                        const sch = getComponentSchema(cSlug);
                        return `<span class="px-2.5 py-1 rounded-lg bg-[var(--admin-surface)] text-[var(--admin-text-muted)] text-[11px] font-mono border border-[var(--admin-border)]">🔒 ${escapeHtmlText(sch.title || cSlug)} [${escapeHtmlText(tSlot)}]</span>`;
                    }).join('')}
                </div>
            `;
            container.appendChild(tplBanner);
        }

        if (!currentBlocks || currentBlocks.length === 0) {
            container.className = 'shrink-0 space-y-3';
            if (emptyTip) {
                if (tplBlocks.length === 0) emptyTip.classList.remove('hidden');
                else emptyTip.classList.add('hidden');
            }
            return;
        }

        if (emptyTip) emptyTip.classList.add('hidden');
        container.className = 'shrink-0 bg-[var(--admin-surface)] border border-[var(--admin-border)] rounded-xl divide-y divide-[var(--admin-border)] overflow-hidden';

        currentBlocks.forEach(function(block, index) {
            const compName = block.component || block.componentType || block.type || '';
            block.component = compName;
            if (!block.id) {
                block.id = 'blk_' + compName.replace(/[^a-z0-9]/gi, '_') + '_' + (index + 1);
            }

            if (compName === '@slot:page_content' || compName === 'slot:page_content') {
                const slotRow = document.createElement('div');
                slotRow.className = 'px-3.5 py-2.5 bg-[var(--admin-accent-soft)] flex items-center justify-between gap-3';
                slotRow.innerHTML = `
                    <div class="flex items-center gap-2.5 min-w-0">
                        <span class="material-symbols-outlined text-[17px] text-[var(--admin-accent-text)] shrink-0">dynamic_feed</span>
                        <div class="min-w-0">
                            <div class="text-xs font-semibold text-[var(--admin-text)] truncate">${t('pages.slot_page_content_title')}</div>
                            <div class="text-[11px] text-[var(--admin-accent-text)] truncate">${t('pages.slot_page_content_desc')}</div>
                        </div>
                    </div>
                `;
                const delSlotBtn = document.createElement('button');
                delSlotBtn.type = 'button';
                delSlotBtn.className = 'w-btn-icon !w-7 !h-7 hover:text-red-600';
                delSlotBtn.onclick = function() { window.deleteBlock(index); };
                delSlotBtn.innerHTML = '<span class="material-symbols-outlined text-[16px]">delete</span>';
                slotRow.appendChild(delSlotBtn);
                container.appendChild(slotRow);
                return;
            }

            const schema = getComponentSchema(compName);
            const allowedSlots = (Array.isArray(schema.slots) && schema.slots.length > 0) ? schema.slots : ['main'];
            if (!block.target_slot) {
                block.target_slot = block.slot || allowedSlots[0] || 'main';
            }
            const targetSlot = block.target_slot;

            // Mark blocks displaced by template slot quotas as suspended without deleting their JSON data.
            slotOccupancy[targetSlot] = (slotOccupancy[targetSlot] || 0) + 1;
            const maxForSlot = DEFAULT_SLOT_QUOTAS[targetSlot] !== undefined ? DEFAULT_SLOT_QUOTAS[targetSlot] : Infinity;
            const isMainLockedByTpl = (targetSlot === 'main' && tplBlocks.length > 0 && tplHasMainBlocks && !tplHasPageContentSlot);
            const isSuspended = (tplBlocks.length > 0) && (slotOccupancy[targetSlot] > maxForSlot || isMainLockedByTpl);

            const isExpanded = expandedBlockIds.has(block.id);
            const snippetText = getBlockSnippet(block, schema);
            const isMissingComponent = Boolean(schema.isMissing);

            const card = document.createElement('div');
            card.dataset.blockIndex = String(index);
            if (isMissingComponent) card.setAttribute('data-invalid-component', compName);
            card.className = isMissingComponent
                ? 'relative bg-red-50/40 dark:bg-red-950/20 border-l-2 border-red-400 dark:border-red-500/80 transition-colors duration-75'
                : (isSuspended
                    ? 'relative bg-[var(--admin-accent-soft)]/60 border-l-2 border-[var(--admin-accent)] opacity-80 transition-colors duration-75'
                    : 'relative bg-[var(--admin-surface)] transition-colors duration-75');

            if (isMissingComponent) {
                const missingBanner = document.createElement('div');
                missingBanner.className = 'px-3.5 py-1.5 bg-red-100/90 dark:bg-red-950/80 border-b border-red-300 dark:border-red-800 text-red-800 dark:text-red-200 text-[11px] font-medium flex items-center gap-2';
                missingBanner.textContent = t('pages.comp_invalid_hint', { component: compName });
                card.appendChild(missingBanner);
            } else if (isSuspended) {
                const warnBanner = document.createElement('div');
                warnBanner.className = 'px-3.5 py-1.5 bg-[var(--admin-accent-soft)] border-b border-[var(--admin-accent-border)] text-[var(--admin-accent-text)] text-[11px] font-medium flex items-center gap-2';
                warnBanner.textContent = t('pages.slot_quota_suspended');
                card.appendChild(warnBanner);
            }

            const header = document.createElement('div');
            header.className = 'h-11 px-3.5 flex items-center justify-between gap-2.5 cursor-pointer select-none hover:bg-[var(--admin-hover)] transition-colors duration-75' + (isExpanded ? ' border-b border-[var(--admin-border)] bg-[var(--admin-chrome)]/40' : '');

            const headerLeft = document.createElement('div');
            headerLeft.className = 'flex items-center gap-2.5 min-w-0 flex-1';
            const slotBadgeHtml = allowedSlots.length === 1
                ? `<span class="hidden sm:inline-block text-[10px] font-mono text-[var(--admin-text-muted)] bg-[var(--admin-chrome)] border border-[var(--admin-border)] px-1.5 py-0.5 rounded shrink-0">${escapeHtmlText(targetSlot)}</span>`
                : '';
            const missingPillHtml = isMissingComponent
                ? `<span class="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-700 text-[10px] font-semibold shrink-0">${escapeHtmlText(t('pages.comp_invalid_badge'))}</span>`
                : '';

            headerLeft.innerHTML = `
                <span class="material-symbols-outlined text-[16px] shrink-0 ${isMissingComponent ? 'text-red-600 dark:text-red-400' : 'text-[var(--admin-text-muted)]'}">${escapeHtmlText(schema.icon || 'widgets')}</span>
                <div class="flex items-center gap-1.5 min-w-0 flex-1">
                    <span class="font-semibold text-xs ${isMissingComponent ? 'text-red-700 dark:text-red-300' : 'text-[var(--admin-text)]'} shrink-0">${escapeHtmlText(schema.title || compName)}</span>
                    <span class="hidden md:inline text-[11px] font-mono text-[var(--admin-text-muted)] shrink-0">${escapeHtmlText(compName)}</span>
                    ${missingPillHtml}
                    ${snippetText ? `<span class="text-xs text-[var(--admin-text-muted)] opacity-80 truncate min-w-0">· ${escapeHtmlText(snippetText)}</span>` : ''}
                </div>
                ${slotBadgeHtml}
            `;
            header.appendChild(headerLeft);

            const headerRight = document.createElement('div');
            headerRight.className = 'flex items-center gap-1 shrink-0';
            headerRight.addEventListener('click', function(e) { e.stopPropagation(); });

            if (allowedSlots.length > 1) {
                const slotCapsule = document.createElement('edge-select');
                slotCapsule.className = 'edge-select-compact bg-[var(--admin-accent-soft)] border border-[var(--admin-accent-border)] rounded-full px-2 py-0.5 text-[11px] font-mono font-semibold text-[var(--admin-accent-text)] cursor-pointer';
                allowedSlots.forEach(function(sOpt) {
                    const optEl = document.createElement('option');
                    optEl.setAttribute('value', sOpt);
                    optEl.textContent = t('pages.position_prefix') + ': ' + sOpt;
                    if (sOpt === targetSlot) optEl.setAttribute('selected', 'selected');
                    slotCapsule.appendChild(optEl);
                });
                slotCapsule.addEventListener('change', function() {
                    block.target_slot = slotCapsule.value;
                    syncBlocksToTextarea();
                    window.renderVisualBlocks();
                });
                headerRight.appendChild(slotCapsule);
            }

            const rowMenu = document.createElement('walnut-row-menu');
            rowMenu.className = 'inline-flex';
            const triggerBtn = document.createElement('button');
            triggerBtn.type = 'button';
            triggerBtn.setAttribute('data-role', 'trigger');
            triggerBtn.setAttribute('aria-haspopup', 'menu');
            triggerBtn.setAttribute('aria-expanded', 'false');
            triggerBtn.className = 'w-btn-icon !w-7 !h-7';
            triggerBtn.innerHTML = '<span class="material-symbols-outlined text-[16px]">more_horiz</span>';

            const menuEl = document.createElement('div');
            menuEl.setAttribute('data-role', 'menu');
            menuEl.className = 'walnut-row-menu-popover hidden';

            const addMenuItem = function(icon, label, onClick, opts) {
                const o = opts || {};
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'walnut-row-menu-item' + (o.danger ? ' walnut-row-menu-item-danger' : '') + (o.disabled ? ' opacity-40 pointer-events-none' : '');
                if (o.disabled) btn.disabled = true;
                btn.innerHTML = '<span class="material-symbols-outlined">' + icon + '</span><span>' + escapeHtmlText(label) + '</span>';
                btn.onclick = onClick;
                menuEl.appendChild(btn);
            };

            addMenuItem('arrow_upward', t('pages.block_move_up'), function() { window.moveBlock(index, -1); }, { disabled: index === 0 });
            addMenuItem('arrow_downward', t('pages.block_move_down'), function() { window.moveBlock(index, 1); }, { disabled: index === currentBlocks.length - 1 });
            addMenuItem('content_copy', t('pages.block_duplicate'), function() { window.duplicateBlock(index); });
            const divider = document.createElement('div');
            divider.className = 'walnut-row-menu-divider';
            menuEl.appendChild(divider);
            addMenuItem('delete', t('common.delete'), function() { window.deleteBlock(index); }, { danger: true });

            rowMenu.appendChild(triggerBtn);
            rowMenu.appendChild(menuEl);
            headerRight.appendChild(rowMenu);

            const chevronIcon = document.createElement('span');
            chevronIcon.className = 'material-symbols-outlined text-[16px] text-[var(--admin-text-muted)] transition-transform duration-150 ml-0.5 ' + (isExpanded ? 'rotate-180' : '');
            chevronIcon.textContent = 'expand_more';
            headerRight.appendChild(chevronIcon);

            header.appendChild(headerRight);
            card.appendChild(header);

            const bodyWrap = document.createElement('div');
            bodyWrap.className = (isExpanded ? 'p-4' : 'hidden p-4');
            if (schema.allow_custom_js !== true) {
                if (block.custom_js !== undefined) delete block.custom_js;
                if (block.props && block.props.custom_js !== undefined) delete block.props.custom_js;
                if (block.data && block.data.custom_js !== undefined) delete block.data.custom_js;
            }
            const tabDefs = buildBlockTabDefinitions(schema);
            if (tabDefs.length > 0) {
                const storedTab = blockActiveTabMap.get(block.id);
                const initialTab = tabDefs.some(function(tb) { return tb.key === storedTab; }) ? storedTab : tabDefs[0].key;
                const tabBar = document.createElement('div');
                tabBar.className = 'flex flex-wrap items-center gap-1.5 pb-3 mb-3 border-b border-[var(--admin-border)]';

                const syncAllTabVisibility = function() {
                    tabEntries.forEach(function(entry) {
                        if (entry.pane && typeof entry.pane.__syncConditionalFields === 'function') {
                            entry.pane.__syncConditionalFields();
                        }
                    });
                };
                const tabEntries = tabDefs.map(function(tb) {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.textContent = tb.label;
                    let pane;
                    if (tb.kind === 'custom_js') {
                        pane = typeof getFieldsMod().createBlockCustomJsPane === 'function'
                            ? getFieldsMod().createBlockCustomJsPane(block, function() { syncBlocksToTextarea(); })
                            : document.createElement('div');
                    } else {
                        pane = typeof getFieldsMod().createBlockFieldsBody === 'function'
                            ? getFieldsMod().createBlockFieldsBody(block, schema, function() { syncAllTabVisibility(); syncBlocksToTextarea(); }, compName, tb.fields)
                            : document.createElement('div');
                    }
                    tabBar.appendChild(btn);
                    return { key: tb.key, btn: btn, pane: pane };
                });
                syncAllTabVisibility();

                const syncSubTabs = function(nextTab) {
                    blockActiveTabMap.set(block.id, nextTab);
                    const activeCls = 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[var(--admin-accent)] text-[var(--admin-accent-on)] shadow-xs cursor-pointer transition-colors duration-75';
                    const idleCls = 'px-2.5 py-1 rounded-lg text-[11px] font-semibold text-[var(--admin-text-muted)] bg-[var(--admin-chrome)] hover:bg-[var(--admin-surface-hover)] hover:text-[var(--admin-text)] cursor-pointer transition-colors duration-75';
                    tabEntries.forEach(function(entry) {
                        const isActive = entry.key === nextTab;
                        entry.btn.className = isActive ? activeCls : idleCls;
                        if (isActive) {
                            entry.pane.classList.remove('hidden');
                        } else {
                            entry.pane.classList.add('hidden');
                        }
                    });
                };

                tabEntries.forEach(function(entry) {
                    entry.btn.onclick = function() { syncSubTabs(entry.key); };
                });
                bodyWrap.appendChild(tabBar);
                tabEntries.forEach(function(entry) {
                    bodyWrap.appendChild(entry.pane);
                });
                syncSubTabs(initialTab);
            } else {
                const body = typeof getFieldsMod().createBlockFieldsBody === 'function'
                    ? getFieldsMod().createBlockFieldsBody(block, schema, function() { syncBlocksToTextarea(); }, compName)
                    : document.createElement('div');
                bodyWrap.appendChild(body);
            }
            card.appendChild(bodyWrap);

            header.addEventListener('click', function() {
                const nowOpen = expandedBlockIds.has(block.id);
                if (nowOpen) {
                    expandedBlockIds.delete(block.id);
                    bodyWrap.classList.add('hidden');
                    header.classList.remove('border-b', 'border-[var(--admin-border)]', 'bg-[var(--admin-chrome)]/40');
                    chevronIcon.classList.remove('rotate-180');
                } else {
                    expandedBlockIds.add(block.id);
                    bodyWrap.classList.remove('hidden');
                    header.classList.add('border-b', 'border-[var(--admin-border)]', 'bg-[var(--admin-chrome)]/40');
                    chevronIcon.classList.add('rotate-180');
                }
            });

            container.appendChild(card);
        });

        syncBlocksToTextarea();
    };

    window.addBlock = function(compSlug) {
        if (compSlug === '@slot:page_content') {
            currentBlocks.push({
                id: '@slot:page_content',
                component: '@slot:page_content',
                target_slot: 'main'
            });
            syncBlocksToTextarea();
            window.renderVisualBlocks();
            if (window.closeAddComponentGallery) window.closeAddComponentGallery();
            return;
        }

        const schema = getComponentSchema(compSlug);
        const allowedSlots = (Array.isArray(schema.slots) && schema.slots.length > 0) ? schema.slots : ['main'];
        const defaultProps = {};
        (schema.fields || []).forEach(function(f) {
            const k = f.key || f.name || f.id;
            if (k) defaultProps[k] = f.default !== undefined ? f.default : '';
        });

        const newBlock = {
            id: 'blk_' + compSlug.replace(/[^a-z0-9]/gi, '_') + '_' + Date.now().toString(36).slice(-4),
            component: compSlug,
            target_slot: allowedSlots[0] || 'main',
            props: defaultProps
        };

        currentBlocks.push(newBlock);
        expandedBlockIds.add(newBlock.id);
        syncBlocksToTextarea();
        window.renderVisualBlocks();

        if (window.closeAddComponentGallery) window.closeAddComponentGallery();
        if (window.showToast) {
            window.showToast(t('pages.comp_added_title', { name: (schema.title || compSlug) }), 'success');
        }
    };

    window.moveBlock = function(index, direction) {
        const targetIndex = index + direction;
        if (targetIndex < 0 || targetIndex >= currentBlocks.length) return;
        const temp = currentBlocks[index];
        currentBlocks[index] = currentBlocks[targetIndex];
        currentBlocks[targetIndex] = temp;
        syncBlocksToTextarea();
        window.renderVisualBlocks();
    };

    let lastDeletedBlockSnapshot = null;

    window.duplicateBlock = function(index) {
        const src = currentBlocks[index];
        if (!src) return;
        const clone = JSON.parse(JSON.stringify(src));
        const compSlug = String(clone.component || 'block').replace(/[^a-z0-9]/gi, '_');
        clone.id = 'blk_' + compSlug + '_' + Date.now().toString(36).slice(-4);
        currentBlocks.splice(index + 1, 0, clone);
        expandedBlockIds.add(clone.id);
        syncBlocksToTextarea();
        window.renderVisualBlocks();
    };

    window.undoDeleteBlock = function() {
        if (!lastDeletedBlockSnapshot) return;
        const snap = lastDeletedBlockSnapshot;
        lastDeletedBlockSnapshot = null;
        const insertAt = Math.max(0, Math.min(snap.index, currentBlocks.length));
        currentBlocks.splice(insertAt, 0, snap.block);
        if (snap.wasExpanded && snap.block && snap.block.id) {
            expandedBlockIds.add(snap.block.id);
        }
        syncBlocksToTextarea();
        window.renderVisualBlocks();
    };

    window.deleteBlock = function(index) {
        const removed = currentBlocks[index];
        if (!removed) return;
        lastDeletedBlockSnapshot = {
            index: index,
            block: JSON.parse(JSON.stringify(removed)),
            wasExpanded: Boolean(removed.id && expandedBlockIds.has(removed.id))
        };
        currentBlocks.splice(index, 1);
        syncBlocksToTextarea();
        window.renderVisualBlocks();
        if (window.showToast) {
            window.showToast(t('pages.comp_deleted_toast'), 'info', {
                actionLabel: t('pages.block_undo'),
                onAction: function() { window.undoDeleteBlock(); },
                durationMs: 5000
            });
        }
    };

    window.switchPageEditorTab = function(tabName) {
        const visualPane = document.getElementById('pane-visual-editor');
        const codePane = document.getElementById('pane-code-editor');
        const tabVisualBtn = document.getElementById('tab-btn-visual');
        const tabCodeBtn = document.getElementById('tab-btn-code');
        const activeCls = 'h-full px-2.5 rounded-md text-[13px] font-semibold transition-colors cursor-pointer bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] flex items-center space-x-1.5';
        const idleCls = 'h-full px-2.5 rounded-md text-[13px] font-semibold transition-colors cursor-pointer text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] flex items-center space-x-1.5';

        if (tabName === 'visual') {
            currentBlocks = parseBlocksFromTextarea();
            window.renderVisualBlocks();
            if (visualPane) visualPane.classList.remove('hidden');
            if (codePane) codePane.classList.add('hidden');
            if (tabVisualBtn) tabVisualBtn.className = activeCls;
            if (tabCodeBtn) tabCodeBtn.className = idleCls;
        } else {
            syncBlocksToTextarea();
            if (visualPane) visualPane.classList.add('hidden');
            if (codePane) codePane.classList.remove('hidden');
            if (tabVisualBtn) tabVisualBtn.className = idleCls;
            if (tabCodeBtn) tabCodeBtn.className = activeCls;
        }
    };

    window.togglePageEditorSidebar = function() {
        const sidebar = document.getElementById('page-inspector-sidebar');
        const icon = document.getElementById('page-sidebar-toggle-icon');
        if (!sidebar) return;

        if (window.innerWidth < 1024) {
            const willOpen = !sidebar.classList.contains('mobile-inspector-open');
            if (window.closeMobileDrawers) window.closeMobileDrawers();
            if (willOpen) {
                sidebar.classList.remove('hidden');
                sidebar.classList.add('mobile-inspector-open');
                if (typeof window.__walnutEnsureMobileDrawerBackdrop === 'function') {
                    window.__walnutEnsureMobileDrawerBackdrop(sidebar.parentElement || document.body).classList.remove('hidden');
                }
            }
            return;
        }

        const isHidden = sidebar.classList.contains('hidden');
        if (isHidden) {
            sidebar.classList.remove('hidden');
            if (icon) icon.textContent = 'dock_to_right';
            try { localStorage.setItem('walnut_page_sidebar_collapsed', 'false'); } catch(e){}
        } else {
            sidebar.classList.add('hidden');
            if (icon) icon.textContent = 'view_sidebar';
            try { localStorage.setItem('walnut_page_sidebar_collapsed', 'true'); } catch(e){}
        }
    };

    const PAGE_TAB_MAP = {
        'page-meta': 'props',
        'page-seo': 'seo',
        'page-i18n': 'i18n',
        'page-vcs': 'vcs',
        props: 'props',
        seo: 'seo',
        i18n: 'i18n',
        vcs: 'vcs'
    };
    const ALL_PAGE_TABS = ['props', 'seo', 'i18n', 'vcs'];

    window.switchPageInspectorTab = function(targetKey) {
        const tabKey = PAGE_TAB_MAP[targetKey] || 'props';
        for (let i = 0; i < ALL_PAGE_TABS.length; i++) {
            const k = ALL_PAGE_TABS[i];
            const panel = document.getElementById('page-inspector-panel-' + k);
            const btn = document.getElementById('page-inspector-tab-' + k);
            const isActive = k === tabKey;
            if (panel) panel.classList.toggle('hidden', !isActive);
            if (btn) {
                btn.classList.toggle('bg-[var(--admin-surface)]', isActive);
                btn.classList.toggle('text-[var(--admin-text)]', isActive);
                btn.classList.toggle('shadow-sm', isActive);
                btn.classList.toggle('border-[var(--admin-border)]', isActive);
                btn.classList.toggle('text-[var(--admin-text-muted)]', !isActive);
                btn.classList.toggle('border-transparent', !isActive);
            }
        }
    };

    window.copyPagePreviewUrl = function() {
        const box = document.getElementById('page-preview-url-box');
        if (!box) return;
        const text = (box.textContent || '').trim();
        if (text) window.walnutCopyText(text, t('editor.copied_url') || 'URL copied');
    };

    window.selectPageTypeOption = function(val, label) {
        const input = document.getElementById('form-page-type');
        const labelElem = document.getElementById('page-type-selected-label');
        if (input) input.value = val;

        const labelMap = {
            single: t('pages.type_single_option') || 'Single Page',
            template: t('pages.type_template_option') || 'Template Blueprint',
            redirect: t('pages.type_redirect_option') || 'Redirect Page'
        };
        const resolvedLabel = (label && label !== val) ? label : (labelMap[val] || val);
        if (labelElem) labelElem.textContent = resolvedLabel;

        const templateBox = document.getElementById('field-box-page-template');
        const slugBox = document.getElementById('field-box-page-slug');
        const localeBox = document.getElementById('dropdown-box-locale');
        const redirectBox = document.getElementById('field-box-page-redirect');
        const seoSection = document.getElementById('page-inspector-tab-seo');

        if (val === 'single') {
            templateBox?.classList.remove('hidden');
            slugBox?.classList.remove('hidden');
            localeBox?.classList.remove('hidden');
            redirectBox?.classList.add('hidden');
            seoSection?.classList.remove('hidden');
        } else if (val === 'template') {
            templateBox?.classList.add('hidden');
            slugBox?.classList.add('hidden');
            localeBox?.classList.remove('hidden');
            redirectBox?.classList.add('hidden');
            seoSection?.classList.add('hidden');
            if (!document.getElementById('page-inspector-panel-seo')?.classList.contains('hidden')) {
                window.switchPageInspectorTab('props');
            }
            const hasContentSlot = currentBlocks.some(function(b) {
                return b && (b.component === '@slot:page_content' || b.component === 'slot:page_content' || b.id === '@slot:page_content');
            });
            if (!hasContentSlot) {
                currentBlocks.push({
                    id: '@slot:page_content',
                    component: '@slot:page_content',
                    target_slot: 'main'
                });
                syncBlocksToTextarea();
                if (typeof window.renderVisualBlocks === 'function') window.renderVisualBlocks();
            }
        } else if (val === 'redirect') {
            templateBox?.classList.add('hidden');
            slugBox?.classList.remove('hidden');
            localeBox?.classList.add('hidden');
            redirectBox?.classList.remove('hidden');
            seoSection?.classList.add('hidden');
            if (!document.getElementById('page-inspector-panel-seo')?.classList.contains('hidden')) {
                window.switchPageInspectorTab('props');
            }
        }

        document.getElementById('dropdown-menu-page-type')?.classList.add('hidden');
    };

    window.selectTemplatePageOption = function(val, label) {
        const input = document.getElementById('form-template-page-id');
        const labelElem = document.getElementById('template-page-selected-label');
        if (input) input.value = val;
        if (labelElem) labelElem.textContent = label;
        document.getElementById('dropdown-menu-template-page')?.classList.add('hidden');

        // Seed starter blocks only when the admin explicitly selects a blueprint on an empty canvas.
        if ((!currentBlocks || currentBlocks.length === 0) && val) {
            const tplObj = THEME_TEMPLATES_MAP[val];
            if (tplObj && Array.isArray(tplObj.blocks) && tplObj.blocks.length > 0) {
                currentBlocks = JSON.parse(JSON.stringify(tplObj.blocks));
                syncBlocksToTextarea();
                if (window.showToast) {
                    window.showToast(t('pages.notice_template_cloned', { count: currentBlocks.length }), 'info');
                }
            }
        }
        window.renderVisualBlocks();
        if (typeof window.renderAddComponentMenu === 'function') window.renderAddComponentMenu();
    };

    window.selectPageLocaleOption = function(val, label) {
        const input = document.getElementById('form-locale-input');
        const labelElem = document.getElementById('page-locale-selected-label');
        if (input) input.value = val;
        if (labelElem) labelElem.textContent = label;
        document.getElementById('dropdown-menu-locale')?.classList.add('hidden');
    };
    window.selectLocaleOption = window.selectPageLocaleOption;

    window.selectRedirectCodeOption = function(val, label) {
        const input = document.getElementById('page-redirect-code-input');
        const labelElem = document.getElementById('redirect-code-selected-label');
        const warnBox = document.getElementById('page-redirect-301-warning');
        if (input) input.value = val;
        if (labelElem) labelElem.textContent = label;
        if (warnBox) warnBox.classList.toggle('hidden', val !== '301');
        document.getElementById('dropdown-menu-redirect-code')?.classList.add('hidden');
    };

    let userEditedPageRobots = false;
    function syncParamRobotsHint(show) {
        const hint = document.getElementById('page-robots-auto-hint');
        if (hint) hint.classList.toggle('hidden', !show);
    }

    window.selectPageRobotsOption = function(val) {
        userEditedPageRobots = true;
        const input = document.getElementById('form-robots-input');
        const labelElem = document.getElementById('page-robots-selected-label');
        if (input) input.value = val;
        if (labelElem) labelElem.textContent = val;
        syncParamRobotsHint(false);
        document.getElementById('dropdown-menu-robots')?.classList.add('hidden');
    };

    function countBlocksBindingPageParam(blocks) {
        if (!Array.isArray(blocks)) return 0;
        let count = 0;
        function hasPageBinding(val) {
            if (typeof val === 'string') {
                return val.includes('@api:') && /(?:[:?&])page=:page(?:&|$)/.test(val);
            }
            if (Array.isArray(val)) return val.some(hasPageBinding);
            if (val && typeof val === 'object') return Object.values(val).some(hasPageBinding);
            return false;
        }
        blocks.forEach(function(b) {
            if (b && hasPageBinding(b.props)) count++;
        });
        return count;
    }

    function maybeAutoDefaultParamRobots(slugVal) {
        const pageId = document.getElementById('form-page-id')?.value || '';
        const pageType = document.getElementById('form-page-type')?.value || 'single';
        if (pageType !== 'single') {
            syncParamRobotsHint(false);
            return;
        }
        const rules = window.WalnutContentRules;
        const paramRes = rules && typeof rules.validatePageSlugParams === 'function'
            ? rules.validatePageSlugParams(slugVal, 'single')
            : { ok: true, params: [] };
        const isParamSlug = Boolean(paramRes.ok && Array.isArray(paramRes.params) && paramRes.params.length > 0);
        if (!isParamSlug) {
            syncParamRobotsHint(false);
            return;
        }
        if (userEditedPageRobots) return;
        const input = document.getElementById('form-robots-input');
        const labelElem = document.getElementById('page-robots-selected-label');
        if (!pageId && input && input.value !== 'noindex, follow') {
            input.value = 'noindex, follow';
            if (labelElem) labelElem.textContent = 'noindex, follow';
        }
        syncParamRobotsHint(Boolean(input && input.value === 'noindex, follow'));
    }

    function inspectSpecialRouteSlug(rawVal, fullPath) {
        return typeof window.inspectEdgeSpecialRouteSlug === 'function'
            ? window.inspectEdgeSpecialRouteSlug(rawVal, fullPath)
            : { level: 'none', message: '' };
    }

    function renderSpecialRouteHint(hintEl, inputEl, checkResult) {
        if (typeof window.renderEdgeSpecialRouteHint === 'function') {
            window.renderEdgeSpecialRouteHint(hintEl, inputEl, checkResult);
        }
    }

    function normalizeSlugInputValue(rawVal) {
        if (window.WalnutContentRules && typeof window.WalnutContentRules.normalizeContentSlug === 'function') {
            return window.WalnutContentRules.normalizeContentSlug(rawVal, 'page');
        }
        const trimmed = (rawVal || '').trim();
        if (!trimmed) return '';
        if (trimmed === '/' || trimmed.replace(/\/+/g, '/') === '/' || trimmed.toLowerCase() === 'index') {
            return '/';
        }
        return trimmed.toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
    }

    function updatePageSlugPreview() {
        const slugInput = document.getElementById('page-slug-input');
        const previewPath = document.getElementById('page-preview-full-path');
        const hintEl = document.getElementById('page-slug-special-hint');
        if (!slugInput || !previewPath) return;

        const rawVal = slugInput.value;
        const normSlug = normalizeSlugInputValue(rawVal);
        const fullPath = (normSlug === '/' || !normSlug) ? '/' : ('/' + normSlug);
        previewPath.textContent = fullPath;

        if (!rawVal.trim()) {
            renderSpecialRouteHint(hintEl, slugInput, { level: 'none' });
        } else {
            const check = inspectSpecialRouteSlug(rawVal, fullPath);
            renderSpecialRouteHint(hintEl, slugInput, check);
            maybeAutoDefaultParamRobots(normSlug);
        }
    }

    let pageDraftMgr = null;

    window.submitPageWithStatus = async function(opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const form = document.getElementById('page-edit-form');
        if (!form) return { ok: false };

        const codePane = document.getElementById('pane-code-editor');
        if (codePane && !codePane.classList.contains('hidden')) {
            const rawText = (document.getElementById('page-content-core')?.value || '').trim();
            if (rawText) {
                try {
                    const parsed = JSON.parse(rawText);
                    if (!Array.isArray(parsed) && !(parsed && Array.isArray(parsed.blocks))) {
                        if (window.showToast) window.showToast(t('pages.save_failed'), 'error');
                        return { ok: false };
                    }
                } catch (jsonErr) {
                    if (window.showToast) window.showToast((jsonErr && jsonErr.message) || t('pages.save_failed'), 'error');
                    return { ok: false };
                }
            }
            currentBlocks = parseBlocksFromTextarea();
        } else {
            syncBlocksToTextarea();
        }

        const titleInput = document.getElementById('page-title-input');
        if (!titleInput || !titleInput.value.trim()) {
            if (window.showToast) window.showToast(t('pages.title_required_warn'), 'warning');
            titleInput?.focus();
            return { ok: false };
        }

        const pageTypeInput = document.getElementById('form-page-type');
        const currentPageType = pageTypeInput ? pageTypeInput.value : 'single';
        const slugInput = document.getElementById('page-slug-input');
        if (slugInput && currentPageType !== 'template') {
            const rawBeforeNorm = slugInput.value;
            const norm = normalizeSlugInputValue(rawBeforeNorm);
            const fullPath = (norm === '/' || !norm) ? '/' : ('/' + norm);

            const specialCheck = inspectSpecialRouteSlug(rawBeforeNorm, fullPath);
            if (specialCheck.level === 'forbidden') {
                updatePageSlugPreview();
                if (window.showToast) window.showToast(specialCheck.message, 'error');
                slugInput.focus();
                return { ok: false };
            }

            if (window.WalnutContentRules && typeof window.WalnutContentRules.validatePageSlugParams === 'function') {
                const paramValidation = window.WalnutContentRules.validatePageSlugParams(norm, currentPageType);
                if (!paramValidation.ok) {
                    const errMsg = t('pages.err_' + String(paramValidation.errorCode || 'invalid_page_param').toLowerCase())
                        || t('pages.save_failed');
                    if (window.showToast) window.showToast(errMsg, 'error');
                    slugInput.focus();
                    return { ok: false };
                }
            }

            if (norm) {
                slugInput.value = norm;
            }
            updatePageSlugPreview();
        }

        if (countBlocksBindingPageParam(currentBlocks) > 1) {
            if (window.showToast) window.showToast(t('pages.err_multiple_pagination_blocks') || t('pages.save_failed'), 'error');
            return { ok: false };
        }

        if (window.WalnutContentRules && typeof window.WalnutContentRules.inspectBlockInlineApiSyntax === 'function') {
            const schemaList = Array.from(new Set(Object.values(THEME_COMPONENTS_MAP)));
            const inlineApiCheck = window.WalnutContentRules.inspectBlockInlineApiSyntax(currentBlocks, schemaList);
            if (!inlineApiCheck.ok) {
                const errKey = 'pages.err_' + String(inlineApiCheck.errorCode || 'inline_api_pick_required').toLowerCase();
                if (window.showToast) window.showToast(t(errKey) || t('pages.save_failed'), 'error');
                return { ok: false };
            }
        }

        const saveBtn = document.getElementById('page-save-btn');
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.style.opacity = '0.7';
        }

        try {
            const formData = new FormData(form);
            const response = await fetch('/admin/pages/api/save', {
                method: 'POST',
                headers: {
                    'Accept': 'application/json'
                },
                body: formData
            });

            const rawRespText = await response.text();
            let data = null;
            try {
                data = rawRespText ? JSON.parse(rawRespText) : null;
            } catch (_) {
                data = null;
            }
            if (response.ok && data && data.success) {
                const pageIdInput = document.getElementById('form-page-id');
                const expectedVerInput = document.getElementById('form-expected-version-id');
                const isEditInput = form.querySelector('input[name="is_edit"]');
                if (data.id && pageIdInput) pageIdInput.value = data.id;
                if (data.versionId && expectedVerInput) expectedVerInput.value = data.versionId;
                if (isEditInput) isEditInput.value = 'true';

                if (slugInput && data.rawSlug !== undefined) {
                    slugInput.value = data.rawSlug === '/' ? '/' : data.rawSlug.replace(/^\/+|\/+$/g, '');
                    updatePageSlugPreview();
                } else if (slugInput) {
                    slugInput.value = normalizeSlugInputValue(slugInput.value);
                    updatePageSlugPreview();
                }
                if (pageDraftMgr) pageDraftMgr.markClean();

                if (data.unchanged) {
                    if (!options.silentUnchanged && window.showToast) window.showToast('ℹ️ ' + t('pages.no_changes_detected'), 'warning');
                } else if (data.isNew) {
                    if (options.stayInEditor && data.id) {
                        if (window.history && typeof window.history.replaceState === 'function') {
                            window.history.replaceState({}, '', '/admin/pages/edit/' + data.id);
                        }
                        if (window.showToast) window.showToast(t('pages.save_success') + (data.versionNumber ? (' (v' + data.versionNumber + ')') : ''), 'success');
                        if (window.refreshVcsPanel) window.refreshVcsPanel('/admin/pages/edit/' + data.id);
                    } else {
                        if (window.showToast) window.showToast(t('pages.create_success_redirecting'), 'success');
                        setTimeout(function() {
                            const targetUrl = data.id ? ('/admin/pages/edit/' + data.id) : (data.redirectUrl || '/admin/pages');
                            window.location.href = targetUrl;
                        }, 350);
                    }
                } else {
                    const verTip = data.versionNumber ? (' (v' + data.versionNumber + ')') : '';
                    if (window.showToast) window.showToast(t('pages.save_success') + verTip, 'success');
                    if (window.refreshVcsPanel) window.refreshVcsPanel();
                }
                if (window.walnutShowSaveNotices && Array.isArray(data.notices)) {
                    window.walnutShowSaveNotices(data.notices);
                }
                const resolvedPath = document.getElementById('page-preview-full-path')?.innerText || ('/' + (slugInput ? slugInput.value : ''));
                return { ok: true, path: resolvedPath, title: titleInput.value.trim(), isNew: !!data.isNew, id: data.id };
            } else {
                const errReason = (data && data.error) || (rawRespText && !rawRespText.trim().startsWith('<') ? rawRespText.trim() : ('HTTP ' + response.status));
                if (window.showToast) window.showToast('❌ ' + (errReason || t('pages.save_failed')), 'error');
                return { ok: false };
            }
        } catch (e) {
            if (window.showToast) window.showToast('❌ ' + t('pages.network_error'), 'error');
            return { ok: false };
        } finally {
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.style.opacity = '1';
            }
        }
    };

    window.previewPageInMemory = async function() {
        const previewBtn = document.getElementById('page-preview-top-btn');
        const form = document.getElementById('page-edit-form');
        if (!form || (previewBtn && previewBtn.disabled)) return;
        if (typeof window.syncBlocksToTextarea === 'function') {
            window.syncBlocksToTextarea();
        }
        const fd = new FormData(form);
        const contentRaw = String(fd.get('content_raw') || document.getElementById('page-content-core')?.value || '[]');
        const rawSlug = String(fd.get('slug') || document.getElementById('page-slug-input')?.value || '/').trim();
        const titleVal = String(fd.get('title') || document.getElementById('page-title-input')?.value || '').trim();
        const previewPath = document.getElementById('page-preview-full-path')?.innerText || (rawSlug === '/' ? '/' : ('/' + rawSlug.replace(/^\/+/, '')));
        const payload = window.__WALNUT_UTILS__.buildSandboxedPreviewPayload(fd, 'page', {
            titleVal: titleVal,
            rawSlug: rawSlug,
            contentRaw: contentRaw,
            metadata: {
                page_type: String(fd.get('meta_page_type') || 'single'),
                template_page_id: String(fd.get('meta_template_page_id') || '').trim(),
                og_image: String(fd.get('meta_og_image') || '').trim(),
                canonical_url: String(fd.get('meta_canonical_url') || '').trim(),
                robots: String(fd.get('meta_robots') || '').trim(),
                redirect_url: String(fd.get('meta_redirect_url') || '').trim(),
                redirect_code: String(fd.get('meta_redirect_code') || '').trim()
            }
        });
        if (previewBtn) {
            previewBtn.disabled = true;
            previewBtn.style.opacity = '0.7';
        }
        try {
            if (typeof window.renderInMemorySandboxedPreview === 'function') {
                await window.renderInMemorySandboxedPreview({
                    payload: payload,
                    title: titleVal,
                    displayPath: previewPath
                });
            }
        } finally {
            if (previewBtn) {
                previewBtn.disabled = false;
                previewBtn.style.opacity = '1';
            }
        }
    };
    window.saveAndOpenPageSandboxedPreview = window.previewPageInMemory;

    const pageTgCtrl = (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.createTransGroupController === 'function')
        ? window.__WALNUT_UTILS__.createTransGroupController({
            wrapId: 'page-tg-combobox-wrap',
            menuId: 'dropdown-menu-page-tg',
            inputId: 'form-page-trans-group-id',
            comboboxId: 'page-trans-group-combobox',
            leaveBtnId: 'btn-leave-page-trans-group',
            createRowId: 'page-tg-create-row',
            createKeyId: 'page-tg-create-key',
            invalidHintId: 'page-tg-invalid-hint',
            itemPrefix: 'page-tg-item-',
            slugInputId: 'page-slug-input',
            deleteUrl: '/admin/pages/api/translation-groups/delete/',
            outsideFlag: '__walnutPageTgOutsideBound',
            onSync: function(cleanId) {
                const addLink = document.getElementById('btn-add-page-translation');
                const pageId = document.getElementById('form-page-id')?.value || '';
                if (addLink) {
                    if (pageId) {
                        addLink.href = cleanId
                            ? ('/admin/pages/new?translation_group_id=' + encodeURIComponent(cleanId) + '&source_id=' + encodeURIComponent(pageId))
                            : ('/admin/pages/new?source_id=' + encodeURIComponent(pageId));
                    }
                    addLink.classList.toggle('hidden', !pageId);
                }
            }
        })
        : { KEY_RE: /^[a-z0-9_-]{1,64}$/, syncUi: function() {}, openMenu: function() {}, closeMenu: function() {}, onInput: function() {}, commitCombobox: function() {}, selectGroup: function() {}, deleteGroup: function() {}, leave: function() {}, fillFromSlug: function() {} };
    const syncPageTransGroupUi = pageTgCtrl.syncUi;

    window.openPageTransGroupMenu = pageTgCtrl.openMenu;
    window.closePageTransGroupMenu = pageTgCtrl.closeMenu;
    window.onPageTransGroupComboboxInput = pageTgCtrl.onInput;
    window.commitPageTransGroupCombobox = pageTgCtrl.commitCombobox;
    window.selectPageTransGroupOption = pageTgCtrl.selectGroup;
    window.unlinkPageTransGroup = pageTgCtrl.leave;
    window.fillPageTransGroupFromSlug = function() { pageTgCtrl.fillFromSlug(); };
    window.deletePageTransGroup = pageTgCtrl.deleteGroup;

    function initPageEditor() {
        const form = document.getElementById('page-edit-form');
        if (form && form.dataset && form.dataset.peBound) return;
        if (form && form.dataset) form.dataset.peBound = '1';
        initThemeMetadata();
        if (window.renderAddComponentMenu) window.renderAddComponentMenu();

        currentBlocks = parseBlocksFromTextarea();
        window.renderVisualBlocks();
        const slugInputEl = document.getElementById('page-slug-input');
        if (slugInputEl && slugInputEl.value) {
            maybeAutoDefaultParamRobots(normalizeSlugInputValue(slugInputEl.value));
        }

        const isCollapsed = localStorage.getItem('walnut_page_sidebar_collapsed') === 'true';
        const sidebar = document.getElementById('page-inspector-sidebar');
        const icon = document.getElementById('page-sidebar-toggle-icon');
        if (isCollapsed && sidebar) {
            sidebar.classList.add('hidden');
            if (icon) icon.textContent = 'view_sidebar';
        }

        const slugInput = document.getElementById('page-slug-input');
        if (slugInput) {
            slugInput.addEventListener('input', function() {
                const raw = this.value;
                if (raw.length > 1 && raw.startsWith('/')) {
                    this.value = raw.replace(/^\/+/, '');
                }
                updatePageSlugPreview();
            });
            slugInput.addEventListener('blur', function() {
                this.value = normalizeSlugInputValue(this.value);
                updatePageSlugPreview();
            });
            updatePageSlugPreview();
        }

        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.createLocalDraftManager === 'function') {
            pageDraftMgr = window.__WALNUT_UTILS__.createLocalDraftManager({
                formId: 'page-edit-form',
                getKey: function() {
                    const f = document.getElementById('page-edit-form');
                    const siteId = f?.querySelector('input[name="site_id"]')?.value || 'site_default';
                    const pageId = document.getElementById('form-page-id')?.value || 'new';
                    return 'walnut_editor_local_draft:' + siteId + ':page:' + pageId;
                },
                getNewKey: function() {
                    const f = document.getElementById('page-edit-form');
                    const siteId = f?.querySelector('input[name="site_id"]')?.value || 'site_default';
                    return 'walnut_editor_local_draft:' + siteId + ':page:new';
                },
                captureExtra: function() {
                    return { __blocks: JSON.stringify(currentBlocks || []) };
                },
                afterApply: function(fields) {
                    if (typeof fields.__blocks === 'string') {
                        try {
                            const arr = JSON.parse(fields.__blocks);
                            if (Array.isArray(arr)) currentBlocks = arr;
                        } catch {}
                    } else if (typeof fields.content_raw === 'string') {
                        currentBlocks = parseBlocksFromTextarea();
                    }
                    syncBlocksToTextarea();
                    window.renderVisualBlocks && window.renderVisualBlocks();
                    updatePageSlugPreview();
                    if (typeof fields.translation_group_id === 'string') {
                        syncPageTransGroupUi(fields.translation_group_id);
                    }
                }
            });
            pageDraftMgr.init();
        }
        if (window.__WALNUT_UTILS__ && typeof window.__WALNUT_UTILS__.bindPublishScheduleSync === 'function') {
            window.__WALNUT_UTILS__.bindPublishScheduleSync({
                formId: 'page-edit-form',
                buttonId: 'page-save-btn'
            });
        }
    }

    if (typeof window.addEventListener === 'function' && !window.__walnutPageEditorI18nBound) {
        window.__walnutPageEditorI18nBound = true;
        window.addEventListener('walnut:i18n-loaded', updatePageSlugPreview);
    }

    window.__walnutSetPageEditorBlocks = function(nextBlocks) {
        currentBlocks = Array.isArray(nextBlocks) ? nextBlocks : [];
        syncBlocksToTextarea();
        window.renderVisualBlocks && window.renderVisualBlocks();
    };

    window.inspectVersionById = function(versionId, vNum) {
        let map = {};
        try {
            const el = document.getElementById('vcs-versions-data');
            map = el ? JSON.parse(el.textContent || '{}') : {};
        } catch (e) {}
        const raw = map[versionId] || '[]';
        const textarea = document.getElementById('page-content-core');
        if (typeof window.openReadableRevisionModal === 'function') {
            const titleInput = document.getElementById('page-title-input');
            const summaryInput = document.querySelector('#page-edit-form textarea[name="summary"]');
            const slugInput = document.querySelector('#page-edit-form input[name="slug"]');
            const statusInput = document.querySelector('#page-edit-form input[name="status"]');
            const visInput = document.querySelector('#page-edit-form input[name="visibility"]');
            window.openReadableRevisionModal({
                entityType: 'page',
                versionId: versionId,
                vNum: vNum,
                snapshotRaw: raw,
                currentRaw: textarea ? textarea.value : JSON.stringify(currentBlocks || []),
                currentMeta: {
                    title: titleInput ? titleInput.value : '',
                    summary: summaryInput ? summaryInput.value : '',
                    slug: slugInput ? slugInput.value : '',
                    status: statusInput ? statusInput.value : '',
                    visibility: visInput ? visInput.value : ''
                },
                onRollback: window.rollbackToVersionById
            });
            return;
        }
        let formatted = raw;
        try { formatted = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) {}
        window.switchPageEditorTab && window.switchPageEditorTab('code');
        if (textarea) {
            window.showConfirmDialog && window.showConfirmDialog({
                title: t('editor.viewing_snapshot', { version: vNum }),
                message: formatted.slice(0, 1800) + (formatted.length > 1800 ? '\n...' : ''),
                icon: 'history',
                onConfirm: function() {}
            });
        }
    };

    window.rollbackToVersionById = function(versionId, vNum) {
        let map = {};
        try {
            const el = document.getElementById('vcs-versions-data');
            map = el ? JSON.parse(el.textContent || '{}') : {};
        } catch (e) {}
        const raw = map[versionId] || '[]';
        window.showConfirmDialog({
            title: t('editor.btn_rollback_snapshot'),
            message: t('editor.confirm_rollback', { version: vNum }),
            icon: 'history',
            onConfirm: function() {
                try {
                    const parsed = JSON.parse(raw);
                    currentBlocks = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.blocks) ? parsed.blocks : []);
                } catch (e) {
                    currentBlocks = [];
                }
                syncBlocksToTextarea();
                window.renderVisualBlocks && window.renderVisualBlocks();
                const commitInput = document.querySelector('#page-edit-form input[name="commit_message"]');
                if (commitInput) commitInput.value = t('editor.rollback_commit_prefix', { version: vNum });
                if (window.showToast) window.showToast('✔️ ' + t('editor.rollback_success', { version: vNum }), 'success');
            }
        });
    };

    window.deletePastVersion = function(vId, vNum) {
        window.showConfirmDialog({
            title: t('common.delete'),
            message: 'v' + vNum,
            icon: 'delete',
            onConfirm: async function() {
                const pageId = document.getElementById('form-page-id')?.value || '';
                const r = await window.walnutFetchJson('/admin/articles/api/version/' + encodeURIComponent(vId) + '?id=' + encodeURIComponent(pageId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    document.getElementById('version-card-' + vId)?.remove();
                    if (window.showToast) window.showToast('✔️ ' + t('common.success'), 'success');
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    window.confirmSoftDeletePage = function() {
        const title = document.getElementById('page-title-input')?.value || '';
        window.showConfirmDialog({
            title: t('common.btn_move_to_trash'),
            message: t('pages.confirm_delete', { title: title }),
            icon: 'delete',
            onConfirm: async function() {
                const pageId = document.getElementById('form-page-id')?.value || '';
                const r = await window.walnutFetchJson('/admin/pages/api/delete/' + encodeURIComponent(pageId), { method: 'DELETE' }, t('common.error'));
                if (r.ok) {
                    window.location.href = '/admin/pages';
                } else if (window.showToast) {
                    window.showToast(r.error || t('common.error'), 'error');
                }
            }
        });
    };

    window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {};
    window.__EDGE_RUNTIME__.pageEditorTabs = {
        mergeComponentFields: mergeComponentFields,
        buildBlockTabDefinitions: buildBlockTabDefinitions,
        resolveCompGroupLabel: resolveCompGroupLabel
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPageEditor);
    } else {
        initPageEditor();
    }
    if (typeof document.addEventListener === 'function') {
        document.addEventListener('htmx:afterSettle', initPageEditor);
    }
})();
