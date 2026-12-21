import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../../types';
import { resolveSitePublicName } from './sites.dal';
import { buildLocalizedRoutePath, normalizeLocaleCode, parseUtcDate } from '../i18n';
import { normalizeTaxonomySlug } from '../../../shared/content-rules';
import { buildAbsoluteUrl, resolveEffectiveDomain } from '../url';
import { parseJson, escapeXml, normalizeSitemapChangefreq } from '../utils';
import { isRestrictedAccess, normalizeContentVisibility, buildPublicAccessSqlPredicate, buildPageTypeNotInSqlPredicate, buildRobotsIndexableSqlPredicate } from './content-common';
import { processThemeMarkdownComponents, renderMarkdownToHtml } from '../../render/markdown-parser';
import { resolveWikiTargetsForMarkdown } from '../../render/block-renderer';
import { parseApiProtocolQuery } from '../../render/api-protocol';
import { normalizeRoutePath } from './route-fallback.dal';
import { buildThemePriorityOrderSql, findPublishedTheme } from './themes.dal';
import { buildUpsertSiteRouteStatement, getOrBuildSiteCacheIndex, type SiteCacheIndex } from './cache-index.dal';

function pickMaxTimestamp(a?: string | null, b?: string | null): string | undefined {
    const cleanA = typeof a === 'string' ? a.trim() : '';
    const cleanB = typeof b === 'string' ? b.trim() : '';
    if (!cleanA) return cleanB || undefined;
    if (!cleanB) return cleanA;
    const msA = parseUtcDate(cleanA)?.getTime() ?? NaN;
    const msB = parseUtcDate(cleanB)?.getTime() ?? NaN;
    if (Number.isNaN(msA)) return cleanB;
    if (Number.isNaN(msB)) return cleanA;
    return msB > msA ? cleanB : cleanA;
}

function collectApiQueriesFromValue(val: unknown, out: Set<string>): void {
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (/^@api:/i.test(trimmed)) out.add(trimmed);
        return;
    }
    if (Array.isArray(val)) {
        for (const item of val) collectApiQueriesFromValue(item, out);
        return;
    }
    if (val && typeof val === 'object') {
        for (const v of Object.values(val)) collectApiQueriesFromValue(v, out);
    }
}

function extractPageBlocksList(contentRaw?: string | null): any[] {
    const trimmed = typeof contentRaw === 'string' ? contentRaw.trim() : '';
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && Array.isArray(parsed.blocks)) return parsed.blocks;
        } catch {}
    }
    return [];
}

function normalizeTagSet(rawTags: unknown): Set<string> {
    const out = new Set<string>();
    const list = Array.isArray(rawTags)
        ? rawTags
        : (typeof rawTags === 'string' ? rawTags.split(',') : []);
    for (const item of list) {
        const clean = normalizeTaxonomySlug(String(item ?? '').trim());
        if (clean) out.add(clean);
    }
    return out;
}

