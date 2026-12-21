import type { D1Database } from '@cloudflare/workers-types';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../core/i18n';
import { buildContentVariantUrl } from '../core/url';
import { extractPlainSummary } from '../core/utils';
import { queryContentEntities, queryDatasetsWithJson1Filter, queryPublicMediaAssets, findSchemasBySite, findSiteById, findPublishedTheme, resolveWikiLinkTargetsMap, getNodeBacklinks, getArticleNavigationAndRelated } from '../core/dal';
import { extractWikiSlugs } from './md-core';
import {
    parseStaticApiProtocolQuery,
    collectApiDepsFromQuery,
    extractApiProtocolReferences,
    findInlineApiMatches,
    isValidApiPickField,
    type StaticParsedApiQuery,
    type InlineApiMatch
} from '../../shared/content-rules';
import { processThemeMarkdownComponents, escapeHtmlAttr, sanitizeUrlAttr } from './markdown-parser';
import { resolveLegacyCoverImageUrl } from '../../shared/legacy-adapters';

export {
    parseStaticApiProtocolQuery,
    collectApiDepsFromQuery,
    extractApiProtocolReferences,
    findInlineApiMatches,
    isValidApiPickField,
    type StaticParsedApiQuery,
    type InlineApiMatch
};

export interface FeedItem {
    kind: 'article' | 'micro' | 'dataset';
    type_label: string;
    date: string;
    title: string;
    summary: string;
    content_html?: string;
    content_raw?: string;
    url: string;
    badge: string;
    created_at: string;
    id?: string;
    category?: string;
    progress?: string;
    locale?: string;
    tags?: any;
    visibility?: string;
    cover_image_url?: string;
    author?: string;
    published_at?: string;
    updated_at?: string;
    metadata?: Record<string, any>;
    seo?: {
        title?: string;
        description?: string;
        og_image?: string;
        keywords?: any;
        robots?: string;
    };
}

function parseTimestampMs(val: unknown): number {
    if (!val) return 0;
    const raw = String(val).trim();
    const iso = raw.includes('T') || raw.endsWith('Z') ? raw : raw.replace(' ', 'T') + 'Z';
    const ts = Date.parse(iso);
    return Number.isNaN(ts) ? (Date.parse(raw) || 0) : ts;
}

function parseFeedSources(params: URLSearchParams): {
    includeArticles: boolean;
    includeMicros: boolean;
    datasetSchemas: Array<string | undefined>;
} {
    const rawTypes = (params.get('types') || '').trim();
    const extraDatasets = [params.get('dataset'), params.get('datasets')]
        .filter(Boolean)
        .join(',')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    const tokens = rawTypes
        ? rawTypes.split(',').map(s => s.trim()).filter(Boolean)
        : (extraDatasets.length > 0 ? [] : ['article', 'micro']);

    let includeArticles = false;
    let includeMicros = false;
    const schemaSet = new Set<string>();
    let includeAllDatasets = false;

    for (const token of tokens) {
        const lower = token.toLowerCase();
        if (lower === 'article' || lower === 'articles') {
            includeArticles = true;
        } else if (lower === 'micro' || lower === 'micros') {
            includeMicros = true;
        } else if (lower.startsWith('dataset:')) {
            const schema = token.slice('dataset:'.length).trim();
            if (schema) schemaSet.add(schema);
            else includeAllDatasets = true;
        } else if (lower === 'dataset' || lower === 'datasets') {
            includeAllDatasets = true;
        }
    }

    for (const s of extraDatasets) {
        schemaSet.add(s);
    }

    const datasetSchemas: Array<string | undefined> = includeAllDatasets
        ? [undefined]
        : Array.from(schemaSet).slice(0, 5);

    return { includeArticles, includeMicros, datasetSchemas };
}

