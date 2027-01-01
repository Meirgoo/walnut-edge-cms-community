import type { D1Database } from '@cloudflare/workers-types';
import type { MicroProgress } from '../../types';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../locale-utils';
import { parseJson } from '../utils-core';
import { isRestrictedAccess, buildPublicAccessSqlPredicate, buildRobotsIndexableSqlPredicate } from './content-common';
import { normalizeContentSlug, normalizeTaxonomySlug, parseWikiReference } from '../../../shared/content-rules';

export async function getNodeBacklinks(
    db: D1Database,
    siteId: string,
    targetSlugOrId: string,
    targetTitle?: string,
    targetSlug?: string
): Promise<Array<{
    id: string;
    title: string;
    slug: string;
    locale?: string;
    type: string;
    progress: MicroProgress;
}>> {
    const nowIso = new Date().toISOString();
    const cleanSlug = (targetSlug || targetSlugOrId).replace(/^\/+/, '').toLowerCase();
    const slashSlug = `/${cleanSlug}`;
    const pagePrefSlug = `page:${cleanSlug}`;
    const artPrefSlug = `article:${cleanSlug}`;
    const cleanTitleLower = (targetTitle || cleanSlug).trim().toLowerCase();
    const targetCond = `(r.target_id = ? OR LOWER(r.target_slug) IN (?, ?, ?, ?, ?))`;
    const targetBinds = [siteId, targetSlugOrId, cleanSlug, slashSlug, pagePrefSlug, artPrefSlug, cleanTitleLower];
    const { results } = await db.prepare(`
        SELECT DISTINCT a.id, a.title, a.slug, a.locale, 'article' as type, a.progress as progress, a.visibility, a.password
        FROM content_relations r
        JOIN articles a ON a.id = r.source_id
        WHERE r.site_id = ? AND ${targetCond}
          AND a.status = 'published' AND (a.visibility = 'public' OR a.visibility IS NULL) AND (a.password IS NULL OR a.password = '') AND (a.published_at IS NULL OR REPLACE(a.published_at, ' ', 'T') <= ?) AND a.deleted_at IS NULL
        UNION
        SELECT DISTINCT p.id, p.title, p.slug, p.locale, 'page' as type, 'none' as progress, p.visibility, p.password
        FROM content_relations r
        JOIN pages p ON p.id = r.source_id
        WHERE r.site_id = ? AND ${targetCond}
          AND p.status = 'published' AND (p.visibility = 'public' OR p.visibility IS NULL) AND (p.password IS NULL OR p.password = '') AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?) AND p.deleted_at IS NULL
        UNION
        SELECT DISTINCT m.id, m.title, m.slug, m.locale, 'micro' as type, m.progress as progress, m.visibility, '' as password
        FROM content_relations r
        JOIN micros m ON m.id = r.source_id
        WHERE r.site_id = ? AND ${targetCond}
          AND m.status = 'published' AND (m.visibility = 'public' OR m.visibility IS NULL) AND (m.published_at IS NULL OR REPLACE(m.published_at, ' ', 'T') <= ?) AND m.deleted_at IS NULL
    `).bind(
        ...targetBinds, nowIso,
        ...targetBinds, nowIso,
        ...targetBinds, nowIso
    ).all<{
        id: string;
        title: string;
        slug: string;
        locale: string;
        type: string;
        progress: MicroProgress;
        visibility: string | null;
        password: string | null;
    }>();

    return (results || [])
        .filter((r) => !r.password && !isRestrictedAccess(r.visibility))
        .map(({ visibility: _v, password: _p, ...rest }) => rest);
}

export interface ArticleNavSummary {
    id: string;
    title: string;
    slug: string;
    url: string;
    summary: string;
    cover_image: string;
    category: string;
    tags: string[];
    published_at: string;
    locale: string;
}

function parseMetaTags(meta: Record<string, any>): string[] {
    if (Array.isArray(meta.tags)) return meta.tags.map((x: any) => String(x ?? '').trim()).filter(Boolean);
    if (typeof meta.tags === 'string') return meta.tags.split(',').map((s: string) => s.trim()).filter(Boolean);
    return [];
}