async function enrichSitemapIndexLastmods(
    db: D1Database,
    site: Site,
    index: SiteCacheIndex
): Promise<SiteCacheIndex> {
    const entries = Object.entries(index);
    if (entries.length === 0) return index;

    const nowIso = new Date().toISOString();
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const defaultLocale = site.default_locale || 'zh-CN';

    const [artRes, pageRes, microRes, dsRes, themeRes, mediaRes, routeDepRes] = await db.batch([
        db.prepare(`
            SELECT id, slug, locale, progress, visibility, metadata, updated_at, published_at, created_at
            FROM articles
            WHERE site_id = ? AND status = 'published'
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)
              AND deleted_at IS NULL
        `).bind(site.id, nowIso),
        db.prepare(`
            SELECT p.id, p.slug, p.locale, p.metadata, p.updated_at, p.published_at, p.created_at, v.content_raw
            FROM pages p
            LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
            WHERE p.site_id = ? AND p.status = 'published'
              AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?)
              AND p.deleted_at IS NULL
        `).bind(site.id, nowIso),
        db.prepare(`
            SELECT id, slug, locale, progress, visibility, metadata, updated_at, published_at, created_at
            FROM micros
            WHERE site_id = ? AND status = 'published'
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)
              AND deleted_at IS NULL
        `).bind(site.id, nowIso),
        db.prepare(`
            SELECT d.id, d.slug, d.collection_id, d.schema_slug, d.metadata, d.updated_at, d.created_at,
                   dc.slug as collection_slug, dc.schema_key as collection_schema_key
            FROM datasets d
            LEFT JOIN dataset_collections dc ON dc.id = d.collection_id AND dc.site_id = d.site_id AND dc.deleted_at IS NULL
            WHERE d.site_id = ? AND d.status = 'published' AND d.deleted_at IS NULL
        `).bind(site.id),
        db.prepare(`
            SELECT t.metadata FROM themes t
            LEFT JOIN sites s ON s.id = ?
            WHERE t.deleted_at IS NULL
            ORDER BY ${buildThemePriorityOrderSql('s.id')}
            LIMIT 1
        `).bind(site.id),
        db.prepare(`
            SELECT id, metadata, created_at FROM media_assets
            WHERE site_id = ? AND is_public = 1 AND deleted_at IS NULL
        `).bind(site.id),
        db.prepare(`
            SELECT entity_id, dependencies_json FROM site_routes
            WHERE site_id = ? AND entity_id IS NOT NULL AND dependencies_json IS NOT NULL
        `).bind(site.id)
    ]);

    const articleById = new Map<string, string>();
    const publicArticles: Array<{
        id: string;
        slug: string;
        locale: string;
        category: string;
        progress: string;
        tags: Set<string>;
        updatedAt: string;
    }> = [];
    for (const r of (artRes.results || []) as any[]) {
        const ts = String(r.updated_at || r.published_at || r.created_at || '');
        if (r.id && ts) articleById.set(r.id, ts);
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        const vis = normalizeContentVisibility(r.visibility);
        if (vis !== 'public' || isRestrictedAccess(r.visibility)) continue;
        publicArticles.push({
            id: String(r.id || ''),
            slug: String(r.slug || '').replace(/^\/+/, '').toLowerCase(),
            locale: normalizeLocaleCode(r.locale || defaultLocale),
            category: normalizeTaxonomySlug(String(meta.category || '')),
            progress: String(r.progress || '').trim().toLowerCase(),
            tags: normalizeTagSet(meta.tags),
            updatedAt: ts
        });
    }

    const publicMicros: Array<{
        id: string;
        slug: string;
        locale: string;
        category: string;
        progress: string;
        tags: Set<string>;
        updatedAt: string;
    }> = [];
    for (const r of (microRes.results || []) as any[]) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        const vis = normalizeContentVisibility(r.visibility);
        if (vis !== 'public' || isRestrictedAccess(r.visibility)) continue;
        publicMicros.push({
            id: String(r.id || ''),
            slug: String(r.slug || '').replace(/^\/+/, '').toLowerCase(),
            locale: normalizeLocaleCode(r.locale || defaultLocale),
            category: normalizeTaxonomySlug(String(meta.category || '')),
            progress: String(r.progress || '').trim().toLowerCase(),
            tags: normalizeTagSet(meta.tags),
            updatedAt: String(r.updated_at || r.published_at || r.created_at || '')
        });
    }

    const themeMetaRow = (themeRes.results?.[0] as any)?.metadata;
    const themeMeta = parseJson<Record<string, any>>(themeMetaRow, {});
    const apiOnlySchemas = new Set<string>();
    for (const s of [...(Array.isArray(themeMeta.schemas) ? themeMeta.schemas : []), ...(Array.isArray(siteSettings.custom_schemas) ? siteSettings.custom_schemas : [])]) {
        if (s && s.api_only && (s.slug || s.type)) {
            apiOnlySchemas.add(String(s.slug || s.type).trim().toLowerCase());
        }
    }
    const compDefaultPropsBySlug = new Map<string, Record<string, any>>();
    for (const comp of (Array.isArray(themeMeta.components) ? themeMeta.components : [])) {
        const slug = String(comp?.slug || comp?.type || '').trim().toLowerCase();
        const defProps = (comp?.default_props && typeof comp.default_props === 'object') ? comp.default_props : null;
        if (slug && defProps) compDefaultPropsBySlug.set(slug, defProps);
    }

    const publicDatasets: Array<{
        id: string;
        slug: string;
        collectionSlug: string;
        schemaSlug: string;
        category: string;
        updatedAt: string;
    }> = [];
    for (const r of (dsRes.results || []) as any[]) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        const schemaSlug = String(r.schema_slug || meta.schema_slug || r.collection_schema_key || '').trim().toLowerCase();
        if (schemaSlug && apiOnlySchemas.has(schemaSlug)) continue;
        const fields = (meta.fields && typeof meta.fields === 'object') ? meta.fields : {};
        publicDatasets.push({
            id: String(r.id || ''),
            slug: String(r.slug || '').trim().toLowerCase(),
            collectionSlug: String(r.collection_slug || '').trim().toLowerCase(),
            schemaSlug,
            category: String(fields.category || meta.category || '').trim().toLowerCase(),
            updatedAt: String(r.updated_at || r.created_at || '')
        });
    }

    const publicMedia: Array<{ id: string; folder: string; updatedAt: string }> = [];
    for (const r of (mediaRes.results || []) as any[]) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        publicMedia.push({
            id: String(r.id || ''),
            folder: String(meta.folder || '').trim().toLowerCase(),
            updatedAt: String(r.created_at || '')
        });
    }

    const depsByEntityId = new Map<string, string[]>();
    for (const r of (routeDepRes.results || []) as any[]) {
        if (!r.entity_id || !r.dependencies_json) continue;
        const parsed = parseJson<string[]>(r.dependencies_json, []);
        if (Array.isArray(parsed) && parsed.length > 0) {
            const prev = depsByEntityId.get(r.entity_id) || [];
            depsByEntityId.set(r.entity_id, Array.from(new Set([...prev, ...parsed])));
        }
    }

    const pageById = new Map<string, any>();
    const pagesBySlug = new Map<string, any[]>();
    for (const r of (pageRes.results || []) as any[]) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        const rec = {
            ...r,
            _meta: meta,
            _localeNorm: normalizeLocaleCode(r.locale || defaultLocale),
            _updatedAt: String(r.updated_at || r.published_at || r.created_at || ''),
            _blocks: extractPageBlocksList(r.content_raw)
        };
        if (r.id) pageById.set(r.id, rec);
        const slugKey = normalizeRoutePath(r.slug || '/').toLowerCase();
        pagesBySlug.set(slugKey, [...(pagesBySlug.get(slugKey) || []), rec]);
    }

    const maxArticlesTs = (opts: { locale?: string; allLocales?: boolean; category?: string; tag?: string; progress?: string; idOrSlug?: string }): string | undefined => {
        const targetLoc = opts.locale ? normalizeLocaleCode(opts.locale) : '';
        let best: string | undefined;
        for (const a of publicArticles) {
            if (!opts.allLocales && targetLoc && a.locale !== targetLoc) continue;
            if (opts.idOrSlug && a.id !== opts.idOrSlug && a.slug !== opts.idOrSlug.toLowerCase()) continue;
            if (opts.category && a.category !== normalizeTaxonomySlug(opts.category)) continue;
            if (opts.progress && a.progress !== opts.progress.toLowerCase()) continue;
            if (opts.tag && !a.tags.has(normalizeTaxonomySlug(opts.tag))) continue;
            best = pickMaxTimestamp(best, a.updatedAt);
        }
        return best;
    };

    const maxMicrosTs = (opts: { locale?: string; allLocales?: boolean; category?: string; tag?: string; progress?: string; idOrSlug?: string }): string | undefined => {
        const targetLoc = opts.locale ? normalizeLocaleCode(opts.locale) : '';
        let best: string | undefined;
        for (const m of publicMicros) {
            if (!opts.allLocales && targetLoc && m.locale !== targetLoc) continue;
            if (opts.idOrSlug && m.id !== opts.idOrSlug && m.slug !== opts.idOrSlug.toLowerCase()) continue;
            if (opts.category && m.category !== normalizeTaxonomySlug(opts.category)) continue;
            if (opts.progress && m.progress !== opts.progress.toLowerCase()) continue;
            if (opts.tag && !m.tags.has(normalizeTaxonomySlug(opts.tag))) continue;
            best = pickMaxTimestamp(best, m.updatedAt);
        }
        return best;
    };

    const maxDatasetsTs = (targetSlug?: string, category?: string): string | undefined => {
        const cleanSlug = (targetSlug || '').trim().toLowerCase();
        const cleanCategory = (category || '').trim().toLowerCase();
        let best: string | undefined;
        for (const d of publicDatasets) {
            if (cleanSlug && d.collectionSlug !== cleanSlug && d.schemaSlug !== cleanSlug && d.id !== cleanSlug && d.slug !== cleanSlug) continue;
            if (cleanCategory && d.category !== cleanCategory) continue;
            best = pickMaxTimestamp(best, d.updatedAt);
        }
        return best;
    };

    const maxMediaTs = (opts: { id?: string; folder?: string }): string | undefined => {
        const cleanFolder = (opts.folder || '').trim().toLowerCase();
        let best: string | undefined;
        for (const m of publicMedia) {
            if (opts.id && m.id !== opts.id) continue;
            if (cleanFolder && m.folder !== cleanFolder) continue;
            best = pickMaxTimestamp(best, m.updatedAt);
        }
        return best;
    };

    const evalApiExpr = (expr: string, pageLocale: string): string | undefined => {
        const parsed = parseApiProtocolQuery(expr, pageLocale);
        if (!parsed) return undefined;
        const { kind, params, rawRest, hasBareValue } = parsed;
        const rawLoc = (params.get('locale') || '').trim();
        const allLocales = rawLoc === 'all';
        const effLoc = allLocales ? '' : (rawLoc && rawLoc !== 'auto' ? rawLoc : pageLocale);
        const category = params.get('category') || undefined;
        const folder = params.get('folder') || undefined;
        const tag = params.get('tag') || undefined;
        const idOrSlug = (params.get('id') || params.get('slug') || (hasBareValue ? rawRest : '') || '').replace(/^\/+/, '') || undefined;
        const progress = params.get('progress') || undefined;

        if (kind === 'article' || kind === 'related' || kind === 'prev' || kind === 'next' || kind === 'prev_next' || kind === 'backlinks') {
            return maxArticlesTs({ locale: effLoc, allLocales, category, tag, progress, idOrSlug });
        }
        if (kind === 'micro') {
            return maxMicrosTs({ locale: effLoc, allLocales, category, tag, progress, idOrSlug });
        }
        if (kind === 'dataset') {
            const targetSlug = params.get('collection') || params.get('collection_slug') || params.get('schema') || params.get('schema_slug') || (hasBareValue ? rawRest : undefined);
            return maxDatasetsTs(targetSlug, category);
        }
        if (kind === 'media') {
            return maxMediaTs({ id: params.get('id') || undefined, folder });
        }
        if (kind === 'feed') {
            const rawTypes = (params.get('types') || '').trim();
            const extraDatasets = [params.get('dataset'), params.get('datasets')]
                .filter(Boolean)
                .flatMap(v => String(v).split(',').map(s => s.trim()).filter(Boolean));
            const tokens = rawTypes
                ? rawTypes.split(',').map(s => s.trim()).filter(Boolean)
                : (extraDatasets.length > 0 ? [] : ['article', 'micro']);
            let feedMax: string | undefined;
            for (const tok of tokens) {
                const lower = tok.toLowerCase();
                if (lower === 'article' || lower === 'articles') {
                    feedMax = pickMaxTimestamp(feedMax, maxArticlesTs({ locale: effLoc, allLocales, category, tag }));
                } else if (lower === 'micro' || lower === 'micros') {
                    feedMax = pickMaxTimestamp(feedMax, maxMicrosTs({ locale: effLoc, allLocales, category, tag }));
                } else if (lower.startsWith('dataset:')) {
                    feedMax = pickMaxTimestamp(feedMax, maxDatasetsTs(tok.slice('dataset:'.length).trim(), category));
                } else if (lower === 'dataset' || lower === 'datasets') {
                    feedMax = pickMaxTimestamp(feedMax, maxDatasetsTs(undefined, category));
                }
            }
            for (const dsSlug of extraDatasets) {
                feedMax = pickMaxTimestamp(feedMax, maxDatasetsTs(dsSlug, category));
            }
            return feedMax;
        }
        return undefined;
    };

    const resolveBoundTemplatePage = (pageRec: any): any | null => {
        const meta = pageRec._meta || {};
        const ref = String(meta.template_page_id || siteSettings?.default_template_page_id || '').trim();
        if (!ref) return null;
        let tpl = pageById.get(ref) || null;
        if (!tpl) {
            const slugKey = normalizeRoutePath(ref).toLowerCase();
            const candidates = (pagesBySlug.get(slugKey) || []).filter(p => p._meta?.page_type === 'template');
            tpl = candidates.find(p => p._localeNorm === pageRec._localeNorm) || candidates[0] || null;
        } else if (tpl._localeNorm !== pageRec._localeNorm) {
            const tgId = tpl.translation_group_id;
            if (tgId) {
                for (const cand of pageById.values()) {
                    if (cand._meta?.page_type === 'template' && cand.translation_group_id === tgId && cand._localeNorm === pageRec._localeNorm) {
                        tpl = cand;
                        break;
                    }
                }
            }
        }
        return tpl && tpl.id !== pageRec.id ? tpl : null;
    };

    const collectBlockApiQueries = (blocks: any[], out: Set<string>) => {
        for (const blk of blocks) {
            if (!blk || typeof blk !== 'object') continue;
            const rawProps = (blk.props && typeof blk.props === 'object') ? blk.props : {};
            collectApiQueriesFromValue(rawProps, out);
            const compSlug = String(blk.component || '').trim().toLowerCase();
            const defProps = compDefaultPropsBySlug.get(compSlug);
            if (defProps) {
                for (const [k, v] of Object.entries(defProps)) {
                    if (rawProps[k] === undefined) {
                        collectApiQueriesFromValue(v, out);
                    }
                }
            }
        }
    };

    const updatedIndex: SiteCacheIndex = {};
    for (const [k, entry] of entries) {
        if (entry.type === 'article' && entry.entity_id && articleById.has(entry.entity_id)) {
            updatedIndex[k] = { ...entry, updated_at: articleById.get(entry.entity_id)! };
            continue;
        }
        if (entry.type === 'page' && entry.entity_id && pageById.has(entry.entity_id)) {
            const pageRec = pageById.get(entry.entity_id);
            let bestTs = pageRec._updatedAt || entry.updated_at;
            const apiExprs = new Set<string>();
            collectBlockApiQueries(pageRec._blocks, apiExprs);
            const tplPage = resolveBoundTemplatePage(pageRec);
            if (tplPage) {
                collectBlockApiQueries(tplPage._blocks, apiExprs);
            }

            if (apiExprs.size > 0) {
                for (const expr of apiExprs) {
                    bestTs = pickMaxTimestamp(bestTs, evalApiExpr(expr, pageRec._localeNorm)) || bestTs;
                }
            } else {
                const recordedDeps = depsByEntityId.get(entry.entity_id) || [];
                for (const dep of recordedDeps) {
                    if (dep === 'article:*') {
                        bestTs = pickMaxTimestamp(bestTs, maxArticlesTs({ locale: pageRec._localeNorm })) || bestTs;
                    } else if (dep === 'micro:*') {
                        bestTs = pickMaxTimestamp(bestTs, maxMicrosTs({ locale: pageRec._localeNorm })) || bestTs;
                    } else if (dep === 'feed:*') {
                        bestTs = pickMaxTimestamp(bestTs, maxArticlesTs({ locale: pageRec._localeNorm })) || bestTs;
                        bestTs = pickMaxTimestamp(bestTs, maxMicrosTs({ locale: pageRec._localeNorm })) || bestTs;
                    } else if (dep === 'media:*') {
                        bestTs = pickMaxTimestamp(bestTs, maxMediaTs({})) || bestTs;
                    } else if (dep === 'dataset:*') {
                        bestTs = pickMaxTimestamp(bestTs, maxDatasetsTs()) || bestTs;
                    } else if (dep.startsWith('dataset:')) {
                        bestTs = pickMaxTimestamp(bestTs, maxDatasetsTs(dep.slice('dataset:'.length))) || bestTs;
                    }
                }
            }
            updatedIndex[k] = { ...entry, updated_at: bestTs };
            continue;
        }
        updatedIndex[k] = entry;
    }

    return updatedIndex;
}