export async function queryAggregatedFeedWithCount(
    db: D1Database,
    siteId: string,
    params: URLSearchParams,
    pageLocale?: string,
    excludeApiOnly = false,
    siteDefaultLocaleParam?: string
): Promise<{ items: FeedItem[]; total: number }> {
    const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || 20));
    const page = Math.max(1, Math.min(1000, Number(params.get('page')) || 1));
    const offset = params.get('offset') !== null
        ? Math.max(0, Math.min(10000, Number(params.get('offset')) || 0))
        : (page - 1) * limit;
    const perSourceLimit = Math.min(500, offset + limit);

    const category = params.get('category') || undefined;
    const tag = params.get('tag') || undefined;
    const excludeNoindex = params.get('exclude_noindex') === '1';
    const rawLocaleParam = params.get('locale');
    const resolvedLocale = rawLocaleParam === 'all'
        ? undefined
        : (rawLocaleParam && rawLocaleParam !== 'auto' ? rawLocaleParam : (pageLocale || undefined));
    const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';

    const { includeArticles, includeMicros, datasetSchemas } = parseFeedSources(params);
    const activeTheme = (includeArticles || includeMicros)
        ? await findPublishedTheme(db, siteId).catch(() => null)
        : null;
    const tasks: Array<Promise<{ items: FeedItem[]; total: number }>> = [];

    if (includeArticles) {
        tasks.push(
            queryContentEntities(db, {
                siteId,
                category,
                locale: resolvedLocale,
                tag,
                type: 'article',
                status: 'published',
                excludeApiOnly,
                excludeNoindex,
                limit: perSourceLimit,
                offset: 0,
                maxLimit: 500
            }, false).then(async (res) => {
                const rows = res.items || [];
                return {
                    total: Number(res.total ?? rows.length),
                    items: rows.map((r: any) => {
                        const meta = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
                        const sortTime = String(r.published_at || r.created_at || r.updated_at || '');
                        const createdAt = String(r.created_at || sortTime);
                        const cleanSlug = String(r.slug || '').replace(/^\/+/, '');
                        const isApiOnly = r.visibility === 'api_only';
                        const contentRawStr = String(r.content_raw || '');
                        const coverUrl = resolveLegacyCoverImageUrl(r.cover_image_url, meta.cover_image_url);
                        const summaryText = String(r.summary || meta.seo_description || extractPlainSummary(contentRawStr) || '');
                        return {
                            kind: 'article' as const,
                            type_label: 'Article',
                            date: sortTime.slice(0, 10),
                            title: String(r.title || ''),
                            summary: summaryText,
                            content_raw: contentRawStr,
                            content_html: '',
                            url: isApiOnly ? '' : buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', r.locale || pageLocale || siteDefaultLocale, siteDefaultLocale),
                            badge: String(meta.category || ''),
                            created_at: createdAt,
                            id: r.id,
                            category: String(meta.category || ''),
                            locale: r.locale || '',
                            tags: meta.tags || [],
                            visibility: r.visibility || 'public',
                            cover_image_url: coverUrl,
                            thumbnail_url: coverUrl ? buildContentVariantUrl(coverUrl, 'sm') : '',
                            author: meta.author || '',
                            published_at: r.published_at || sortTime,
                            updated_at: r.updated_at || sortTime,
                            seo: {
                                title: meta.seo_title || r.title || '',
                                description: meta.seo_description || summaryText,
                                og_image: meta.og_image || coverUrl,
                                keywords: meta.keywords || meta.tags || [],
                                ...(meta.robots || meta.meta_robots ? { robots: String(meta.robots || meta.meta_robots) } : {})
                            }
                        };
                    })
                };
            })
        );
    }

    if (includeMicros) {
        tasks.push(
            queryContentEntities(db, {
                siteId,
                category,
                locale: resolvedLocale,
                tag,
                type: 'micro',
                status: 'published',
                excludeApiOnly,
                excludeNoindex,
                limit: perSourceLimit,
                offset: 0,
                maxLimit: 500
            }, false).then(async (res) => {
                const rows = res.items || [];
                return {
                    total: Number(res.total ?? rows.length),
                    items: rows.map((r: any) => {
                        const meta = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
                        const sortTime = String(r.published_at || r.created_at || r.updated_at || '');
                        const createdAt = String(r.created_at || sortTime);
                        const contentRawStr = String(r.content_raw || '');
                        return {
                            kind: 'micro' as const,
                            type_label: 'Micro',
                            date: sortTime.slice(0, 10),
                            title: String(r.title || ''),
                            summary: String(r.summary || extractPlainSummary(contentRawStr) || ''),
                            content_raw: contentRawStr,
                            content_html: r.content_html || '',
                            url: '',
                            badge: String(r.progress || meta.category || ''),
                            created_at: createdAt,
                            id: r.id,
                            category: String(meta.category || ''),
                            progress: r.progress || '',
                            locale: r.locale || '',
                            tags: meta.tags || [],
                            visibility: r.visibility || 'public',
                            author: meta.author || '',
                            published_at: r.published_at || sortTime,
                            updated_at: r.updated_at || sortTime,
                            ...(meta.grain ? { metadata: { grain: meta.grain } } : {})
                        };
                    })
                };
            })
        );
    }

    if (datasetSchemas.length > 0) {
        const siteSchemas = await findSchemasBySite(db, siteId).catch(() => []);
        const apiOnlySchemaSet = excludeApiOnly
            ? new Set(siteSchemas.filter((s: any) => s.api_only).map((s: any) => s.slug))
            : new Set<string>();
        for (const schemaSlug of datasetSchemas) {
            if (schemaSlug && apiOnlySchemaSet.has(schemaSlug)) continue;
            tasks.push(
                queryDatasetsWithJson1Filter(
                    db,
                    siteId,
                    schemaSlug,
                    category ? { category } : undefined,
                    perSourceLimit,
                    0,
                    true,
                    Boolean(excludeApiOnly),
                    'order',
                    500
                ).then((res) => ({
                    total: Number(res.total ?? (res.items || []).length),
                    items: (res.items || []).filter((r: any) => !apiOnlySchemaSet.has(r.schema_slug)).map((r: any) => {
                        let metaObj: Record<string, any> = {};
                        try { metaObj = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {}); } catch {}
                        const fieldsObj = (metaObj.fields && typeof metaObj.fields === 'object') ? metaObj.fields : {};
                        const createdAt = String(r.created_at || r.updated_at || '');
                        return {
                            kind: 'dataset' as const,
                            type_label: String(r.schema_slug || schemaSlug || 'Dataset'),
                            date: createdAt.slice(0, 10),
                            title: String(r.title || fieldsObj.title || ''),
                            summary: String(r.summary || fieldsObj.summary || fieldsObj.description || ''),
                            url: String(fieldsObj.url || fieldsObj.site_url || fieldsObj.repo_url || ''),
                            badge: String(fieldsObj.badge || fieldsObj.metrics || fieldsObj.category || fieldsObj.status_badge || r.schema_slug || ''),
                            created_at: createdAt,
                            id: r.id,
                            category: String(fieldsObj.category || metaObj.category || '')
                        };
                    })
                }))
            );
        }
    }

    if (tasks.length === 0) return { items: [], total: 0 };
    const groups = await Promise.all(tasks);
    const total = groups.reduce((acc, g) => acc + g.total, 0);
    const merged = groups.flatMap(g => g.items);
    merged.sort((a, b) => {
        const aTime = a.published_at || a.created_at;
        const bTime = b.published_at || b.created_at;
        const diff = parseTimestampMs(bTime) - parseTimestampMs(aTime);
        if (diff !== 0) return diff;
        return String(bTime || '').localeCompare(String(aTime || ''));
    });

    const sliced = merged.slice(offset, offset + limit);
    // Defer Markdown compilation and wiki link resolution until after merge/sort/slice to avoid compiling discarded items.
    const needsCompile = sliced.filter((it) => (it.kind === 'article' || it.kind === 'micro') && !it.content_html && it.content_raw);
    if (needsCompile.length > 0) {
        const wikiSlugs = Array.from(new Set(needsCompile.flatMap((it) => extractWikiSlugs(String(it.content_raw || '')))));
        const wikiTargetMap = wikiSlugs.length > 0
            ? await resolveWikiLinkTargetsMap(db, siteId, wikiSlugs, resolvedLocale || siteDefaultLocale, siteDefaultLocale)
            : {};
        for (const it of needsCompile) {
            it.content_html = processThemeMarkdownComponents(String(it.content_raw), activeTheme?.metadata, {
                currentLocale: it.locale || pageLocale || siteDefaultLocale,
                defaultLocale: siteDefaultLocale,
                targetPathMap: wikiTargetMap
            });
        }
    }
    return { items: sliced, total };
}