export async function getArticleNavigationAndRelated(
    db: D1Database,
    siteId: string,
    currentNode: { id: string; slug?: string; locale?: string | null; metadata?: string | null; published_at?: string | null; created_at?: string | null },
    requestLocale?: string,
    siteDefaultLocale: string = 'zh-CN',
    relatedLimit = 6
): Promise<{ prevArticle: ArticleNavSummary | null; nextArticle: ArticleNavSummary | null; relatedArticles: ArticleNavSummary[] }> {
    const empty = { prevArticle: null, nextArticle: null, relatedArticles: [] };
    if (!currentNode?.id || !siteId) return empty;
    const nowIso = new Date().toISOString();

    let curPub = currentNode.published_at ?? null;
    let curCrt = currentNode.created_at ?? null;
    let curMetaRaw = currentNode.metadata ?? null;
    let curLocale = currentNode.locale ?? null;
    if (curPub === null || curCrt === null || curMetaRaw === null) {
        const selfRow = await db.prepare(
            `SELECT published_at, created_at, metadata, locale FROM articles WHERE id = ? AND site_id = ? AND deleted_at IS NULL LIMIT 1`
        ).bind(currentNode.id, siteId).first<{ published_at?: string | null; created_at?: string | null; metadata?: string | null; locale?: string | null }>();
        if (selfRow) {
            if (curPub === null) curPub = selfRow.published_at ?? null;
            if (curCrt === null) curCrt = selfRow.created_at ?? null;
            if (curMetaRaw === null) curMetaRaw = selfRow.metadata ?? null;
            if (!curLocale) curLocale = selfRow.locale ?? null;
        }
    }

    const sortPub = curPub || curCrt || nowIso;
    const sortCrt = curCrt || sortPub;
    const targetLoc = normalizeLocaleCode(curLocale || requestLocale || siteDefaultLocale);
    const isDefaultTargetLoc = targetLoc.toLowerCase() === normalizeLocaleCode(siteDefaultLocale).toLowerCase();
    const locSql = targetLoc
        ? (isDefaultTargetLoc
            ? ` AND (LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?) OR a.locale IS NULL)`
            : ` AND LOWER(REPLACE(COALESCE(a.locale, ''), '_', '-')) = LOWER(?)`)
        : '';
    const baseWhere = `
        a.site_id = ?
        AND a.status = 'published'
        AND ${buildPublicAccessSqlPredicate('a', true)}
        AND (a.password IS NULL OR a.password = '')
        AND (a.published_at IS NULL OR REPLACE(a.published_at, ' ', 'T') <= ?)
        AND a.deleted_at IS NULL
        AND ${buildRobotsIndexableSqlPredicate('a')}${locSql}
    `;
    const baseBinds = targetLoc ? [siteId, nowIso, targetLoc] : [siteId, nowIso];
    const cols = `a.id, a.slug, a.locale, a.title, a.summary, a.cover_image_url, a.visibility, a.password, a.metadata, a.published_at, a.created_at`;
    const relatedCandidateCap = Math.max(40, relatedLimit * 6);

    const [nextBatch, prevBatch, relBatch] = await db.batch([
        db.prepare(`
            SELECT ${cols} FROM articles a
            WHERE ${baseWhere}
              AND a.id != ?
              AND (COALESCE(a.published_at, a.created_at) > ?
                   OR (COALESCE(a.published_at, a.created_at) = ? AND a.created_at > ?)
                   OR (COALESCE(a.published_at, a.created_at) = ? AND a.created_at = ? AND a.id > ?))
            ORDER BY COALESCE(a.published_at, a.created_at) ASC, a.created_at ASC, a.id ASC
            LIMIT 1
        `).bind(...baseBinds, currentNode.id, sortPub, sortPub, sortCrt, sortPub, sortCrt, currentNode.id),
        db.prepare(`
            SELECT ${cols} FROM articles a
            WHERE ${baseWhere}
              AND a.id != ?
              AND (COALESCE(a.published_at, a.created_at) < ?
                   OR (COALESCE(a.published_at, a.created_at) = ? AND a.created_at < ?)
                   OR (COALESCE(a.published_at, a.created_at) = ? AND a.created_at = ? AND a.id < ?))
            ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.created_at DESC, a.id DESC
            LIMIT 1
        `).bind(...baseBinds, currentNode.id, sortPub, sortPub, sortCrt, sortPub, sortCrt, currentNode.id),
        db.prepare(`
            SELECT ${cols} FROM articles a
            WHERE ${baseWhere} AND a.id != ?
            ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.created_at DESC, a.id DESC
            LIMIT ?
        `).bind(...baseBinds, currentNode.id, relatedCandidateCap)
    ]);

    const toNavSummary = (r: any): (ArticleNavSummary & { rawTagsLower: string[]; categoryLower: string }) | null => {
        if (!r || r.password) return null;
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        if (isRestrictedAccess(r.visibility)) return null;
        if (String(meta.robots || meta.meta_robots || '').toLowerCase().includes('noindex')) return null;
        const rowLoc = r.locale || siteDefaultLocale;
        const cleanSlug = String(r.slug || '').replace(/^\/+/, '');
        const tags = parseMetaTags(meta);
        const category = String(meta.category || '').trim();
        return {
            id: r.id,
            title: String(r.title || r.slug || ''),
            slug: cleanSlug,
            url: buildLocalizedRoutePath(cleanSlug ? `/${cleanSlug}` : '/', rowLoc, siteDefaultLocale),
            summary: String(r.summary || ''),
            cover_image: String(r.cover_image_url || meta.cover_image || meta.og_image || ''),
            category,
            tags,
            published_at: String(r.published_at || r.created_at || ''),
            locale: rowLoc,
            rawTagsLower: tags.map(t => normalizeTaxonomySlug(t)).filter(Boolean),
            categoryLower: normalizeTaxonomySlug(category)
        };
    };
    const stripExtras = ({ rawTagsLower: _rt, categoryLower: _cl, ...rest }: ArticleNavSummary & { rawTagsLower: string[]; categoryLower: string }): ArticleNavSummary => rest;

    const nextWrapped = toNavSummary((nextBatch?.results || [])[0]);
    const prevWrapped = toNavSummary((prevBatch?.results || [])[0]);
    const currentMeta = parseJson<Record<string, any>>(curMetaRaw, {});
    const currentTags = new Set(parseMetaTags(currentMeta).map(t => normalizeTaxonomySlug(t)).filter(Boolean));
    const currentCategory = normalizeTaxonomySlug(currentMeta.category || '');

    const scored: Array<{ item: ArticleNavSummary; score: number; idx: number }> = [];
    ((relBatch?.results || []) as any[]).forEach((row, idx) => {
        const cand = toNavSummary(row);
        if (!cand || cand.id === currentNode.id) return;
        let score = 0;
        for (const t of cand.rawTagsLower) {
            if (currentTags.has(t)) score += 3;
        }
        if (currentCategory && cand.categoryLower && currentCategory === cand.categoryLower) {
            score += 2;
        }
        if (score > 0 || scored.length < relatedLimit) {
            scored.push({ item: stripExtras(cand), score, idx });
        }
    });
    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

    return {
        prevArticle: prevWrapped ? stripExtras(prevWrapped) : null,
        nextArticle: nextWrapped ? stripExtras(nextWrapped) : null,
        relatedArticles: scored.slice(0, Math.max(1, relatedLimit)).map(s => s.item)
    };
}