const escapeCdata = (val?: string | null): string =>
    String(val || '').replace(/\]\]>/g, ']]]]><![CDATA[>');

async function filterIndexForSitemap(
    db: D1Database,
    site: Site,
    index: SiteCacheIndex
): Promise<SiteCacheIndex> {
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const siteRobots = String(siteSettings?.seo?.robots || '').toLowerCase();
    if (siteRobots.includes('noindex')) return {};

    // Query only candidates containing 'noindex' in metadata JSON so sitemap excludes non-indexable entities without dropping their public 200 routes.
    const { results } = await db.prepare(`
        SELECT id, metadata FROM articles
        WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL AND metadata LIKE '%noindex%'
        UNION ALL
        SELECT id, metadata FROM pages
        WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL AND metadata LIKE '%noindex%'
    `).bind(site.id, site.id).all<{ id: string; metadata?: string | null }>();

    const noindexIds = new Set<string>();
    for (const row of results || []) {
        const meta = parseJson<Record<string, any>>(row.metadata, {});
        const robots = String(meta.robots || meta.meta_robots || '').toLowerCase();
        if (robots.includes('noindex')) noindexIds.add(row.id);
    }
    if (noindexIds.size === 0) return index;

    const excludedPaths = new Set<string>();
    for (const [pathKey, item] of Object.entries(index)) {
        if (item.entity_id && noindexIds.has(item.entity_id)) {
            excludedPaths.add(normalizeRoutePath(item.path || pathKey));
        }
    }
    const filtered: SiteCacheIndex = {};
    for (const [pathKey, item] of Object.entries(index)) {
        if (item.type && item.type !== 'article' && item.type !== 'page') continue;
        const normPath = normalizeRoutePath(item.path || pathKey);
        if (excludedPaths.has(normPath)) continue;
        if (Array.isArray(item.translations) && item.translations.length > 0) {
            const keptPeers = item.translations.filter(peer => !excludedPaths.has(normalizeRoutePath(peer.path)));
            filtered[pathKey] = { ...item, translations: keptPeers.length > 0 ? keptPeers : undefined };
        } else {
            filtered[pathKey] = item;
        }
    }
    return filtered;
}