export async function queryAggregatedFeed(
    db: D1Database,
    siteId: string,
    params: URLSearchParams,
    pageLocale?: string,
    excludeApiOnly = false,
    siteDefaultLocaleParam?: string
): Promise<FeedItem[]> {
    const res = await queryAggregatedFeedWithCount(db, siteId, params, pageLocale, excludeApiOnly, siteDefaultLocaleParam);
    return res.items;
}

export interface ApiPaginationMeta {
    page: number;
    limit: number;
    total: number;
    total_pages: number;
    has_prev: boolean;
    has_next: boolean;
    prev_url: string;
    next_url: string;
}

export interface ApiResolveContext {
    currentEntityId?: string;
    currentEntitySlug?: string;
    currentEntityTitle?: string;
    currentEntityType?: string;
    precomputedBacklinks?: any[];
    precomputedPrevArticle?: any;
    precomputedNextArticle?: any;
    precomputedRelatedArticles?: any[];
    routeParams?: {
        tag?: string;
        category?: string;
        page?: number;
    };
    baseCanonicalPath?: string;
}

export interface ParsedApiQuery {
    kind: 'dataset' | 'micro' | 'article' | 'media' | 'feed' | 'backlinks' | 'related' | 'prev' | 'next' | 'prev_next';
    rawRest: string;
    bareValue: string;
    params: URLSearchParams;
    pick: string;
    cacheKey: string;
    hasBareValue: boolean;
    hasBoundPageParam: boolean;
    hasBoundRouteParam: boolean;
    missingRequiredRouteParam: boolean;
}

