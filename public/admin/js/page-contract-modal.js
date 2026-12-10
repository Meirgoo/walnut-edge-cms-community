(function() {
    'use strict';

    const t = (key, params) => {
        const fn = window.__EDGE_I18N__ && window.__EDGE_I18N__.t;
        return typeof fn === 'function' ? fn(key, params) : key;
    };

    const walnutSafeFetchJson = async (url, options, fallbackErr) => {
        if (typeof window.walnutFetchJson === 'function') return window.walnutFetchJson(url, options, fallbackErr);
        try {
            const res = await fetch(url, options);
            const raw = await res.text();
            let data = null;
            if (raw) { try { data = JSON.parse(raw); } catch {} }
            const ok = res.ok && (!data || data.success !== false);
            return { ok, status: res.status, data: data || {}, error: (data && data.error) || (!res.ok ? res.statusText : '') || fallbackErr || '' };
        } catch (err) {
            return { ok: false, status: 0, data: {}, error: (err && err.message) || fallbackErr || 'Network error' };
        }
    };

    const DEFAULT_SLOT_QUOTAS = {
        header: 1,
        footer: 1,
        main: Infinity,
        sidebar: Infinity
    };

    function readJsonScript(id, fallback) {
        try {
            const el = document.getElementById(id);
            return el && el.textContent ? JSON.parse(el.textContent) : fallback;
        } catch {
            return fallback;
        }
    }

    function normalizeComponentContract(comp) {
        const meta = (comp && comp.metadata && typeof comp.metadata === 'object') ? comp.metadata : {};
        const propsSchema = Array.isArray(comp?.fields)
            ? comp.fields
            : (Array.isArray(meta.fields) ? meta.fields : (Array.isArray(meta.props_schema) ? meta.props_schema : []));
        const tplHtml = String(meta.template_html || meta.templateHtml || comp?.template_html || '');
        const hasArticleSlot = comp?.role === 'article_content_slot' ||
            meta.role === 'article_content_slot' ||
            /\{\{\{?\s*(?:content_html|page\.content)\s*\}?\}\}/.test(tplHtml);
        const description = String(comp?.description || meta.description || comp?.summary || meta.summary || '').trim();

        const entry = {
            slug: comp.slug,
            title: comp.title || comp.slug,
            ...(description ? { description } : {}),
            slots: Array.isArray(comp?.slots) && comp.slots.length > 0
                ? comp.slots
                : (Array.isArray(meta.slots) && meta.slots.length > 0 ? meta.slots : ['main']),
            ...(hasArticleSlot ? { role: 'article_content_slot' } : {}),
            fields: propsSchema.map(function(f) {
                const fType = f.type || f.widget || 'text';
                const fieldMeta = {
                    key: f.key || f.name || f.id,
                    label: f.label || f.key || f.name,
                    type: fType
                };
                if (f.required) fieldMeta.required = true;
                if (f.default !== undefined) fieldMeta.default = f.default;
                if (Array.isArray(f.options) && f.options.length > 0) {
                    fieldMeta.options = f.options;
                }
                const nestedSchema = f.item_schema !== undefined ? f.item_schema : f.item_fields;
                if (nestedSchema !== undefined && (!Array.isArray(nestedSchema) || nestedSchema.length > 0)) {
                    fieldMeta.item_schema = nestedSchema;
                }
                return fieldMeta;
            }).filter(function(f) { return !!f.key; }),
            data_slots: Array.isArray(comp?.data_slots)
                ? comp.data_slots
                : (Array.isArray(meta.data_slots) ? meta.data_slots : [])
        };
        return entry;
    }

    function readTemplatesList() {
        const raw = readJsonScript('theme-templates-data', []);
        return Array.isArray(raw) ? raw.map(function(tp) {
            let occupied = Array.isArray(tp.occupied_slots) ? tp.occupied_slots.slice() : null;
            if (!occupied && Array.isArray(tp.blocks)) {
                const set = new Set();
                tp.blocks.forEach(function(b) {
                    if (!b || typeof b !== 'object') return;
                    if (b.component === '@slot:page_content' || b.component === 'slot:page_content' || b.id === '@slot:page_content') return;
                    set.add(String(b.target_slot || 'main').trim() || 'main');
                });
                occupied = Array.from(set);
            }
            return {
                id: tp.id || tp.slug,
                slug: tp.slug || tp.id,
                title: tp.title || tp.name || tp.slug || tp.id,
                occupied_slots: occupied || [],
                has_page_content_slot: Boolean(
                    tp.has_page_content_slot ||
                    (Array.isArray(tp.blocks) && tp.blocks.some(function(b) { return b && b.component === '@slot:page_content'; }))
                )
            };
        }) : [];
    }

    function readCurrentBlocks() {
        const textarea = document.getElementById('page-content-core');
        if (textarea && textarea.value && textarea.value.trim()) {
            try {
                const parsed = JSON.parse(textarea.value);
                if (Array.isArray(parsed)) return parsed;
                if (parsed && Array.isArray(parsed.blocks)) return parsed.blocks;
            } catch {}
        }
        return [];
    }

    function readEditorOwnPageType() {
        const pageTypeEl = document.getElementById('form-page-type');
        if (pageTypeEl && String(pageTypeEl.value || '').trim()) {
            return String(pageTypeEl.value).trim();
        }
        if (typeof document.querySelector === 'function') {
            const fallbackEl = document.querySelector('#page-edit-form input[name="meta_page_type"]');
            if (fallbackEl && String(fallbackEl.value || '').trim()) {
                return String(fallbackEl.value).trim();
            }
        }
        const datasetsData = readJsonScript('page-datasets-data', {});
        return datasetsData && datasetsData.currentPageType ? String(datasetsData.currentPageType).trim() : '';
    }

    function detectInitialMode(templates) {
        const tplIdEl = document.getElementById('form-template-page-id');
        const ownPageType = readEditorOwnPageType();
        if (!ownPageType) return 'unspecified';
        if (ownPageType === 'template') return 'template';
        const boundTplId = tplIdEl ? (tplIdEl.value || '').trim() : '';
        if (boundTplId) {
            const match = templates.find(function(tp) { return tp.id === boundTplId || tp.slug === boundTplId; });
            return 'tpl:' + (match ? match.id : boundTplId);
        }
        return 'standalone';
    }

    function resolveTargetContext(modeOpt, templates) {
        const selectEl = document.getElementById('page-contract-target-mode');
        const isExplicitOpt = Boolean(modeOpt && typeof modeOpt === 'string');
        const selectVal = (!isExplicitOpt && selectEl && selectEl.value) ? String(selectEl.value).trim() : '';
        const ownPageType = readEditorOwnPageType();
        // Avoid stale 'unspecified' select state overriding an active Page Editor context unless explicitly requested.
        const rawMode = isExplicitOpt
            ? String(modeOpt)
            : ((selectVal && !(ownPageType && selectVal === 'unspecified')) ? selectVal : detectInitialMode(templates));

        if (rawMode.startsWith('tpl:') || templates.some(function(tp) { return tp.id === rawMode || tp.slug === rawMode; })) {
            const lookup = rawMode.startsWith('tpl:') ? rawMode.slice(4) : rawMode;
            const tpl = templates.find(function(tp) { return tp.id === lookup || tp.slug === lookup; });
            if (tpl) {
                return {
                    modeKey: 'tpl:' + tpl.id,
                    kind: 'template_bound',
                    template: tpl,
                    currentPage: {
                        mode: 'template_bound',
                        template_id: tpl.id,
                        template_slug: tpl.slug,
                        template_title: tpl.title,
                        occupied_slots: tpl.occupied_slots
                    }
                };
            }
        }
        if (rawMode === 'standalone') {
            return { modeKey: 'standalone', kind: 'standalone', template: null, currentPage: { mode: 'standalone' } };
        }
        if (rawMode === 'template') {
            return { modeKey: 'template', kind: 'template', template: null, currentPage: { mode: 'template' } };
        }
        return { modeKey: 'unspecified', kind: 'unspecified', template: null, currentPage: { mode: 'unspecified' } };
    }

    window.filterConflictingChromeBlocks = function(blocks, occupiedSlots) {
        if (!Array.isArray(blocks)) return { blocks: [], removedCount: 0 };
        const conflictSet = new Set(
            (Array.isArray(occupiedSlots) && occupiedSlots.length > 0 ? occupiedSlots : ['header', 'footer'])
                .filter(function(s) { return s === 'header' || s === 'footer'; })
        );
        if (conflictSet.size === 0) return { blocks: blocks.slice(), removedCount: 0 };
        let removedCount = 0;
        const filtered = blocks.filter(function(blk) {
            if (!blk || typeof blk !== 'object') return true;
            const slot = String(blk.target_slot || '').trim();
            if (conflictSet.has(slot)) {
                removedCount++;
                return false;
            }
            return true;
        });
        return { blocks: filtered, removedCount };
    };

    const GRANT_DOMAIN_KEYS = ['meta', 'seo', 'blocks', 'datasets'];
    const FORBIDDEN_AI_KEYS = new Set(['status', 'access_permission', 'access_password', 'visibility', 'site_id', 'siteId', 'robots', 'id', 'author_id']);

    function readGrantDomains(ctxModeOverride, overrideObj) {
        if (overrideObj && typeof overrideObj === 'object') {
            return {
                meta: Boolean(overrideObj.meta),
                seo: Boolean(overrideObj.seo),
                blocks: Boolean(overrideObj.blocks),
                datasets: Boolean(overrideObj.datasets)
            };
        }
        const metaEl = document.getElementById('page-contract-grant-meta');
        const seoEl = document.getElementById('page-contract-grant-seo');
        const blocksEl = document.getElementById('page-contract-grant-blocks');
        const datasetsEl = document.getElementById('page-contract-grant-datasets');
        if (metaEl || seoEl || blocksEl || datasetsEl) {
            return {
                meta: Boolean(metaEl && metaEl.checked),
                seo: Boolean(seoEl && seoEl.checked),
                blocks: Boolean(blocksEl && blocksEl.checked),
                datasets: Boolean(datasetsEl && datasetsEl.checked)
            };
        }
        const isList = ctxModeOverride === 'list';
        return { meta: isList, seo: isList, blocks: true, datasets: true };
    }

    function getActivePageModalEl() {
        return document.getElementById('content-transfer-modal') || document.getElementById('page-contract-modal');
    }

    function getTransferEl(unifiedId, legacyId) {
        return document.getElementById(unifiedId) || document.getElementById(legacyId);
    }

    function applyGrantDomainDefaults(ctxMode) {
        const isList = ctxMode === 'list';
        const defaults = { meta: isList, seo: isList, blocks: true, datasets: true };
        GRANT_DOMAIN_KEYS.forEach(function(key) {
            const el = document.getElementById('page-contract-grant-' + key);
            if (!el) return;
            el.checked = defaults[key];
            if (!el._contractBound) {
                el._contractBound = true;
                el.addEventListener('change', function() {
                    syncExportPreview();
                    refreshDatasetsPreview();
                    if (typeof window.syncContentTransferPreviews === 'function') window.syncContentTransferPreviews();
                });
            }
        });
    }

    function buildOutputSchemaSpec(grants) {
        const schema = {};
        if (grants.meta) {
            schema.meta = {
                title: 'Page Title',
                slug: 'page-slug-or-docs/install',
                page_type: 'single|template|redirect',
                locale: 'zh-CN',
                template_slug: '<slug from available_templates>',
                translation_group: '<optional key e.g. "home" or from existing_routes[].translation_group>'
            };
        }
        if (grants.seo) {
            schema.seo = {
                description: 'SEO meta description',
                og_image: '<verified media url>',
                canonical_url: '<optional canonical url>',
                aliases: ['/optional-old-slug']
            };
        }
        if (grants.datasets) {
            schema.datasets = [{
                schema: { slug: 'example-slug', name: 'Collection Name', fields: [{ key: 'k', label: 'Label', type: 'text' }] },
                items: [{ title: 'Item Title', k: 'Field value' }]
            }];
        }
        if (grants.blocks) {
            schema.blocks = ['...'];
        }
        return JSON.stringify(schema).replace('"datasets":', '"datasets"?:');
    }

    window.buildPageAiContextPayload = function(options) {
        const opts = options && typeof options === 'object' ? options : {};
        const rawComponents = readJsonScript('theme-components-data', []);
        const templates = readTemplatesList();
        const datasetsData = readJsonScript('page-datasets-data', {});

        const seen = new Set();
        const components = [];
        (Array.isArray(rawComponents) ? rawComponents : []).forEach(function(comp) {
            if (!comp || !comp.slug || seen.has(comp.slug)) return;
            seen.add(comp.slug);
            components.push(normalizeComponentContract(comp));
        });

        const quotas = {};
        Object.keys(DEFAULT_SLOT_QUOTAS).forEach(function(k) {
            quotas[k] = Number.isFinite(DEFAULT_SLOT_QUOTAS[k]) ? DEFAULT_SLOT_QUOTAS[k] : 'unlimited';
        });
        if (datasetsData.slotQuotas && typeof datasetsData.slotQuotas === 'object') {
            Object.keys(datasetsData.slotQuotas).forEach(function(k) {
                const v = datasetsData.slotQuotas[k];
                quotas[k] = (typeof v === 'number' && Number.isFinite(v)) ? v : 'unlimited';
            });
        }

        const modalCtxAttr = getActivePageModalEl()?.getAttribute('data-context');
        const isListModal = opts.context ? opts.context === 'list' : modalCtxAttr === 'list';
        const grants = readGrantDomains(isListModal ? 'list' : 'editor', opts.grantDomains);

        const targetCtx = resolveTargetContext(opts.mode, templates);
        const editorOwnPageType = readEditorOwnPageType();
        const resolvedCurrentPageType = editorOwnPageType || (
            targetCtx.kind === 'template'
                ? 'template'
                : ((targetCtx.kind === 'template_bound' || targetCtx.kind === 'standalone') ? 'single' : '')
        );
        const currentPage = Object.assign({}, targetCtx.currentPage, {
            ...(resolvedCurrentPageType ? { page_type: resolvedCurrentPageType } : {}),
            import_mode: isListModal ? 'create_only' : 'edit_existing',
            write_policy: isListModal ? 'no_overwrite' : 'replace_blocks_merge_fields'
        });
        const titleInput = document.getElementById('page-title-input');
        const slugInput = document.getElementById('page-slug-input');
        if (titleInput && titleInput.value.trim()) currentPage.title = titleInput.value.trim();
        if (slugInput && slugInput.value.trim()) currentPage.slug = slugInput.value.trim();

        const includeCheckbox = getTransferEl('transfer-ai-include-payload', 'page-contract-include-payload');
        const includePayload = typeof opts.includePagePayload === 'boolean'
            ? opts.includePagePayload
            : (includeCheckbox ? includeCheckbox.checked : !isListModal);

        const hasExtIsland = Boolean(
            datasetsData.extIslandEnabled &&
            Array.isArray(datasetsData.externalExtensions) &&
            datasetsData.externalExtensions.length > 0
        );
        const virtualBlocks = {
            page_content_slot: { id: '@slot:page_content', component: '@slot:page_content', target_slot: 'main' }
        };
        if (hasExtIsland) {
            virtualBlocks.ext_island = { component: '@ext:island', target_slot: 'main|sidebar|footer', props: { slug: '<ext_slug>', path: '/widget', params: '' } };
        }

        const rawTax = datasetsData.siteTaxonomy || {};
        const siteTaxonomy = {
            articles: {
                total: Number(rawTax.articles?.total || 0),
                folders: Array.isArray(rawTax.articles?.folders) ? rawTax.articles.folders.slice(0, 30) : [],
                tags: Array.isArray(rawTax.articles?.tags) ? rawTax.articles.tags.slice(0, 30) : []
            },
            micros: {
                total: Number(rawTax.micros?.total || 0),
                folders: Array.isArray(rawTax.micros?.folders) ? rawTax.micros.folders.slice(0, 30) : [],
                tags: Array.isArray(rawTax.micros?.tags) ? rawTax.micros.tags.slice(0, 30) : [],
                progress: Array.isArray(rawTax.micros?.progress) ? rawTax.micros.progress.slice(0, 30) : []
            }
        };

        const availableTemplates = templates.map(function(tp) {
            return {
                slug: tp.slug,
                title: tp.title,
                has_page_content_slot: Boolean(tp.has_page_content_slot),
                occupied_slots: Array.isArray(tp.occupied_slots) ? tp.occupied_slots : []
            };
        });
        const existingRoutes = Array.isArray(datasetsData.existingRoutes) ? datasetsData.existingRoutes.slice(0, 60) : [];
        const supportedLocales = Array.isArray(datasetsData.supportedLocales) && datasetsData.supportedLocales.length > 0
            ? datasetsData.supportedLocales
            : ['zh-CN', 'en-US'];

        const aiContext = {
            grant_domains: grants,
            hard_locked_fields: Array.from(FORBIDDEN_AI_KEYS),
            supported_locales: supportedLocales,
            current_page: currentPage,
            available_templates: availableTemplates,
            existing_routes: existingRoutes,
            site_taxonomy: siteTaxonomy,
            protocol: {
                api_sources: [
                    '@api:dataset:collection=<slug>&sort=order&limit=6',
                    '@api:dataset:collection=<slug>&<field>=<val>&sort=latest&pick=<field>',
                    '@api:feed:types=article,micro&locale=auto&limit=10',
                    '@api:articles:limit=6&tag=<tag>&folder=<folder>&maturity=<maturity>',
                    '@api:micro:limit=10&progress=<progress>&folder=<folder>&tag=<tag>',
                    '@api:media:limit=6&mime=image/&folder=<folder>',
                    '@api:backlinks',
                    '@api:prev',
                    '@api:next',
                    '@api:prev_next',
                    '@api:related'
                ],
                api_protocol_spec: {
                    pagination: 'limit=1..100 (default 20), page, offset as build-time config; declarative routes /{base}/page/:n, /tags/:tag(/page/:n), and /category/:cat(/page/:n) also feed archiveContext automatically into @api:articles / @api:feed.',
                    scalar_pick: 'Append pick=<field> to project one scalar string (row[pick] ?? row.fields?.[pick] ?? row.metadata?.[pick]) onto ANY prop including nested objects/arrays and title/subtitle; clamps limit=1 and returns "" if missing. Multiple picks on the same base query share one D1 query.',
                    query_fields: {
                        dataset: ['collection|schema', 'id', 'slug', 'sort (order|latest|created)', 'any custom field_key (JSON1 exact match incl. true/false/number)'],
                        articles: ['id', 'slug', 'folder', 'tag', 'maturity|progress', 'locale (auto|all|<code>)'],
                        micro: ['id', 'slug', 'progress|maturity', 'folder', 'tag', 'locale (auto|all|<code>)'],
                        media: ['id', 'mime|type (prefix e.g. image/)', 'folder'],
                        feed: ['types (article,micro,dataset:<schema>)', 'dataset', 'folder', 'tag', 'locale (auto|all|<code>)'],
                        backlinks: ['id', 'slug', 'locale (auto|all|<code>)', 'limit', 'page', 'offset', 'pick'],
                        prev_next_related: ['id', 'slug', 'locale (auto|all|<code>)', 'limit (related)', 'page', 'offset', 'pick']
                    },
                    returned_fields: {
                        articles: 'id, slug, title, summary, cover_image_url, thumbnail_url, folder, maturity, tags, url, content_raw (list queries do NOT pre-render content_html)',
                        micro: 'id, slug, title, content_raw, content_html, progress, folder, tags (no standalone url)',
                        dataset: 'id, slug, title, summary, sort_order + metadata & custom fields auto-flattened to top level',
                        media: 'id, file_name, title, summary, mime_type, public_url, url, image_url, thumbnail_url, variants ({ sm, md }), folder',
                        feed: 'kind, type_label, date, title, summary, content_raw, content_html (micro only), url, badge, folder, progress, tags, cover_image_url, thumbnail_url',
                        backlinks: 'id, title, slug, url, type (article), maturity, locale (published public articles only; [] on non-article pages without id/slug)',
                        prev_next_related: 'id, title, slug, url, summary, cover_image, folder, tags, published_at, locale (prev_next adds direction: prev|next)'
                    }
                },
                public_endpoints: {
                    search: '/search-index.json (static public index) and GET /api/search?q=&type=all|article|page&locale=&page=&limit=',
                    archives: '/{base}/page/:n, /tags/:tag(/page/:n), /category/:cat(/page/:n)',
                    media_variants: '/content/*?w=480|960 or ?size=sm|md (WebP thumbnail with original fallback)',
                    forms: 'POST /api/forms/submit (form_id, optional _honeypot, 20/min IP burst cap, Form Inbox fallback)'
                },
                virtual_blocks: virtualBlocks,
                field_map_format: { '<data_slot_key>': '<schema_field_key>' },
                data_slots_note: 'For components declaring non-empty `data_slots`, array props (e.g. `items`) support BOTH static item arrays matching `item_schema`/`data_slots` keys verbatim AND `@api:dataset:collection=<slug>&limit=6` binding strings.'
            },
            slot_quotas: quotas,
            components: components,
            dataset_schema_spec: {
                builtin_item_fields: ['title', 'slug', 'summary'],
                note: '`title` (required) plus optional `slug` and `summary` are built-in top-level fields placed directly on each `items[]` entry; only declare extra custom fields in `schema.fields` and never duplicate `title` there.',
                allowed_field_types: ['text', 'textarea', 'url', 'number', 'boolean', 'select', 'image'],
                minimal_example: {
                    schema: {
                        slug: 'example-slug',
                        name: 'Collection Name',
                        fields: [
                            { key: 'k', label: 'Field Label', type: 'text' }
                        ]
                    },
                    items: [
                        { title: 'Item Title', slug: 'item-slug', summary: 'Optional summary', k: 'Field value' }
                    ]
                }
            },
            dataset_collections: (datasetsData.collections || []).map(function(c) {
                return {
                    slug: c.slug,
                    name: c.name,
                    schema_key: c.schema_key,
                    item_count: Number(c.item_count || 0),
                    ...(c.sample_item ? { sample_item: c.sample_item } : {})
                };
            }),
            schemas: (datasetsData.schemas || []).map(function(s) {
                return {
                    slug: s.slug,
                    title: s.title || s.slug,
                    source: s.is_custom ? 'site' : 'theme',
                    item_count: Number(s.item_count || 0),
                    ...(s.api_only ? { api_only: true } : {}),
                    fields: Array.isArray(s.fields) ? s.fields : [],
                    ...(s.sample_item ? { sample_item: s.sample_item } : {})
                };
            }),
            recent_media: Array.isArray(datasetsData.recentMedia) ? datasetsData.recentMedia.slice(0, 8) : []
        };
        if (includePayload) {
            aiContext.page_payload = readCurrentBlocks();
        }
        if (hasExtIsland) {
            aiContext.external_extensions = datasetsData.externalExtensions;
        }
        return aiContext;
    };

    window.buildPageAiContextMarkdown = function(options) {
        const ctxPayload = window.buildPageAiContextPayload(options);
        const cp = ctxPayload.current_page || { mode: 'unspecified' };
        const grants = ctxPayload.grant_domains || { meta: false, seo: false, blocks: true, datasets: true };
        const enabledDomains = GRANT_DOMAIN_KEYS.filter(function(k) { return grants[k]; });
        const outputSchema = buildOutputSchemaSpec(grants);
        const rules = [
            'Output a single valid JSON object permitting grant_domains [' + (enabledDomains.join(', ') || 'none') + ']: `' + outputSchema + '` (omit ungranted domains; any ungranted key is stripped automatically on import).',
            'Hard-locked forbidden fields: NEVER emit `status` (newly created pages are always forced to `draft`), `access_permission`, `access_password`, `visibility`, `site_id`, or `robots`.',
            'Entry write semantics (`current_page.import_mode` = `' + (cp.import_mode || 'edit_existing') + '`, `write_policy` = `' + (cp.write_policy || 'replace_blocks_merge_fields') + '`): ' +
                (cp.import_mode === 'create_only'
                    ? 'Pages List `Create Page from JSON` (`PAGE_CREATE_FROM_JSON`) is STRICTLY `create_only` / `no_overwrite`: it ALWAYS creates a brand-new `draft` page and rejects same-locale `meta.slug` collisions against `existing_routes` with HTTP 409 (never overwrites existing pages). (By contrast, Page Editor import uses `edit_existing` / `replace_blocks_merge_fields`.)'
                    : 'Page Editor import is `edit_existing` / `replace_blocks_merge_fields`: when `blocks` is granted, imported `blocks[]` COMPLETELY REPLACES all normal editor canvas blocks (not additive append; only an omitted `@slot:page_content` is automatically preserved/appended when editing a `page_type === "template"` page); when `meta`/`seo` are granted, only explicitly present non-forbidden keys merge onto editor form inputs and changes stay unsaved until you click Save. (Note: Pages List `Create Page from JSON` is strictly `create_only` / `no_overwrite` and rejects `existing_routes` collisions with 409.)'),
            '`@slot:page_content` validity precondition: `@slot:page_content` is ONLY valid when `meta.page_type === "template"`. Whenever you output a reusable master template shell containing `@slot:page_content`, you MUST explicitly include `"meta": { "page_type": "template", ... }` alongside `blocks`; otherwise the importer treats omitted/default payloads as `single` pages and automatically strips `@slot:page_content`.',
            'Datasets conflict policy (`datasets[]`): Existing `schema.slug` definitions are reused with non-destructive field appends only; existing `collection_slug` collections are reused without clearing metadata or rows; item rows import with `on_conflict: "skip"` (up to 15/batch), skipping conflicting item slugs instead of overwriting or failing.',
            'Templates & internal links: Pick `meta.template_slug` ONLY from `available_templates[].slug` (prefer `has_page_content_slot: true`), choose a new `meta.slug` not colliding with `existing_routes`, and point internal links strictly to verified paths in `existing_routes[].path`.',
            'Translations: To associate multi-locale versions, set the same flat lowercase `[a-z0-9_-]` key (max 64 chars) on `meta.translation_group` across siblings (e.g. `"home"`, `"about"`, `"layout-site"`, or reuse `existing_routes[].translation_group` / `available_templates[].translation_group`) with no import order requirement; omit `meta.translation_group` for standalone pages. Same-site `(translation_group, locale)` must be unique (HTTP 409) and all pages in one group must share the same `page_type`.',
            'Root homepage slug convention: Always use `"slug": "/"` for a site\'s root homepage (avoid placeholder slugs like `"home"` or `"index"`).',
            'Block shape: `{ "id": "<id>", "component": "<slug>", "target_slot": "<slot>", "props": {...}, "field_map"?: {...} }` (`field_map` is top-level on the block, never inside `props`).',
            'Dynamic vs. Static boundary: Use static `items` arrays in `props` for 3-4 one-off showcase items (e.g. highlights, FAQs). For reusable structured data (reading lists, projects, gear, builds), reuse existing `dataset_collections`/`schemas` first; if none fit and `datasets` grant is enabled, emit `datasets[]` alongside `blocks` and bind `"items": "@api:dataset:collection=<slug>&limit=6"` with `field_map`.',
            'Taxonomy filter redline: When passing `folder=`, `tag=`, or `progress=` to `@api:article:`, `@api:micro:`, or `@api:feed:`, you MUST ONLY pick values present in `site_taxonomy`. If no matching value exists, omit the filter parameter to fetch all items—NEVER fabricate non-existent filter values.',
            'No ghost dataset references: Every `<slug>` referenced via `@api:dataset:collection=<slug>` MUST already exist in `dataset_collections`/`schemas` OR be defined inside `datasets[]` of the same JSON payload.',
            'No `api_only` dataset references: Schemas/collections marked `api_only: true` are excluded from public `@api:dataset:` and `@api:feed:` SSR queries and silently return `[]`—never bind them onto public pages.',
            'Locale & feed scope redline: `@api:article:`, `@api:micro:`, and `@api:feed:` default `locale` to `auto` (current page locale only)—pass `locale=all` explicitly when cross-locale aggregation is intended; inside `@api:feed:`, mixed `dataset:<schema>` sources only honor `folder=` (not `tag=` or `locale=`).',
            'Static pagination & archive routing: `@api:*` supports `limit` (`1..100`, default `20`), `page`, and `offset` as build-time config (arbitrary `?page=`/`?tag=` queries are never forwarded); use declarative static archive routes (`/{base}/page/:n`, `/tags/:tag`, `/category/:cat`) or `/search-index.json` / `GET /api/search` for discovery.',
            'Dataset filter, sort & scalar pick: `@api:dataset:` supports `sort=order|latest|created`, `id`/`slug`, and exact JSON1 field filters (incl. `true`/`false` and numbers). Any `@api:<kind>:` string may pass `pick=<field>` (e.g. `@api:media:folder=hero&pick=url`) on ANY prop (including nested objects/arrays and title/subtitle) to extract one scalar string with `""` fallback.',
            '`field_map` ONLY applies to dynamic datasets (`@api:dataset:collection=<slug>&limit=6`); STRICTLY FORBIDDEN when `items` is a static array (static item keys MUST strictly align with component `item_schema` / `data_slots` keys verbatim or render blank).',
            'In `dataset_schema_spec`, `title` (plus optional `slug`/`summary`) is a built-in top-level column on each `items[]` row—only declare extra custom fields in `schema.fields` and never duplicate `title`.',
            'Do NOT pick image-dependent split/gallery blocks with empty `image_url` unless real image URLs are provided; prefer `univers-text-block` for lightweight in-page text, prose, or narrative sections.',
            'Content modeling guidance (Articles vs. Pages): Organize deep, long-form editorial writing, tutorials, or documentation articles using the `article` type (which provides Markdown compilation, versioning, RSS feeds, and taxonomy) rather than building long-form articles as `single` pages.',
            'Media selection redline: `recent_media` provides up to 8 recent site library images (`{ url, filename, alt }`). Only reuse a `url` when `filename`/`alt` genuinely matches the block topic; otherwise omit it or use `@api:media:limit=6&folder=<folder>`—never guess URLs or reuse mismatched images.',
            '`block.id` renders as `data-block-id` rather than native HTML `id`; NEVER generate `#<block-id>` anchor jump links.',
            'Keep `main` concise at 3-6 core blocks (hero intro -> core content/data -> closing section); never pad pages with unused components or place wide banner blocks into narrow `sidebar`.',
            'Strictly honor `slot_quotas`, `slots`, `options`, `data_slots`, and `dataset_schema_spec`; never invent unknown components or unsupported field types.'
        ];

        if (cp.mode === 'template_bound') {
            const occupiedStr = (cp.occupied_slots && cp.occupied_slots.length > 0) ? cp.occupied_slots.join(', ') : 'header, footer';
            rules.unshift(
                `CRITICAL (Template-Bound Page): Inherits template "${cp.template_title || cp.template_id}" (\`/${cp.template_slug || ''}\`), which ALREADY occupies slots [${occupiedStr}]. STRICTLY FORBIDDEN to emit blocks for already-occupied slots (e.g. header/footer) or \`@slot:page_content\`. Output content-area blocks only.`
            );
        } else if (cp.mode === 'standalone') {
            rules.unshift(
                'CRITICAL (Standalone Complete Page): No parent template is bound. Emit complete page layout slots (including `header`, `main`, `footer` as needed) and DO NOT emit `@slot:page_content`.'
            );
        } else if (cp.mode === 'template') {
            rules.unshift(
                'CRITICAL (Template Page Itself): Output a reusable master template shell (including chrome slots such as `header`/`footer`), MUST explicitly set `"meta": { "page_type": "template", ... }` whenever `meta` is emitted (without it `@slot:page_content` gets stripped as `single`), and `main` MUST include `{ "id": "@slot:page_content", "component": "@slot:page_content", "target_slot": "main", "props": {} }`.'
            );
        } else {
            rules.unshift(
                'CRITICAL (Unspecified Target): Default to `main` (and optional `sidebar`) content-area blocks ONLY. DO NOT output `header`/`footer` chrome blocks or `@slot:page_content` unless the user prompt explicitly requests them.'
            );
        }

        return '# Walnut Page Assembly Context\n\n## Architecture & Output Rules\n' +
            rules.map(function(r) { return '- ' + r; }).join('\n') +
            '\n\n```json\n' + JSON.stringify(ctxPayload, null, 2) + '\n```\n';
    };

    function syncExportPreview() {
        const previewEl = getTransferEl('transfer-ai-preview', 'page-contract-export-preview');
        const hintEl = getTransferEl('transfer-ai-mode-hint', 'page-contract-mode-hint');
        const modeSelect = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
        if (!previewEl) return;
        const selectedMode = modeSelect ? modeSelect.value : undefined;
        previewEl.value = window.buildPageAiContextMarkdown({ mode: selectedMode });
        if (hintEl) {
            const templates = readTemplatesList();
            const ctx = resolveTargetContext(selectedMode, templates);
            hintEl.textContent = ctx.kind === 'template_bound' && ctx.template
                ? (ctx.template.title + ' [' + (ctx.template.occupied_slots.join(', ') || '-') + ']')
                : ctx.kind;
        }
    }

    function populateTargetModeSelect(ctxMode) {
        const selectEl = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
        if (!selectEl) return;
        const templates = readTemplatesList();
        const initialValue = ctxMode === 'editor' ? detectInitialMode(templates) : 'unspecified';

        let html = '<option value="unspecified">' + escapeHtml(t('pages.contract_mode_unspecified')) + '</option>';
        templates.forEach(function(tp) {
            const slotsStr = tp.occupied_slots.length > 0 ? tp.occupied_slots.join(', ') : '-';
            html += '<option value="tpl:' + escapeHtml(tp.id) + '">' + escapeHtml(tp.title) + ' (/' + escapeHtml(tp.slug) + ') [' + escapeHtml(slotsStr) + ']</option>';
        });
        html += '<option value="standalone">' + escapeHtml(t('pages.contract_mode_standalone')) + '</option>';
        html += '<option value="template">' + escapeHtml(t('pages.contract_mode_template')) + '</option>';

        selectEl.innerHTML = html;
        if (typeof selectEl.refresh === 'function') {
            selectEl.refresh(initialValue);
        } else {
            selectEl.value = initialValue;
        }
        if (!selectEl._contractBound) {
            selectEl._contractBound = true;
            selectEl.addEventListener('change', syncExportPreview);
        }
    }

    window.exportPagePayloadJson = function() {
        const blocks = readCurrentBlocks();
        const slugInput = document.getElementById('page-slug-input');
        const slugName = ((slugInput && slugInput.value) || 'page').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'page';
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(slugName + '-payload.json', JSON.stringify(blocks, null, 2), 'application/json');
        }
        if (window.showToast) window.showToast(t('pages.payload_exported'), 'success');
    };

    window.copyPageAiContext = async function() {
        const modeSelect = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
        const text = window.buildPageAiContextMarkdown(modeSelect ? { mode: modeSelect.value } : undefined);
        if (window.walnutCopyText) {
            await window.walnutCopyText(text, t('pages.ai_context_copied'), t('pages.copy_failed'));
        }
    };

    window.downloadPageAiContext = function() {
        const modeSelect = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
        const text = window.buildPageAiContextMarkdown(modeSelect ? { mode: modeSelect.value } : undefined);
        const slugInput = document.getElementById('page-slug-input');
        const slugName = ((slugInput && slugInput.value) || 'page').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'page';
        if (window.walnutDownloadFile) {
            window.walnutDownloadFile(slugName + '-ai-context.md', text, 'text/markdown;charset=utf-8');
        }
    };

    window.switchPageContractTab = function(tab) {
        const isImport = tab === 'import';
        const exportBtn = document.getElementById('btn-page-contract-tab-export');
        const importBtn = document.getElementById('btn-page-contract-tab-import');
        const exportPane = document.getElementById('page-contract-pane-export');
        const importPane = document.getElementById('page-contract-pane-import');
        const activeCls = 'px-4 py-2.5 border-b-2 border-[var(--admin-accent)] text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        const idleCls = 'px-4 py-2.5 border-b-2 border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] cursor-pointer transition flex items-center space-x-1.5';
        if (exportBtn) exportBtn.className = isImport ? idleCls : activeCls;
        if (importBtn) importBtn.className = isImport ? activeCls : idleCls;
        if (exportPane) exportPane.classList.toggle('hidden', isImport);
        if (importPane) importPane.classList.toggle('hidden', !isImport);
        if (!isImport) syncExportPreview();
    };

    const ALLOWED_SCHEMA_FIELD_TYPES = new Set(['text', 'textarea', 'url', 'number', 'boolean', 'select', 'image']);

    const escapeHtml = (window.__WALNUT_UTILS__ && window.__WALNUT_UTILS__.escapeHtml) || function(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };

    function parsePageContractImportInput(parsed) {
        if (Array.isArray(parsed)) {
            if (parsed.length === 0 || (parsed[0] && parsed[0].component)) {
                return { blocks: parsed, datasets: [], pageItems: null };
            }
            return { blocks: null, datasets: [], pageItems: parsed };
        }
        if (parsed && typeof parsed === 'object') {
            const datasets = Array.isArray(parsed.datasets)
                ? parsed.datasets.filter(function(d) { return d && typeof d === 'object'; })
                : [];
            const blocks = Array.isArray(parsed.page_payload)
                ? parsed.page_payload
                : (Array.isArray(parsed.blocks)
                    ? parsed.blocks
                    : (Array.isArray(parsed.metadata?.blocks) ? parsed.metadata.blocks : null));
            const pageItems = Array.isArray(parsed.items) ? parsed.items : null;
            return { blocks, datasets, pageItems };
        }
        return { blocks: null, datasets: [], pageItems: null };
    }
    window.parsePageContractImportPayload = parsePageContractImportInput;

    function normalizeDatasetEntry(dsEntry, idx) {
        const schemaObj = (dsEntry && dsEntry.schema && typeof dsEntry.schema === 'object') ? dsEntry.schema : (dsEntry || {});
        const schemaSlug = String(schemaObj.slug || dsEntry?.schema_slug || dsEntry?.collection_slug || '').trim().toLowerCase();
        const colSlug = String(dsEntry?.collection_slug || dsEntry?.collectionSlug || schemaSlug).trim().toLowerCase();
        const name = String(schemaObj.name || schemaObj.title || dsEntry?.name || colSlug || schemaSlug).trim();
        const summary = String(schemaObj.description || schemaObj.summary || dsEntry?.description || '').trim();
        const fields = Array.isArray(schemaObj.fields) ? schemaObj.fields : [];
        const items = Array.isArray(dsEntry?.items) ? dsEntry.items : [];
        return {
            index: idx,
            schemaSlug: schemaSlug,
            collectionSlug: colSlug,
            name: name || colSlug || schemaSlug,
            summary: summary,
            apiOnly: Boolean(schemaObj.api_only),
            fields: fields,
            items: items
        };
    }

    function collectDatasetRefsFromValue(val, outSet) {
        if (!val) return;
        if (typeof val === 'string') {
            const re = /@api:dataset:collection=([a-zA-Z0-9_-]+)/gi;
            let m;
            while ((m = re.exec(val)) !== null) {
                if (m[1]) outSet.add(m[1].toLowerCase());
            }
            return;
        }
        if (Array.isArray(val)) {
            val.forEach(function(item) { collectDatasetRefsFromValue(item, outSet); });
            return;
        }
        if (typeof val === 'object') {
            Object.keys(val).forEach(function(k) { collectDatasetRefsFromValue(val[k], outSet); });
        }
    }

    function getSchemaFieldKeySet(schemaObj) {
        const set = new Set();
        const fields = Array.isArray(schemaObj?.fields) ? schemaObj.fields : [];
        fields.forEach(function(f) {
            const k = f && String(f.key || f.name || '').trim();
            if (k) set.add(k);
        });
        return set;
    }

    function refreshDatasetsPreview() {
        const box = getTransferEl('transfer-datasets-box', 'page-contract-datasets-box');
        const summaryEl = getTransferEl('transfer-datasets-summary', 'page-contract-datasets-summary');
        const listEl = getTransferEl('transfer-datasets-list', 'page-contract-datasets-list');
        const chkEl = getTransferEl('transfer-import-datasets', 'page-contract-import-datasets');
        const ghostBox = getTransferEl('transfer-ghost-datasets-warning', 'page-contract-ghost-datasets-warning');
        const ghostText = getTransferEl('transfer-ghost-datasets-text', 'page-contract-ghost-datasets-text');
        const textArea = getTransferEl('transfer-import-textarea', 'page-contract-import-textarea');
        if (!box && !ghostBox) return;

        const datasetsData = readJsonScript('page-datasets-data', {});
        const knownColSlugs = new Set((datasetsData.collections || []).map(function(c) { return String(c?.slug || '').toLowerCase(); }).filter(Boolean));
        const knownSchemaMap = new Map();
        (datasetsData.schemas || []).forEach(function(s) {
            if (s && s.slug) knownSchemaMap.set(String(s.slug).toLowerCase(), s);
        });
        const knownColMap = new Map();
        (datasetsData.collections || []).forEach(function(c) {
            if (c && c.slug) knownColMap.set(String(c.slug).toLowerCase(), c);
        });

        const raw = (textArea && textArea.value || '').trim();
        let bundle = { blocks: null, datasets: [], pageItems: null };
        if (raw) {
            try {
                bundle = parsePageContractImportInput(JSON.parse(raw));
            } catch {}
        }
        const datasets = bundle.datasets || [];

        const bundledSlugs = new Set();
        datasets.forEach(function(d, idx) {
            const norm = normalizeDatasetEntry(d, idx);
            if (norm.collectionSlug) bundledSlugs.add(norm.collectionSlug);
            if (norm.schemaSlug) bundledSlugs.add(norm.schemaSlug);
        });

        if (ghostBox && ghostText) {
            const referencedSlugs = new Set();
            if (Array.isArray(bundle.blocks)) collectDatasetRefsFromValue(bundle.blocks, referencedSlugs);
            if (Array.isArray(bundle.pageItems)) collectDatasetRefsFromValue(bundle.pageItems, referencedSlugs);
            const missingSlugs = Array.from(referencedSlugs).filter(function(slug) {
                return !knownColSlugs.has(slug) && !knownSchemaMap.has(slug) && !bundledSlugs.has(slug);
            });
            if (missingSlugs.length > 0) {
                ghostText.textContent = t('pages.import_ghost_datasets_warning', { slugs: missingSlugs.join(', ') });
                ghostBox.classList.remove('hidden');
            } else {
                ghostText.textContent = '';
                ghostBox.classList.add('hidden');
            }
        }

        if (!box) return;
        if (!datasets.length) {
            box.classList.add('hidden');
            if (summaryEl) summaryEl.textContent = '';
            if (listEl) listEl.innerHTML = '';
            return;
        }

        const totalItems = datasets.reduce(function(acc, d) {
            return acc + (Array.isArray(d.items) ? d.items.length : 0);
        }, 0);
        if (summaryEl) {
            summaryEl.textContent = t('pages.import_datasets_detected', { collections: datasets.length, items: totalItems });
        }
        if (listEl) {
            listEl.innerHTML = datasets.map(function(d, idx) {
                const norm = normalizeDatasetEntry(d, idx);
                const slugLabel = norm.collectionSlug || norm.schemaSlug || ('dataset-' + (idx + 1));
                const existingCol = knownColMap.get(norm.collectionSlug);
                const existingSchema = knownSchemaMap.get(norm.schemaSlug) || (existingCol && knownSchemaMap.get(String(existingCol.schema_key || '').toLowerCase()));
                const isExisting = Boolean(existingCol || existingSchema);
                const existingKeySet = existingSchema ? getSchemaFieldKeySet(existingSchema) : (existingCol ? getSchemaFieldKeySet(existingCol) : new Set());
                const newFieldsCount = norm.fields.filter(function(f) {
                    const k = f && String(f.key || f.name || '').trim();
                    return k && !existingKeySet.has(k);
                }).length;

                const badgeText = !isExisting
                    ? t('pages.import_dataset_badge_new')
                    : (newFieldsCount > 0
                        ? t('pages.import_dataset_badge_update', { fields: newFieldsCount })
                        : t('pages.import_dataset_badge_append_only'));
                const badgeCls = !isExisting
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'bg-sky-500/15 text-sky-600 dark:text-sky-400';
                const itemCountText = t('pages.import_datasets_item_count', { count: norm.items.length });
                return '<span class="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded-md bg-[var(--admin-surface)] border border-[var(--admin-border)] text-[11px] font-mono text-[var(--admin-text)]">' +
                    '<span class="px-1.5 py-0 rounded text-[10px] font-sans font-bold ' + badgeCls + '">[' + escapeHtml(badgeText) + ']</span>' +
                    '<span>' + escapeHtml(slugLabel) + '</span>' +
                    '<span class="text-[var(--admin-text-muted)]">(+' + escapeHtml(itemCountText) + ')</span>' +
                    '</span>';
            }).join('');
        }
        const modalCtx = getActivePageModalEl()?.getAttribute('data-context') || 'editor';
        const grants = readGrantDomains(modalCtx);
        if (chkEl) chkEl.checked = Boolean(grants.datasets);
        box.classList.remove('hidden');
    }
    window.previewPageContractDatasets = refreshDatasetsPreview;

    async function importBundledDatasets(rawDatasets) {
        const datasetsData = readJsonScript('page-datasets-data', {});
        const knownSchemaMap = new Map();
        (datasetsData.schemas || []).forEach(function(s) {
            if (s && s.slug) knownSchemaMap.set(String(s.slug).toLowerCase(), s);
        });
        const knownCollections = new Map();
        (datasetsData.collections || []).forEach(function(c) {
            if (c && c.slug) knownCollections.set(String(c.slug).toLowerCase(), c);
        });

        const validateFields = function(slugLabel, fields) {
            for (let fIdx = 0; fIdx < fields.length; fIdx++) {
                const f = fields[fIdx];
                const fKey = f && String(f.key || f.name || '').trim();
                const fType = f && String(f.type || 'text').trim();
                if (!fKey || !ALLOWED_SCHEMA_FIELD_TYPES.has(fType)) {
                    throw new Error(t('pages.import_dataset_failed', {
                        slug: slugLabel,
                        error: 'Invalid schema field key or type (' + (fKey || fIdx) + ':' + fType + ')'
                    }));
                }
            }
        };

        const normalized = rawDatasets.map(normalizeDatasetEntry);
        for (let i = 0; i < normalized.length; i++) {
            const ds = normalized[i];
            if (!ds.schemaSlug || !/^[a-z0-9][a-z0-9_-]*$/.test(ds.schemaSlug)) {
                throw new Error(t('pages.import_dataset_failed', {
                    slug: ds.schemaSlug || ('#' + (i + 1)),
                    error: 'Invalid or missing schema slug'
                }));
            }
            const existingSchema = knownSchemaMap.get(ds.schemaSlug);
            if (!existingSchema) {
                if (!Array.isArray(ds.fields) || ds.fields.length === 0) {
                    throw new Error(t('pages.import_dataset_failed', {
                        slug: ds.schemaSlug,
                        error: 'New dataset schema requires non-empty fields[]'
                    }));
                }
                validateFields(ds.schemaSlug, ds.fields);
            } else if (Array.isArray(ds.fields) && ds.fields.length > 0) {
                const existingKeySet = getSchemaFieldKeySet(existingSchema);
                const extraFields = ds.fields.filter(function(f) {
                    const k = f && String(f.key || f.name || '').trim();
                    return k && !existingKeySet.has(k);
                });
                if (extraFields.length > 0) validateFields(ds.schemaSlug, extraFields);
            }
        }

        let created = 0;
        let reused = 0;
        let importedItems = 0;

        for (let i = 0; i < normalized.length; i++) {
            const ds = normalized[i];
            try {
                let existingSchema = knownSchemaMap.get(ds.schemaSlug);
                if (!existingSchema) {
                    const schemaRes = await walnutSafeFetchJson('/admin/schemas/api/create', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            title: ds.name,
                            slug: ds.schemaSlug,
                            summary: ds.summary,
                            fields: ds.fields,
                            api_only: ds.apiOnly
                        })
                    }, 'Schema create failed');
                    if (!schemaRes.ok) {
                        throw new Error(schemaRes.error || 'Schema create failed');
                    }
                    existingSchema = { slug: ds.schemaSlug, title: ds.name, is_custom: true, fields: ds.fields };
                    knownSchemaMap.set(ds.schemaSlug, existingSchema);
                    if (Array.isArray(datasetsData.schemas)) {
                        datasetsData.schemas.push(existingSchema);
                    }
                } else if (Array.isArray(ds.fields) && ds.fields.length > 0) {
                    const existingKeySet = getSchemaFieldKeySet(existingSchema);
                    const newFields = ds.fields.filter(function(f) {
                        const k = f && String(f.key || f.name || '').trim();
                        return k && !existingKeySet.has(k);
                    });
                    if (newFields.length > 0) {
                        const appendRes = await walnutSafeFetchJson('/admin/schemas/api/append-fields', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ slug: ds.schemaSlug, fields: newFields })
                        }, 'Schema field append failed');
                        if (!appendRes.ok) {
                            throw new Error(appendRes.error || 'Schema field append failed');
                        }
                        if (Array.isArray(appendRes.data.fields)) {
                            existingSchema.fields = appendRes.data.fields;
                        }
                    }
                }

                let targetCol = knownCollections.get(ds.collectionSlug);
                if (targetCol) {
                    reused++;
                } else {
                    const colRes = await walnutSafeFetchJson('/admin/datasets/api/collections/create', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            name: ds.name,
                            slug: ds.collectionSlug,
                            schema_key: ds.schemaSlug,
                            description: ds.summary
                        })
                    }, 'Collection create failed');
                    const colJson = colRes.data || {};
                    if (colRes.ok && colJson.data) {
                        targetCol = colJson.data;
                        knownCollections.set(ds.collectionSlug, targetCol);
                        if (Array.isArray(datasetsData.collections)) {
                            datasetsData.collections.push(targetCol);
                        }
                        created++;
                    } else if (String(colRes.error || colJson.error || '').includes('DATASET_COLLECTION_SLUG_EXISTS')) {
                        reused++;
                        targetCol = { slug: ds.collectionSlug, schema_key: ds.schemaSlug };
                        knownCollections.set(ds.collectionSlug, targetCol);
                    } else {
                        throw new Error(colRes.error || 'Collection create failed');
                    }
                }

                for (let offset = 0; offset < ds.items.length; offset += 15) {
                    const batch = ds.items.slice(offset, offset + 15);
                    const batchRes = await walnutSafeFetchJson('/admin/datasets/api/batch-import', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            ...(targetCol?.id ? { collection_id: targetCol.id } : {}),
                            schema_slug: ds.collectionSlug,
                            on_conflict: 'skip',
                            items: batch
                        })
                    }, 'Batch import failed');
                    if (!batchRes.ok) {
                        throw new Error(batchRes.error || 'Batch import failed');
                    }
                    importedItems += Number(batchRes.data.count || 0);
                }
            } catch (err) {
                throw new Error(t('pages.import_dataset_failed', {
                    slug: ds.collectionSlug || ds.schemaSlug,
                    error: err?.message || t('common.error')
                }));
            }
        }

        const datasetsScriptEl = document.getElementById('page-datasets-data');
        if (datasetsScriptEl) {
            try { datasetsScriptEl.textContent = JSON.stringify(datasetsData); } catch {}
        }

        return { created: created, reused: reused, importedItems: importedItems };
    }

    window.openPageContractModal = function(ctxOverride, initialTab) {
        if (document.getElementById('content-transfer-modal') && typeof window.openContentTransferModal === 'function') {
            const mappedTab = initialTab === 'export' ? 'ai' : (initialTab || 'ai');
            window.openContentTransferModal('page', ctxOverride, mappedTab);
            return;
        }
        const modal = document.getElementById('page-contract-modal');
        if (!modal) return;
        const ctxMode = ctxOverride || modal.getAttribute('data-context') || (document.getElementById('page-edit-form') ? 'editor' : 'list');
        modal.setAttribute('data-context', ctxMode);
        applyGrantDomainDefaults(ctxMode);

        const includeEl = document.getElementById('page-contract-include-payload');
        if (includeEl) {
            includeEl.checked = ctxMode === 'editor';
            if (!includeEl._contractBound) {
                includeEl._contractBound = true;
                includeEl.addEventListener('change', syncExportPreview);
            }
        }
        const metaRow = document.getElementById('page-contract-import-meta');
        if (metaRow) metaRow.classList.toggle('hidden', ctxMode !== 'list');

        const fileInput = document.getElementById('page-contract-import-file');
        const textArea = document.getElementById('page-contract-import-textarea');
        const feedback = document.getElementById('page-contract-import-feedback');
        if (fileInput && !fileInput._contractBound) {
            fileInput._contractBound = true;
            if (window.walnutReadFileInput) {
                window.walnutReadFileInput(fileInput, function(content) {
                    if (textArea) textArea.value = content;
                    refreshDatasetsPreview();
                });
            }
        }
        if (textArea && !textArea._contractBound) {
            textArea._contractBound = true;
            textArea.addEventListener('input', refreshDatasetsPreview);
        }
        if (feedback) feedback.textContent = '';

        refreshDatasetsPreview();
        populateTargetModeSelect(ctxMode);
        window.switchPageContractTab(initialTab || 'export');
        modal.classList.remove('hidden');
    };

    window.closePageContractModal = function() {
        if (document.getElementById('content-transfer-modal') && typeof window.closeContentTransferModal === 'function') {
            window.closeContentTransferModal();
            return;
        }
        const modal = document.getElementById('page-contract-modal');
        if (modal) modal.classList.add('hidden');
    };

    function getOccupiedSlotsForImport(templates, parsedObj) {
        const modal = getActivePageModalEl();
        const ctxMode = modal?.getAttribute('data-context') || 'editor';
        const modeSelect = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
        const selectedMode = modeSelect ? modeSelect.value : '';

        if (selectedMode.startsWith('tpl:')) {
            const tpl = templates.find(function(tp) { return tp.id === selectedMode.slice(4); });
            if (tpl) return tpl.occupied_slots.length > 0 ? tpl.occupied_slots : ['header', 'footer'];
        }
        if (ctxMode === 'editor') {
            const pType = document.getElementById('form-page-type')?.value || 'single';
            const tplId = document.getElementById('form-template-page-id')?.value || '';
            if (pType === 'single' && tplId) {
                const tpl = templates.find(function(tp) { return tp.id === tplId || tp.slug === tplId; });
                return (tpl && tpl.occupied_slots.length > 0) ? tpl.occupied_slots : ['header', 'footer'];
            }
        } else if (parsedObj && typeof parsedObj === 'object') {
            const tplRef = parsedObj.template_id || parsedObj.metadata?.template_id || parsedObj.metadata?.template_page_id || parsedObj.current_page?.template_id;
            if (tplRef) {
                const tpl = templates.find(function(tp) { return tp.id === tplRef || tp.slug === tplRef; });
                return (tpl && tpl.occupied_slots.length > 0) ? tpl.occupied_slots : ['header', 'footer'];
            }
        }
        return [];
    }

    function sanitizeImagePreviewUrl(raw) {
        const val = String(raw || '').trim();
        if (!val) return '';
        if (val.startsWith('/') && !val.startsWith('//')) return val;
        if (/^https?:\/\//i.test(val)) return val;
        return '';
    }

    function stripForbiddenAiFields(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
        const clean = {};
        Object.keys(obj).forEach(function(k) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
            if (!FORBIDDEN_AI_KEYS.has(k)) clean[k] = obj[k];
        });
        return clean;
    }

    function applyGrantedEditorFields(parsed, grants, templates, writeMode) {
        let appliedCount = 0;
        const isAppend = writeMode === 'append';
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;

        if (grants.meta) {
            const rawMeta = Object.assign(
                {},
                stripForbiddenAiFields(parsed),
                stripForbiddenAiFields(parsed.metadata),
                stripForbiddenAiFields(parsed.meta)
            );
            const titleIn = document.getElementById('page-title-input');
            const slugIn = document.getElementById('page-slug-input');
            if (rawMeta.title && titleIn && (!isAppend || !titleIn.value.trim())) {
                titleIn.value = String(rawMeta.title);
                titleIn.dispatchEvent(new Event('input', { bubbles: true }));
                appliedCount++;
            }
            if (rawMeta.slug && slugIn && (!isAppend || !slugIn.value.trim())) {
                slugIn.value = String(rawMeta.slug);
                slugIn.dispatchEvent(new Event('input', { bubbles: true }));
                appliedCount++;
            }
            if (!isAppend && rawMeta.page_type && ['single', 'template', 'redirect'].includes(String(rawMeta.page_type)) && typeof window.selectPageTypeOption === 'function') {
                window.selectPageTypeOption(String(rawMeta.page_type));
                appliedCount++;
            }
            if (!isAppend && rawMeta.locale && typeof window.selectPageLocaleOption === 'function') {
                const locVal = String(rawMeta.locale);
                const locItem = typeof CSS !== 'undefined' && CSS.escape
                    ? document.querySelector('#dropdown-menu-locale [data-value="' + CSS.escape(locVal) + '"]')
                    : null;
                if (locItem) {
                    window.selectPageLocaleOption(locVal, locItem.getAttribute('data-label') || locVal);
                    appliedCount++;
                }
            }
            const rawTg = rawMeta.translation_group !== undefined
                ? rawMeta.translation_group
                : (rawMeta.translationGroup !== undefined ? rawMeta.translationGroup : rawMeta.translation_group_id);
            if (!isAppend && rawTg !== undefined && rawTg !== null) {
                const cleanTg = String(rawTg).trim().toLowerCase();
                if (!cleanTg && typeof window.unlinkPageTransGroup === 'function') {
                    window.unlinkPageTransGroup();
                    appliedCount++;
                } else if (/^[a-z0-9_-]{1,64}$/.test(cleanTg) && typeof window.selectPageTransGroupOption === 'function') {
                    window.selectPageTransGroupOption(cleanTg, cleanTg);
                    appliedCount++;
                }
            }
            const tplRef = rawMeta.template_slug || rawMeta.templateSlug || rawMeta.template_page_id || rawMeta.template_id;
            if (!isAppend && tplRef && typeof window.selectTemplatePageOption === 'function') {
                const tpl = (templates || []).find(function(tp) { return tp.slug === tplRef || tp.id === tplRef; });
                if (tpl) {
                    window.selectTemplatePageOption(tpl.id, tpl.title);
                    appliedCount++;
                }
            }
        }

        if (grants.seo) {
            const rawSeo = Object.assign(
                {},
                stripForbiddenAiFields(parsed.metadata),
                stripForbiddenAiFields(parsed.seo)
            );
            const desc = rawSeo.description ?? rawSeo.summary ?? (parsed.summary !== undefined ? parsed.summary : undefined);
            const summaryIn = document.getElementById('page-summary-input');
            if (desc !== undefined && summaryIn && (!isAppend || !summaryIn.value.trim())) {
                summaryIn.value = String(desc || '');
                appliedCount++;
            }
            const canonicalIn = document.querySelector('input[name="meta_canonical_url"]');
            if (rawSeo.canonical_url !== undefined && canonicalIn && (!isAppend || !canonicalIn.value.trim())) {
                canonicalIn.value = String(rawSeo.canonical_url || '');
                appliedCount++;
            }
            const ogIn = document.getElementById('page-og-image-input');
            const ogPreview = document.getElementById('page-og-image-preview');
            if (rawSeo.og_image !== undefined && ogIn && (!isAppend || !ogIn.value.trim())) {
                ogIn.value = String(rawSeo.og_image || '');
                if (ogPreview) {
                    const safeSrc = sanitizeImagePreviewUrl(ogIn.value);
                    if (safeSrc) {
                        ogPreview.src = safeSrc;
                        ogPreview.classList.remove('hidden');
                    } else {
                        ogPreview.removeAttribute('src');
                        ogPreview.classList.add('hidden');
                    }
                }
                appliedCount++;
            }
            const aliasesIn = document.querySelector('textarea[name="meta_aliases"]');
            if (Array.isArray(rawSeo.aliases) && aliasesIn && (!isAppend || !aliasesIn.value.trim())) {
                aliasesIn.value = rawSeo.aliases.join('\n');
                appliedCount++;
            }
        }

        return appliedCount;
    }

    window.submitPageContractImport = async function(writeModeOverride) {
        const modal = getActivePageModalEl();
        const textArea = getTransferEl('transfer-import-textarea', 'page-contract-import-textarea');
        const filterChk = getTransferEl('transfer-page-filter-chrome', 'page-contract-filter-chrome');
        const datasetsChk = getTransferEl('transfer-import-datasets', 'page-contract-import-datasets');
        const feedback = getTransferEl('transfer-import-feedback', 'page-contract-import-feedback');
        const rawText = (textArea && textArea.value || '').trim();
        if (feedback) feedback.textContent = '';
        if (!rawText) {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_empty_error')) + '</span>';
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_invalid_json')) + '</span>';
            return;
        }

        const bundle = parsePageContractImportInput(parsed);
        const templates = readTemplatesList();
        const shouldFilter = Boolean(!filterChk || filterChk.checked);
        const ctxMode = modal?.getAttribute('data-context') || 'editor';
        const writeMode = writeModeOverride || (typeof window.getContentTransferWriteMode === 'function' ? window.getContentTransferWriteMode() : 'overwrite');
        const grants = readGrantDomains(ctxMode);
        const shouldImportDatasets = Boolean(grants.datasets && bundle.datasets.length > 0 && (!datasetsChk || datasetsChk.checked));

        const applyFilterIfNeeded = function(blocks, objMeta) {
            if (!shouldFilter) return { blocks: blocks, removedCount: 0 };
            const occupied = getOccupiedSlotsForImport(templates, objMeta);
            if (!occupied.length) return { blocks: blocks, removedCount: 0 };
            return window.filterConflictingChromeBlocks(blocks, occupied);
        };

        if (ctxMode === 'editor') {
            let incomingBlocks = bundle.blocks;
            let metaObjForEditor = parsed;
            if (!Array.isArray(incomingBlocks) && Array.isArray(bundle.pageItems) && bundle.pageItems.length > 0) {
                incomingBlocks = bundle.pageItems.reduce(function(acc, item) {
                    const itemBlocks = Array.isArray(item?.page_payload)
                        ? item.page_payload
                        : (Array.isArray(item?.blocks) ? item.blocks : (Array.isArray(item?.metadata?.blocks) ? item.metadata.blocks : []));
                    return acc.concat(itemBlocks);
                }, []);
                metaObjForEditor = bundle.pageItems[0];
            }
            const hasBlocksPayload = grants.blocks && Array.isArray(incomingBlocks);
            const hasMetaOrSeo = Boolean((grants.meta || grants.seo) && metaObjForEditor && typeof metaObjForEditor === 'object' && !Array.isArray(metaObjForEditor));
            if (grants.blocks && !Array.isArray(incomingBlocks) && !hasMetaOrSeo && !shouldImportDatasets) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_invalid_blocks')) + '</span>';
                return;
            }
            if (!hasBlocksPayload && !hasMetaOrSeo && !shouldImportDatasets) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_grant_domain_empty_error')) + '</span>';
                return;
            }

            let dsStats = null;
            if (shouldImportDatasets) {
                try {
                    dsStats = await importBundledDatasets(bundle.datasets);
                } catch (err) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(err?.message || t('common.error')) + '</span>';
                    return;
                }
            }

            const appliedFieldsCount = hasMetaOrSeo ? applyGrantedEditorFields(metaObjForEditor, grants, templates, writeMode) : 0;
            const isSlotBlock = function(b) {
                return b && typeof b === 'object' && (b.component === '@slot:page_content' || b.component === 'slot:page_content' || b.id === '@slot:page_content');
            };
            // Fall back to the edited page's own page_type (instead of assuming 'single') when meta grant is left unchecked.
            const effectivePageType = readEditorOwnPageType() || 'single';
            const existingCanvasBlocks = readCurrentBlocks();
            let res = { blocks: [], removedCount: 0 };
            if (hasBlocksPayload) {
                res = applyFilterIfNeeded(incomingBlocks, metaObjForEditor);
                if (effectivePageType === 'template') {
                    if (writeMode === 'overwrite' && !res.blocks.some(isSlotBlock)) {
                        const preservedSlot = existingCanvasBlocks.find(isSlotBlock) || {
                            id: '@slot:page_content',
                            component: '@slot:page_content',
                            target_slot: 'main'
                        };
                        res.blocks = res.blocks.concat([preservedSlot]);
                    }
                } else {
                    res.blocks = res.blocks.filter(function(b) { return !isSlotBlock(b); });
                }

                let finalBlocks = res.blocks;
                if (writeMode === 'append') {
                    const existingIds = new Set(existingCanvasBlocks.map(function(b) { return b && b.id; }).filter(Boolean));
                    const hasSlotAlready = existingCanvasBlocks.some(isSlotBlock);
                    const appended = res.blocks.filter(function(b) {
                        return !(hasSlotAlready && isSlotBlock(b));
                    }).map(function(b, idx) {
                        if (!b || typeof b !== 'object') return b;
                        let bid = b.id || ('blk_' + Date.now().toString(36) + '_' + idx);
                        if (existingIds.has(bid)) {
                            bid = bid + '_' + Date.now().toString(36) + '_' + idx;
                        }
                        existingIds.add(bid);
                        return Object.assign({}, b, { id: bid });
                    });
                    finalBlocks = existingCanvasBlocks.concat(appended);
                }

                if (typeof window.__walnutSetPageEditorBlocks === 'function') {
                    window.__walnutSetPageEditorBlocks(finalBlocks);
                }
            }
            if (!hasBlocksPayload && appliedFieldsCount === 0 && !dsStats) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_grant_domain_empty_error')) + '</span>';
                return;
            }

            window.closePageContractModal();
            if (window.showToast) {
                const msg = dsStats
                    ? t('pages.import_joint_success', {
                        created: dsStats.created,
                        reused: dsStats.reused,
                        items: dsStats.importedItems,
                        blocks: res.blocks.length
                    })
                    : (hasBlocksPayload
                        ? (writeMode === 'append'
                            ? t('content_transfer.append_success')
                            : (res.removedCount > 0
                                ? t('pages.import_applied_filtered', { count: res.blocks.length, removed: res.removedCount })
                                : t('pages.import_applied', { count: res.blocks.length })))
                        : t('common.success'));
                window.showToast(msg, 'success');
            }
            return;
        }

        const titleIn = getTransferEl('transfer-import-title', 'page-contract-import-title')?.value?.trim() || '';
        const slugIn = getTransferEl('transfer-import-slug', 'page-contract-import-slug')?.value?.trim() || '';
        const modeVal = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode')?.value || 'unspecified';
        const tplIdFromSelect = modeVal.startsWith('tpl:') ? modeVal.slice(4) : '';
        const isWholePagePayload = Array.isArray(bundle.blocks) || (!Array.isArray(bundle.pageItems) && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.meta || parsed.seo));

        if (isWholePagePayload) {
            const obj = (!Array.isArray(parsed) && parsed && typeof parsed === 'object') ? parsed : {};
            const filteredBlocksRes = (grants.blocks && Array.isArray(bundle.blocks))
                ? applyFilterIfNeeded(bundle.blocks, obj)
                : { blocks: [], removedCount: 0 };

            const cleanMeta = grants.meta
                ? Object.assign(
                    {},
                    stripForbiddenAiFields(obj.metadata),
                    stripForbiddenAiFields(obj.meta),
                    {
                        ...(titleIn ? { title: titleIn } : (obj.title && !obj.meta?.title ? { title: obj.title } : {})),
                        ...(slugIn ? { slug: slugIn } : (obj.slug && !obj.meta?.slug ? { slug: obj.slug } : {})),
                        ...((!obj.meta?.page_type && !obj.page_type && !obj.metadata?.page_type && modeVal === 'template') ? { page_type: 'template' } : {}),
                        ...(tplIdFromSelect && !obj.meta?.template_slug && !obj.meta?.template_page_id && !obj.metadata?.template_id ? { template_page_id: tplIdFromSelect, template_id: tplIdFromSelect } : {})
                    }
                )
                : {
                    ...(titleIn ? { title: titleIn } : {}),
                    ...(slugIn ? { slug: slugIn } : {})
                };

            const cleanSeo = grants.seo
                ? Object.assign(
                    {},
                    stripForbiddenAiFields(obj.seo),
                    (!obj.seo?.description && obj.summary ? { description: obj.summary } : {})
                )
                : undefined;

            const grantedList = GRANT_DOMAIN_KEYS.filter(function(k) { return grants[k]; });
            let dsStats = null;
            if (shouldImportDatasets) {
                try {
                    dsStats = await importBundledDatasets(bundle.datasets);
                } catch (err) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(err?.message || t('common.error')) + '</span>';
                    return;
                }
            }

            try {
                const r = await walnutSafeFetchJson('/admin/pages/api/create-from-json', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        grantedDomains: grantedList.length > 0 ? grantedList : (titleIn || slugIn ? ['meta'] : []),
                        payload: {
                            ...(Object.keys(cleanMeta).length ? { meta: cleanMeta } : {}),
                            ...(cleanSeo && Object.keys(cleanSeo).length ? { seo: cleanSeo } : {}),
                            ...(grants.blocks ? { blocks: filteredBlocksRes.blocks } : {})
                        }
                    })
                }, t('common.error'));
                const data = r.data || {};
                if (!r.ok) {
                    if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(r.error || t('common.error')) + '</span>';
                    return;
                }
                window.closePageContractModal();
                if (window.showToast) {
                    const msg = dsStats
                        ? t('pages.import_joint_list_success', {
                            created: dsStats.created,
                            reused: dsStats.reused,
                            items: dsStats.importedItems,
                            pages: 1
                        })
                        : t('pages.import_create_from_json_success', { title: data.title || '' });
                    window.showToast(msg, 'success');
                }
                const nextUrl = data.editUrl || (data.pageId ? '/admin/pages/edit/' + data.pageId : '');
                setTimeout(function() {
                    if (nextUrl) window.location.href = nextUrl;
                    else window.location.reload();
                }, 350);
                return;
            } catch {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('common.network_error')) + '</span>';
                return;
            }
        }

        const statusMode = typeof window.getContentTransferStatusMode === 'function' ? window.getContentTransferStatusMode() : 'draft';
        let itemsToImport = [];
        if (Array.isArray(bundle.pageItems) && bundle.pageItems.length > 0) {
            itemsToImport = bundle.pageItems.map(function(it, idx) {
                const blks = grants.blocks
                    ? (Array.isArray(it?.page_payload)
                        ? it.page_payload
                        : (Array.isArray(it?.blocks) ? it.blocks : (Array.isArray(it?.metadata?.blocks) ? it.metadata.blocks : [])))
                    : [];
                const res = applyFilterIfNeeded(blks, it);
                const cleanItMeta = grants.meta ? stripForbiddenAiFields(it?.metadata) : {};
                const s = String((grants.meta && it?.slug) || (idx === 0 ? slugIn : '') || ('page-' + Date.now().toString(36) + '-' + idx)).trim();
                const tl = String((grants.meta && it?.title) || (idx === 0 ? titleIn : '') || s).trim();
                const mergedMeta = Object.assign({}, cleanItMeta, {
                    page_type: (grants.meta && (it?.page_type || it?.metadata?.page_type)) || (modeVal === 'template' ? 'template' : 'single'),
                    ...(tplIdFromSelect && !cleanItMeta.template_id ? { template_id: tplIdFromSelect, template_page_id: tplIdFromSelect } : {}),
                    blocks: res.blocks
                });
                const rawStatus = it?.status || cleanItMeta.status;
                const resolvedStatus = statusMode === 'draft'
                    ? 'draft'
                    : ((rawStatus === 'draft' || rawStatus === 'scheduled' || rawStatus === 'published') ? rawStatus : 'draft');
                const cleanItem = Object.assign({}, stripForbiddenAiFields(it), {
                    title: tl,
                    slug: s,
                    status: resolvedStatus,
                    visibility: it?.visibility || cleanItMeta.visibility || 'public',
                    content_raw: JSON.stringify(res.blocks),
                    metadata: mergedMeta
                });
                delete cleanItem.datasets;
                return cleanItem;
            });
        } else {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('pages.import_invalid_blocks')) + '</span>';
            return;
        }

        let dsStats = null;
        if (shouldImportDatasets) {
            try {
                dsStats = await importBundledDatasets(bundle.datasets);
            } catch (err) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(err?.message || t('common.error')) + '</span>';
                return;
            }
        }

        try {
            const r = await walnutSafeFetchJson('/admin/pages/api/batch-import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: itemsToImport, conflict_strategy: 'upsert', status_mode: statusMode })
            }, t('common.error'));
            const data = r.data || {};
            if (!r.ok) {
                if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(r.error || t('common.error')) + '</span>';
                return;
            }
            window.closePageContractModal();
            if (window.showToast) {
                const pageCount = data.count || itemsToImport.length;
                const msg = dsStats
                    ? t('pages.import_joint_list_success', {
                        created: dsStats.created,
                        reused: dsStats.reused,
                        items: dsStats.importedItems,
                        pages: pageCount
                    })
                    : t('pages.import_page_success', { count: pageCount });
                window.showToast(msg, 'success');
            }
            setTimeout(function() { window.location.reload(); }, 400);
        } catch {
            if (feedback) feedback.innerHTML = '<span class="text-red-500">' + escapeHtml(t('common.network_error')) + '</span>';
        }
    };

    function buildEditorPageExportObj() {
        const titleInput = document.getElementById('page-title-input');
        const slugInput = document.getElementById('page-slug-input');
        const localeInput = document.getElementById('form-locale-input');
        const pageTypeInput = document.getElementById('form-page-type');
        const summaryInput = document.getElementById('page-summary-input');
        const ogInput = document.getElementById('page-og-image-input');
        const slugName = ((slugInput && slugInput.value) || 'page').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'page';
        return {
            filename: slugName + '-page.json',
            data: {
                meta: {
                    title: titleInput ? titleInput.value.trim() : '',
                    slug: slugInput ? slugInput.value.trim() : '',
                    page_type: pageTypeInput ? pageTypeInput.value.trim() : 'single',
                    locale: localeInput ? localeInput.value.trim() : 'zh-CN'
                },
                seo: {
                    ...(summaryInput && summaryInput.value.trim() ? { description: summaryInput.value.trim() } : {}),
                    ...(ogInput && ogInput.value.trim() ? { og_image: ogInput.value.trim() } : {})
                },
                blocks: readCurrentBlocks()
            }
        };
    }

    window.__WALNUT_TRANSFER_ADAPTERS__ = window.__WALNUT_TRANSFER_ADAPTERS__ || {};
    window.__WALNUT_TRANSFER_ADAPTERS__.page = {
        onOpen: function(ctxMode) {
            applyGrantDomainDefaults(ctxMode);
            populateTargetModeSelect(ctxMode);
            const textArea = document.getElementById('transfer-import-textarea');
            if (textArea && !textArea._pageDatasetsBound) {
                textArea._pageDatasetsBound = true;
                textArea.addEventListener('input', refreshDatasetsPreview);
            }
            refreshDatasetsPreview();
        },
        buildEditorExportPayload: buildEditorPageExportObj,
        buildAiContext: function(ctxMode) {
            const modeSelect = getTransferEl('transfer-ai-target-mode', 'page-contract-target-mode');
            const hintEl = getTransferEl('transfer-ai-mode-hint', 'page-contract-mode-hint');
            const selectedMode = modeSelect ? modeSelect.value : undefined;
            if (hintEl) {
                const templates = readTemplatesList();
                const resolved = resolveTargetContext(selectedMode, templates);
                hintEl.textContent = resolved.kind === 'template_bound' && resolved.template
                    ? (resolved.template.title + ' [' + (resolved.template.occupied_slots.join(', ') || '-') + ']')
                    : resolved.kind;
            }
            const slugInput = document.getElementById('page-slug-input');
            const slugName = ((slugInput && slugInput.value) || 'page').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'page';
            return {
                filename: (ctxMode === 'editor' ? slugName : 'pages-list') + '-ai-context.md',
                markdown: window.buildPageAiContextMarkdown({ context: ctxMode, mode: selectedMode })
            };
        },
        submitImport: async function(_rawText, _ctxMode, writeMode) {
            await window.submitPageContractImport(writeMode);
        }
    };
})();