export async function findPeerTranslationNodes(
    db: D1Database,
    siteId: string,
    translationGroupId: string,
    entityType?: 'article' | 'page'
): Promise<Array<{ id: string; slug: string; locale: string }>> {
    const nowIso = new Date().toISOString();
    const sql = entityType === 'article'
        ? `SELECT id, slug, locale, metadata FROM articles
           WHERE site_id = ? AND translation_group_id = ?
             AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL`
        : entityType === 'page'
            ? `SELECT id, slug, locale, metadata FROM pages
               WHERE site_id = ? AND translation_group_id = ?
                 AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL`
            : `SELECT id, slug, locale, metadata FROM articles
               WHERE site_id = ? AND translation_group_id = ?
                 AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
               UNION ALL
               SELECT id, slug, locale, metadata FROM pages
               WHERE site_id = ? AND translation_group_id = ?
                 AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL`;
    const binds = entityType
        ? [siteId, translationGroupId, nowIso]
        : [siteId, translationGroupId, nowIso, siteId, translationGroupId, nowIso];
    const { results } = await db.prepare(sql).bind(...binds).all<{ id: string; slug: string; locale: string; metadata?: string | null }>();
    const rows = results || [];
    const resolved: Array<{ id: string; slug: string; locale: string }> = [];
    for (const r of rows) {
        const meta = parseJson<Record<string, any>>(r.metadata, {});
        if (meta?.page_type === 'template' || meta?.page_type === 'redirect') continue;
        resolved.push({ id: r.id, slug: r.slug, locale: r.locale });
    }
    return resolved;
}