export async function rebuildSiteSitemapRoute(
    db: D1Database,
    site: Site,
    host?: string,
    existingIndex?: SiteCacheIndex,
    persist = true
): Promise<string> {
    const rawIndex = existingIndex || await getOrBuildSiteCacheIndex(db, undefined, site.id);
    const filteredIndex = await filterIndexForSitemap(db, site, rawIndex);
    const index = await enrichSitemapIndexLastmods(db, site, filteredIndex);
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const targetHost = resolveEffectiveDomain(site.primary_domain, host);
    const xml = renderRichSitemapXml(index, site, targetHost);

    const declaredSitemapChangefreq = siteSettings?.seo?.changefreq
        ? normalizeSitemapChangefreq(siteSettings.seo.changefreq)
        : 'weekly';

    if (persist) {
        const upsertSitemapStmt = buildUpsertSiteRouteStatement(db, {
            id: `sr_${site.id}_sitemap`,
            siteId: site.id,
            path: '/sitemap.xml',
            entityType: 'sitemap',
            entityId: 'sitemap',
            locale: site.default_locale || 'zh-CN',
            title: 'Sitemap XML',
            renderedHtml: xml,
            statusCode: 200,
            visibility: 'unlisted',
            isDirty: 0,
            changefreq: declaredSitemapChangefreq,
            priority: 1.0
        });

        await upsertSitemapStmt.run();
    }
    return xml;
}

