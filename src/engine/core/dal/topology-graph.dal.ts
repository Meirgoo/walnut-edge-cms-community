import type { D1Database } from '@cloudflare/workers-types';
import { normalizeLocaleCode } from '../locale-utils';
import { normalizeTaxonomySlug, extractApiProtocolReferences } from '../../../shared/content-rules';

export function resolveTopologyEntityMergeKey(type: string, slug?: string | null, fallbackId?: string): string {
    if (type !== 'page' && type !== 'article') return String(fallbackId || slug || '');
    const raw = String(slug || '').trim();
    const norm = raw === '/' ? '/' : raw.replace(/^\/+|\/+$/g, '').toLowerCase();
    return norm ? `${type}:${norm}` : String(fallbackId || '');
}

export function resolveTopologyRouteNodeId(route: { id?: string | null; path?: string | null }): string {
    if (route.id) return String(route.id);
    const p = String(route.path || '/');
    return `route_${p === '/' ? 'root' : p.replace(/^\/+/, '').replace(/[\/\-]/g, '_')}`;
}

export interface TopologyRouteInput {
    id?: string | null;
    path: string;
    entity_type?: string | null;
    entity_id?: string | null;
    locale?: string | null;
    translation_group_id?: string | null;
    title?: string | null;
    status_code?: number | null;
    is_dirty?: number | null;
    created_at?: string | null;
}

export interface TopologyRouteTargetRef {
    id: string;
    type: string;
    translationGroupId?: string | null;
}

export interface CollapsedTopologyRouteGroup<R extends TopologyRouteInput = TopologyRouteInput> {
    canonicalId: string;
    primary: { route: R; routeId: string; target?: TopologyRouteTargetRef; effTgId: string };
    members: Array<{ route: R; routeId: string; target?: TopologyRouteTargetRef; effTgId: string }>;
}

/**
 * Collapse multilingual routes sharing a translation group or merged target entity into one primary-locale route node.
 */
export function collapseTopologyRouteGroups<R extends TopologyRouteInput>(
    routes: R[],
    defaultLocale: string,
    resolveTarget: (route: R) => TopologyRouteTargetRef | undefined
): { groups: CollapsedTopologyRouteGroup<R>[]; routeIdToCanonicalId: Map<string, string> } {
    const n = routes.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };
    const unite = (a: number, b: number) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
    };

    const entries = routes.map((route) => {
        const target = resolveTarget(route);
        const routeId = resolveTopologyRouteNodeId(route);
        const effTgId = String(route.translation_group_id || target?.translationGroupId || '').trim().toLowerCase();
        return { route, routeId, target, effTgId };
    });

    const tgIndex = new Map<string, number>();
    const targetIndex = new Map<string, number>();
    for (let i = 0; i < n; i++) {
        const e = entries[i];
        const family = e.route.entity_type === 'article' ? 'article' : 'page';
        if (e.effTgId) {
            const tgKey = `${family}:${e.effTgId}`;
            const prev = tgIndex.get(tgKey);
            if (prev !== undefined) unite(prev, i);
            else tgIndex.set(tgKey, i);
        }
        if (e.target?.id) {
            const prev = targetIndex.get(e.target.id);
            if (prev !== undefined) unite(prev, i);
            else targetIndex.set(e.target.id, i);
        }
    }

    const buckets = new Map<number, typeof entries>();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        const list = buckets.get(root);
        if (list) list.push(entries[i]);
        else buckets.set(root, [entries[i]]);
    }

    const defLocNorm = normalizeLocaleCode(defaultLocale || 'zh-CN');
    const defLocLower = defLocNorm.toLowerCase();
    const groups: CollapsedTopologyRouteGroup<R>[] = [];
    const routeIdToCanonicalId = new Map<string, string>();

    for (const members of buckets.values()) {
        members.sort((a, b) => {
            const aDef = normalizeLocaleCode(a.route.locale || defLocNorm).toLowerCase() === defLocLower ? 0 : 1;
            const bDef = normalizeLocaleCode(b.route.locale || defLocNorm).toLowerCase() === defLocLower ? 0 : 1;
            if (aDef !== bDef) return aDef - bDef;
            const aOk = Number(a.route.status_code ?? 200) === 200 ? 0 : 1;
            const bOk = Number(b.route.status_code ?? 200) === 200 ? 0 : 1;
            if (aOk !== bOk) return aOk - bOk;
            const aPath = String(a.route.path || '');
            const bPath = String(b.route.path || '');
            if (aPath.length !== bPath.length) return aPath.length - bPath.length;
            const cmpPath = aPath.localeCompare(bPath);
            if (cmpPath !== 0) return cmpPath;
            return a.routeId.localeCompare(b.routeId);
        });
        const primary = members[0];
        for (const m of members) {
            routeIdToCanonicalId.set(m.routeId, primary.routeId);
        }
        groups.push({ canonicalId: primary.routeId, primary, members });
    }

    return { groups, routeIdToCanonicalId };
}