export async function findNodeTranslationInfo(
    db: D1Database,
    nodeIdOrSlug: string,
    siteId?: string,
    entityType?: 'article' | 'page'
): Promise<{ id: string; translation_group_id: string | null; slug: string; locale: string; type: 'article' | 'page' } | null> {
    const siteFilter = siteId ? 'site_id = ? AND ' : '';
    const artBind = siteId ? [siteId, nodeIdOrSlug, nodeIdOrSlug] : [nodeIdOrSlug, nodeIdOrSlug];
    const pageBind = siteId ? [siteId, nodeIdOrSlug, nodeIdOrSlug] : [nodeIdOrSlug, nodeIdOrSlug];
    type NodeTranslationInfoRow = { id: string; translation_group_id: string | null; slug: string; locale: string; type: 'article' | 'page' };
    if (entityType === 'article') {
        return await db.prepare(
            `SELECT id, translation_group_id, slug, locale, 'article' as type FROM articles WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC LIMIT 1`
        ).bind(...artBind, nodeIdOrSlug).first<NodeTranslationInfoRow>();
    }
    if (entityType === 'page') {
        return await db.prepare(
            `SELECT id, translation_group_id, slug, locale, 'page' as type FROM pages WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC LIMIT 1`
        ).bind(...pageBind, nodeIdOrSlug).first<NodeTranslationInfoRow>();
    }
    return await db.prepare(
        `SELECT id, translation_group_id, slug, locale, type FROM (
            SELECT id, translation_group_id, slug, locale, 'article' as type FROM articles WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL
            UNION ALL
            SELECT id, translation_group_id, slug, locale, 'page' as type FROM pages WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL
         )
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC
         LIMIT 1`
    ).bind(...artBind, ...pageBind, nodeIdOrSlug).first<NodeTranslationInfoRow>();
}

export async function getPeerTranslationLinks(
    db: D1Database,
    siteId: string,
    targetNodeIdOrSlug: string,
    _primaryDomain?: string,
    siteDefaultLocale: string = 'zh-CN',
    currentRequestLocale?: string,
    entityType?: 'article' | 'page',
    knownGroupId?: string | null
): Promise<Array<{ slug: string; locale: string; url: string; isCurrent: boolean }>> {
    let resolvedGroupId = knownGroupId || null;
    let resolvedType: 'article' | 'page' | undefined = entityType;
    let nodeId = targetNodeIdOrSlug;
    let nodeSlug = targetNodeIdOrSlug;
    let nodeLocale = '';
    if (!resolvedGroupId || !resolvedType) {
        const node = await findNodeTranslationInfo(db, targetNodeIdOrSlug, siteId, entityType);
        if (!node || !node.translation_group_id) return [];
        resolvedGroupId = node.translation_group_id;
        resolvedType = entityType || node.type;
        nodeId = node.id;
        nodeSlug = node.slug;
        nodeLocale = node.locale;
    }

    const peers = await findPeerTranslationNodes(db, siteId, resolvedGroupId, resolvedType);
    const reqLocNorm = currentRequestLocale ? normalizeLocaleCode(currentRequestLocale).toLowerCase() : '';
    return peers.map((p) => {
        const url = buildLocalizedRoutePath(p.slug, p.locale, siteDefaultLocale);
        const isCurrent = currentRequestLocale
            ? (reqLocNorm !== '__fallback__' && normalizeLocaleCode(p.locale).toLowerCase() === reqLocNorm)
            : (p.id === nodeId || (p.slug === nodeSlug && p.locale === nodeLocale));
        return {
            slug: p.slug,
            locale: p.locale,
            url,
            isCurrent
        };
    });
}

export const WIKI_RESOLVED_TARGETS_SYMBOL = Symbol.for('walnut.wikiResolvedTargets');

