import { Hono, type Context } from 'hono';
import type { AppHonoEnv } from '../types';
import { checkQueryRateLimit, getCachedQueryResult, setCachedQueryResult } from '../core/dal/runtime-cache.dal';
import { normalizePagination } from '../core/dal/content-common';
import { queryContentEntities } from '../core/dal/content-read.dal';
import { findSiteById, resolveSiteWithMemoryCache, resolveSitePublicName } from '../core/dal/site-fast.dal';
import { resolveMasterSiteId } from '../core/dal/sites.dal';
import { findSiteMemberRole } from '../core/dal/auth.dal';
import { getRequestDb } from '../core/dal/d1-session';
import { createHookContext } from '../kernel';
import { resolveCurrentUser } from '../core/auth/session';
import { buildLocalizedRoutePath, parseUtcDate } from '../core/locale-utils';
import { DEFAULT_DEV_HOST, buildAbsoluteUrl, resolveEffectiveDomain, normalizeHostKey } from '../core/url';
import { extractClientIp, isSiteAdminUser, parseJson, escapeXml, getCookieValue, resolveMostRestrictiveRobots } from '../core/utils';
import { shapeHeadlessContentItem } from '../render/field-mapping';
import { COLLECTION_SCOPE_SLUG_RE } from '../../shared/content-rules';

export const publicQueriesRouter = new Hono<AppHonoEnv>();

async function resolveOptionalApiUser(c: Context<AppHonoEnv>) {
    const existing = c.get('user');
    if (existing) return existing;
    const cookieStr = c.req.header('cookie') || '';
    const hasCookieSession = Boolean(getCookieValue(cookieStr, 'edge_session'));
    const hasCfaHeader = Boolean(c.req.header('cf-access-jwt-assertion') || c.req.header('Cf-Access-Jwt-Assertion'));
    const hasDevHeader = Boolean(c.req.header('X-Edge-Dev-Auth') || c.req.query('__edge_dev_auth'));
    if (!hasCookieSession && !hasCfaHeader && !hasDevHeader) return null;
    const user = await resolveCurrentUser(c).catch(() => null);
    if (user) c.set('user', user);
    return user;
}