export function renderRichSitemapXml(
    index: SiteCacheIndex,
    site: Site,
    host: string
): string {
    const domain = resolveEffectiveDomain(site.primary_domain, host);
    const entries = Object.values(index);
    const xmlUrlNodes: string[] = [];
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const declaredChangefreq = siteSettings?.seo?.changefreq
        ? normalizeSitemapChangefreq(siteSettings.seo.changefreq)
        : undefined;

    for (const item of entries) {
        if (item.path === '/sitemap.xml' || (item.type && item.type !== 'article' && item.type !== 'page')) continue;
        const normPath = normalizeRoutePath(item.path);
        const loc = buildAbsoluteUrl(normPath, domain);
        const parsedMod = item.updated_at ? parseUtcDate(item.updated_at) : null;
        const lastmod = parsedMod
            ? parsedMod.toISOString().replace(/\.\d{3}Z$/, 'Z')
            : (item.updated_at ? item.updated_at.split('T')[0].split(' ')[0] : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
        const changefreq = declaredChangefreq || item.changefreq || 'weekly';
        const priority = (item.priority !== undefined ? item.priority : 0.8).toFixed(1);

        const siteDefaultLocale = site.default_locale || 'zh-CN';
        const defaultPeer = item.translations?.find(t => normalizeLocaleCode(t.locale) === normalizeLocaleCode(siteDefaultLocale));
        const xDefaultHref = normalizeLocaleCode(item.locale || siteDefaultLocale) === normalizeLocaleCode(siteDefaultLocale)
            ? loc
            : (defaultPeer ? buildAbsoluteUrl(normalizeRoutePath(defaultPeer.path), domain) : loc);
        const xhtmlLinks = (item.translations && item.translations.length > 0)
            ? [
                `    <xhtml:link rel="alternate" hreflang="${escapeXml(item.locale || siteDefaultLocale)}" href="${escapeXml(loc)}" />`,
                ...item.translations.map(t => `    <xhtml:link rel="alternate" hreflang="${escapeXml(t.locale)}" href="${escapeXml(buildAbsoluteUrl(normalizeRoutePath(t.path), domain))}" />`),
                `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(xDefaultHref)}" />`
            ]
            : [];

        const imageNodes = (item.images || []).map(img =>
            `    <image:image>\n      <image:loc>${escapeXml(buildAbsoluteUrl(img.loc, domain))}</image:loc>${img.title ? `\n      <image:title>${escapeXml(img.title)}</image:title>` : ''}\n    </image:image>`
        );

        xmlUrlNodes.push(`  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n${xhtmlLinks.join('\n')}${imageNodes.length ? (xhtmlLinks.length ? '\n' : '') + imageNodes.join('\n') : ''}\n  </url>`);
    }

    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n        xmlns:xhtml="http://www.w3.org/1999/xhtml"\n        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${xmlUrlNodes.join('\n')}\n</urlset>`.trim();
}

export async function rebuildSiteFeedRoute(
    db: D1Database,
    site: Site,
    host: string,
    format: 'xml' | 'json',
    routePath?: string,
    targetLocale?: string,
    persist = true
): Promise<string> {
    const domain = resolveEffectiveDomain(site.primary_domain, host);
    const defaultLocale = site.default_locale || 'zh-CN';
    const feedLocale = normalizeLocaleCode(targetLocale || defaultLocale) || defaultLocale;
    const isDefaultFeedLocale = normalizeLocaleCode(feedLocale) === normalizeLocaleCode(defaultLocale);
    const siteUrl = buildAbsoluteUrl(buildLocalizedRoutePath('/', feedLocale, defaultLocale), domain);
    const feedPath = routePath || buildLocalizedRoutePath(format === 'xml' ? '/feed.xml' : '/feed.json', feedLocale, defaultLocale);
    const feedUrl = buildAbsoluteUrl(feedPath, domain);

    const localeCondition = isDefaultFeedLocale
        ? `(LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?) OR a.locale IS NULL)`
        : `LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?)`;
    const nowIso = new Date().toISOString();
    const querySql = `
        SELECT a.id, a.slug, a.title, a.summary, a.visibility, a.metadata, a.published_at, a.created_at, a.updated_at,
               av.content_rendered, av.content_raw
        FROM articles a
        LEFT JOIN entity_versions av ON a.current_version_id = av.id AND av.entity_type = 'article'
        WHERE a.site_id = ?
          AND a.status = 'published'
          AND ${buildPublicAccessSqlPredicate('a', true)}
          AND (a.published_at IS NULL OR REPLACE(a.published_at, ' ', 'T') <= ?)
          AND a.deleted_at IS NULL
          AND ${buildRobotsIndexableSqlPredicate('a')}
          AND ${localeCondition}
        ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.created_at DESC
        LIMIT 20
    `;
    const [feedTheme, { results }] = await Promise.all([
        findPublishedTheme(db, site.id),
        db.prepare(querySql).bind(site.id, nowIso, feedLocale).all<{
            id: string;
            slug: string;
            title: string;
            summary: string;
            visibility?: string | null;
            metadata?: string | null;
            published_at: string;
            created_at: string;
            updated_at: string;
            content_rendered?: string;
            content_raw?: string;
        }>()
    ]);

    const items = (results || []).filter((it) => {
        const meta = parseJson<Record<string, any>>(it.metadata, {});
        if (normalizeContentVisibility(it.visibility) !== 'public') return false;
        if (isRestrictedAccess(it.visibility)) return false;
        return !String(meta.robots || meta.meta_robots || '').toLowerCase().includes('noindex');
    });
    const combinedRawMd = items
        .filter((it) => !it.content_rendered && it.content_raw)
        .map((it) => it.content_raw as string)
        .join('\n\n');
    const sharedWikiMap = combinedRawMd
        ? await resolveWikiTargetsForMarkdown(db, site.id, combinedRawMd, feedLocale, defaultLocale)
        : {};
    const renderedBodies = items.map((it) => {
        if (it.content_rendered) return it.content_rendered;
        if (it.content_raw) {
            return feedTheme?.metadata
                ? processThemeMarkdownComponents(it.content_raw, feedTheme.metadata, {
                    currentLocale: feedLocale,
                    defaultLocale,
                    targetPathMap: sharedWikiMap
                })
                : renderMarkdownToHtml(it.content_raw, {
                    currentLocale: feedLocale,
                    defaultLocale,
                    targetPathMap: sharedWikiMap
                });
        }
        return it.summary || '';
    });
    let body = '';
    const publicSiteName = resolveSitePublicName(site);
    if (format === 'json') {
        body = JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: publicSiteName,
            home_page_url: siteUrl,
            feed_url: feedUrl,
            language: feedLocale,
            items: items.map((it, idx) => ({
                id: it.id,
                url: buildAbsoluteUrl(buildLocalizedRoutePath(it.slug, feedLocale, defaultLocale), domain),
                title: it.title || '',
                summary: it.summary || '',
                content_html: renderedBodies[idx] || '',
                date_published: it.published_at || it.created_at || it.updated_at
            }))
        }, null, 2);
    } else {
        const rssItems = items.map((it, idx) => {
            const link = buildAbsoluteUrl(buildLocalizedRoutePath(it.slug, feedLocale, defaultLocale), domain);
            const fullHtml = renderedBodies[idx] || '';
            return [
                '<item>',
                `<title>${escapeXml(it.title)}</title>`,
                `<link>${escapeXml(link)}</link>`,
                `<guid isPermaLink="true">${escapeXml(link)}</guid>`,
                `<pubDate>${(parseUtcDate(it.published_at || it.created_at || it.updated_at) || new Date()).toUTCString()}</pubDate>`,
                `<description><![CDATA[${escapeCdata(it.summary || '')}]]></description>`,
                `<content:encoded><![CDATA[${escapeCdata(fullHtml)}]]></content:encoded>`,
                '</item>'
            ].join('');
        }).join('');
        const siteSettingsObj = parseJson<Record<string, any>>(site.settings, {});
        const siteDesc = siteSettingsObj?.site_description || siteSettingsObj?.description || '';
        body = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>${escapeXml(publicSiteName)}</title><link>${escapeXml(siteUrl)}</link><description>${escapeXml(siteDesc)}</description><language>${escapeXml(feedLocale)}</language><lastBuildDate>${new Date().toUTCString()}</lastBuildDate><atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />${rssItems}</channel></rss>`;
    }

    if (persist) {
        try {
            await buildUpsertSiteRouteStatement(db, {
                siteId: site.id,
                path: feedPath,
                entityType: 'page',
                title: format === 'xml' ? 'RSS Feed' : 'JSON Feed',
                renderedHtml: body,
                statusCode: 200,
                visibility: 'unlisted',
                isDirty: 0,
                changefreq: 'hourly',
                priority: 0.3
            }).run();
        } catch {}
    }
    return body;
}