export interface ApiProtocolResolveResult {
    items: any[];
    total?: number;
    pagination?: ApiPaginationMeta | null;
}

export function buildStandardPaginationMeta(
    page: number,
    limit: number,
    total: number,
    baseCanonicalPath: string = '/'
): ApiPaginationMeta {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.max(1, Number(limit) || 20);
    const safeTotal = Math.max(0, Number(total) || 0);
    const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
    const cleanBase = (baseCanonicalPath || '/').replace(/\/+$/, '') || '/';
    const buildPageUrl = (n: number) => (n <= 1 ? cleanBase : (cleanBase === '/' ? `/page/${n}` : `${cleanBase}/page/${n}`));
    const hasPrev = safePage > 1;
    const hasNext = safePage < totalPages;
    return {
        page: safePage,
        limit: safeLimit,
        total: safeTotal,
        total_pages: totalPages,
        has_prev: hasPrev,
        has_next: hasNext,
        prev_url: hasPrev ? buildPageUrl(safePage - 1) : '',
        next_url: hasNext ? buildPageUrl(safePage + 1) : ''
    };
}

function collectApiStringsRecursive(val: unknown, out: string[] = []): string[] {
    if (typeof val === 'string') {
        if (val.trim().startsWith('@api:')) out.push(val.trim());
    } else if (Array.isArray(val)) {
        for (const item of val) collectApiStringsRecursive(item, out);
    } else if (val && typeof val === 'object') {
        for (const v of Object.values(val)) collectApiStringsRecursive(v, out);
    }
    return out;
}

