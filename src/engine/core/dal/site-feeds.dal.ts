import type { D1Database } from '@cloudflare/workers-types';
import type { Site } from '../../types';
import { resolveSitePublicName } from './site-fast.dal';
import { buildLocalizedRoutePath, normalizeLocaleCode, parseUtcDate } from '../locale-utils';
import { buildAbsoluteUrl, resolveEffectiveDomain } from '../url';
import { parseJson, escapeXml } from '../utils';
import { isRestrictedAccess, normalizeContentVisibility, buildPublicAccessSqlPredicate, buildPageTypeNotInSqlPredicate, buildRobotsIndexableSqlPredicate } from './content-common';
import { normalizeRoutePath } from './route-fallback.dal';
import { buildUpsertSiteRouteStatement } from './site-routes-fast.dal';
import { findPublishedTheme } from './themes-read.dal';
import { resolveWikiLinkTargetsMap } from './relations-read.dal';
import { extractWikiSlugs } from '../../render/md-core';
import { processThemeMarkdownComponents, renderMarkdownToHtml } from '../../render/markdown-parser';

export { rebuildSiteSitemapRoute, renderRichSitemapXml } from './sitemap.dal';

const escapeCdata = (val?: string | null): string =>
    String(val || '').replace(/\]\]>/g, ']]]]><![CDATA[>');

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

    const siteSettingsObj = parseJson<Record<string, any>>(site.settings, {});
    const feedMode: 'full' | 'summary' = siteSettingsObj?.seo?.feed_mode === 'summary' ? 'summary' : 'full';
    const rawFeedLimit = Number(siteSettingsObj?.seo?.feed_limit ?? 20);
    const feedLimit = ([10, 20, 50] as const).includes(rawFeedLimit as any) ? rawFeedLimit : 20;

    const localeCondition = isDefaultFeedLocale
        ? `(LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?) OR a.locale IS NULL)`
        : `LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?)`;
    const nowIso = new Date().toISOString();
    // Summary mode skips entity_versions join and Markdown parsing to keep cold RSS builds under ~5ms CPU.
    const querySql = feedMode === 'summary'
        ? `
            SELECT a.id, a.slug, a.title, a.summary, a.visibility, a.metadata, a.published_at, a.created_at, a.updated_at
            FROM articles a
            WHERE a.site_id = ?
              AND a.status = 'published'
              AND ${buildPublicAccessSqlPredicate('a', true)}
              AND (a.published_at IS NULL OR REPLACE(a.published_at, ' ', 'T') <= ?)
              AND a.deleted_at IS NULL
              AND ${buildRobotsIndexableSqlPredicate('a')}
              AND ${localeCondition}
            ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.created_at DESC
            LIMIT ?
        `
        : `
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
            LIMIT ?
        `;
    const { results } = await db.prepare(querySql).bind(site.id, nowIso, feedLocale, feedLimit).all<{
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
    }>();

    const items = (results || []).filter((it) => {
        const meta = parseJson<Record<string, any>>(it.metadata, {});
        if (normalizeContentVisibility(it.visibility) !== 'public') return false;
        if (isRestrictedAccess(it.visibility)) return false;
        return !String(meta.robots || meta.meta_robots || '').toLowerCase().includes('noindex');
    });
    let renderedBodies: string[];
    if (feedMode === 'summary') {
        renderedBodies = items.map((it) => it.summary || '');
    } else {
        const unrenderedRawList = items.filter((it) => !it.content_rendered && it.content_raw);
        if (unrenderedRawList.length > 0) {
            const combinedRawMd = unrenderedRawList.map((it) => it.content_raw as string).join('\n\n');
            const wikiSlugs = combinedRawMd.includes('[[') ? extractWikiSlugs(combinedRawMd) : [];
            const [feedTheme, sharedWikiMap] = await Promise.all([
                findPublishedTheme(db, site.id),
                wikiSlugs.length > 0
                    ? resolveWikiLinkTargetsMap(db, site.id, wikiSlugs, feedLocale, defaultLocale).catch(() => ({}))
                    : Promise.resolve({})
            ]);
            renderedBodies = items.map((it) => {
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
        } else {
            renderedBodies = items.map((it) => it.content_rendered || it.summary || '');
        }
    }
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
                ...(feedMode === 'full' ? { content_html: renderedBodies[idx] || '' } : {}),
                date_published: it.published_at || it.created_at || it.updated_at
            }))
        });
    } else {
        const rssItems = items.map((it, idx) => {
            const link = buildAbsoluteUrl(buildLocalizedRoutePath(it.slug, feedLocale, defaultLocale), domain);
            const parts = [
                '<item>',
                `<title>${escapeXml(it.title)}</title>`,
                `<link>${escapeXml(link)}</link>`,
                `<guid isPermaLink="true">${escapeXml(link)}</guid>`,
                `<pubDate>${(parseUtcDate(it.published_at || it.created_at || it.updated_at) || new Date()).toUTCString()}</pubDate>`,
                `<description><![CDATA[${escapeCdata(it.summary || '')}]]></description>`
            ];
            if (feedMode === 'full') {
                parts.push(`<content:encoded><![CDATA[${escapeCdata(renderedBodies[idx] || '')}]]></content:encoded>`);
            }
            parts.push('</item>');
            return parts.join('');
        }).join('');
        const siteDesc = String(siteSettingsObj?.seo?.description || '');
        const contentNs = feedMode === 'full' ? ' xmlns:content="http://purl.org/rss/1.0/modules/content/"' : '';
        body = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"${contentNs}><channel><title>${escapeXml(publicSiteName)}</title><link>${escapeXml(siteUrl)}</link><description>${escapeXml(siteDesc)}</description><language>${escapeXml(feedLocale)}</language><lastBuildDate>${new Date().toUTCString()}</lastBuildDate><atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />${rssItems}</channel></rss>`;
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
    links?: string[];
    headings?: string[];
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
    if (items.length > 0) {
        const idToUrl = new Map<string, string>();
        for (const it of items) {
            if (it.id && it.url) idToUrl.set(it.id, it.url);
        }
        // Enrich /search-index.json with lightweight public outbound wiki-link URLs from content_relations.
        try {
            const relRes = await db.prepare(`
                SELECT source_id, target_id
                FROM content_relations
                WHERE site_id = ? AND relation_type = 'wiki_link' AND target_id IS NOT NULL
                LIMIT 5000
            `).bind(site.id).all<{ source_id: string; target_id: string }>();
            const linksBySource = new Map<string, Set<string>>();
            for (const row of relRes.results || []) {
                const targetUrl = idToUrl.get(row.target_id);
                if (!targetUrl || !idToUrl.has(row.source_id)) continue;
                let set = linksBySource.get(row.source_id);
                if (!set) {
                    set = new Set<string>();
                    linksBySource.set(row.source_id, set);
                }
                set.add(targetUrl);
            }
            for (const it of items) {
                const linked = linksBySource.get(it.id);
                if (linked && linked.size > 0) {
                    it.links = Array.from(linked);
                }
            }
        } catch {}

        // Optional H2 headings indexing (opt-in via seo.search_index_headings to keep large-site payloads compact).
        const siteSettings = parseJson<Record<string, any>>(site.settings, {});
        if (siteSettings?.seo?.search_index_headings === true) {
            try {
                const artItems = items.filter((it) => it.type === 'article');
                const headingsById = new Map<string, string[]>();
                for (let i = 0; i < artItems.length; i += 80) {
                    const slice = artItems.slice(i, i + 80);
                    const ph = slice.map(() => '?').join(', ');
                    const verRes = await db.prepare(`
                        SELECT a.id, ev.content_raw
                        FROM articles a
                        JOIN entity_versions ev ON a.current_version_id = ev.id AND ev.entity_type = 'article'
                        WHERE a.site_id = ? AND a.id IN (${ph})
                    `).bind(site.id, ...slice.map((s) => s.id)).all<{ id: string; content_raw: string | null }>();
                    for (const row of verRes.results || []) {
                        const raw = String(row.content_raw || '');
                        if (!raw.includes('## ')) continue;
                        const found: string[] = [];
                        const re = /^##[ \t]+(.+?)[ \t]*#*$/gm;
                        let m: RegExpExecArray | null;
                        while ((m = re.exec(raw)) !== null && found.length < 12) {
                            const h = m[1].replace(/[`*_~[\]]/g, '').trim();
                            if (h) found.push(h.slice(0, 80));
                        }
                        if (found.length > 0) headingsById.set(row.id, found);
                    }
                }
                for (const it of artItems) {
                    const hs = headingsById.get(it.id);
                    if (hs && hs.length > 0) it.headings = hs;
                }
            } catch {}
        }
    }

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