export async function rebuildSiteLlmTxtRoute(
    db: D1Database,
    site: Site,
    host: string,
    routePath: '/llm.txt' | '/llms.txt' = '/llm.txt',
    persist = true
): Promise<string> {
    const domain = resolveEffectiveDomain(site.primary_domain, host);
    const siteDefaultLocale = site.default_locale || 'zh-CN';
    const nowIso = new Date().toISOString();
    const [pagesRes, articlesRes] = await db.batch([
        db.prepare(`
            SELECT id, slug, locale, visibility, title, summary, metadata
            FROM pages
            WHERE site_id = ? AND status = 'published' AND ${buildPublicAccessSqlPredicate('', true)}
              AND ${buildPageTypeNotInSqlPredicate('', ['template', 'redirect'])}
              AND ${buildRobotsIndexableSqlPredicate('')}
              AND (slug IS NULL OR slug NOT LIKE '%:%')
              AND LOWER(TRIM(slug, '/')) NOT IN ('404', '500', '503', 'maintenance')
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
            ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
            LIMIT 50
        `).bind(site.id, nowIso),
        db.prepare(`
            SELECT id, slug, locale, visibility, title, summary, metadata
            FROM articles
            WHERE site_id = ? AND status = 'published' AND ${buildPublicAccessSqlPredicate('', true)}
              AND ${buildRobotsIndexableSqlPredicate('')}
              AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
            ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
            LIMIT 50
        `).bind(site.id, nowIso)
    ]);

    const siteSettingsObj = parseJson<Record<string, any>>(site.settings, {});
    const siteRobots = String(siteSettingsObj?.seo?.robots || '').toLowerCase();
    const isSiteNoindex = siteRobots.includes('noindex');
    const isEntityNoindex = (metaObj: Record<string, any>) =>
        String(metaObj?.robots || metaObj?.meta_robots || '').toLowerCase().includes('noindex');

    const pages = isSiteNoindex
        ? []
        : ((pagesRes?.results || []) as Array<{ id: string; slug: string; locale?: string | null; visibility?: string | null; title: string; summary?: string; metadata?: string }>)
            .filter((p) => {
                const pMeta = parseJson<Record<string, any>>(p.metadata, {});
                const pType = pMeta.page_type;
                return pType !== 'template' && pType !== 'redirect' && !isRestrictedAccess(p.visibility) && !isEntityNoindex(pMeta);
            });
    const articles = isSiteNoindex
        ? []
        : ((articlesRes?.results || []) as Array<{ slug: string; locale?: string | null; visibility?: string | null; title: string; summary?: string; metadata?: string }>)
            .filter((a) => {
                const aMeta = parseJson<Record<string, any>>(a.metadata, {});
                return !isRestrictedAccess(a.visibility) && !isEntityNoindex(aMeta);
            });
    const siteDesc = siteSettingsObj?.seo?.description || siteSettingsObj?.subtitle || '';

    const lines: string[] = [`# ${resolveSitePublicName(site)}`];
    if (siteDesc) lines.push('', `> ${String(siteDesc).replace(/\r?\n/g, ' ').trim()}`);

    const formatEntry = (slug: string, title: string, summary?: string, itemLocale?: string | null, parentSlug?: string | null) => {
        const bareNorm = normalizeRoutePath(slug, parentSlug);
        const localized = buildLocalizedRoutePath(bareNorm, itemLocale || siteDefaultLocale, siteDefaultLocale);
        const url = buildAbsoluteUrl(localized, domain);
        const cleanSummary = String(summary || '').replace(/\r?\n/g, ' ').trim();
        return cleanSummary ? `- [${title || bareNorm || 'Home'}](${url}): ${cleanSummary}` : `- [${title || bareNorm || 'Home'}](${url})`;
    };

    if (pages.length > 0) {
        const pageLines = pages.map((p) => formatEntry(p.slug, p.title, p.summary, p.locale));
        lines.push('', '## Pages', ...pageLines);
    }
    if (articles.length > 0) {
        lines.push('', '## Articles', ...articles.map((a) => formatEntry(a.slug, a.title, a.summary, a.locale)));
    }
    lines.push(
        '',
        '## Feeds & Sitemap',
        `- [RSS Feed](${buildAbsoluteUrl('/rss.xml', domain)})`,
        `- [JSON Feed](${buildAbsoluteUrl('/feed.json', domain)})`,
        `- [Sitemap](${buildAbsoluteUrl('/sitemap.xml', domain)})`
    );

    const body = lines.join('\n') + '\n';
    if (persist) {
        try {
            await buildUpsertSiteRouteStatement(db, {
                siteId: site.id,
                path: routePath,
                entityType: 'page',
                title: 'LLM Site Index',
                renderedHtml: body,
                statusCode: 200,
                visibility: 'unlisted',
                isDirty: 0,
                changefreq: 'daily',
                priority: 0.3
            }).run();
        } catch {}
    }
    return body;
}