export interface ImpactGraphNode {
    id: string;
    slug: string;
    title: string;
    type: 'route' | 'page' | 'article' | 'micro' | 'dataset' | string;
    layer: 'route' | 'content' | 'data' | string;
    level: number;
    path?: string;
    status?: string;
    progress?: string | null;
    summary?: string | null;
    heat?: number;
    is_dirty?: boolean;
    translation_group_id?: string | null;
    locales?: string[];
    entity_type?: string | null;
    entity_id?: string | null;
    created_at?: string | null;
}

export interface ImpactGraphRelation {
    source_id: string;
    source_title: string;
    source_slug: string;
    source_type: string;
    target_id?: string | null;
    target_slug: string;
    target_title?: string | null;
    target_type?: string | null;
    relation_type: 'route_binds' | 'wiki_link' | 'dataset_ref' | 'parent_child' | 'translation' | 'data_source' | string;
}

export async function findSiteImpactAnalysisGraph(
    db: D1Database,
    siteId: string
): Promise<{ nodes: ImpactGraphNode[]; relations: ImpactGraphRelation[] }> {
    const [routesBatch, entityBatch, relBatch, siteBatch] = await db.batch([
        db.prepare(`SELECT id, path, entity_type, entity_id, locale, translation_group_id, title, status_code, is_dirty, created_at FROM site_routes WHERE site_id = ? AND entity_type IN ('home', 'page', 'article', 'redirect') ORDER BY priority DESC, path ASC`).bind(siteId),
        db.prepare(`SELECT p.id, p.slug, p.locale, p.title, 'page' as type, 'page' as layer, 1 as level, p.status, p.metadata, pv.content_raw as content_raw, NULL as progress, p.translation_group_id, NULL as schema_slug, p.created_at FROM pages p LEFT JOIN entity_versions pv ON p.current_version_id = pv.id AND pv.entity_type = 'page' WHERE p.site_id = ? AND p.deleted_at IS NULL UNION ALL SELECT id, slug, locale, title, 'article', 'article', 1, status, metadata, NULL as content_raw, progress, translation_group_id, NULL as schema_slug, created_at FROM articles WHERE site_id = ? AND deleted_at IS NULL UNION ALL SELECT id, slug, NULL as locale, title, 'micro', 'micro', 2, status, metadata, NULL as content_raw, progress, NULL as translation_group_id, NULL as schema_slug, created_at FROM micros WHERE site_id = ? AND deleted_at IS NULL UNION ALL SELECT id, slug, NULL as locale, title, 'dataset', 'dataset', 2, status, metadata, NULL as content_raw, NULL, NULL as translation_group_id, schema_slug, created_at FROM datasets WHERE site_id = ? AND deleted_at IS NULL`).bind(siteId, siteId, siteId, siteId),
        db.prepare(`SELECT source_id, source_type, target_id, target_type, target_slug, relation_type FROM content_relations WHERE site_id = ? ORDER BY created_at DESC`).bind(siteId),
        db.prepare(`SELECT default_locale FROM sites WHERE id = ? LIMIT 1`).bind(siteId)
    ]);
    const routesRes = { results: (routesBatch.results || []) as any[] };
    const entityRes = { results: (entityBatch.results || []) as any[] };
    const relRes = { results: (relBatch.results || []) as any[] };
    const defaultLocale = normalizeLocaleCode((siteBatch.results?.[0] as { default_locale?: string } | undefined)?.default_locale || 'zh-CN');
    const defaultLocaleLower = defaultLocale.toLowerCase();

    const nodes: ImpactGraphNode[] = [], relations: ImpactGraphRelation[] = [], nodeMap = new Map<string, ImpactGraphNode>();
    const seenRelations = new Set<string>();
    const indexNode = (n: ImpactGraphNode) => {
        nodes.push(n);
        nodeMap.set(n.id, n);
        if (n.slug) { nodeMap.set(n.slug, n); nodeMap.set(n.slug.toLowerCase(), n); }
    };
    const addRel = (srcId: string, srcTitle: string, srcSlug: string, srcType: string, tgt: { id: string; title: string; slug: string; type: string }, relType: string) => {
        if (!srcId || !tgt.id || srcId === tgt.id) return;
        const edgeKey = `${srcId}::${tgt.id}::${relType}`;
        if (seenRelations.has(edgeKey)) return;
        seenRelations.add(edgeKey);
        relations.push({ source_id: srcId, source_title: srcTitle, source_slug: srcSlug, source_type: srcType, target_id: tgt.id, target_title: tgt.title, target_slug: tgt.slug, target_type: tgt.type, relation_type: relType });
    };

    const datasetHubs = new Map<string, { schemaSlug: string; count: number }>();
    const microHubs = new Map<string, { category: string; count: number; firstId: string }>();
    let totalMicroCount = 0;

    const contentBuckets = new Map<string, Array<{ item: any; parsedMeta: any }>>();
    for (const item of entityRes.results || []) {
        const type = item.type;
        let parsedMeta: any = {};
        if (item.metadata && typeof item.metadata === 'string') {
            try { parsedMeta = JSON.parse(item.metadata) || {}; } catch {}
        }
        if (type === 'dataset') {
            const schemaSlug = String(item.schema_slug || parsedMeta.schema_slug || parsedMeta.schema || item.slug || 'default').trim();
            const cur = datasetHubs.get(schemaSlug) || { schemaSlug, count: 0 };
            cur.count++;
            datasetHubs.set(schemaSlug, cur);
            continue;
        }
        if (type === 'micro') {
            totalMicroCount++;
            const rawCategory = String(parsedMeta.category || 'default').trim() || 'default';
            const catKey = normalizeTaxonomySlug(rawCategory) || 'default';
            const cur = microHubs.get(catKey) || { category: rawCategory, count: 0, firstId: item.id };
            cur.count++;
            microHubs.set(catKey, cur);
            continue;
        }
        // Collapse localized or differently-grouped translations sharing the same (type, slug) into one node.
        const mergeKey = resolveTopologyEntityMergeKey(type, item.slug, item.id);
        const list = contentBuckets.get(mergeKey);
        if (list) list.push({ item, parsedMeta });
        else contentBuckets.set(mergeKey, [{ item, parsedMeta }]);
    }

    for (const group of contentBuckets.values()) {
        group.sort((a, b) => {
            const aDef = normalizeLocaleCode(a.item.locale || defaultLocale).toLowerCase() === defaultLocaleLower ? 0 : 1;
            const bDef = normalizeLocaleCode(b.item.locale || defaultLocale).toLowerCase() === defaultLocaleLower ? 0 : 1;
            if (aDef !== bDef) return aDef - bDef;
            const aPub = a.item.status === 'published' ? 0 : 1;
            const bPub = b.item.status === 'published' ? 0 : 1;
            if (aPub !== bPub) return aPub - bPub;
            const cmpCreated = String(a.item.created_at || '').localeCompare(String(b.item.created_at || ''));
            if (cmpCreated !== 0) return cmpCreated;
            return String(a.item.id || '').localeCompare(String(b.item.id || ''));
        });
        const primary = group[0];
        const primaryItem = primary.item;
        const type = primaryItem.type;
        let totalHeat = 0;
        let anyDirty = false;
        let anyPublished = false;
        const localeSet = new Set<string>();
        let mergedSummary = typeof primary.parsedMeta.summary === 'string' ? primary.parsedMeta.summary : '';
        let mergedTgId = primaryItem.translation_group_id || null;
        for (const entry of group) {
            totalHeat += Number(entry.parsedMeta.heat || entry.parsedMeta.views || entry.parsedMeta.visits || 0);
            const st = entry.item.status;
            if (st === 'draft' || st === 'dirty' || st === 'pending') anyDirty = true;
            if (st === 'published') anyPublished = true;
            if (entry.item.locale) localeSet.add(normalizeLocaleCode(entry.item.locale));
            if (!mergedSummary && typeof entry.parsedMeta.summary === 'string' && entry.parsedMeta.summary) {
                mergedSummary = entry.parsedMeta.summary;
            }
            if (!mergedTgId && entry.item.translation_group_id) {
                mergedTgId = entry.item.translation_group_id;
            }
        }
        const canonicalNode: ImpactGraphNode = {
            id: primaryItem.id,
            slug: primaryItem.slug,
            title: primaryItem.title || primaryItem.slug,
            type,
            layer: primaryItem.layer,
            level: primaryItem.level,
            path: type === 'article' ? `/${primaryItem.slug}` : primaryItem.slug,
            status: anyPublished ? 'published' : (primaryItem.status || 'published'),
            progress: primaryItem.progress,
            summary: mergedSummary,
            heat: totalHeat,
            is_dirty: anyDirty,
            translation_group_id: mergedTgId,
            locales: localeSet.size > 0 ? Array.from(localeSet) : undefined,
            created_at: primaryItem.created_at || null
        };
        indexNode(canonicalNode);
        for (const entry of group) {
            nodeMap.set(entry.item.id, canonicalNode);
        }
    }

    for (const { schemaSlug, count } of datasetHubs.values()) {
        indexNode({
            id: `hub_dataset_${schemaSlug}`,
            slug: schemaSlug,
            title: `📦 ${schemaSlug} (${count})`,
            type: 'dataset',
            layer: 'dataset',
            level: 2,
            path: `/admin/datasets/collection/${encodeURIComponent(schemaSlug)}`,
            status: 'published',
            heat: count
        });
    }
    for (const [catKey, { category, count, firstId }] of microHubs.entries()) {
        indexNode({
            id: `hub_micro_${catKey}`,
            slug: catKey,
            title: `🗂️ ${category} (${count})`,
            type: 'micro',
            layer: 'micro',
            level: 2,
            path: count === 1 ? `/admin/micros/edit/${encodeURIComponent(firstId)}` : `/admin/micros?category=${encodeURIComponent(category)}`,
            status: 'published',
            heat: count,
            entity_type: count === 1 ? 'micro' : null,
            entity_id: count === 1 ? firstId : null
        });
    }
    const resolveRouteTarget = (r: any): ImpactGraphNode | undefined => {
        if (r.entity_id) {
            const direct = nodeMap.get(r.entity_id);
            if (direct) return direct;
        }
        const rawPath = String(r.path || '/');
        if (rawPath === '/' || rawPath === '') {
            return nodeMap.get('/') || nodeMap.get('home') || nodeMap.get('index') || nodeMap.get('page_home');
        }
        const clean = rawPath.replace(/^\/+/, '');
        const stripped = clean.replace(/^[a-z]{2}(?:-[a-z0-9]{2,4})?\//i, '');
        return nodeMap.get(clean) || nodeMap.get(rawPath) || (stripped !== clean ? nodeMap.get(stripped) : undefined);
    };
    const { groups: routeGroups } = collapseTopologyRouteGroups(
        routesRes.results || [],
        defaultLocale,
        (r) => {
            const tgt = resolveRouteTarget(r);
            return tgt ? { id: tgt.id, type: tgt.type, translationGroupId: tgt.translation_group_id } : undefined;
        }
    );
    for (const grp of routeGroups) {
        const { primary, members } = grp;
        const r = primary.route;
        const primaryTarget = primary.target ? nodeMap.get(primary.target.id) : undefined;
        const anyDirty = members.some(m => m.route.is_dirty === 1);
        const routeLocales = Array.from(new Set(members.map(m => normalizeLocaleCode(m.route.locale || defaultLocale)).filter(Boolean)));
        const routeNode: ImpactGraphNode = {
            id: grp.canonicalId,
            slug: r.path,
            title: r.title || r.path,
            type: 'route',
            layer: 'route',
            level: 0,
            path: r.path,
            status: String(r.status_code || 200),
            is_dirty: anyDirty,
            heat: 0,
            translation_group_id: primary.effTgId || null,
            locales: routeLocales.length > 0 ? routeLocales : undefined,
            entity_type: primaryTarget ? primaryTarget.type : (r.entity_type || null),
            entity_id: primaryTarget ? primaryTarget.id : (r.entity_id || null),
            created_at: r.created_at || null
        };
        indexNode(routeNode);
        for (const m of members) {
            nodeMap.set(m.routeId, routeNode);
            if (m.target) {
                const targetNode = nodeMap.get(m.target.id);
                if (targetNode) {
                    addRel(routeNode.id, r.path, r.path, 'route', targetNode, 'route_binds');
                }
            }
        }
    }
    for (const r of relRes.results || []) {
        const s = nodeMap.get(r.source_id);
        const t = (r.target_id ? nodeMap.get(r.target_id) : undefined) || (r.target_slug ? (nodeMap.get(r.target_slug) || nodeMap.get(r.target_slug.toLowerCase())) : undefined);
        if (t) addRel(s?.id || r.source_id, s?.title || r.source_id, s?.slug || r.source_id, s?.type || r.source_type, t, r.relation_type || 'wiki_link');
    }

    const tgMap = new Map<string, ImpactGraphNode[]>();
    for (const it of entityRes.results || []) {
        const n = it.translation_group_id && nodeMap.get(it.id);
        if (n) {
            const scopedKey = `${it.type}:${it.translation_group_id}`;
            const list = tgMap.get(scopedKey) || [];
            if (!list.includes(n)) {
                list.push(n);
                tgMap.set(scopedKey, list);
            }
        }
    }
    for (const g of tgMap.values()) {
        for (let i = 0; i < g.length; i++)
            for (let j = i + 1; j < g.length; j++)
                addRel(g[i].id, g[i].title, g[i].slug, g[i].type, g[j], 'translation');
    }

    for (const it of entityRes.results || []) {
        if (it.type !== 'page' || (!it.metadata && !it.content_raw)) continue;
        const pageNode = nodeMap.get(it.id);
        if (!pageNode) continue;
        const mStr = `${typeof it.content_raw === 'string' ? it.content_raw : ''}\n${typeof it.metadata === 'string' ? it.metadata : JSON.stringify(it.metadata || {})}`;
        const linkMicroHub = (rawCat: string) => {
            const catNorm = rawCat ? normalizeTaxonomySlug(rawCat) : '';
            if (catNorm) {
                const hub = nodeMap.get(`hub_micro_${catNorm}`);
                if (hub) addRel(pageNode.id, pageNode.title, pageNode.slug, pageNode.type, hub, 'data_source');
            } else if (totalMicroCount > 0) {
                let allHub = nodeMap.get('hub_micro_all');
                if (!allHub) {
                    allHub = {
                        id: 'hub_micro_all',
                        slug: 'all',
                        title: `🗂️ * (${totalMicroCount})`,
                        type: 'micro',
                        layer: 'micro',
                        level: 2,
                        path: '/admin/micros',
                        status: 'published',
                        heat: totalMicroCount
                    };
                    indexNode(allHub);
                }
                addRel(pageNode.id, pageNode.title, pageNode.slug, pageNode.type, allHub, 'data_source');
            }
        };
        for (const ref of extractApiProtocolReferences(mStr)) {
            for (const sch of ref.datasetTargets) {
                const hub = nodeMap.get(`hub_dataset_${sch}`) || nodeMap.get(sch);
                if (hub) addRel(pageNode.id, pageNode.title, pageNode.slug, pageNode.type, hub, 'data_source');
            }
            if (ref.kind === 'micro') {
                linkMicroHub((ref.params.get('category') || '').trim());
            } else if (ref.kind === 'feed') {
                const typesVal = (ref.params.get('types') || '').toLowerCase();
                if (!typesVal || typesVal.includes('micro')) {
                    linkMicroHub((ref.params.get('category') || '').trim());
                }
            }
        }
    }

    return { nodes, relations };
}