export async function resolveWikiLinkTargetsMap(
    db: D1Database,
    siteId: string,
    rawTargets: string[],
    currentLocale: string,
    defaultLocale: string
): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const resolvedSet = new Set<string>();
    const attachResolvedMeta = (map: Record<string, string>) => {
        Object.defineProperty(map, WIKI_RESOLVED_TARGETS_SYMBOL, {
            value: resolvedSet,
            enumerable: false,
            configurable: true
        });
        return map;
    };
    const targets = Array.from(new Set(rawTargets.map(t => String(t || '').trim()).filter(Boolean)));
    if (targets.length === 0) return attachResolvedMeta(out);

    const slugCandidates = new Set<string>();
    const titleCandidates = new Set<string>();
    for (const rawTarget of targets) {
        const parsed = parseWikiReference(rawTarget);
        if (parsed?.targetType === 'micro') continue;
        const keyStr = parsed ? parsed.targetKey : rawTarget;
        const cleanCand = keyStr === '/' ? '/' : keyStr.replace(/^\/+/, '');
        const lowerCand = cleanCand.toLowerCase();
        const lowerTitle = keyStr.trim().toLowerCase();
        const normCand = cleanCand === '/' ? '/' : normalizeContentSlug(cleanCand, 'article');
        if (lowerCand) {
            slugCandidates.add(lowerCand);
            slugCandidates.add(lowerCand === '/' ? '/' : `/${lowerCand}`);
        }
        if (normCand) {
            slugCandidates.add(normCand);
            slugCandidates.add(normCand === '/' ? '/' : `/${normCand}`);
        }
        if (lowerTitle) titleCandidates.add(lowerTitle);
    }

    const slugList = Array.from(slugCandidates).slice(0, 60);
    const titleList = Array.from(titleCandidates).slice(0, 60);
    if (slugList.length === 0 && titleList.length === 0) {
        for (const rawTarget of targets) {
            const parsed = parseWikiReference(rawTarget);
            if (parsed?.targetType === 'micro') {
                out[rawTarget] = '#';
                resolvedSet.add(rawTarget);
            }
        }
        return attachResolvedMeta(out);
    }

    const matchClauses: string[] = [];
    const matchBinds: string[] = [];
    if (slugList.length > 0) {
        matchClauses.push(`LOWER(slug) IN (${slugList.map(() => '?').join(', ')})`);
        matchBinds.push(...slugList);
    }
    if (titleList.length > 0) {
        matchClauses.push(`LOWER(TRIM(title)) IN (${titleList.map(() => '?').join(', ')})`);
        matchBinds.push(...titleList);
    }

    const nowIso = new Date().toISOString();
    const pubSql = (tbl: 'articles' | 'pages') => `
        SELECT slug, title, locale
        FROM ${tbl}
        WHERE site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL)
          AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
          AND (${matchClauses.join(' OR ')})
        ORDER BY CASE WHEN LOWER(locale) = LOWER(?) THEN 0 ELSE 1 END ASC
        LIMIT 200
    `;
    const locArg = currentLocale || defaultLocale;
    const [artRes, pageRes] = await Promise.all([
        db.prepare(pubSql('articles')).bind(siteId, nowIso, ...matchBinds, locArg).all<{ slug: string; title: string; locale: string }>(),
        db.prepare(pubSql('pages')).bind(siteId, nowIso, ...matchBinds, locArg).all<{ slug: string; title: string; locale: string }>()
    ]);

    const indexRows = (rows: Array<{ slug: string; title: string; locale: string }>) => {
        const bySlug = new Map<string, { slug: string; locale: string }>();
        const byTitle = new Map<string, { slug: string; locale: string }>();
        for (const r of rows) {
            const ls = r.slug === '/' ? '/' : String(r.slug || '').replace(/^\/+/, '').toLowerCase();
            const lt = String(r.title || '').trim().toLowerCase();
            if (ls && !bySlug.has(ls)) bySlug.set(ls, r);
            if (lt && !byTitle.has(lt)) byTitle.set(lt, r);
        }
        return { bySlug, byTitle };
    };

    const artIdx = indexRows(artRes.results || []);
    const pageIdx = indexRows(pageRes.results || []);

    for (const rawTarget of targets) {
        const parsed = parseWikiReference(rawTarget);
        if (parsed?.targetType === 'micro') {
            out[rawTarget] = '#';
            resolvedSet.add(rawTarget);
            continue;
        }
        const keyStr = parsed ? parsed.targetKey : rawTarget;
        const cleanCand = keyStr === '/' ? '/' : keyStr.replace(/^\/+/, '');
        const lowerCand = cleanCand.toLowerCase();
        const lowerTitle = keyStr.trim().toLowerCase();
        const normCand = cleanCand === '/' ? '/' : normalizeContentSlug(cleanCand, 'article');

        let hit: { slug: string; locale: string } | undefined;
        if (!parsed?.targetType || parsed.targetType === 'article') {
            hit = artIdx.bySlug.get(lowerCand) || artIdx.byTitle.get(lowerTitle) || (normCand ? artIdx.bySlug.get(normCand) : undefined);
        }
        if (!hit && (!parsed?.targetType || parsed.targetType === 'page')) {
            hit = pageIdx.bySlug.get(lowerCand) || pageIdx.byTitle.get(lowerTitle) || (normCand ? pageIdx.bySlug.get(normCand) : undefined);
        }

        if (hit) {
            out[rawTarget] = buildLocalizedRoutePath(hit.slug, hit.locale || locArg, defaultLocale);
            resolvedSet.add(rawTarget);
        } else {
            out[rawTarget] = buildLocalizedRoutePath(cleanCand, locArg, defaultLocale);
        }
    }
    return attachResolvedMeta(out);
}
