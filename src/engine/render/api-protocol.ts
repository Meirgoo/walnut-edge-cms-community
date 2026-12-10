import type { D1Database } from '@cloudflare/workers-types';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../core/i18n';
import { buildContentVariantUrl } from '../core/url';
import { extractPlainSummary } from '../core/utils';
import { queryNodesWithFilters, queryDatasetsWithJson1Filter, queryPublicMediaAssets, findSchemasBySite, findSiteById, findPublishedTheme, resolveWikiLinkTargetsMap, getNodeBacklinks, getArticleNavigationAndRelated } from '../core/dal';
import { extractWikiSlugs } from './md-core';
import { processThemeMarkdownComponents, escapeHtmlAttr, sanitizeUrlAttr } from './markdown-parser';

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
    folder?: string;
    progress?: string;
    locale?: string;
    tags?: any;
    visibility?: string;
    cover_image_url?: string;
    author?: string;
    published_at?: string;
    updated_at?: string;
    seo?: {
        title?: string;
        description?: string;
        og_image?: string;
        keywords?: any;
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

export async function queryAggregatedFeed(
    db: D1Database,
    siteId: string,
    params: URLSearchParams,
    pageLocale?: string,
    excludeApiOnly = false,
    siteDefaultLocaleParam?: string
): Promise<FeedItem[]> {
    const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || 20));
    const page = Math.max(1, Math.min(1000, Number(params.get('page')) || 1));
    const offset = params.get('offset') !== null
        ? Math.max(0, Math.min(10000, Number(params.get('offset')) || 0))
        : (page - 1) * limit;
    const perSourceLimit = Math.min(500, offset + limit);

    const folder = params.get('folder') || undefined;
    const tag = params.get('tag') || undefined;
    const rawLocaleParam = params.get('locale');
    const resolvedLocale = rawLocaleParam === 'all'
        ? undefined
        : (rawLocaleParam && rawLocaleParam !== 'auto' ? rawLocaleParam : (pageLocale || undefined));
    const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';

    const { includeArticles, includeMicros, datasetSchemas } = parseFeedSources(params);
    const activeTheme = (includeArticles || includeMicros)
        ? await findPublishedTheme(db, siteId).catch(() => null)
        : null;
    const tasks: Array<Promise<FeedItem[]>> = [];

    if (includeArticles) {
        tasks.push(
            queryNodesWithFilters(db, {
                siteId,
                folder,
                locale: resolvedLocale,
                tag,
                type: 'article',
                status: 'published',
                excludeApiOnly,
                limit: perSourceLimit,
                offset: 0,
                maxLimit: 500
            }, false).then(async (res) => {
                const rows = res.nodes || [];
                const wikiSlugs = Array.from(new Set(rows.flatMap((r: any) => extractWikiSlugs(String(r.content_raw || '')))));
                const wikiTargetMap = wikiSlugs.length > 0
                    ? await resolveWikiLinkTargetsMap(db, siteId, wikiSlugs, resolvedLocale || siteDefaultLocale, siteDefaultLocale)
                    : {};
                return rows.map((r: any) => {
                    const meta = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
                    const sortTime = String(r.published_at || r.created_at || r.updated_at || '');
                    const createdAt = String(r.created_at || sortTime);
                    const cleanSlug = String(r.slug || '').replace(/^\/+/, '');
                    const isApiOnly = r.visibility === 'api_only';
                    const contentRawStr = String(r.content_raw || '');
                    const compiledHtml = contentRawStr
                        ? processThemeMarkdownComponents(contentRawStr, activeTheme?.metadata, {
                            currentLocale: r.locale || pageLocale || siteDefaultLocale,
                            defaultLocale: siteDefaultLocale,
                            targetPathMap: wikiTargetMap
                        })
                        : '';
                    const coverUrl = String(r.cover_image_url || meta.cover_image_url || meta.cover_image || meta.og_image || '');
                    const summaryText = String(r.summary || meta.seo_description || extractPlainSummary(contentRawStr) || '');
                    return {
                        kind: 'article' as const,
                        type_label: 'Article',
                        date: sortTime.slice(0, 10),
                        title: String(r.title || ''),
                        summary: summaryText,
                        content_raw: contentRawStr,
                        content_html: compiledHtml,
                        url: isApiOnly ? '' : buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', r.locale || pageLocale || siteDefaultLocale, siteDefaultLocale),
                        badge: String(r.folder || meta.folder || r.maturity || ''),
                        created_at: createdAt,
                        id: r.id,
                        folder: r.folder || meta.folder || '',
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
                            keywords: meta.keywords || meta.tags || []
                        }
                    };
                });
            })
        );
    }

    if (includeMicros) {
        tasks.push(
            queryNodesWithFilters(db, {
                siteId,
                folder,
                locale: resolvedLocale,
                tag,
                type: 'micro',
                status: 'published',
                excludeApiOnly,
                limit: perSourceLimit,
                offset: 0,
                maxLimit: 500
            }, false).then(async (res) => {
                const rows = res.nodes || [];
                const wikiSlugs = Array.from(new Set(rows.flatMap((r: any) => extractWikiSlugs(String(r.content_raw || '')))));
                const wikiTargetMap = wikiSlugs.length > 0
                    ? await resolveWikiLinkTargetsMap(db, siteId, wikiSlugs, resolvedLocale || siteDefaultLocale, siteDefaultLocale)
                    : {};
                return rows.map((r: any) => {
                    const meta = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
                    const sortTime = String(r.published_at || r.created_at || r.updated_at || '');
                    const createdAt = String(r.created_at || sortTime);
                    const contentRawStr = String(r.content_raw || '');
                    const compiledHtml = r.content_html || (contentRawStr
                        ? processThemeMarkdownComponents(contentRawStr, activeTheme?.metadata, {
                            currentLocale: r.locale || pageLocale || siteDefaultLocale,
                            defaultLocale: siteDefaultLocale,
                            targetPathMap: wikiTargetMap
                        })
                        : '');
                    return {
                        kind: 'micro' as const,
                        type_label: 'Micro',
                        date: sortTime.slice(0, 10),
                        title: String(r.title || ''),
                        summary: String(r.summary || extractPlainSummary(contentRawStr) || ''),
                        content_raw: contentRawStr,
                        content_html: compiledHtml,
                        url: '',
                        badge: String(r.progress || meta.folder || ''),
                        created_at: createdAt,
                        id: r.id,
                        folder: r.folder || meta.folder || '',
                        progress: r.progress || '',
                        locale: r.locale || '',
                        tags: meta.tags || [],
                        visibility: r.visibility || 'public',
                        author: meta.author || '',
                        published_at: r.published_at || sortTime,
                        updated_at: r.updated_at || sortTime
                    };
                });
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
                    folder ? { folder } : undefined,
                    perSourceLimit,
                    0,
                    true,
                    Boolean(excludeApiOnly),
                    'order',
                    500
                ).then((res) => (res.items || []).filter((r: any) => !apiOnlySchemaSet.has(r.schema_slug)).map((r: any) => {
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
                        folder: String(fieldsObj.folder || metaObj.folder || '')
                    };
                }))
            );
        }
    }

    if (tasks.length === 0) return [];
    const groups = await Promise.all(tasks);
    const merged = groups.flat();
    merged.sort((a, b) => {
        const aTime = a.published_at || a.created_at;
        const bTime = b.published_at || b.created_at;
        const diff = parseTimestampMs(bTime) - parseTimestampMs(aTime);
        if (diff !== 0) return diff;
        return String(bTime || '').localeCompare(String(aTime || ''));
    });

    return merged.slice(offset, offset + limit);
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
    archiveContext?: {
        type: 'tag' | 'category' | 'paginated';
        term?: string;
        page: number;
        perPage: number;
    };
}

