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

    const getDatasetsData = () => {
        const host = window.__EDGE_RUNTIME__ && window.__EDGE_RUNTIME__.pageEditorHost;
        const fromHost = (host && typeof host.getPageDatasetsData === 'function')
            ? host.getPageDatasetsData()
            : null;
        let fromDom = null;
        try {
            const el = document.getElementById('page-datasets-data');
            if (el && el.textContent) fromDom = JSON.parse(el.textContent);
        } catch {}
        const base = (fromHost && typeof fromHost === 'object') ? fromHost : {};
        const domObj = (fromDom && typeof fromDom === 'object') ? fromDom : {};
        return {
            ...domObj,
            ...base,
            collections: (Array.isArray(domObj.collections) && domObj.collections.length >= (base.collections || []).length)
                ? domObj.collections
                : (base.collections || []),
            schemas: (Array.isArray(domObj.schemas) && domObj.schemas.length >= (base.schemas || []).length)
                ? domObj.schemas
                : (base.schemas || [])
        };
    };

    function ensureBlockDefaultProps(block, schema) {
        if (!block.props || typeof block.props !== 'object') {
            block.props = block.data && typeof block.data === 'object' ? { ...block.data } : {};
        }
        const fields = schema.fields || [];
        fields.forEach(function(f) {
            const key = f.key || f.name || f.id;
            if (!key) return;
            if (block.props[key] === undefined && f.default !== undefined) {
                block.props[key] = f.default;
            }
        });
        return block.props;
    }

    function getApiProtocolSuggestions() {
        const datasets = getDatasetsData();
        const suggestions = [];
        const seen = new Set();
        (datasets.collections || []).forEach(function(col) {
            if (!col || !col.slug) return;
            const val = '@api:dataset:collection=' + col.slug;
            if (seen.has(val)) return;
            seen.add(val);
            suggestions.push({
                value: val,
                label: (col.name || col.slug) + (col.schema_key ? ' [' + col.schema_key + ']' : '')
            });
        });
        [
            { value: '@api:feed:types=article,micro&limit=10', label: t('pages.api_preset_feed') },
            { value: '@api:dataset:schema=projects&limit=6', label: t('pages.api_preset_showcase') },
            { value: '@api:dataset:id=', label: t('pages.api_preset_by_id') },
            { value: '@api:micro:limit=10', label: t('pages.api_preset_latest_micros') },
            { value: '@api:micro:progress=evergreen&limit=6', label: t('pages.api_preset_evergreen_micros') },
            { value: '@api:article:tag=:tag&page=:page&limit=12', label: t('pages.api_preset_tag_articles') },
            { value: '@api:article:category=:category&page=:page&limit=12', label: t('pages.api_preset_category_articles') },
            { value: '@api:article:limit=6', label: t('pages.api_preset_latest_articles') }
        ].forEach(function(item) {
            if (!seen.has(item.value)) {
                seen.add(item.value);
                suggestions.push(item);
            }
        });
        return suggestions;
    }

    const fieldMapExpandedIds = new Set();

    function parseDatasetApiRef(apiStr) {
        if (typeof apiStr !== 'string') return null;
        const rules = window.WalnutContentRules;
        const parsed = rules && typeof rules.parseStaticApiProtocolQuery === 'function'
            ? rules.parseStaticApiProtocolQuery(apiStr)
            : null;
        if (!parsed || parsed.kind !== 'dataset') return null;
        const params = parsed.params;
        const colSlug = (params.get('collection') || params.get('collection_slug') || '').trim();
        const schemaSlug = (params.get('schema') || params.get('schema_slug') || (!colSlug ? parsed.bareValue : '') || '').trim();

        const datasets = getDatasetsData();
        const collections = datasets.collections || [];
        const schemas = datasets.schemas || [];

        let fields = [];
        let sourceLabel = '';
        if (colSlug) {
            const col = collections.find(function(c) { return c.slug === colSlug; });
            if (col) {
                sourceLabel = col.name || col.slug;
                if (Array.isArray(col.fields) && col.fields.length > 0) {
                    fields = col.fields;
                } else if (col.schema_key) {
                    const matchedSchema = schemas.find(function(s) { return s.slug === col.schema_key; });
                    if (matchedSchema && Array.isArray(matchedSchema.fields)) fields = matchedSchema.fields;
                }
            }
        } else if (schemaSlug) {
            const matchedSchema = schemas.find(function(s) { return s.slug === schemaSlug; });
            if (matchedSchema) {
                sourceLabel = matchedSchema.title || matchedSchema.slug;
                if (Array.isArray(matchedSchema.fields)) fields = matchedSchema.fields;
            }
        }

        return fields.length > 0 ? { fields: fields, sourceLabel: sourceLabel } : null;
    }

    function renderFieldMappingPanel(mountEl, block, schema, apiValue, onUpdate) {
        if (!mountEl) return;
        mountEl.innerHTML = '';
        const dataSlots = Array.isArray(schema && schema.data_slots) ? schema.data_slots : [];
        if (dataSlots.length === 0) return;
        const refInfo = parseDatasetApiRef(apiValue);
        if (!refInfo) return;

        if (!block.field_map && block.props && block.props.field_map && typeof block.props.field_map === 'object' && !Array.isArray(block.props.field_map)) {
            block.field_map = { ...block.props.field_map };
        }
        const existingMap = (block.field_map && typeof block.field_map === 'object' && !Array.isArray(block.field_map))
            ? block.field_map
            : {};
        const mappedCount = Object.keys(existingMap).filter(function(k) { return !!existingMap[k]; }).length;
        const blockKey = block.id || schema.slug || 'block';
        const isOpen = fieldMapExpandedIds.has(blockKey) || mappedCount > 0;
        if (isOpen) fieldMapExpandedIds.add(blockKey);

        const card = document.createElement('div');
        card.className = 'mt-2 rounded-xl border border-[var(--admin-border)] bg-[var(--admin-chrome)]/60 overflow-hidden';

        const headerBtn = document.createElement('button');
        headerBtn.type = 'button';
        headerBtn.className = 'w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-[var(--admin-surface-hover)] transition cursor-pointer';

        const leftWrap = document.createElement('div');
        leftWrap.className = 'flex items-center gap-2 min-w-0';
        const iconSpan = document.createElement('span');
        iconSpan.className = 'material-symbols-outlined text-[15px] text-[var(--admin-accent-text)] shrink-0';
        iconSpan.textContent = 'tune';
        const titleSpan = document.createElement('span');
        titleSpan.className = 'text-xs font-bold text-[var(--admin-text)] truncate';
        titleSpan.textContent = t('pages.field_map_title');
        const countBadge = document.createElement('span');
        countBadge.className = 'px-1.5 py-0.5 rounded bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] border border-[var(--admin-accent-border)] text-[10px] font-mono font-bold shrink-0 ' + (mappedCount > 0 ? '' : 'hidden');
        countBadge.textContent = t('pages.field_map_active_count').replace('{count}', String(mappedCount));
        leftWrap.appendChild(iconSpan);
        leftWrap.appendChild(titleSpan);
        leftWrap.appendChild(countBadge);
        if (refInfo.sourceLabel) {
            const srcBadge = document.createElement('span');
            srcBadge.className = 'text-[10px] font-mono text-[var(--admin-text-muted)] truncate';
            srcBadge.textContent = refInfo.sourceLabel;
            leftWrap.appendChild(srcBadge);
        }

        const chev = document.createElement('span');
        chev.className = 'material-symbols-outlined text-[16px] text-[var(--admin-text-muted)] transition-transform ' + (isOpen ? 'rotate-180' : '');
        chev.textContent = 'expand_more';

        headerBtn.appendChild(leftWrap);
        headerBtn.appendChild(chev);

        const body = document.createElement('div');
        body.className = 'px-3 pb-3 pt-1.5 border-t border-[var(--admin-border)] grid grid-cols-1 sm:grid-cols-2 gap-2.5 ' + (isOpen ? '' : 'hidden');

        headerBtn.addEventListener('click', function() {
            const nowOpen = body.classList.contains('hidden');
            if (nowOpen) {
                body.classList.remove('hidden');
                chev.classList.add('rotate-180');
                fieldMapExpandedIds.add(blockKey);
            } else {
                body.classList.add('hidden');
                chev.classList.remove('rotate-180');
                fieldMapExpandedIds.delete(blockKey);
            }
        });

        const hint = document.createElement('p');
        hint.className = 'col-span-full text-[11px] text-[var(--admin-text-muted)] leading-relaxed';
        hint.textContent = t('pages.field_map_hint');
        body.appendChild(hint);

        dataSlots.forEach(function(slot) {
            const slotWrap = document.createElement('div');
            slotWrap.className = 'space-y-1';

            const lbl = document.createElement('div');
            lbl.className = 'text-[11px] font-medium text-[var(--admin-text-muted)] flex items-center gap-1 truncate';
            const keySpan = document.createElement('span');
            keySpan.className = 'font-mono font-bold text-[var(--admin-text)]';
            keySpan.textContent = slot.key;
            lbl.appendChild(keySpan);
            if (slot.label) {
                const subLbl = document.createElement('span');
                subLbl.className = 'text-[var(--admin-text-muted)] truncate';
                subLbl.textContent = '· ' + slot.label;
                lbl.appendChild(subLbl);
            }
            if (slot.required) {
                const reqSpan = document.createElement('span');
                reqSpan.className = 'text-[var(--admin-accent-text)] font-bold';
                reqSpan.textContent = '*';
                lbl.appendChild(reqSpan);
            }

            const select = document.createElement('edge-select');
            select.className = 'w-full h-8 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-2 text-xs text-[var(--admin-text)] block';

            const curMapped = typeof existingMap[slot.key] === 'string' ? existingMap[slot.key] : '';
            const optAuto = document.createElement('option');
            optAuto.setAttribute('value', '');
            optAuto.textContent = t('pages.field_map_auto');
            if (!curMapped) optAuto.setAttribute('selected', 'selected');
            select.appendChild(optAuto);

            refInfo.fields.forEach(function(f) {
                if (!f || !f.key) return;
                const opt = document.createElement('option');
                opt.setAttribute('value', f.key);
                opt.textContent = (f.label && f.label !== f.key) ? (f.label + ' (' + f.key + ')') : f.key;
                if (curMapped === f.key) opt.setAttribute('selected', 'selected');
                select.appendChild(opt);
            });

            select.addEventListener('change', function() {
                const nextMap = (block.field_map && typeof block.field_map === 'object' && !Array.isArray(block.field_map))
                    ? { ...block.field_map }
                    : {};
                const nextVal = String(select.value || '').trim();
                if (nextVal) {
                    nextMap[slot.key] = nextVal;
                } else {
                    delete nextMap[slot.key];
                }
                if (Object.keys(nextMap).length > 0) {
                    block.field_map = nextMap;
                } else {
                    delete block.field_map;
                }
                if (block.props && block.props.field_map !== undefined) {
                    delete block.props.field_map;
                }
                const nextCount = Object.keys(nextMap).length;
                if (nextCount > 0) {
                    countBadge.textContent = t('pages.field_map_active_count').replace('{count}', String(nextCount));
                    countBadge.classList.remove('hidden');
                } else {
                    countBadge.classList.add('hidden');
                }
                onUpdate();
            });

            slotWrap.appendChild(lbl);
            slotWrap.appendChild(select);
            body.appendChild(slotWrap);
        });

        card.appendChild(headerBtn);
        card.appendChild(body);
        mountEl.appendChild(card);
    }

    const API_KIND_ALIASES = {
        article: 'article', articles: 'article',
        micro: 'micro', micros: 'micro',
        dataset: 'dataset', datasets: 'dataset',
        feed: 'feed', feeds: 'feed',
        media: 'media', medias: 'media',
        backlink: 'backlinks', backlinks: 'backlinks',
        related: 'related', prev: 'prev', next: 'next', prev_next: 'prev_next'
    };

    const API_PARAMS_BY_KIND = {
        article: ['limit', 'sort', 'category', 'tag', 'locale', 'page', 'offset', 'slug', 'id', 'pick'],
        micro: ['limit', 'sort', 'progress', 'category', 'tag', 'locale', 'page', 'offset', 'slug', 'id', 'pick'],
        dataset: ['collection', 'schema', 'limit', 'sort', 'page', 'offset', 'slug', 'id', 'pick'],
        feed: ['types', 'dataset', 'limit', 'category', 'tag', 'locale', 'page', 'offset', 'pick'],
        media: ['mime', 'folder', 'limit', 'page', 'offset', 'id', 'pick'],
        backlinks: ['locale', 'limit', 'page', 'offset', 'slug', 'id', 'pick'],
        related: ['locale', 'limit', 'page', 'offset', 'slug', 'id', 'pick'],
        prev: ['locale', 'slug', 'id', 'pick'],
        next: ['locale', 'slug', 'id', 'pick'],
        prev_next: ['locale', 'slug', 'id', 'pick']
    };

    const API_PARAM_LABEL_KEYS = {
        collection: 'pages.api_assist_param_collection',
        schema: 'pages.api_assist_param_schema',
        limit: 'pages.api_assist_param_limit',
        sort: 'pages.api_assist_param_sort',
        category: 'pages.api_assist_param_category',
        tag: 'pages.api_assist_param_tag',
        progress: 'pages.api_assist_param_progress',
        locale: 'pages.api_assist_param_locale',
        page: 'pages.api_assist_param_page',
        offset: 'pages.api_assist_param_offset',
        pick: 'pages.api_assist_param_pick',
        id: 'pages.api_assist_param_id',
        slug: 'pages.api_assist_param_slug',
        types: 'pages.api_assist_param_types',
        dataset: 'pages.api_assist_param_dataset',
        mime: 'pages.api_assist_param_mime',
        folder: 'pages.api_assist_param_folder'
    };

    const API_PICK_DEFAULTS = {
        article: ['title', 'summary', 'url', 'cover_image_url', 'thumbnail_url', 'category', 'published_at', 'author'],
        micro: ['title', 'summary', 'content_html', 'progress', 'category', 'created_at'],
        media: ['public_url', 'url', 'thumbnail_url', 'title', 'file_name', 'folder'],
        feed: ['title', 'summary', 'url', 'date', 'type_label', 'kind', 'cover_image_url'],
        backlinks: ['title', 'url', 'slug', 'progress', 'locale'],
        related: ['title', 'url', 'summary', 'category', 'locale'],
        prev: ['title', 'url', 'summary', 'locale'],
        next: ['title', 'url', 'summary', 'locale'],
        prev_next: ['title', 'url', 'direction', 'locale']
    };

    function resolveDatasetTargetFromParams(usedParams, datasets) {
        const colSlug = (usedParams.get('collection') || usedParams.get('collection_slug') || '').trim();
        const schemaSlug = (usedParams.get('schema') || usedParams.get('schema_slug') || '').trim();
        const collections = datasets.collections || [];
        const schemas = datasets.schemas || [];
        if (colSlug) {
            const col = collections.find(function(c) { return c && c.slug === colSlug; });
            if (col) {
                const matchedSchema = col.schema_key ? schemas.find(function(s) { return s && s.slug === col.schema_key; }) : null;
                return {
                    fields: (Array.isArray(col.fields) && col.fields.length > 0) ? col.fields : (matchedSchema?.fields || []),
                    sample: col.sample_item || matchedSchema?.sample_item || null
                };
            }
        }
        if (schemaSlug) {
            const sch = schemas.find(function(s) { return s && s.slug === schemaSlug; });
            if (sch) return { fields: sch.fields || [], sample: sch.sample_item || null };
        }
        return null;
    }

    function parseCommittedApiSegments(segments) {
        const usedMap = new Map();
        const valid = [];
        segments.forEach(function(seg) {
            if (!seg) return;
            const eq = seg.indexOf('=');
            if (eq > 0) {
                usedMap.set(seg.slice(0, eq).trim().toLowerCase(), seg.slice(eq + 1).trim());
                valid.push(seg);
            }
        });
        return { usedMap: usedMap, validSegments: valid };
    }

    function extractApiTokenAtCaret(rawValue, caretPos, preferInlineBrace) {
        const val = String(rawValue || '');
        const caret = typeof caretPos === 'number' ? Math.max(0, Math.min(val.length, caretPos)) : val.length;
        const before = val.slice(0, caret);
        const idx = before.lastIndexOf('@api');
        if (idx < 0) return null;
        const rawToken = before.slice(idx);
        if (/[\s}\]]/.test(rawToken)) return null;
        const hasOpenBrace = idx > 0 && before[idx - 1] === '{';
        const after = val.slice(caret);
        const closeMatch = hasOpenBrace ? after.match(/^([^\s{]*)\}/) : null;
        const hasCloseBrace = Boolean(closeMatch);
        const tokenTailAfterCaret = hasCloseBrace ? closeMatch[1] : '';
        const replaceStart = hasOpenBrace ? idx - 1 : idx;
        const replaceEnd = caret + tokenTailAfterCaret.length + (hasCloseBrace ? 1 : 0);
        const isMidString = before.slice(0, replaceStart).trim().length > 0;
        const isInlineMode = hasOpenBrace || Boolean(preferInlineBrace) || isMidString;
        return {
            replaceStart: replaceStart,
            replaceEnd: replaceEnd,
            caret: caret,
            rawToken: rawToken,
            hasOpenBrace: hasOpenBrace,
            hasCloseBrace: hasCloseBrace,
            isInlineMode: isInlineMode
        };
    }

    function buildParamValueOptions(kind, paramKey, usedParams, datasets) {
        const taxonomy = datasets.siteTaxonomy || {};
        const artTax = taxonomy.articles || {};
        const microTax = taxonomy.micros || {};
        const locales = Array.isArray(datasets.supportedLocales) ? datasets.supportedLocales : [];
        const collections = (datasets.collections || []).filter(function(c) { return c && c.slug; });
        const schemas = (datasets.schemas || []).filter(function(s) { return s && s.slug; });

        if (paramKey === 'collection' || paramKey === 'collection_slug') {
            return collections.map(function(col) {
                const countBadge = col.item_count != null ? (' · ' + t('pages.api_assist_count_badge', { count: col.item_count })) : '';
                return {
                    value: col.slug,
                    label: (col.name || col.slug) + (col.schema_key ? ' [' + col.schema_key + ']' : '') + countBadge
                };
            });
        }
        if (paramKey === 'schema' || paramKey === 'schema_slug' || paramKey === 'dataset') {
            return schemas.filter(function(s) { return !s.api_only; }).map(function(s) {
                const countBadge = s.item_count != null ? (' · ' + t('pages.api_assist_count_badge', { count: s.item_count })) : '';
                return {
                    value: s.slug,
                    label: (s.title || s.slug) + countBadge
                };
            });
        }
        if (paramKey === 'limit') {
            return [
                { value: '6', label: t('pages.api_assist_limit_home') },
                { value: '10', label: t('pages.api_assist_limit_list') },
                { value: '12', label: t('pages.api_assist_limit_archive') },
                { value: '20', label: t('pages.api_assist_limit_default') },
                { value: '3', label: t('pages.api_assist_limit_home') },
                { value: '50', label: t('pages.api_assist_limit_archive') }
            ];
        }
        if (paramKey === 'sort') {
            if (kind === 'dataset') {
                return [
                    { value: 'order', label: t('pages.api_assist_sort_order_desc') },
                    { value: 'latest', label: t('pages.api_assist_sort_latest') },
                    { value: 'created', label: t('pages.api_assist_sort_created') },
                    { value: 'last_read', label: t('pages.api_assist_sort_last_read') }
                ];
            }
            return [
                { value: 'latest', label: t('pages.api_assist_sort_latest') },
                { value: 'oldest', label: t('pages.api_assist_sort_oldest') },
                { value: 'order', label: t('pages.api_assist_sort_order_asc') },
                { value: 'title', label: t('pages.api_assist_sort_title') }
            ];
        }
        if (paramKey === 'category') {
            const list = kind === 'micro'
                ? (microTax.categories || [])
                : (kind === 'feed'
                    ? Array.from(new Set([...(artTax.categories || []), ...(microTax.categories || [])]))
                    : (artTax.categories || []));
            return [{ value: ':category', label: t('pages.api_assist_val_route_cat') }].concat(
                list.map(function(c) { return { value: c, label: t('pages.api_assist_param_category') }; })
            );
        }
        if (paramKey === 'tag') {
            const list = kind === 'micro'
                ? (microTax.tags || [])
                : (kind === 'feed'
                    ? Array.from(new Set([...(artTax.tags || []), ...(microTax.tags || [])]))
                    : (artTax.tags || []));
            return [{ value: ':tag', label: t('pages.api_assist_val_route_tag') }].concat(
                list.map(function(tg) { return { value: tg, label: t('pages.api_assist_param_tag') }; })
            );
        }
        if (paramKey === 'progress') {
            const list = Array.from(new Set([...(microTax.progress || []), 'seedling', 'budding', 'evergreen']));
            return list.map(function(p) { return { value: p, label: t('pages.api_assist_param_progress') }; });
        }
        if (paramKey === 'locale') {
            return [
                { value: 'auto', label: t('pages.api_assist_val_locale_auto') },
                { value: 'all', label: t('pages.api_assist_val_locale_all') }
            ].concat(locales.map(function(loc) { return { value: loc, label: t('pages.api_assist_param_locale') }; }));
        }
        if (paramKey === 'page') {
            return [
                { value: ':page', label: t('pages.api_assist_val_route_page') },
                { value: '1', label: 'Page 1' },
                { value: '2', label: 'Page 2' }
            ];
        }
        if (paramKey === 'offset') {
            return ['0', '1', '5', '10'].map(function(v) { return { value: v, label: t('pages.api_assist_param_offset') }; });
        }
        if (paramKey === 'types') {
            const base = [
                { value: 'article,micro', label: t('pages.api_preset_feed') },
                { value: 'article', label: t('pages.api_assist_kind_article') },
                { value: 'micro', label: t('pages.api_assist_kind_micro') }
            ];
            schemas.filter(function(s) { return !s.api_only; }).slice(0, 5).forEach(function(s) {
                base.push({
                    value: 'article,micro,dataset:' + s.slug,
                    label: t('pages.api_assist_kind_dataset') + ': ' + (s.title || s.slug)
                });
            });
            return base;
        }
        if (paramKey === 'mime') {
            return ['image/', 'video/', 'audio/', 'application/pdf'].map(function(m) {
                return { value: m, label: t('pages.api_assist_param_mime') };
            });
        }
        if (paramKey === 'pick') {
            if (kind === 'dataset') {
                const dsMeta = resolveDatasetTargetFromParams(usedParams, datasets);
                const opts = [];
                const seen = new Set();
                if (dsMeta && Array.isArray(dsMeta.fields)) {
                    dsMeta.fields.forEach(function(f) {
                        if (!f || !f.key || seen.has(f.key)) return;
                        seen.add(f.key);
                        const sampleHint = dsMeta.sample && dsMeta.sample[f.key] !== undefined
                            ? (' · ' + String(dsMeta.sample[f.key]).slice(0, 24))
                            : '';
                        opts.push({ value: f.key, label: (f.label || f.key) + sampleHint });
                    });
                }
                ['title', 'summary', 'slug'].forEach(function(bk) {
                    if (!seen.has(bk)) {
                        seen.add(bk);
                        opts.push({ value: bk, label: t('pages.api_assist_param_pick') });
                    }
                });
                return opts;
            }
            return (API_PICK_DEFAULTS[kind] || ['title', 'summary']).map(function(pk) {
                return { value: pk, label: t('pages.api_assist_param_pick') };
            });
        }
        return [];
    }

    function buildApiAssistantMenuModel(tokenInfo, datasetsInput, forceAdvanceFromClick) {
        if (!tokenInfo || !tokenInfo.rawToken) return { sections: [] };
        const datasets = datasetsInput || getDatasetsData();
        const raw = tokenInfo.rawToken;
        const isInline = Boolean(tokenInfo.isInlineMode);
        const taxonomy = datasets.siteTaxonomy || {};
        const artTotal = Number(taxonomy.articles?.total || 0);
        const microTotal = Number(taxonomy.micros?.total || 0);
        const colList = (datasets.collections || []).filter(function(c) { return c && c.slug; });
        const schemaList = (datasets.schemas || []).filter(function(s) { return s && s.slug && !s.api_only; });

        const afterPrefix = raw.slice(4); // after '@api'
        const hasFirstColon = afterPrefix.startsWith(':');
        const body = hasFirstColon ? afterPrefix.slice(1) : afterPrefix;
        const sepIdx = body.search(/[:?]/);

        // Stage 1: picking source kind or preset
        if (!hasFirstColon || sepIdx === -1) {
            const filter = body.toLowerCase();
            const bareMatchedKind = API_KIND_ALIASES[filter];
            const isBareContext = bareMatchedKind === 'backlinks' || bareMatchedKind === 'related' || bareMatchedKind === 'prev' || bareMatchedKind === 'next' || bareMatchedKind === 'prev_next';
            if (hasFirstColon && isBareContext) {
                return {
                    sections: [{
                        heading: t('pages.api_assist_params_head'),
                        items: [
                            { code: '@api:' + bareMatchedKind, label: t('pages.api_assist_done'), nextExpr: '@api:' + bareMatchedKind, advanceMenu: false, closeBrace: true, isDone: true },
                            { code: ':' + bareMatchedKind + ':...', label: t('pages.api_assist_params_head'), nextExpr: '@api:' + bareMatchedKind + ':', advanceMenu: true }
                        ]
                    }]
                };
            }

            const sources = [
                { key: 'article', expr: '@api:article:', label: t('pages.api_assist_kind_article') + (artTotal ? ' · ' + t('pages.api_assist_count_badge', { count: artTotal }) : ''), advance: true },
                { key: 'micro', expr: '@api:micro:', label: t('pages.api_assist_kind_micro') + (microTotal ? ' · ' + t('pages.api_assist_count_badge', { count: microTotal }) : ''), advance: true },
                { key: 'dataset', expr: '@api:dataset:', label: t('pages.api_assist_kind_dataset') + ' · ' + t('pages.api_assist_dataset_counts', { collections: colList.length, schemas: schemaList.length }), advance: true },
                { key: 'feed', expr: '@api:feed:', label: t('pages.api_assist_kind_feed'), advance: true },
                { key: 'media', expr: '@api:media:', label: t('pages.api_assist_kind_media'), advance: true },
                { key: 'backlinks', expr: '@api:backlinks', label: t('pages.api_assist_kind_backlinks'), advance: false },
                { key: 'related', expr: '@api:related', label: t('pages.api_assist_kind_related'), advance: false },
                { key: 'prev_next', expr: '@api:prev_next', label: t('pages.api_assist_kind_prev_next'), advance: false }
            ].filter(function(s) { return !filter || s.key.includes(filter) || s.expr.toLowerCase().includes(filter); })
             .map(function(s) {
                return {
                    code: isInline ? ('{' + s.expr + '}') : s.expr,
                    label: s.label,
                    nextExpr: s.expr,
                    advanceMenu: s.advance,
                    closeBrace: !s.advance
                };
            });

            const presets = isInline ? [] : getApiProtocolSuggestions().filter(function(sug) {
                return !filter || sug.value.toLowerCase().includes(filter) || String(sug.label || '').toLowerCase().includes(filter);
            }).slice(0, 8).map(function(sug) {
                return {
                    code: sug.value,
                    label: sug.label,
                    nextExpr: sug.value,
                    advanceMenu: false,
                    closeBrace: true
                };
            });

            const sections = [];
            if (sources.length > 0) sections.push({ heading: t('pages.api_assist_sources_head'), items: sources });
            if (presets.length > 0) sections.push({ heading: t('pages.api_assist_presets_head'), items: presets });
            return { sections: sections };
        }

        // Stage 2: building params / values inside a known kind
        const rawKind = body.slice(0, sepIdx).toLowerCase();
        const kind = API_KIND_ALIASES[rawKind];
        if (!kind) return { sections: [] };
        const sepChar = body[sepIdx];
        const queryStr = body.slice(sepIdx + 1);
        const basePrefix = '@api:' + kind + sepChar;

        const segments = queryStr.split('&');
        const lastSeg = segments[segments.length - 1] || '';
        const { usedMap, validSegments } = parseCommittedApiSegments(segments.slice(0, -1));
        const committedPrefix = basePrefix + (validSegments.length > 0 ? validSegments.join('&') + '&' : '');

        // Stage 2A: typing/selecting a parameter value (`...key=partial`)
        if (lastSeg.includes('=')) {
            const eqIdx = lastSeg.indexOf('=');
            const paramKey = lastSeg.slice(0, eqIdx).trim().toLowerCase();
            const valPart = lastSeg.slice(eqIdx + 1);
            const valLower = valPart.trim().toLowerCase();
            const effectiveUsed = new Map(usedMap);
            effectiveUsed.set(paramKey, valPart.trim());
            const allOpts = buildParamValueOptions(kind, paramKey, effectiveUsed, datasets);
            const matchedOpts = allOpts.filter(function(opt) {
                return !valLower || String(opt.value).toLowerCase().includes(valLower) || String(opt.label || '').toLowerCase().includes(valLower);
            });
            const exactOpt = allOpts.find(function(opt) { return String(opt.value).toLowerCase() === valLower; });

            if ((forceAdvanceFromClick || (exactOpt && valLower !== '')) && valLower !== '') {
                const fullExpr = committedPrefix + paramKey + '=' + valPart.trim();
                const nextSections = buildNextParamSections(kind, fullExpr + '&', effectiveUsed, datasets, '', isInline, fullExpr);
                if (!forceAdvanceFromClick && matchedOpts.length > 1) {
                    nextSections.unshift({
                        heading: t('pages.api_assist_values_head', { param: paramKey }),
                        items: matchedOpts.map(function(opt) {
                            return {
                                code: opt.value,
                                label: opt.label,
                                nextExpr: committedPrefix + paramKey + '=' + opt.value,
                                advanceMenu: true,
                                closeBrace: paramKey === 'pick' && isInline
                            };
                        })
                    });
                }
                return { sections: nextSections };
            }

            if (matchedOpts.length > 0) {
                return {
                    sections: [{
                        heading: t('pages.api_assist_values_head', { param: paramKey }),
                        items: matchedOpts.map(function(opt) {
                            const nextExpr = committedPrefix + paramKey + '=' + opt.value;
                            return {
                                code: paramKey + '=' + opt.value,
                                label: opt.label,
                                nextExpr: nextExpr,
                                advanceMenu: !(paramKey === 'pick' && isInline),
                                closeBrace: paramKey === 'pick' && isInline
                            };
                        })
                    }]
                };
            }
        }

        // Stage 2B: choosing collection/schema (for dataset) or next parameter key
        const partialKey = lastSeg.trim().toLowerCase();
        const completedFull = basePrefix + validSegments.join('&');
        return {
            sections: buildNextParamSections(
                kind,
                committedPrefix,
                usedMap,
                datasets,
                partialKey,
                isInline,
                validSegments.length > 0 ? completedFull : ''
            )
        };
    }

    function buildNextParamSections(kind, appendPrefix, usedMap, datasets, partialKey, isInline, doneExpr) {
        const sections = [];
        const collections = (datasets.collections || []).filter(function(c) { return c && c.slug; });
        const schemas = (datasets.schemas || []).filter(function(s) { return s && s.slug && !s.api_only; });
        const taxonomy = datasets.siteTaxonomy || {};

        if (doneExpr) {
            sections.push({
                heading: kind.toUpperCase(),
                items: [{
                    code: isInline ? ('{' + doneExpr + '}') : doneExpr,
                    label: t('pages.api_assist_done'),
                    nextExpr: doneExpr,
                    advanceMenu: false,
                    closeBrace: true,
                    isDone: true
                }]
            });
        }

        // Dataset entry shortcuts: list existing collections & schemas directly before params
        if (kind === 'dataset' && !usedMap.has('collection') && !usedMap.has('collection_slug') && !usedMap.has('schema') && !usedMap.has('schema_slug')) {
            const colItems = collections.filter(function(col) {
                return !partialKey || col.slug.toLowerCase().includes(partialKey) || String(col.name || '').toLowerCase().includes(partialKey);
            }).map(function(col) {
                const countStr = col.item_count != null ? (' · ' + t('pages.api_assist_count_badge', { count: col.item_count })) : '';
                return {
                    code: 'collection=' + col.slug,
                    label: (col.name || col.slug) + (col.schema_key ? ' [' + col.schema_key + ']' : '') + countStr,
                    nextExpr: appendPrefix + 'collection=' + col.slug,
                    advanceMenu: true
                };
            });
            if (colItems.length > 0) sections.push({ heading: t('pages.api_assist_collections_head'), items: colItems });

            const schItems = schemas.filter(function(s) {
                return !partialKey || s.slug.toLowerCase().includes(partialKey) || String(s.title || '').toLowerCase().includes(partialKey);
            }).map(function(s) {
                const countStr = s.item_count != null ? (' · ' + t('pages.api_assist_count_badge', { count: s.item_count })) : '';
                return {
                    code: 'schema=' + s.slug,
                    label: (s.title || s.slug) + countStr,
                    nextExpr: appendPrefix + 'schema=' + s.slug,
                    advanceMenu: true
                };
            });
            if (schItems.length > 0) sections.push({ heading: t('pages.api_assist_schemas_head'), items: schItems });
        }

        const paramList = API_PARAMS_BY_KIND[kind] || ['limit', 'pick'];
        const hasDatasetCollection = usedMap.has('collection') || usedMap.has('collection_slug');
        const hasDatasetSchema = usedMap.has('schema') || usedMap.has('schema_slug');
        const paramItems = paramList.filter(function(p) {
            if (usedMap.has(p)) return false;
            if (kind === 'dataset' && (p === 'collection' || p === 'schema')) {
                if (hasDatasetCollection || hasDatasetSchema) return false;
                if (!partialKey && p === 'collection' && collections.length > 0) return false;
                if (!partialKey && p === 'schema' && schemas.length > 0) return false;
            }
            if (isInline && (p === 'page')) return false;
            return !partialKey || p.includes(partialKey);
        }).map(function(p) {
            let extraHint = '';
            if (p === 'category') {
                const cats = kind === 'micro' ? (taxonomy.micros?.categories || []) : (taxonomy.articles?.categories || []);
                if (cats.length > 0) extraHint = ' (' + t('pages.api_assist_cached_options', { count: cats.length }) + ')';
            } else if (p === 'tag') {
                const tags = kind === 'micro' ? (taxonomy.micros?.tags || []) : (taxonomy.articles?.tags || []);
                if (tags.length > 0) extraHint = ' (' + t('pages.api_assist_cached_options', { count: tags.length }) + ')';
            } else if (p === 'collection' && collections.length > 0) {
                extraHint = ' (' + t('pages.api_assist_cached_options', { count: collections.length }) + ')';
            } else if (p === 'schema' && schemas.length > 0) {
                extraHint = ' (' + t('pages.api_assist_cached_options', { count: schemas.length }) + ')';
            }
            return {
                code: p + '=',
                label: t(API_PARAM_LABEL_KEYS[p] || 'pages.api_assist_params_head') + extraHint,
                nextExpr: appendPrefix + p + '=',
                advanceMenu: true
            };
        });

        // For dataset with resolved schema, also expose JSON1 field filters
        if (kind === 'dataset') {
            const dsMeta = resolveDatasetTargetFromParams(usedMap, datasets);
            if (dsMeta && Array.isArray(dsMeta.fields)) {
                dsMeta.fields.forEach(function(f) {
                    if (!f || !f.key || usedMap.has(f.key) || !/^[a-zA-Z0-9_]{1,64}$/.test(f.key)) return;
                    if (partialKey && !f.key.toLowerCase().includes(partialKey)) return;
                    paramItems.push({
                        code: f.key + '=',
                        label: t('pages.api_assist_param_field_filter', { label: f.label || f.key }),
                        nextExpr: appendPrefix + f.key + '=',
                        advanceMenu: true
                    });
                });
            }
        }

        if (paramItems.length > 0) {
            sections.push({ heading: t('pages.api_assist_params_head'), items: paramItems });
        }
        return sections;
    }

    function attachApiProtocolSuggest(inputEl, onSelectVal, opts) {
        const preferInlineBrace = Boolean(opts && opts.preferInlineBrace);
        const wrapper = document.createElement('div');
        wrapper.className = 'relative w-full';
        const menu = document.createElement('div');
        menu.className = 'hidden absolute left-0 right-0 top-full mt-1 z-30 bg-[var(--admin-surface)] border border-[var(--admin-accent-border)] rounded-xl shadow-xl py-1 max-h-72 overflow-y-auto';

        let flatItems = [];
        let activeIdx = -1;

        function highlightRow(nextIdx) {
            if (!flatItems.length) { activeIdx = -1; return; }
            activeIdx = ((nextIdx % flatItems.length) + flatItems.length) % flatItems.length;
            const rows = menu.querySelectorAll('[data-api-opt-idx]');
            rows.forEach(function(r) {
                const idx = Number(r.getAttribute('data-api-opt-idx'));
                r.classList.toggle('bg-[var(--admin-accent-soft)]', idx === activeIdx);
            });
        }

        function applyChoice(item, tokenInfo) {
            const val = String(inputEl.value || '');
            const before = val.slice(0, tokenInfo.replaceStart);
            const after = val.slice(tokenInfo.replaceEnd);
            let inserted = item.nextExpr;
            let caretOffset = before.length + inserted.length;
            if (tokenInfo.isInlineMode) {
                inserted = '{' + item.nextExpr + '}';
                caretOffset = item.closeBrace
                    ? before.length + inserted.length
                    : before.length + inserted.length - 1;
            }
            inputEl.value = before + inserted + after;
            try { inputEl.setSelectionRange(caretOffset, caretOffset); } catch {}
            onSelectVal(inputEl.value);
            if (item.advanceMenu) {
                renderSuggestions(true);
            } else {
                menu.classList.add('hidden');
                flatItems = [];
                activeIdx = -1;
            }
        }

        function renderSuggestions(forceAdvanceFromClick) {
            const caret = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : String(inputEl.value || '').length;
            const tokenInfo = extractApiTokenAtCaret(inputEl.value, caret, preferInlineBrace);
            if (!tokenInfo) {
                menu.classList.add('hidden');
                flatItems = [];
                activeIdx = -1;
                return;
            }
            const model = buildApiAssistantMenuModel(tokenInfo, getDatasetsData(), Boolean(forceAdvanceFromClick));
            menu.innerHTML = '';
            flatItems = [];
            activeIdx = -1;
            if (!model.sections.length) {
                menu.classList.add('hidden');
                return;
            }

            model.sections.forEach(function(sec) {
                const hd = document.createElement('div');
                hd.className = 'px-3 pt-1.5 pb-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--admin-text-muted)] border-t first:border-t-0 border-[var(--admin-border)]';
                hd.textContent = sec.heading;
                menu.appendChild(hd);

                sec.items.forEach(function(item) {
                    const itemIdx = flatItems.length;
                    flatItems.push(item);
                    const row = document.createElement('div');
                    row.setAttribute('data-api-opt-idx', String(itemIdx));
                    row.className = 'px-3 py-1.5 hover:bg-[var(--admin-accent-soft)] cursor-pointer flex items-center justify-between gap-2 text-xs transition-colors';
                    const valSpan = document.createElement('span');
                    valSpan.className = 'font-mono font-bold truncate ' + (item.isDone ? 'text-emerald-600 dark:text-emerald-400' : 'text-[var(--admin-accent-text)]');
                    valSpan.textContent = item.isDone ? ('✓ ' + item.code) : item.code;
                    const lblSpan = document.createElement('span');
                    lblSpan.className = 'text-[11px] text-[var(--admin-text-muted)] truncate shrink-0 max-w-[55%] text-right';
                    lblSpan.textContent = item.label;
                    row.appendChild(valSpan);
                    row.appendChild(lblSpan);
                    row.onmousedown = function(ev) {
                        ev.preventDefault();
                        applyChoice(item, tokenInfo);
                    };
                    menu.appendChild(row);
                });
            });
            menu.classList.remove('hidden');
        }

        inputEl.addEventListener('input', function() { renderSuggestions(false); });
        inputEl.addEventListener('focus', function() { renderSuggestions(false); });
        inputEl.addEventListener('click', function() { renderSuggestions(false); });
        inputEl.addEventListener('keydown', function(ev) {
            if (ev.isComposing || ev.keyCode === 229) return;
            if (menu.classList.contains('hidden') || flatItems.length === 0) return;
            if (ev.key === 'ArrowDown') {
                ev.preventDefault();
                highlightRow(activeIdx + 1);
            } else if (ev.key === 'ArrowUp') {
                ev.preventDefault();
                highlightRow(activeIdx <= 0 ? flatItems.length - 1 : activeIdx - 1);
            } else if (ev.key === 'Enter' && activeIdx >= 0 && flatItems[activeIdx]) {
                ev.preventDefault();
                const caret = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : String(inputEl.value || '').length;
                const tokenInfo = extractApiTokenAtCaret(inputEl.value, caret, preferInlineBrace);
                if (tokenInfo) applyChoice(flatItems[activeIdx], tokenInfo);
            } else if (ev.key === 'Escape') {
                menu.classList.add('hidden');
            }
        });
        inputEl.addEventListener('blur', function() { setTimeout(function() { menu.classList.add('hidden'); }, 150); });
        wrapper.appendChild(inputEl);
        wrapper.appendChild(menu);
        return wrapper;
    }

    function evaluateFieldVisibleWhen(rule, props) {
        if (!rule) return true;
        const p = props && typeof props === 'object' ? props : {};
        const matchSingle = function(actual, expected) {
            if (expected === '*') {
                if (typeof actual === 'boolean') return actual === true;
                if (Array.isArray(actual)) return actual.length > 0;
                return actual !== undefined && actual !== null && String(actual).trim() !== '';
            }
            if (typeof expected === 'boolean') {
                const boolActual = actual === true || actual === 'true' || actual === 1 || actual === '1';
                return boolActual === expected;
            }
            if (Array.isArray(expected)) {
                return expected.some(function(item) { return String(actual ?? '') === String(item); });
            }
            if (expected && typeof expected === 'object') {
                if ('not' in expected) return !matchSingle(actual, expected.not);
                if ('in' in expected) return matchSingle(actual, expected.in);
                if ('eq' in expected) return matchSingle(actual, expected.eq);
            }
            return String(actual ?? '') === String(expected);
        };

        if (typeof rule === 'string') {
            const trimmed = rule.trim();
            if (!trimmed) return true;
            const negated = trimmed.startsWith('!');
            const expr = negated ? trimmed.slice(1).trim() : trimmed;
            const colonIdx = expr.indexOf(':');
            if (colonIdx === -1) {
                const hit = matchSingle(p[expr], '*');
                return negated ? !hit : hit;
            }
            const key = expr.slice(0, colonIdx).trim();
            const rawVal = expr.slice(colonIdx + 1).trim();
            let expected;
            if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
                expected = rawVal.slice(1, -1).split(',').map(function(s) { return s.trim(); }).filter(Boolean);
            } else if (rawVal === 'true') {
                expected = true;
            } else if (rawVal === 'false') {
                expected = false;
            } else {
                expected = rawVal;
            }
            const hit = matchSingle(p[key], expected);
            return negated ? !hit : hit;
        }

        if (typeof rule === 'object') {
            return Object.keys(rule).every(function(k) {
                return matchSingle(p[k], rule[k]);
            });
        }
        return true;
    }

    function createBlockFieldsBody(block, schema, rawOnUpdate, _compName, fieldsSubset) {
        const body = document.createElement('div');
        body.className = 'grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-1';
        const blockProps = ensureBlockDefaultProps(block, schema);
        const conditionalEntries = [];
        const syncConditionalFields = function() {
            conditionalEntries.forEach(function(entry) {
                const visible = evaluateFieldVisibleWhen(entry.rule, block.props || blockProps);
                const cl = entry.el && entry.el.classList;
                if (!cl) return;
                if (typeof cl.toggle === 'function') {
                    cl.toggle('hidden', !visible);
                } else if (visible && typeof cl.remove === 'function') {
                    cl.remove('hidden');
                } else if (!visible && typeof cl.add === 'function') {
                    cl.add('hidden');
                }
            });
        };
        body.__syncConditionalFields = syncConditionalFields;
        const onUpdate = function() {
            syncConditionalFields();
            if (typeof rawOnUpdate === 'function') rawOnUpdate();
        };

        const fields = Array.isArray(fieldsSubset) ? fieldsSubset : (schema.fields || []);
        if (fields.length === 0) {
            const tip = document.createElement('div');
            tip.className = 'col-span-full text-[11px] text-[var(--admin-text-muted)] italic py-1';
            tip.textContent = t('pages.comp_no_props_tip');
            body.appendChild(tip);
            return body;
        }

        fields.forEach(function(field) {
            const fieldKey = field.key || field.name || field.id;
            if (!fieldKey) return;
            const fieldLabel = field.label || field.title || field.name || fieldKey;
            const fieldVal = blockProps[fieldKey] !== undefined ? blockProps[fieldKey] : (field.default !== undefined ? field.default : '');
            const widget = field.widget || field.type || 'text';

            const fieldBox = document.createElement('div');
            fieldBox.className = ((widget === 'textarea' || widget === 'markdown') ? 'col-span-full ' : '') + 'space-y-1.5';
            const visRule = field.visible_when !== undefined ? field.visible_when : field.visibility;
            if (visRule !== undefined && visRule !== null && visRule !== '') {
                conditionalEntries.push({ el: fieldBox, rule: visRule });
            }

            const labelBox = document.createElement('div');
            labelBox.className = 'flex items-center justify-between';
            const label = document.createElement('label');
            label.className = 'block text-xs font-medium text-[var(--admin-text-muted)]';
            label.textContent = fieldLabel;
            labelBox.appendChild(label);
            if (widget === 'markdown') {
                const mdBadge = document.createElement('span');
                mdBadge.className = 'px-1.5 py-0.5 rounded bg-[var(--admin-accent-soft)] border border-[var(--admin-accent-border)] text-[10px] font-mono font-bold text-[var(--admin-accent-text)]';
                mdBadge.textContent = 'Markdown';
                labelBox.appendChild(mdBadge);
            }

            fieldBox.appendChild(labelBox);

            if (widget === 'markdown') {
                const mdArea = document.createElement('textarea');
                mdArea.rows = 8;
                mdArea.className = 'walnut-quiet-input w-full rounded-lg p-3 text-xs font-mono text-[var(--admin-text)] outline-none resize-y leading-relaxed';
                mdArea.placeholder = field.placeholder || '# Markdown...';
                mdArea.value = typeof fieldVal === 'object' ? JSON.stringify(fieldVal) : String(fieldVal ?? '');
                mdArea.oninput = function(e) {
                    blockProps[fieldKey] = e.target.value;
                    block.props = blockProps;
                    onUpdate();
                };
                fieldBox.appendChild(attachApiProtocolSuggest(mdArea, function(v) {
                    blockProps[fieldKey] = v;
                    block.props = blockProps;
                    onUpdate();
                }, { preferInlineBrace: true }));
            } else if (widget === 'textarea') {
                const textarea = document.createElement('textarea');
                textarea.rows = 2;
                textarea.className = 'walnut-quiet-input w-full rounded-lg p-2.5 text-xs text-[var(--admin-text)] outline-none resize-y leading-relaxed';
                textarea.placeholder = field.placeholder || 'Enter text or @api:dataset:... / @api:micro:...';
                textarea.value = typeof fieldVal === 'object' ? JSON.stringify(fieldVal) : String(fieldVal ?? '');
                textarea.oninput = function(e) {
                    blockProps[fieldKey] = e.target.value;
                    block.props = blockProps;
                    onUpdate();
                };
                fieldBox.appendChild(attachApiProtocolSuggest(textarea, function(v) {
                    blockProps[fieldKey] = v;
                    block.props = blockProps;
                    onUpdate();
                }));
            } else if (widget === 'switch' || widget === 'boolean') {
                const switchWrapper = document.createElement('div');
                switchWrapper.className = 'flex items-center space-x-2.5 h-8 px-3 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg';
                const isChecked = fieldVal === true || fieldVal === 'true' || fieldVal === 1;

                const switchBtn = document.createElement('button');
                switchBtn.type = 'button';
                switchBtn.className = 'relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ' + (isChecked ? 'bg-[var(--admin-accent)]' : 'bg-[var(--admin-border)]');
                const switchDot = document.createElement('span');
                switchDot.className = 'pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ' + (isChecked ? 'translate-x-4' : 'translate-x-0');
                switchBtn.appendChild(switchDot);

                const switchStatus = document.createElement('span');
                switchStatus.className = 'text-xs text-[var(--admin-text)] font-semibold';
                switchStatus.textContent = isChecked ? t('pages.switch_enabled') : t('pages.switch_disabled');

                switchBtn.onclick = function() {
                    const current = blockProps[fieldKey] === true || blockProps[fieldKey] === 'true' || blockProps[fieldKey] === 1;
                    const next = !current;
                    blockProps[fieldKey] = next;
                    block.props = blockProps;
                    switchBtn.className = 'relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ' + (next ? 'bg-[var(--admin-accent)]' : 'bg-[var(--admin-border)]');
                    switchDot.className = 'pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ' + (next ? 'translate-x-4' : 'translate-x-0');
                    switchStatus.textContent = next ? t('pages.switch_enabled') : t('pages.switch_disabled');
                    onUpdate();
                };

                switchWrapper.appendChild(switchBtn);
                switchWrapper.appendChild(switchStatus);
                fieldBox.appendChild(switchWrapper);
            } else if (widget === 'number') {
                const numInput = document.createElement('input');
                numInput.type = 'number';
                numInput.className = 'walnut-quiet-input w-full h-8 rounded-lg px-2.5 text-xs font-mono text-[var(--admin-text)] outline-none';
                numInput.value = String(fieldVal !== undefined && fieldVal !== '' ? fieldVal : 0);
                numInput.oninput = function(e) {
                    blockProps[fieldKey] = Number(e.target.value);
                    block.props = blockProps;
                    onUpdate();
                };
                fieldBox.appendChild(numInput);
            } else if ((widget === 'select' || Array.isArray(field.options)) && Array.isArray(field.options) && field.options.length > 0) {
                const select = document.createElement('edge-select');
                select.className = 'w-full h-8 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-2.5 text-xs font-medium text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)] block';
                field.options.forEach(function(opt) {
                    const optEl = document.createElement('option');
                    const val = opt && typeof opt === 'object' ? (opt.value !== undefined ? opt.value : opt.label) : opt;
                    const text = opt && typeof opt === 'object' ? (opt.label || opt.name || String(val)) : String(opt);
                    optEl.setAttribute('value', String(val));
                    optEl.textContent = text;
                    if (String(fieldVal) === String(val)) {
                        optEl.setAttribute('selected', 'selected');
                    }
                    select.appendChild(optEl);
                });
                select.addEventListener('change', function() {
                    blockProps[fieldKey] = select.value;
                    block.props = blockProps;
                    onUpdate();
                });
                fieldBox.appendChild(select);
            } else if (widget === 'list' || widget === 'array' || field.type === 'array' || Array.isArray(fieldVal)) {
                fieldBox.className = 'col-span-full space-y-2';
                const isApiString = typeof blockProps[fieldKey] === 'string' && blockProps[fieldKey].trim().startsWith('@api:');

                if (!isApiString && !Array.isArray(blockProps[fieldKey])) {
                    blockProps[fieldKey] = Array.isArray(fieldVal) ? [...fieldVal] : [];
                }

                const arrayHead = document.createElement('div');
                arrayHead.className = 'flex items-center justify-between pb-1 flex-wrap gap-2';
                const currentCount = Array.isArray(blockProps[fieldKey]) ? blockProps[fieldKey].length : 0;
                const leftMeta = document.createElement('div');
                leftMeta.className = 'flex items-center space-x-2';
                const lblEl = document.createElement('label');
                lblEl.className = 'block text-xs font-bold text-[var(--admin-text)]';
                lblEl.textContent = fieldLabel;
                const badgeEl = document.createElement('span');
                badgeEl.className = 'text-[10px] font-mono text-[var(--admin-text-muted)] bg-[var(--admin-chrome)] border border-[var(--admin-border)] px-1.5 py-0.5 rounded items-count-badge';
                badgeEl.textContent = isApiString ? t('pages.api_dynamic_source') : (currentCount + ' ' + t('pages.items_unit'));
                leftMeta.appendChild(lblEl);
                leftMeta.appendChild(badgeEl);
                arrayHead.appendChild(leftMeta);

                const rightControls = document.createElement('div');
                rightControls.className = 'flex items-center space-x-1.5';

                const apiModeBtn = document.createElement('button');
                apiModeBtn.type = 'button';
                apiModeBtn.className = 'inline-flex items-center space-x-1 h-7 px-2.5 rounded-lg bg-[var(--admin-chrome)] hover:bg-[var(--admin-surface-hover)] border border-[var(--admin-border)] text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] text-[11px] font-mono font-medium transition cursor-pointer';
                apiModeBtn.textContent = isApiString ? t('pages.switch_static_list') : t('pages.switch_to_api');

                const addBtn = document.createElement('button');
                addBtn.type = 'button';
                addBtn.className = 'inline-flex items-center space-x-1 h-7 px-2.5 rounded-lg bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] border border-[var(--admin-border)] text-[var(--admin-text)] text-xs font-medium transition cursor-pointer ' + (isApiString ? 'hidden' : '');
                addBtn.innerHTML = '<span class="material-symbols-outlined text-[14px]">add</span><span>' + t('pages.add_item') + '</span>';

                rightControls.appendChild(apiModeBtn);
                rightControls.appendChild(addBtn);
                arrayHead.appendChild(rightControls);
                fieldBox.innerHTML = '';
                fieldBox.appendChild(arrayHead);

                const itemsContainer = document.createElement('div');
                itemsContainer.className = 'space-y-2';

                const resolveExplicitSubFields = (f) => {
                    if (Array.isArray(f.item_schema) && f.item_schema.length > 0) return f.item_schema;
                    if (Array.isArray(f.item_fields) && f.item_fields.length > 0) return f.item_fields;
                    if (Array.isArray(f.item_schema?.fields) && f.item_schema.fields.length > 0) return f.item_schema.fields;
                    if (Array.isArray(f.item_fields?.fields) && f.item_fields.fields.length > 0) return f.item_fields.fields;
                    return [];
                };
                const explicitSubFields = resolveExplicitSubFields(field);
                const DEFAULT_LINK_FIELDS = [
                    { key: 'text', label: t('pages.link_text'), placeholder: t('pages.link_text'), type: 'text' },
                    { key: 'url', label: t('pages.link_url'), placeholder: '/', type: 'text' }
                ];
                const collectDynamicKeys = (list) => {
                    const keys = [];
                    const seen = new Set();
                    (Array.isArray(list) ? list : []).forEach(function(it) {
                        if (it && typeof it === 'object' && !Array.isArray(it)) {
                            Object.keys(it).forEach(function(k) {
                                if (!seen.has(k)) {
                                    seen.add(k);
                                    keys.push(k);
                                }
                            });
                        }
                    });
                    return keys;
                };
                const inferFieldType = (val) => {
                    if (typeof val === 'boolean') return 'boolean';
                    if (typeof val === 'number') return 'number';
                    if (typeof val === 'object' && val !== null) return 'json';
                    return 'text';
                };

                function renderListItems() {
                    itemsContainer.innerHTML = '';
                    const countBadge = fieldBox.querySelector('.items-count-badge');
                    const curVal = blockProps[fieldKey];

                    if (typeof curVal === 'string' && curVal.trim().startsWith('@api:')) {
                        if (countBadge) countBadge.textContent = t('pages.api_binding_active');
                        addBtn.classList.add('hidden');
                        apiModeBtn.textContent = t('pages.switch_static_list');
                        const apiInput = document.createElement('input');
                        apiInput.type = 'text';
                        apiInput.className = 'w-full h-8 bg-[var(--admin-accent-soft)] border border-[var(--admin-accent-border)] rounded-lg px-2.5 text-xs font-mono text-[var(--admin-accent-text)] outline-none focus:border-[var(--admin-accent)]';
                        apiInput.placeholder = t('pages.api_placeholder');
                        apiInput.value = curVal;
                        const mapMount = document.createElement('div');
                        apiInput.oninput = function(e) {
                            blockProps[fieldKey] = e.target.value;
                            block.props = blockProps;
                            renderFieldMappingPanel(mapMount, block, schema, e.target.value, onUpdate);
                            onUpdate();
                        };
                        itemsContainer.appendChild(attachApiProtocolSuggest(apiInput, function(v) {
                            blockProps[fieldKey] = v;
                            block.props = blockProps;
                            renderFieldMappingPanel(mapMount, block, schema, v, onUpdate);
                            onUpdate();
                        }));
                        itemsContainer.appendChild(mapMount);
                        renderFieldMappingPanel(mapMount, block, schema, curVal, onUpdate);
                        return;
                    }

                    addBtn.classList.remove('hidden');
                    apiModeBtn.textContent = t('pages.switch_to_api');
                    const itemsList = Array.isArray(curVal) ? curVal : [];
                    if (countBadge) countBadge.textContent = `${itemsList.length} ` + t('pages.items_unit');

                    if (itemsList.length === 0) {
                        const emptyTip = document.createElement('div');
                        emptyTip.className = 'text-center py-3 px-3 rounded-xl border border-dashed border-[var(--admin-border)] text-[11px] text-[var(--admin-text-muted)]';
                        emptyTip.textContent = t('pages.empty_items_tip');
                        itemsContainer.appendChild(emptyTip);
                        return;
                    }

                    const dynKeys = collectDynamicKeys(itemsList);
                    const hasCustomDynamicKeys = explicitSubFields.length === 0 && dynKeys.some(function(k) { return k !== 'text' && k !== 'url'; });

                    itemsList.forEach(function(item, idx) {
                        const isObjItem = typeof item === 'object' && item !== null && !Array.isArray(item);
                        let rowSubFields = explicitSubFields;
                        if (rowSubFields.length === 0) {
                            if (hasCustomDynamicKeys && isObjItem) {
                                const objKeys = Object.keys(item);
                                const keysToUse = objKeys.length > 0 ? objKeys : dynKeys;
                                rowSubFields = keysToUse.map(function(k) {
                                    return { key: k, label: k, placeholder: k, type: inferFieldType(item[k]) };
                                });
                            } else {
                                rowSubFields = DEFAULT_LINK_FIELDS;
                            }
                        }

                        const useCardLayout = isObjItem && rowSubFields.length > 2;
                        const row = document.createElement('div');
                        row.className = useCardLayout
                            ? 'p-2.5 rounded-xl bg-[var(--admin-chrome)]/60 border border-[var(--admin-border)] space-y-2'
                            : 'min-h-9 flex items-center space-x-2 px-1 py-1 border-b border-[var(--admin-border)] last:border-b-0';

                        const idxBadge = document.createElement('span');
                        idxBadge.className = 'w-5 h-5 rounded bg-[var(--admin-chrome)] border border-[var(--admin-border)] text-[var(--admin-text-muted)] text-[10px] font-mono font-bold flex items-center justify-center shrink-0';
                        idxBadge.textContent = String(idx + 1);

                        const delBtn = document.createElement('button');
                        delBtn.type = 'button';
                        delBtn.className = 'p-1 text-[var(--admin-text-muted)] hover:text-rose-500 rounded hover:bg-rose-50 dark:hover:bg-rose-950/50 transition cursor-pointer shrink-0';
                        delBtn.title = t('pages.delete_item');
                        delBtn.innerHTML = '<span class="material-symbols-outlined text-[15px]">delete</span>';
                        delBtn.onclick = function() {
                            itemsList.splice(idx, 1);
                            block.props = blockProps;
                            renderListItems();
                            onUpdate();
                        };

                        if (useCardLayout) {
                            const cardHead = document.createElement('div');
                            cardHead.className = 'flex items-center justify-between';
                            cardHead.appendChild(idxBadge);
                            cardHead.appendChild(delBtn);
                            row.appendChild(cardHead);
                        } else {
                            row.appendChild(idxBadge);
                        }

                        if (isObjItem) {
                            const fieldsGrid = useCardLayout ? document.createElement('div') : row;
                            if (useCardLayout) fieldsGrid.className = 'grid grid-cols-1 sm:grid-cols-2 gap-2';

                            rowSubFields.forEach(function(sf) {
                                const sfKey = sf.key || sf.name;
                                if (!sfKey) return;
                                const sfType = sf.widget || sf.type || inferFieldType(item[sfKey]);
                                const sfLabel = sf.label || sfKey;
                                const sfVal = item[sfKey];

                                let controlEl;
                                if (sfType === 'boolean' || sfType === 'switch') {
                                    const wrap = document.createElement('label');
                                    wrap.className = (useCardLayout ? 'h-7 px-2 ' : 'px-2 h-7 shrink-0 ') + 'inline-flex items-center space-x-1.5 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg text-xs text-[var(--admin-text)] cursor-pointer';
                                    const cb = document.createElement('input');
                                    cb.type = 'checkbox';
                                    cb.className = 'w-3.5 h-3.5 rounded accent-[var(--admin-accent)] cursor-pointer';
                                    cb.checked = sfVal === true || sfVal === 'true' || sfVal === 1;
                                    cb.onchange = function(e) {
                                        item[sfKey] = Boolean(e.target.checked);
                                        block.props = blockProps;
                                        onUpdate();
                                    };
                                    const txt = document.createElement('span');
                                    txt.className = 'truncate font-medium';
                                    txt.textContent = sfLabel;
                                    wrap.appendChild(cb);
                                    wrap.appendChild(txt);
                                    controlEl = wrap;
                                } else if (sfType === 'textarea' && useCardLayout) {
                                    const ta = document.createElement('textarea');
                                    ta.rows = 2;
                                    ta.placeholder = sf.placeholder || sfLabel;
                                    ta.title = sfLabel;
                                    ta.className = 'w-full bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-2 py-1.5 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)] resize-y leading-relaxed';
                                    ta.value = (typeof sfVal === 'object' && sfVal !== null) ? JSON.stringify(sfVal) : String(sfVal ?? '');
                                    ta.oninput = function(e) {
                                        item[sfKey] = e.target.value;
                                        block.props = blockProps;
                                        onUpdate();
                                    };
                                    controlEl = ta;
                                } else {
                                    const subInput = document.createElement('input');
                                    subInput.type = sfType === 'number' ? 'number' : 'text';
                                    subInput.placeholder = sf.placeholder || sfLabel;
                                    subInput.title = sfLabel;
                                    subInput.className = (useCardLayout ? 'w-full ' : 'flex-1 min-w-[90px] ') + 'h-7 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-2 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)] ' + (sfType === 'json' || sfType === 'url' || sfType === 'image' ? 'font-mono' : 'font-medium');
                                    const isComplex = typeof sfVal === 'object' && sfVal !== null;
                                    subInput.value = isComplex ? JSON.stringify(sfVal) : String(sfVal ?? '');
                                    subInput.oninput = function(e) {
                                        const raw = e.target.value;
                                        if (sfType === 'number') {
                                            item[sfKey] = raw === '' ? '' : Number(raw);
                                        } else if (sfType === 'json' || (isComplex && (raw.trim().startsWith('{') || raw.trim().startsWith('[')))) {
                                            try {
                                                item[sfKey] = JSON.parse(raw);
                                            } catch {
                                                item[sfKey] = raw;
                                            }
                                        } else {
                                            item[sfKey] = raw;
                                        }
                                        block.props = blockProps;
                                        onUpdate();
                                    };
                                    controlEl = subInput;
                                }

                                if (useCardLayout) {
                                    const cell = document.createElement('div');
                                    cell.className = (sfType === 'textarea' || sfType === 'json') ? 'sm:col-span-2 space-y-1' : 'space-y-1';
                                    if (sfType !== 'boolean' && sfType !== 'switch') {
                                        const cellLbl = document.createElement('label');
                                        cellLbl.className = 'block text-[10px] font-bold text-[var(--admin-text-muted)] truncate';
                                        cellLbl.textContent = sfLabel;
                                        cell.appendChild(cellLbl);
                                    }
                                    cell.appendChild(controlEl);
                                    fieldsGrid.appendChild(cell);
                                } else {
                                    row.appendChild(controlEl);
                                }
                            });

                            if (useCardLayout) row.appendChild(fieldsGrid);
                        } else {
                            const valInput = document.createElement('input');
                            valInput.type = 'text';
                            valInput.placeholder = field.placeholder || t('pages.input_content_ph');
                            valInput.className = 'flex-1 h-7 bg-[var(--admin-canvas)] border border-[var(--admin-border)] rounded-lg px-2 text-xs text-[var(--admin-text)] outline-none focus:border-[var(--admin-accent)]';
                            valInput.value = String(item ?? '');
                            valInput.oninput = function(e) {
                                itemsList[idx] = e.target.value;
                                block.props = blockProps;
                                onUpdate();
                            };
                            row.appendChild(valInput);
                        }

                        if (!useCardLayout) row.appendChild(delBtn);
                        itemsContainer.appendChild(row);
                    });
                }

                apiModeBtn.onclick = function() {
                    if (typeof blockProps[fieldKey] === 'string' && blockProps[fieldKey].trim().startsWith('@api:')) {
                        blockProps[fieldKey] = [];
                        delete block.field_map;
                        if (blockProps.field_map !== undefined) delete blockProps.field_map;
                    } else {
                        blockProps[fieldKey] = (typeof field.default === 'string' && field.default.trim().startsWith('@api:'))
                            ? field.default.trim()
                            : '@api:dataset:collection=projects&limit=6';
                    }
                    block.props = blockProps;
                    renderListItems();
                    onUpdate();
                };

                addBtn.onclick = function() {
                    if (!Array.isArray(blockProps[fieldKey])) blockProps[fieldKey] = [];
                    const itemsList = blockProps[fieldKey];
                    let newItem = {};
                    if (explicitSubFields.length > 0) {
                        explicitSubFields.forEach(function(sf) {
                            const sfKey = sf.key || sf.name;
                            if (!sfKey) return;
                            newItem[sfKey] = sf.default !== undefined ? sf.default : (sf.type === 'boolean' ? false : '');
                        });
                    } else {
                        const dynKeys = collectDynamicKeys(itemsList);
                        if (dynKeys.some(function(k) { return k !== 'text' && k !== 'url'; })) {
                            dynKeys.forEach(function(k) { newItem[k] = ''; });
                        } else {
                            newItem = { text: t('pages.new_link'), url: '/' };
                        }
                    }
                    itemsList.push(newItem);
                    block.props = blockProps;
                    renderListItems();
                    onUpdate();
                };

                renderListItems();
                fieldBox.appendChild(itemsContainer);
            } else if (widget === 'image' || (widget === 'url' && /image|logo|cover|icon|avatar|banner/i.test(fieldKey))) {
                const imgWrap = document.createElement('div');
                imgWrap.className = 'flex items-center space-x-2';
                const inputId = 'prop-input-' + Math.random().toString(36).slice(2, 8);
                const textInput = document.createElement('input');
                textInput.id = inputId;
                textInput.type = 'text';
                textInput.placeholder = field.placeholder || t('pages.logo_asset_ph');
                textInput.className = 'walnut-quiet-input flex-1 h-8 rounded-lg px-2.5 text-xs text-[var(--admin-text)] outline-none font-mono';
                textInput.value = String(fieldVal ?? '');

                const previewImg = document.createElement('img');
                previewImg.className = 'w-8 h-8 rounded-lg object-contain bg-[var(--admin-chrome)] border border-[var(--admin-border)] shrink-0 ' + (textInput.value ? '' : 'hidden');
                previewImg.src = textInput.value || '';
                previewImg.onerror = function() { previewImg.classList.add('hidden'); };

                function syncImgPreview(val) {
                    if (val && val.trim()) {
                        previewImg.src = val.trim();
                        previewImg.classList.remove('hidden');
                    } else {
                        previewImg.classList.add('hidden');
                        previewImg.src = '';
                    }
                }

                textInput.oninput = function(e) {
                    blockProps[fieldKey] = e.target.value;
                    block.props = blockProps;
                    syncImgPreview(e.target.value);
                    onUpdate();
                };
                const pickBtn = document.createElement('button');
                pickBtn.type = 'button';
                pickBtn.className = 'h-8 px-2.5 bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] border border-[var(--admin-border)] rounded-lg text-[var(--admin-text-muted)] hover:text-[var(--admin-text)] text-xs font-medium flex items-center space-x-1 shrink-0 cursor-pointer transition';
                pickBtn.innerHTML = '<span class="material-symbols-outlined text-[15px]">perm_media</span>';
                pickBtn.title = t('pages.pick_from_media');
                pickBtn.onclick = function() {
                    if (window.openMediaPickerForInput) {
                        window.openMediaPickerForInput(inputId);
                        textInput.addEventListener('change', function() {
                            blockProps[fieldKey] = textInput.value;
                            block.props = blockProps;
                            syncImgPreview(textInput.value);
                            onUpdate();
                        }, { once: true });
                    }
                };
                imgWrap.appendChild(previewImg);
                imgWrap.appendChild(textInput);
                imgWrap.appendChild(pickBtn);
                fieldBox.appendChild(imgWrap);
            } else {
                const isDataSourceField = fieldKey === 'items' || fieldKey === 'backlinks'
                    || (typeof fieldVal === 'string' && fieldVal.trim().startsWith('@api:'));
                if (isDataSourceField) {
                    fieldBox.className = 'col-span-full space-y-1.5';
                }
                const textInput = document.createElement('input');
                textInput.type = 'text';
                textInput.placeholder = field.placeholder || '';
                textInput.className = 'walnut-quiet-input w-full h-8 rounded-lg px-2.5 text-xs text-[var(--admin-text)] outline-none ' + (widget === 'url' ? 'font-mono' : '');
                textInput.value = String(fieldVal ?? '');
                const mapMount = document.createElement('div');
                textInput.oninput = function(e) {
                    blockProps[fieldKey] = e.target.value;
                    block.props = blockProps;
                    if (String(e.target.value || '').trim().startsWith('@api:dataset:')) {
                        fieldBox.className = 'col-span-full space-y-1.5';
                    }
                    renderFieldMappingPanel(mapMount, block, schema, e.target.value, onUpdate);
                    onUpdate();
                };
                fieldBox.appendChild(attachApiProtocolSuggest(textInput, function(v) {
                    blockProps[fieldKey] = v;
                    block.props = blockProps;
                    if (String(v || '').trim().startsWith('@api:dataset:')) {
                        fieldBox.className = 'col-span-full space-y-1.5';
                    }
                    renderFieldMappingPanel(mapMount, block, schema, v, onUpdate);
                    onUpdate();
                }));
                fieldBox.appendChild(mapMount);
                renderFieldMappingPanel(mapMount, block, schema, String(fieldVal ?? ''), onUpdate);
            }

            body.appendChild(fieldBox);
        });

        syncConditionalFields();
        return body;
    }

    function createBlockCustomJsPane(block, onUpdate) {
        if (!block.props || typeof block.props !== 'object') {
            block.props = block.data && typeof block.data === 'object' ? { ...block.data } : {};
        }
        const wrap = document.createElement('div');
        wrap.className = 'space-y-2 pt-1';

        const hint = document.createElement('p');
        hint.className = 'text-[11px] text-[var(--admin-text-muted)] leading-relaxed';
        hint.textContent = t('pages.comp_custom_js_hint');
        wrap.appendChild(hint);

        const textarea = document.createElement('textarea');
        textarea.rows = 6;
        textarea.spellcheck = false;
        textarea.className = 'w-full bg-[var(--admin-canvas)] text-[var(--admin-text)] border border-[var(--admin-border)] rounded-xl p-3 text-xs font-mono outline-none focus:border-[var(--admin-accent)] resize-y leading-relaxed';
        textarea.placeholder = t('pages.comp_custom_js_ph');
        textarea.value = typeof block.props.custom_js === 'string' ? block.props.custom_js : '';
        textarea.oninput = function(e) {
            block.props.custom_js = e.target.value;
            onUpdate();
        };
        wrap.appendChild(textarea);
        return wrap;
    }

    window.__EDGE_RUNTIME__ = window.__EDGE_RUNTIME__ || {};
    window.__EDGE_RUNTIME__.pageEditorFields = {
        createBlockFieldsBody,
        createBlockCustomJsPane,
        evaluateFieldVisibleWhen
    };
    window.__WALNUT_API_SUGGEST__ = {
        extractApiTokenAtCaret,
        buildApiAssistantMenuModel,
        attachApiProtocolSuggest
    };
})();