export function inspectBlockApiRouteParams(blocks: any[]): {
    pageBindBlockCount: number;
    usesPageParam: boolean;
    usesTaxonomyParam: boolean;
} {
    let pageBindBlockCount = 0;
    let usesTaxonomyParam = false;
    for (const blk of Array.isArray(blocks) ? blocks : []) {
        if (!blk || typeof blk !== 'object') continue;
        const apiStrings = collectApiStringsRecursive(blk.props || blk.data || {});
        let blockBindsPage = false;
        for (const expr of apiStrings) {
            const parsed = parseApiProtocolQuery(expr);
            if (!parsed) continue;
            if (parsed.hasBoundPageParam) blockBindsPage = true;
            if (parsed.params.get('tag') === ':tag' || parsed.params.get('category') === ':category') {
                usesTaxonomyParam = true;
            }
        }
        if (blockBindsPage) pageBindBlockCount++;
    }
    return {
        pageBindBlockCount,
        usesPageParam: pageBindBlockCount > 0,
        usesTaxonomyParam
    };
}

export function parseApiProtocolQuery(
    rawVal: string,
    pageLocale?: string,
    context?: ApiResolveContext
): ParsedApiQuery | null {
    const staticParsed = parseStaticApiProtocolQuery(rawVal);
    if (!staticParsed) return null;

    const { kind, rawRest, bareValue, hasBareValue, pick } = staticParsed;
    const params = new URLSearchParams(staticParsed.params.toString());
    params.delete('pick');

    if (pick) {
        // Clamp effective limit=1 while preserving explicit page/offset for scalar projection.
        params.set('limit', '1');
    }

    let hasBoundPageParam = false;
    let hasBoundTaxonomyParam = false;
    let missingRequiredRouteParam = false;
    const rp = context?.routeParams;
    for (const [k, rawV] of Array.from(params.entries())) {
        const valTrim = rawV.trim().toLowerCase();
        if (valTrim === ':page') {
            hasBoundPageParam = true;
            if (rp) {
                params.set(k, String(Math.max(1, Number(rp.page) || 1)));
            }
        } else if (valTrim === ':tag') {
            hasBoundTaxonomyParam = true;
            if (rp) {
                if (rp.tag) params.set(k, rp.tag);
                else {
                    params.set(k, '');
                    missingRequiredRouteParam = true;
                }
            }
        } else if (valTrim === ':category') {
            hasBoundTaxonomyParam = true;
            if (rp) {
                if (rp.category) params.set(k, rp.category);
                else {
                    params.set(k, '');
                    missingRequiredRouteParam = true;
                }
            }
        }
    }
    const hasBoundRouteParam = hasBoundPageParam || hasBoundTaxonomyParam;

    const normParams = new URLSearchParams(params.toString());
    normParams.sort();
    const rawLoc = normParams.get('locale');
    const isCtxKind = kind === 'backlinks' || kind === 'related' || kind === 'prev' || kind === 'next' || kind === 'prev_next';
    const effLoc = (kind === 'article' || kind === 'micro' || kind === 'feed' || isCtxKind)
        ? (rawLoc === 'all' ? 'all' : (rawLoc && rawLoc !== 'auto' ? rawLoc : (pageLocale || '')))
        : '';
    const hasExplicitTarget = Boolean(normParams.get('id') || normParams.get('slug'));
    const ctxSuffix = (isCtxKind && !hasExplicitTarget)
        ? `|ctx=${context?.currentEntityId || ''}:${context?.currentEntityType || ''}`
        : (hasBoundPageParam ? `|pageBind=${context?.baseCanonicalPath || ''}` : '');
    const cacheKey = `@api:${kind}:${normParams.toString()}|loc=${effLoc}|bare=${bareValue}${ctxSuffix}`;

    return {
        kind,
        rawRest,
        bareValue,
        params,
        pick,
        cacheKey,
        hasBareValue,
        hasBoundPageParam,
        hasBoundRouteParam,
        missingRequiredRouteParam
    };
}