export interface SearchIndexItem {
    id: string;
    type: 'article' | 'page';
    title: string;
    summary: string;
    tags: string[];
    category: string;
    url: string;
    locale: string;
    published_at: string;
}

export async function collectPublicSearchableNodes(
    db: D1Database,
    site: Site,
    opts?: { q?: string; type?: 'article' | 'page' | 'all'; locale?: string; limit?: number; allowApiOnly?: boolean }
): Promise<SearchIndexItem[]> {
    const siteSettings = parseJson<Record<string, any>>(site.settings, {});
    const siteRobots = String(siteSettings?.seo?.robots || '').toLowerCase();
    if (siteRobots.includes('noindex')) return [];

    const nowIso = new Date().toISOString();
    const defaultLocale = site.default_locale || 'zh-CN';
    const wantType = opts?.type || 'all';
    const normLoc = opts?.locale && opts.locale !== 'all' ? normalizeLocaleCode(opts.locale).toLowerCase() : '';
    const qLower = (opts?.q || '').trim().toLowerCase().slice(0, 80);
    const maxItems = Math.max(1, Math.min(2000, opts?.limit || 2000));
    const BATCH_READ = 500;

    const fetchTable = async (table: 'articles' | 'pages', type: 'article' | 'page') => {
        if (wantType !== 'all' && wantType !== type) return [];
        const extraLike = qLower
            ? ` AND (LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(slug) LIKE ? ESCAPE '\\' OR (json_valid(metadata) AND LOWER(COALESCE(json_extract(metadata, '$.tags'), '')) LIKE ? ESCAPE '\\'))`
            : '';
        const escapedQ = qLower.replace(/[\\%_]/g, '\\$&');
        const pattern = `%${escapedQ}%`;
        const localeFilterSql = normLoc
            ? (normLoc === normalizeLocaleCode(defaultLocale).toLowerCase()
                ? ` AND (LOWER(REPLACE(COALESCE(locale, ''), '_', '-')) = ? OR locale IS NULL OR TRIM(locale) = '')`
                : ` AND LOWER(REPLACE(COALESCE(locale, ''), '_', '-')) = ?`)
            : '';
        const pageFilterSql = type === 'page'
            ? ` AND ${buildPageTypeNotInSqlPredicate('', ['template', 'redirect'])} AND (slug IS NULL OR slug NOT LIKE '%:%') AND LOWER(TRIM(slug, '/')) NOT IN ('404', '500', '503', 'maintenance')`
            : '';
        const binds: any[] = [site.id, nowIso];
        if (normLoc) binds.push(normLoc);
        if (qLower) binds.push(pattern, pattern, pattern, pattern);

        const out: SearchIndexItem[] = [];
        for (let offset = 0; out.length < maxItems; offset += BATCH_READ) {
            const take = Math.min(BATCH_READ, maxItems - out.length);
            const { results } = await db.prepare(`
                SELECT id, slug, locale, title, summary,
                       CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.tags') ELSE NULL END as tags_raw,
                       CASE WHEN json_valid(metadata) THEN COALESCE(NULLIF(TRIM(json_extract(metadata, '$.category')), ''), '') ELSE '' END as category_val,
                       published_at, created_at, updated_at
                FROM ${table}
                WHERE site_id = ? AND status = 'published'
                  AND ${buildPublicAccessSqlPredicate('', !opts?.allowApiOnly)}
                  AND ${buildRobotsIndexableSqlPredicate('')}
                  AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?)
                  AND deleted_at IS NULL${pageFilterSql}${localeFilterSql}${extraLike}
                ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
                LIMIT ? OFFSET ?
            `).bind(...binds, take, offset).all<{
                id: string; slug: string; locale?: string | null;
                title: string; summary?: string | null; tags_raw?: unknown; category_val?: string | null;
                published_at?: string | null; created_at?: string | null; updated_at: string;
            }>();
            const batchRows = results || [];
            for (const row of batchRows) {
                const itemLoc = row.locale || defaultLocale;
                let parsedTags: any = row.tags_raw;
                if (typeof parsedTags === 'string' && parsedTags.trim().startsWith('[')) {
                    parsedTags = parseJson<string[]>(parsedTags, []);
                }
                const tags: string[] = Array.isArray(parsedTags)
                    ? parsedTags.map((x: any) => String(x ?? '').trim()).filter(Boolean)
                    : (typeof parsedTags === 'string' ? parsedTags.split(',').map((s: string) => s.trim()).filter(Boolean) : []);
                const bareNorm = normalizeRoutePath(row.slug);
                out.push({
                    id: row.id,
                    type,
                    title: String(row.title || ''),
                    summary: String(row.summary || '').slice(0, 240),
                    tags,
                    category: String(row.category_val || '').trim(),
                    url: buildLocalizedRoutePath(bareNorm, itemLoc, defaultLocale),
                    locale: itemLoc,
                    published_at: String(row.published_at || row.created_at || row.updated_at || '')
                });
            }
            if (batchRows.length < take) break;
        }
        return out;
    };

    const [articles, pages] = await Promise.all([fetchTable('articles', 'article'), fetchTable('pages', 'page')]);
    const combined = [...articles, ...pages];
    if (qLower) {
        combined.sort((a, b) => {
            const aHit = a.title.toLowerCase().includes(qLower) ? 1 : 0;
            const bHit = b.title.toLowerCase().includes(qLower) ? 1 : 0;
            if (aHit !== bHit) return bHit - aHit;
            return b.published_at.localeCompare(a.published_at);
        });
    } else {
        combined.sort((a, b) => b.published_at.localeCompare(a.published_at));
    }
    return combined.slice(0, maxItems);
}