export interface ParsedApiQuery {
    kind: 'dataset' | 'micro' | 'article' | 'media' | 'feed' | 'backlinks' | 'related' | 'prev' | 'next' | 'prev_next';
    rawRest: string;
    params: URLSearchParams;
    pick: string;
    cacheKey: string;
    hasBareValue: boolean;
}

const CANONICAL_API_KINDS: Record<string, ParsedApiQuery['kind']> = {
    dataset: 'dataset',
    datasets: 'dataset',
    micro: 'micro',
    micros: 'micro',
    article: 'article',
    articles: 'article',
    media: 'media',
    medias: 'media',
    feed: 'feed',
    feeds: 'feed',
    backlink: 'backlinks',
    backlinks: 'backlinks',
    related: 'related',
    prev: 'prev',
    next: 'next',
    prev_next: 'prev_next',
    article_nav: 'prev_next'
};

export function parseApiProtocolQuery(
    rawVal: string,
    pageLocale?: string,
    context?: ApiResolveContext
): ParsedApiQuery | null {
    const trimmed = String(rawVal || '').trim();
    const match = trimmed.match(/^@api:(dataset|datasets|micro|micros|article|articles|media|medias|feed|feeds|backlink|backlinks|related|prev|next|prev_next|article_nav)(?:[:?&](.*))?$/i);
    if (!match) return null;

    const kind = CANONICAL_API_KINDS[match[1].toLowerCase()];
    const rawRest = (match[2] || '').trim();
    const hasBareValue = Boolean(rawRest && !rawRest.includes('='));
    const queryStr = rawRest.includes('=')
        ? rawRest.replace(/^[?&]+/, '')
        : (rawRest ? `id=${encodeURIComponent(rawRest)}` : '');
    const params = new URLSearchParams(queryStr);
    const pick = (params.get('pick') || '').trim();
    params.delete('pick');

    if (pick) {
        // Clamp effective limit=1 while preserving explicit page/offset for scalar projection.
        params.set('limit', '1');
    }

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
        : (context?.archiveContext && (kind === 'article' || kind === 'feed')
            ? `|arc=${context.archiveContext.type}:${context.archiveContext.term || ''}:${context.archiveContext.page}:${context.archiveContext.perPage}`
            : '');
    const cacheKey = `@api:${kind}:${normParams.toString()}|loc=${effLoc}|bare=${hasBareValue ? rawRest : ''}${ctxSuffix}`;

    return {
        kind,
        rawRest,
        params,
        pick,
        cacheKey,
        hasBareValue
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

export async function resolveApiProtocolList(
    parsed: ParsedApiQuery,
    db: D1Database,
    siteId: string,
    pageLocale?: string,
    publicAssetsDomain?: string,
    siteDefaultLocaleParam?: string,
    context?: ApiResolveContext
): Promise<any[]> {
    const { kind, rawRest, params, hasBareValue } = parsed;

    if (kind === 'feed') {
        const effParams = new URLSearchParams(params.toString());
        if (context?.archiveContext && !effParams.get('id') && !effParams.get('slug')) {
            if (!effParams.has('page')) effParams.set('page', String(context.archiveContext.page));
            if (!effParams.has('limit')) effParams.set('limit', String(context.archiveContext.perPage));
            if (context.archiveContext.type === 'tag' && context.archiveContext.term && !effParams.has('tag')) {
                effParams.set('tag', context.archiveContext.term);
            } else if (context.archiveContext.type === 'category' && context.archiveContext.term && !effParams.has('folder')) {
                effParams.set('folder', context.archiveContext.term);
            }
        }
        return await queryAggregatedFeed(db, siteId, effParams, pageLocale, true, siteDefaultLocaleParam);
    }

    const arcCtx = (kind === 'article' && context?.archiveContext && !params.get('id') && !params.get('slug'))
        ? context.archiveContext
        : undefined;
    const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || arcCtx?.perPage || 20));
    const page = Math.max(1, Number(params.get('page')) || arcCtx?.page || 1);
    const offset = params.get('offset') !== null
        ? Math.max(0, Number(params.get('offset')) || 0)
        : (page - 1) * limit;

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
            return context.precomputedBacklinks.slice(offset, offset + limit);
        }

        // Bare @api:backlinks on non-article pages (or without an entity target) safely degrades to [].
        if (!explicitId && !explicitSlug && (!context?.currentEntityId || (context.currentEntityType && context.currentEntityType !== 'article'))) {
            return [];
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
                    maturity: b.maturity,
                    locale: b.locale || ''
                };
            });

        return normalized.slice(offset, offset + limit);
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
        if (kind === 'prev') return prevObj ? [prevObj] : [];
        if (kind === 'next') return nextObj ? [nextObj] : [];
        if (kind === 'prev_next') {
            return [
                ...(prevObj ? [{ direction: 'prev', ...prevObj }] : []),
                ...(nextObj ? [{ direction: 'next', ...nextObj }] : [])
            ];
        }
        return relatedList.slice(offset, offset + limit);
    }

    if (kind === 'media') {
        return await queryPublicMediaAssets(db, siteId, {
            id: params.get('id') || undefined,
            mime: params.get('mime') || params.get('type') || undefined,
            folder: params.get('folder') || undefined,
            limit,
            offset,
            publicAssetsDomain
        });
    }

    if (kind === 'dataset') {
        const targetSlug = params.get('collection') || params.get('collection_slug') || params.get('schema') || params.get('schema_slug') || (hasBareValue ? rawRest : undefined);
        const siteSchemas = await findSchemasBySite(db, siteId).catch(() => []);
        const apiOnlySchemaSet = new Set(siteSchemas.filter((s: any) => s.api_only).map((s: any) => s.slug));
        if (targetSlug && apiOnlySchemaSet.has(targetSlug)) {
            return [];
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
        return (res.items || (res as any).data || []).filter((r: any) => !apiOnlySchemaSet.has(r.schema_slug)).map((r: any) => {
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
    }

    const targetType = kind === 'micro' ? 'micro' : 'article';
    const progVal = params.get('progress') || params.get('maturity') || undefined;
    const rawLocaleParam = params.get('locale');
    const resolvedLocale = rawLocaleParam === 'all'
        ? undefined
        : (rawLocaleParam && rawLocaleParam !== 'auto' ? rawLocaleParam : (pageLocale || undefined));

    const res = await queryNodesWithFilters(db, {
        siteId,
        id: params.get('id') || undefined,
        slug: params.get('slug') || undefined,
        progress: progVal,
        maturity: progVal,
        folder: params.get('folder') || (arcCtx?.type === 'category' ? arcCtx.term : undefined) || undefined,
        locale: resolvedLocale,
        type: targetType,
        status: 'published',
        excludeApiOnly: true,
        tag: params.get('tag') || (arcCtx?.type === 'tag' ? arcCtx.term : undefined) || undefined,
        page,
        limit,
        offset
    }, false);
    if (targetType === 'micro') {
        return res.nodes || [];
    }
    const siteDefaultLocale = siteDefaultLocaleParam || (await findSiteById(db, siteId).catch(() => null))?.default_locale || 'zh-CN';
    return (res.nodes || []).map((r: any) => {
        const cleanSlug = String(r.slug || '').replace(/^\/+/, '');
        const coverUrl = String(r.cover_image_url || r.metadata?.og_image || '');
        return {
            ...r,
            ...(coverUrl ? { thumbnail_url: buildContentVariantUrl(coverUrl, 'sm') } : {}),
            url: r.url !== undefined ? r.url : buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', r.locale || pageLocale || siteDefaultLocale, siteDefaultLocale)
        };
    });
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