export function extractPickedScalar(items: any[] | null | undefined, pick: string): string {
    if (!pick || !Array.isArray(items) || items.length === 0) return '';
    if (pick === '__proto__' || pick === 'constructor' || pick === 'prototype') return '';
    const row = items[0];
    if (!row || typeof row !== 'object') return '';
    const raw = (Object.hasOwn(row, pick) ? row[pick] : undefined)
        ?? (row.fields && typeof row.fields === 'object' && Object.hasOwn(row.fields, pick) ? row.fields[pick] : undefined)
        ?? (row.metadata && typeof row.metadata === 'object' && Object.hasOwn(row.metadata, pick) ? row.metadata[pick] : undefined);
    if (raw === null || raw === undefined || typeof raw === 'object' || typeof raw === 'function') return '';
    return String(raw);
}

export async function resolveApiProtocolResult(
    parsed: ParsedApiQuery,
    db: D1Database,
    siteId: string,
    pageLocale?: string,
    publicAssetsDomain?: string,
    siteDefaultLocaleParam?: string,
    context?: ApiResolveContext
): Promise<ApiProtocolResolveResult> {
    const { kind, bareValue, params, hasBareValue, hasBoundPageParam, missingRequiredRouteParam } = parsed;
    const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || 20));
    const page = Math.max(1, Number(params.get('page')) || 1);
    const offset = params.get('offset') !== null
        ? Math.max(0, Number(params.get('offset')) || 0)
        : (page - 1) * limit;
    const wrapResult = (items: any[], totalCount?: number): ApiProtocolResolveResult => {
        if (!hasBoundPageParam) return { items };
        const effectiveTotal = totalCount !== undefined ? totalCount : items.length;
        return {
            items,
            total: effectiveTotal,
            pagination: buildStandardPaginationMeta(page, limit, effectiveTotal, context?.baseCanonicalPath || '/')
        };
    };

    if (missingRequiredRouteParam) {
        return wrapResult([], 0);
    }

    if (kind === 'feed') {
        const feedRes = await queryAggregatedFeedWithCount(db, siteId, params, pageLocale, true, siteDefaultLocaleParam);
        return wrapResult(feedRes.items, feedRes.total);
    }

    if (kind === 'backlinks') {
        const explicitId = params.get('id')?.trim() || undefined;
        const explicitSlug = params.get('slug')?.trim().replace(/^\/+/, '') || undefined;
        const rawLoc = params.get('locale')?.trim() || '';
        const isAllLocales = rawLoc === 'all';
        const effLocale = isAllLocales
            ? undefined
            : (rawLoc && rawLoc !== 'auto' ? rawLoc : (pageLocale || undefined));

        const matchesPageLocale = !rawLoc
            || rawLoc === 'auto'
            || (Boolean(pageLocale) && normalizeLocaleCode(rawLoc) === normalizeLocaleCode(pageLocale || ''));
        if (!explicitId && !explicitSlug && !isAllLocales && matchesPageLocale && Array.isArray(context?.precomputedBacklinks)) {
            return wrapResult(context.precomputedBacklinks.slice(offset, offset + limit), context.precomputedBacklinks.length);
        }

        // Bare @api:backlinks on non-article pages (or without an entity target) safely degrades to [].
        if (!explicitId && !explicitSlug && (!context?.currentEntityId || (context.currentEntityType && context.currentEntityType !== 'article'))) {
            return wrapResult([], 0);
        }

        const targetLookup = explicitId || explicitSlug || context!.currentEntityId!;
        const lookupTitle = (!explicitId && !explicitSlug) ? context?.currentEntityTitle : undefined;
        const lookupSlug = explicitSlug || ((!explicitId && !explicitSlug) ? context?.currentEntitySlug : undefined);
        const rawBacklinks = await getNodeBacklinks(db, siteId, targetLookup, lookupTitle, lookupSlug);
        const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';
        const seenKeys = new Set<string>();

        const normalized = (Array.isArray(rawBacklinks) ? rawBacklinks : [])
            .filter((b: any) => {
                if (!b || b.type === 'micro') return false;
                if (!isAllLocales && effLocale && b.locale && normalizeLocaleCode(b.locale) !== normalizeLocaleCode(effLocale)) {
                    return false;
                }
                const dedupeKey = String(b.id || b.slug || '');
                if (!dedupeKey || seenKeys.has(dedupeKey)) return false;
                seenKeys.add(dedupeKey);
                return true;
            })
            .map((b: any) => {
                const cleanBSlug = String(b.slug || '').replace(/^\/+/, '');
                const localizedUrl = buildLocalizedRoutePath(
                    cleanBSlug ? `/${cleanBSlug}` : '/',
                    b.locale || effLocale || siteDefaultLocale,
                    siteDefaultLocale
                );
                return {
                    id: b.id,
                    title: b.title || b.slug || '',
                    slug: cleanBSlug,
                    url: localizedUrl,
                    type: b.type,
                    progress: b.progress,
                    locale: b.locale || ''
                };
            });

        return wrapResult(normalized.slice(offset, offset + limit), normalized.length);
    }

    if (kind === 'related' || kind === 'prev' || kind === 'next' || kind === 'prev_next') {
        let prevObj = context?.precomputedPrevArticle ?? null;
        let nextObj = context?.precomputedNextArticle ?? null;
        let relatedList = Array.isArray(context?.precomputedRelatedArticles) ? context!.precomputedRelatedArticles : [];
        if (prevObj === undefined || (!prevObj && !nextObj && relatedList.length === 0 && context?.currentEntityId && context?.currentEntityType === 'article')) {
            const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';
            const navRes = context?.currentEntityId
                ? await getArticleNavigationAndRelated(db, siteId, { id: context.currentEntityId, slug: context.currentEntitySlug, locale: pageLocale }, pageLocale, siteDefaultLocale, limit)
                : { prevArticle: null, nextArticle: null, relatedArticles: [] };
            prevObj = navRes.prevArticle;
            nextObj = navRes.nextArticle;
            relatedList = navRes.relatedArticles;
        }
        if (kind === 'prev') return wrapResult(prevObj ? [prevObj] : [], prevObj ? 1 : 0);
        if (kind === 'next') return wrapResult(nextObj ? [nextObj] : [], nextObj ? 1 : 0);
        if (kind === 'prev_next') {
            const list = [
                ...(prevObj ? [{ direction: 'prev', ...prevObj }] : []),
                ...(nextObj ? [{ direction: 'next', ...nextObj }] : [])
            ];
            return wrapResult(list, list.length);
        }
        return wrapResult(relatedList.slice(offset, offset + limit), relatedList.length);
    }

    if (kind === 'media') {
        const mime = params.get('mime') || params.get('type') || undefined;
        const folder = params.get('folder') || undefined;
        const id = params.get('id') || undefined;
        const [items, totalCount] = await Promise.all([
            queryPublicMediaAssets(db, siteId, { id, mime, folder, limit, offset, publicAssetsDomain }),
            hasBoundPageParam
                ? import('../core/dal').then((m) => m.countPublicMediaAssets(db, siteId, { id, mime, folder }))
                : Promise.resolve(undefined)
        ]);
        return wrapResult(items, totalCount);
    }

    if (kind === 'dataset') {
        const targetSlug = params.get('collection') || params.get('collection_slug') || params.get('schema') || params.get('schema_slug') || bareValue || undefined;
        const siteSchemas = await findSchemasBySite(db, siteId).catch(() => []);
        const apiOnlySchemaSet = new Set(siteSchemas.filter((s: any) => s.api_only).map((s: any) => s.slug));
        if (targetSlug && apiOnlySchemaSet.has(targetSlug)) {
            return wrapResult([], 0);
        }
        const rawSort = (params.get('sort') || 'order').trim().toLowerCase();
        const sortMode = rawSort === 'latest' ? 'latest' : (rawSort === 'created' ? 'created' : 'order');
        const filters: Record<string, string> = {};
        params.forEach((v, k) => {
            if (!['collection', 'collection_slug', 'schema', 'schema_slug', 'limit', 'offset', 'page', 'site_id', 'sort', 'pick'].includes(k) && /^[a-zA-Z0-9_]{1,64}$/.test(k)) {
                if (!(k === 'id' && hasBareValue)) {
                    filters[k] = v;
                }
            }
        });
        const res = await queryDatasetsWithJson1Filter(
            db,
            siteId,
            targetSlug,
            Object.keys(filters).length > 0 ? filters : undefined,
            limit,
            offset,
            true,
            true,
            sortMode
        );
        const mapped = (res.items || (res as any).data || []).filter((r: any) => !apiOnlySchemaSet.has(r.schema_slug)).map((r: any) => {
            let metaObj: Record<string, any> = {};
            try { metaObj = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {}); } catch {}
            const fieldsObj = (metaObj.fields && typeof metaObj.fields === 'object') ? metaObj.fields : {};
            return {
                ...metaObj,
                ...fieldsObj,
                ...r,
                summary: r.summary || metaObj.summary || fieldsObj.summary || ''
            };
        });
        return wrapResult(mapped, Number(res.total ?? mapped.length));
    }

    const targetType = kind === 'micro' ? 'micro' : 'article';
    const rawLocaleParam = params.get('locale');
    const resolvedLocale = rawLocaleParam === 'all'
        ? undefined
        : (rawLocaleParam && rawLocaleParam !== 'auto' ? rawLocaleParam : (pageLocale || undefined));

    const res = await queryContentEntities(db, {
        siteId,
        id: params.get('id') || undefined,
        slug: params.get('slug') || undefined,
        progress: targetType === 'micro' ? (params.get('progress') || undefined) : undefined,
        category: params.get('category') || undefined,
        locale: resolvedLocale,
        type: targetType,
        status: 'published',
        excludeApiOnly: true,
        tag: params.get('tag') || undefined,
        sort: params.get('sort') || undefined,
        page,
        limit,
        offset
    }, false);
    if (targetType === 'micro') {
        return wrapResult(res.items || [], Number(res.total ?? (res.items || []).length));
    }
    const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';
    const mappedArticles = (res.items || []).map((r: any) => {
        const cleanSlug = String(r.slug || '').replace(/^\/+/, '');
        const coverUrl = String(r.cover_image_url || '');
        return {
            ...r,
            ...(coverUrl ? { thumbnail_url: buildContentVariantUrl(coverUrl, 'sm') } : {}),
            url: r.url !== undefined ? r.url : buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', r.locale || pageLocale || siteDefaultLocale, siteDefaultLocale)
        };
    });
    return wrapResult(mappedArticles, Number(res.total ?? mappedArticles.length));
}

export async function resolveApiProtocolList(
    parsed: ParsedApiQuery,
    db: D1Database,
    siteId: string,
    pageLocale?: string,
    publicAssetsDomain?: string,
    siteDefaultLocaleParam?: string,
    context?: ApiResolveContext
): Promise<any[]> {
    const res = await resolveApiProtocolResult(parsed, db, siteId, pageLocale, publicAssetsDomain, siteDefaultLocaleParam, context);
    return res.items;
}

// Resolves @api: bindings through sanitized public-only DAL queries (published/public rows only).
export async function resolveApiProtocolValue(
    rawVal: string,
    db: D1Database,
    siteId: string,
    pageLocale?: string,
    publicAssetsDomain?: string,
    siteDefaultLocaleParam?: string,
    context?: ApiResolveContext
): Promise<any[] | string | null> {
    const parsed = parseApiProtocolQuery(rawVal, pageLocale, context);
    if (!parsed) return null;
    const list = await resolveApiProtocolList(parsed, db, siteId, pageLocale, publicAssetsDomain, siteDefaultLocaleParam, context);
    return parsed.pick ? extractPickedScalar(list, parsed.pick) : list;
}