export async function rebuildSiteSearchIndexRoute(
    db: D1Database,
    site: Site,
    _host: string,
    persist = true
): Promise<string> {
    const items = await collectPublicSearchableNodes(db, site, { limit: 2000 });
    const jsonStr = JSON.stringify({
        generated_at: new Date().toISOString(),
        site_id: site.id,
        total: items.length,
        items
    });
    if (persist) {
        try {
            await buildUpsertSiteRouteStatement(db, {
                id: `sr_${site.id}_search_index`,
                siteId: site.id,
                path: '/search-index.json',
                entityType: 'page',
                title: 'Search Index',
                renderedHtml: jsonStr,
                statusCode: 200,
                visibility: 'unlisted',
                isDirty: 0,
                changefreq: 'daily',
                priority: 0.3
            }).run();
        } catch {}
    }
    return jsonStr;
}

export async function searchPublicPublishedContent(
    db: D1Database,
    site: Site,
    query: string,
    opts: { type?: 'article' | 'page' | 'all'; locale?: string; page?: number; limit?: number; allowApiOnly?: boolean } = {}
): Promise<{ items: SearchIndexItem[]; total: number }> {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return { items: [], total: 0 };
    const matched = await collectPublicSearchableNodes(db, site, {
        q: cleanQ,
        type: opts.type || 'all',
        locale: opts.locale,
        allowApiOnly: opts.allowApiOnly,
        limit: 200
    });
    const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));
    const page = Math.max(1, Number(opts.page) || 1);
    const offset = (page - 1) * limit;
    return { items: matched.slice(offset, offset + limit), total: matched.length };
}