async function getApiQueryEnv(c: Context<AppHonoEnv>) {
    const db = getRequestDb(c);
    if (!db) return { err: c.json({ error: 'Database unavailable' }, 500) };

    const clientIp = extractClientIp(c);
    if (!checkQueryRateLimit(clientIp, 60)) {
        return { err: c.json({ error: 'Too Many Requests', message: 'Rate limit exceeded, please try again later.' }, 429) };
    }

    const user = await resolveOptionalApiUser(c);
    const isAuthorizedUser = isSiteAdminUser(user);
    const authHeader = c.req.header('authorization') || '';
    const hasExplicitToken = Boolean((authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') || (c.req.header('x-api-key') || '').trim());
    const requestedSiteId = c.req.query('site_id')?.trim();
    const hostSiteId = c.get('siteId')
        || (await resolveSiteWithMemoryCache(db, c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST))?.id
        || await resolveMasterSiteId(db);
    let siteId = hostSiteId;
    if (requestedSiteId && requestedSiteId !== hostSiteId) {
        if (isAuthorizedUser && user && (user.global_role === 'superadmin' || (user.id && (await findSiteMemberRole(db, requestedSiteId, user.id)) === 'admin'))) {
            siteId = requestedSiteId;
        } else if (hasExplicitToken) {
            // Defer token authorization to resolveApiReadAccess against the requested siteId.
            siteId = requestedSiteId;
        }
    }

    return { db, siteId, isAuthorizedUser };
}

export async function resolveApiReadAccess(
    c: Context<AppHonoEnv>,
    db: any,
    siteId: string,
    isAuthorizedUser: boolean,
    requiredScope: string
): Promise<{ allowApiOnly: boolean; site?: any } | { err: Response }> {
    const authHeader = c.req.header('authorization') || '';
    const rawApiToken = (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') || (c.req.header('x-api-key') || '').trim();
    const pluginEngine = c.get('pluginEngine');
    let hasValidApiToken = false;

    // Explicit Bearer / X-Api-Key credentials must fail closed when invalid instead of falling back to cookie sessions.
    if (rawApiToken) {
        if (!pluginEngine?.hasService('API_TOKEN_VERIFY')) {
            return { err: c.json({ error: 'Forbidden: Commercial API token guard is required', code: 'COMMERCIAL_FEATURE_REQUIRED' }, 403) };
        }
        try {
            const verifyRes = await pluginEngine.runPipeline(createHookContext({
                action: 'API_TOKEN_VERIFY',
                data: { token: rawApiToken, siteId, requiredScope },
                c,
                siteId,
                dbConstraint: 'first-unconstrained'
            })) as { valid: boolean; error?: string };
            if (!verifyRes?.valid) {
                return { err: c.json({ error: `Unauthorized: ${verifyRes?.error || 'Invalid API token'}`, code: verifyRes?.error || 'UNAUTHORIZED_TOKEN' }, 401) };
            }
            hasValidApiToken = true;
        } catch (err: any) {
            const msg = String(err?.message || 'FORBIDDEN');
            const status = msg.startsWith('LICENSE_') ? 403 : 401;
            return { err: c.json({ error: msg, code: msg }, status as any) };
        }
    }

    const allowApiOnly = isAuthorizedUser || hasValidApiToken;
    if (!allowApiOnly) {
        const host = c.get('host') || DEFAULT_DEV_HOST;
        const resolvedSite = await resolveSiteWithMemoryCache(db, host);
        const site = (resolvedSite && resolvedSite.id === siteId) ? resolvedSite : await findSiteById(db, siteId);
        if (site) {
            const settings = parseJson<Record<string, any>>(site.settings, {});
            const rawMode = settings.site_mode as string | undefined;
            const isInternal = rawMode === 'internal' || rawMode === 'maintenance' || settings.routing?.maintenance_mode === 1;
            if (isInternal) {
                if (pluginEngine?.hasService('API_TOKEN_VERIFY')) {
                    return { err: c.json({ error: 'Unauthorized: Valid commercial API token required for internal mode', code: 'API_TOKEN_REQUIRED' }, 401) };
                }
                return { err: c.json({ error: 'Forbidden: Internal mode closes public API access', code: 'INTERNAL_MODE_API_FORBIDDEN' }, 403) };
            }
        }
        return { allowApiOnly: false, site };
    }

    return { allowApiOnly: true };
}

async function respondCachedQuery<T>(c: Context<AppHonoEnv>, cacheKey: string, fetcher: () => Promise<T>, ttl = 30, isPrivate = false) {
    c.header('X-Headless-Mode', '1');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    if (!isPrivate) {
        c.header('Vary', 'Authorization, Cookie, X-Api-Key');
        const cached = getCachedQueryResult(cacheKey);
        if (cached) {
            c.header('Cache-Control', 'public, max-age=60');
            c.header('X-Edge-Cache', 'HIT');
            return c.json(cached);
        }
    }
    c.header('Cache-Control', isPrivate ? 'private, no-store' : 'public, max-age=60');
    const result = await fetcher();
    if (!isPrivate) {
        setCachedQueryResult(cacheKey, result, ttl);
    }
    c.header('X-Edge-Cache', isPrivate ? 'BYPASS' : 'MISS');
    return c.json(result);
}

publicQueriesRouter.get('/health', (c) => c.json({
    status: 'ok',
    timestamp: new Date().toISOString()
}));

function buildHeadlessSiteMeta(site: any) {
    if (!site) return null;
    const settings = parseJson<Record<string, any>>(site.settings, {});
    const rawMode = settings.site_mode as string | undefined;
    const siteMode = (rawMode === 'internal' || rawMode === 'maintenance' || settings.routing?.maintenance_mode === 1) ? 'internal' : 'standard';
    return {
        id: site.id,
        name: resolveSitePublicName(site),
        primary_domain: site.primary_domain,
        default_locale: site.default_locale || 'zh-CN',
        site_mode: siteMode,
        internal_status: siteMode === 'internal' ? Number(settings.internal?.status_code || 503) : 200,
        seo_robots: String(settings?.seo?.robots || '').trim(),
        site_description: String(settings?.seo?.description ?? '')
    };
}

function buildHeadlessPagination(page: number, limit: number, total: number) {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return {
        page,
        limit,
        total,
        total_pages: totalPages,
        has_next: page < totalPages,
        has_prev: page > 1
    };
}

async function respondHeadlessFormatCached(
    c: Context<AppHonoEnv>,
    cacheKey: string,
    format: string,
    host: string,
    allowApiOnly: boolean,
    buildPayload: () => Promise<{ payload: any; site: any }>
) {
    c.header('Cache-Control', allowApiOnly ? 'private, no-store' : 'public, max-age=60');
    if (!allowApiOnly) {
        c.header('Vary', 'Authorization, Cookie, X-Api-Key');
        const cached = getCachedQueryResult<any>(cacheKey);
        if (cached) {
            c.header('X-Edge-Cache', 'HIT');
            return formatHeadlessOutput(c, cached, format, cached.meta?.site, host);
        }
    }
    const { payload, site } = await buildPayload();
    if (!allowApiOnly) {
        setCachedQueryResult(cacheKey, payload, 30);
    }
    c.header('X-Edge-Cache', allowApiOnly ? 'BYPASS' : 'MISS');
    return formatHeadlessOutput(c, payload, format, site, host);
}

publicQueriesRouter.get('/status', async (c) => {
    const db = getRequestDb(c);
    if (!db) return c.json({ status: 'error', error: 'Database unavailable' }, 500);
    const clientIp = extractClientIp(c);
    if (!checkQueryRateLimit(clientIp, 60)) {
        return c.json({ error: 'Too Many Requests', message: 'Rate limit exceeded, please try again later.' }, 429);
    }
    const user = await resolveOptionalApiUser(c);
    const requestedSiteId = c.req.query('site_id');
    const hostSiteId = c.get('siteId') || await resolveMasterSiteId(db);
    let canAdminTarget = isSiteAdminUser(user);
    let siteId = hostSiteId;
    if (requestedSiteId && requestedSiteId !== hostSiteId) {
        const canAccessRequested = Boolean(
            user && (user.global_role === 'superadmin' || (await findSiteMemberRole(db, requestedSiteId, user.id)) === 'admin')
        );
        if (!canAccessRequested) {
            return c.json({ error: 'Forbidden', code: 'FORBIDDEN_CROSS_SITE_ACCESS' }, 403);
        }
        siteId = requestedSiteId;
        canAdminTarget = true;
    }
    const site = await findSiteById(db, siteId);
    if (!site) return c.json({ status: 'not_found', site_id: siteId }, 404);
    const siteMeta = buildHeadlessSiteMeta(site)!;
    const isInternal = siteMeta.site_mode === 'internal' || siteMeta.site_mode === 'maintenance';
    return c.json({
        status: 'ok',
        headless: true,
        site_id: siteMeta.id,
        name: siteMeta.name,
        ...(isInternal && !canAdminTarget ? {} : { primary_domain: siteMeta.primary_domain }),
        default_locale: siteMeta.default_locale,
        site_mode: siteMeta.site_mode,
        internal_status: siteMeta.internal_status,
        ...(isInternal && !canAdminTarget ? {} : { site_description: siteMeta.site_description }),
        timestamp: new Date().toISOString()
    });
});

function enrichHeadlessItem(item: any, site: any, host: string): any {
    return shapeHeadlessContentItem(item, { site, host });
}

function formatHeadlessOutput(c: Context<AppHonoEnv>, data: any, format: string, site: any, host: string) {
    const normFormat = (format || 'json').toLowerCase();
    c.header('X-Headless-Mode', '1');
    c.header('X-Robots-Tag', 'noindex, nofollow');

    if (normFormat === 'ndjson') {
        const lines = (data.items || []).map((item: any) => JSON.stringify(item)).join('\n');
        return c.text(lines, 200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    }

    if (normFormat === 'rss' || normFormat === 'xml') {
        const domain = resolveEffectiveDomain(site?.primary_domain, host);
        const baseUrl = buildAbsoluteUrl('/', domain);
        const rssSiteSettings = parseJson<Record<string, any>>(site?.settings, {});
        const siteRobotsStr = String(site?.seo_robots ?? rssSiteSettings?.seo?.robots ?? '').toLowerCase();
        const isSiteNoindex = siteRobotsStr.includes('noindex');
        const rssItems = isSiteNoindex
            ? []
            : (data.items || []).filter((item: any) => {
                const itemMeta = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
                // Do not suppress authorized api_only items just because headless shaping synthesizes robots='noindex, nofollow'.
                const rawRobots = item?.visibility === 'api_only'
                    ? (itemMeta.robots || itemMeta.meta_robots || '')
                    : (item?.seo?.robots || itemMeta.robots || itemMeta.meta_robots || '');
                return !String(rawRobots).toLowerCase().includes('noindex');
            });
        const itemsXml = rssItems.map((item: any) => {
            const isMicroItem = item.type === 'micro' || item.kind === 'micro';
            const link = item.url || `${baseUrl}api/${isMicroItem ? 'micros' : 'articles'}?id=${encodeURIComponent(item.id || '')}`;
            const pubDate = (parseUtcDate(item.published_at || item.created_at) ?? new Date()).toUTCString();
            const desc = String(item.summary || item.seo?.description || '');
            const body = String(item.content_html || item.content_raw || desc);
            return `  <item>\n    <title>${escapeXml(item.title || '')}</title>\n    <link>${escapeXml(link)}</link>\n    <guid isPermaLink="false">${escapeXml(item.id || link)}</guid>\n    <pubDate>${escapeXml(pubDate)}</pubDate>\n    <description><![CDATA[${desc.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></description>\n    <content:encoded><![CDATA[${body.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></content:encoded>\n  </item>`;
        }).join('\n');
        const rssXml = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">\n<channel>\n  <title>${escapeXml(resolveSitePublicName(site) || 'CMS')}</title>\n  <link>${escapeXml(baseUrl)}</link>\n  <description>${escapeXml(String((site as any)?.seo_description ?? rssSiteSettings?.seo?.description ?? site?.site_description ?? ''))}</description>\n  <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>\n${itemsXml}\n</channel>\n</rss>`;
        return c.text(rssXml, 200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
    }

    return c.json(data);
}

async function handleQueryContentList(c: Context<AppHonoEnv>, forcedType?: string) {
    const envRes = await getApiQueryEnv(c);
    if ('err' in envRes) return envRes.err;
    const { db, siteId, isAuthorizedUser } = envRes;

    const accessRes = await resolveApiReadAccess(c, db, siteId, isAuthorizedUser, 'content:read');
    if ('err' in accessRes) return accessRes.err;
    const { allowApiOnly } = accessRes;

    const id = c.req.query('id');
    const slug = c.req.query('slug');
    const category = c.req.query('category');
    const progress = c.req.query('progress');
    const locale = c.req.query('locale');
    const type = forcedType || c.req.query('type');
    const rawStatus = c.req.query('status') as any;
    const status = isAuthorizedUser ? (rawStatus || 'published') : 'published';
    const tag = c.req.query('tag');
    const format = c.req.query('format') || 'json';
    const host = c.get('host') || DEFAULT_DEV_HOST;
    const normPage = normalizePagination({
        page: c.req.query('page'),
        limit: c.req.query('limit')
    });

    const normFmt = format.toLowerCase();
    const isRssFmt = normFmt === 'rss' || normFmt === 'xml';
    const cacheKey = `content:${siteId}:${normalizeHostKey(host)}:${normFmt}:${isAuthorizedUser}:${allowApiOnly}:${id || ''}:${slug || ''}:${progress || ''}:${category || ''}:${locale || ''}:${type}:${status}:${tag}:${normPage.page}:${normPage.limit}`;
    return respondHeadlessFormatCached(c, cacheKey, format, host, allowApiOnly, async () => {
        const site = accessRes.site || await findSiteById(db, siteId);
        const rawRes = await queryContentEntities(db, {
            siteId,
            id,
            slug,
            progress,
            category,
            locale,
            type,
            status,
            tag,
            excludeApiOnly: !allowApiOnly,
            excludeNoindex: isRssFmt,
            page: normPage.page,
            limit: normPage.limit
        }, isAuthorizedUser);

        let rawItems = rawRes.items || [];
        if (isRssFmt && rawItems.length > 0) {
            const [{ findPublishedThemeBundle }, { resolveWikiLinkTargetsMap }, { extractWikiSlugs }, { processThemeMarkdownComponents }] = await Promise.all([
                import('../core/dal/themes.dal'),
                import('../core/dal/relations.dal'),
                import('../render/md-core'),
                import('../render/markdown-parser')
            ]);
            const themeBundle = await findPublishedThemeBundle(db, siteId).catch(() => ({ themeNode: null }));
            const themeMeta = themeBundle.themeNode?.metadata;
            const siteDefaultLocale = site?.default_locale || 'zh-CN';
            const allWikiSlugs = Array.from(new Set(rawItems.flatMap((it: any) => extractWikiSlugs(String(it.content_raw || '')))));
            const wikiTargetMapByLocale = new Map<string, Record<string, string>>();
            if (allWikiSlugs.length > 0) {
                const uniqueLocales = Array.from(new Set(rawItems.map((it: any) => String(it.locale || siteDefaultLocale))));
                await Promise.all(uniqueLocales.map(async (itemLoc) => {
                    const map = await resolveWikiLinkTargetsMap(db, siteId, allWikiSlugs, itemLoc, siteDefaultLocale);
                    wikiTargetMapByLocale.set(itemLoc, map);
                }));
            }
            rawItems = rawItems.map((it: any) => {
                const itemLoc = String(it.locale || siteDefaultLocale);
                return {
                    ...it,
                    content_html: it.content_html || (it.content_raw
                        ? processThemeMarkdownComponents(String(it.content_raw), themeMeta, {
                            currentLocale: itemLoc,
                            defaultLocale: siteDefaultLocale,
                            targetPathMap: wikiTargetMapByLocale.get(itemLoc) || {}
                        })
                        : '')
                };
            });
        }

        const enrichedItems = rawItems.map((it: any) => enrichHeadlessItem(it, site, host));
        const total = rawRes.total ?? enrichedItems.length;
        return {
            site,
            payload: {
                meta: {
                    headless: true,
                    format: 'json',
                    site: buildHeadlessSiteMeta(site),
                    pagination: buildHeadlessPagination(normPage.page, normPage.limit, total),
                    generated_at: new Date().toISOString()
                },
                items: enrichedItems,
                total
            }
        };
    });
}

publicQueriesRouter.get('/articles', (c) => handleQueryContentList(c, 'article'));
publicQueriesRouter.get('/micros', (c) => handleQueryContentList(c, 'micro'));

async function handleQueryDatasetList(c: Context<AppHonoEnv>) {
    const envRes = await getApiQueryEnv(c);
    if ('err' in envRes) return envRes.err;
    const { db, siteId, isAuthorizedUser } = envRes;

    const schemaSlug = c.req.query('collection') || c.req.query('collection_slug') || c.req.query('schema') || c.req.query('schema_slug');
    const cleanScopeSlug = schemaSlug ? String(schemaSlug).trim().toLowerCase() : '';
    const requiredDatasetScope = cleanScopeSlug && COLLECTION_SCOPE_SLUG_RE.test(cleanScopeSlug)
        ? `datasets:read:${cleanScopeSlug}`
        : 'datasets:read';
    const accessRes = await resolveApiReadAccess(c, db, siteId, isAuthorizedUser, requiredDatasetScope);
    if ('err' in accessRes) return accessRes.err;
    const { allowApiOnly } = accessRes;
    const format = (c.req.query('format') || 'json').toLowerCase();
    if (format === 'rss' || format === 'xml') {
        return c.json({ error: 'Unsupported format for datasets: use json or ndjson', code: 'UNSUPPORTED_FORMAT' }, 400);
    }
    const host = c.get('host') || DEFAULT_DEV_HOST;
    const limit = Math.max(1, Math.min(100, Number(c.req.query('limit')) || 50));
    const page = Math.max(1, Math.min(1000, Number(c.req.query('page')) || 1));
    const offset = c.req.query('offset') !== undefined
        ? Math.max(0, Math.min(10000, Number(c.req.query('offset')) || 0))
        : (page - 1) * limit;

    const filters: Record<string, string> = {};
    const queryParams = new URL(c.req.url).searchParams;
    let hasInvalidKey = false;
    queryParams.forEach((value, key) => {
        if (!['collection', 'collection_slug', 'schema', 'schema_slug', 'limit', 'offset', 'page', 'site_id', 'format'].includes(key)) {
            if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) {
                hasInvalidKey = true;
                return;
            }
            filters[key] = value;
        }
    });

    if (hasInvalidKey) {
        return c.json({
            error: 'Bad Request: Invalid filter field name',
            code: 'SECURITY_INVALID_FILTER_KEY'
        }, 400);
    }

    const filterKeyPart = Object.entries(filters)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
    const cacheKey = `datasets:${siteId}:${normalizeHostKey(host)}:${format.toLowerCase()}:${isAuthorizedUser}:${allowApiOnly}:${schemaSlug || ''}:${limit}:${offset}:${filterKeyPart}`;

    return respondHeadlessFormatCached(c, cacheKey, format, host, allowApiOnly, async () => {
        const { findSchemasBySite, queryDatasetsWithJson1Filter } = await import('../core/dal/datasets.dal');
        const [site, siteSchemas, rawRes] = await Promise.all([
            accessRes.site ? Promise.resolve(accessRes.site) : findSiteById(db, siteId),
            findSchemasBySite(db, siteId).catch(() => []),
            queryDatasetsWithJson1Filter(
                db,
                siteId,
                schemaSlug,
                Object.keys(filters).length > 0 ? filters : undefined,
                limit,
                offset,
                !isAuthorizedUser,
                !allowApiOnly
            )
        ]);

        const apiOnlySchemaSet = new Set((siteSchemas || []).filter((s: any) => s.api_only).map((s: any) => s.slug));
        const settings = parseJson<Record<string, any>>(site?.settings, {});
        const visibleRawItems = !allowApiOnly
            ? (rawRes.items || []).filter((it: any) => !apiOnlySchemaSet.has(it.schema_slug))
            : (rawRes.items || []);

        const enrichedItems = visibleRawItems.map((it: any) => {
            const meta = parseJson<Record<string, any>>(it.metadata, {});
            const fieldsObj = (meta.fields && typeof meta.fields === 'object') ? meta.fields : {};
            const isApiOnly = apiOnlySchemaSet.has(it.schema_slug) || it.status === 'api_only';
            return {
                ...it,
                type: 'dataset',
                visibility: isApiOnly ? 'api_only' : 'public',
                fields: fieldsObj,
                metadata: meta,
                author: { name: meta.author || site?.name || 'Admin' },
                seo: {
                    title: meta.meta_title || meta.seo_title || it.title || '',
                    description: meta.meta_description || meta.seo_description || it.summary || '',
                    og_image: fieldsObj.image || fieldsObj.cover || settings.seo?.og_image || null,
                    robots: isApiOnly
                        ? 'noindex, nofollow'
                        : resolveMostRestrictiveRobots(meta.robots || meta.meta_robots, settings.seo?.robots)
                }
            };
        });

        const excludedCount = (rawRes.items || []).length - visibleRawItems.length;
        const total = (!allowApiOnly && schemaSlug && apiOnlySchemaSet.has(schemaSlug))
            ? 0
            : Math.max(visibleRawItems.length, (rawRes.total || 0) - excludedCount);
        const effectivePage = Math.floor(offset / limit) + 1;
        return {
            site,
            payload: {
                meta: {
                    headless: true,
                    format: 'json',
                    site: buildHeadlessSiteMeta(site),
                    pagination: buildHeadlessPagination(effectivePage, limit, total),
                    generated_at: new Date().toISOString()
                },
                items: enrichedItems,
                total
            }
        };
    });
}

publicQueriesRouter.get('/datasets', handleQueryDatasetList);

async function handleQueryMediaList(c: Context<AppHonoEnv>) {
    const envRes = await getApiQueryEnv(c);
    if ('err' in envRes) return envRes.err;
    const { db, siteId, isAuthorizedUser } = envRes;

    const accessRes = await resolveApiReadAccess(c, db, siteId, isAuthorizedUser, 'media:read');
    if ('err' in accessRes) return accessRes.err;

    const id = c.req.query('id');
    const mime = c.req.query('mime') || c.req.query('type');
    const folder = c.req.query('folder');
    const normPage = normalizePagination({
        page: c.req.query('page'),
        limit: c.req.query('limit')
    });
    const cacheKey = `media:${siteId}:${id || ''}:${mime || ''}:${folder || ''}:${normPage.page}:${normPage.limit}:${c.env?.PUBLIC_ASSETS_DOMAIN || ''}`;
    return respondCachedQuery(c, cacheKey, async () => {
        const { queryPublicMediaAssets, countPublicMediaAssets } = await import('../core/dal/media.dal');
        const [site, items, total] = await Promise.all([
            accessRes.site ? Promise.resolve(accessRes.site) : findSiteById(db, siteId),
            queryPublicMediaAssets(db, siteId, {
                id,
                mime,
                folder,
                limit: normPage.limit,
                offset: normPage.offset,
                publicAssetsDomain: c.env?.PUBLIC_ASSETS_DOMAIN
            }),
            countPublicMediaAssets(db, siteId, { id, mime, folder })
        ]);
        return {
            meta: {
                headless: true,
                format: 'json',
                site: buildHeadlessSiteMeta(site),
                pagination: buildHeadlessPagination(normPage.page, normPage.limit, total),
                generated_at: new Date().toISOString()
            },
            items,
            total
        };
    }, 30, accessRes.allowApiOnly);
}

publicQueriesRouter.get('/media', handleQueryMediaList);

async function handleQueryFeed(c: Context<AppHonoEnv>) {
    const envRes = await getApiQueryEnv(c);
    if ('err' in envRes) return envRes.err;
    const { db, siteId, isAuthorizedUser } = envRes;

    const accessRes = await resolveApiReadAccess(c, db, siteId, isAuthorizedUser, 'content:read');
    if ('err' in accessRes) return accessRes.err;
    const { allowApiOnly } = accessRes;

    const params = new URL(c.req.url).searchParams;
    const format = params.get('format') || 'json';
    const host = c.get('host') || DEFAULT_DEV_HOST;
    const cacheParts = Array.from(params.entries())
        .filter(([k]) => k !== 'site_id' && k !== 'format')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
    const cacheKey = `feed:${siteId}:${normalizeHostKey(host)}:${format.toLowerCase()}:${c.get('locale') || ''}:${allowApiOnly}:${cacheParts}`;

    return respondHeadlessFormatCached(c, cacheKey, format, host, allowApiOnly, async () => {
        const site = accessRes.site || await findSiteById(db, siteId);
        const normFmt = format.toLowerCase();
        const feedParams = new URLSearchParams(params.toString());
        if (normFmt === 'rss' || normFmt === 'xml') {
            feedParams.set('exclude_noindex', '1');
        }
        const { queryAggregatedFeed } = await import('../render/api-protocol');
        const items = await queryAggregatedFeed(db, siteId, feedParams, c.get('locale'), !allowApiOnly, site?.default_locale);
        return {
            site,
            payload: {
                meta: {
                    headless: true,
                    format: 'json',
                    site: buildHeadlessSiteMeta(site),
                    generated_at: new Date().toISOString()
                },
                items,
                total: items.length
            }
        };
    });
}

publicQueriesRouter.get('/feed', handleQueryFeed);

publicQueriesRouter.get('/search', async (c) => {
    const envRes = await getApiQueryEnv(c);
    if ('err' in envRes) return envRes.err;
    const { db, siteId, isAuthorizedUser } = envRes;

    const accessRes = await resolveApiReadAccess(c, db, siteId, isAuthorizedUser, 'content:read');
    if ('err' in accessRes) return accessRes.err;

    const q = (c.req.query('q') || '').trim().slice(0, 80);
    const rawType = (c.req.query('type') || 'all').toLowerCase();
    const type: 'article' | 'page' | 'all' = rawType === 'article' ? 'article' : (rawType === 'page' ? 'page' : 'all');
    const locale = (c.req.query('locale') || '').trim();
    const normPage = normalizePagination({
        page: c.req.query('page'),
        limit: c.req.query('limit') || 20,
        maxLimit: 50
    });
    const cacheKey = `search:${siteId}:${accessRes.allowApiOnly}:${q}:${type}:${locale}:${normPage.page}:${normPage.limit}`;

    return respondCachedQuery(c, cacheKey, async () => {
        const site = accessRes.site || await findSiteById(db, siteId);
        if (!site || !q) {
            return {
                query: q,
                items: [],
                total: 0,
                pagination: buildHeadlessPagination(normPage.page, normPage.limit, 0)
            };
        }
        const { searchPublicPublishedContent } = await import('../core/dal/site-feeds.dal');
        const res = await searchPublicPublishedContent(db, site, q, {
            type,
            locale: locale || undefined,
            page: normPage.page,
            limit: normPage.limit,
            allowApiOnly: accessRes.allowApiOnly
        });
        return {
            query: q,
            items: res.items,
            total: res.total,
            pagination: buildHeadlessPagination(normPage.page, normPage.limit, res.total)
        };
    }, 30, accessRes.allowApiOnly);
});
