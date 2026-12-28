import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../i18n';
import type { MicroProgress } from '../../types';
import { isRestrictedAccess, parseJson, buildPublicAccessSqlPredicate, buildRobotsIndexableSqlPredicate } from './content-common';
import { normalizeContentSlug, normalizeTaxonomySlug, extractApiProtocolReferences, parseWikiReference } from '../../../shared/content-rules';

const TRANSLATION_GROUP_KEY_RE = /^[a-z0-9_-]+$/;
export const MAX_TRANSLATION_GROUP_LENGTH = 64;

export function normalizeTranslationGroupKey(raw?: unknown): string {
    if (raw === undefined || raw === null) return '';
    const normalized = String(raw).trim().toLowerCase();
    if (!normalized) return '';
    if (normalized.length > MAX_TRANSLATION_GROUP_LENGTH) {
        throw new Error(`INVALID_TRANSLATION_GROUP_LENGTH: translation_group must be at most ${MAX_TRANSLATION_GROUP_LENGTH} characters`);
    }
    if (!TRANSLATION_GROUP_KEY_RE.test(normalized)) {
        throw new Error('INVALID_TRANSLATION_GROUP_FORMAT: translation_group may only contain [a-z0-9_-]');
    }
    return normalized;
}

export async function assertTranslationGroupConstraints(
    db: D1Database,
    params: {
        siteId: string;
        entityType: 'page' | 'article';
        entityId?: string | null;
        translationGroupId: string;
        locale: string;
        pageType?: string;
    }
): Promise<void> {
    const tgId = params.translationGroupId;
    if (!tgId || !params.siteId) return;

    const tbl = params.entityType === 'page' ? 'pages' : 'articles';
    const peersRes = await db.prepare(
        params.entityType === 'page'
            ? `SELECT id, locale, metadata FROM pages WHERE site_id = ? AND deleted_at IS NULL AND translation_group_id = ?`
            : `SELECT id, locale FROM articles WHERE site_id = ? AND deleted_at IS NULL AND translation_group_id = ?`
    ).bind(params.siteId, tgId).all<{ id: string; locale?: string; metadata?: string }>();

    const targetLocNorm = normalizeLocaleCode(params.locale || 'zh-CN').toLowerCase();
    const excludeId = params.entityId || '';
    const peers = (peersRes?.results || []).filter(r => r.id !== excludeId);

    for (const peer of peers) {
        const peerLocNorm = normalizeLocaleCode(peer.locale || 'zh-CN').toLowerCase();
        if (peerLocNorm === targetLocNorm) {
            throw new Error(`TRANSLATION_GROUP_LOCALE_CONFLICT: Translation group "${tgId}" already contains a "${params.locale}" entry`);
        }
    }

    if (params.entityType === 'page') {
        const incomingPageType = String(params.pageType || 'single').trim() || 'single';
        for (const pagePeer of peers) {
            const pMeta = parseJson<Record<string, any>>(pagePeer.metadata, {});
            const existingPageType = String(pMeta.page_type || 'single').trim() || 'single';
            if (existingPageType !== incomingPageType) {
                throw new Error(`TRANSLATION_GROUP_TYPE_MISMATCH: Translation group "${tgId}" binds page_type "${existingPageType}", cannot mix "${incomingPageType}"`);
            }
        }
    }
    void tbl;
}

export async function shouldDetachIntoFreshTranslationGroup(
    db: D1Database,
    siteId: string,
    existingTgId: string,
    excludeEntityId?: string | null,
    entityType?: 'article' | 'page'
): Promise<boolean> {
    if (!existingTgId) return false;
    if (!existingTgId.startsWith('tg_')) return true;

    const excludeId = excludeEntityId || '';
    const queries: D1PreparedStatement[] = [];
    if (!entityType || entityType === 'page') {
        queries.push(db.prepare(`SELECT id FROM pages WHERE site_id = ? AND deleted_at IS NULL AND id != ? AND translation_group_id = ? LIMIT 1`).bind(siteId, excludeId, existingTgId));
    }
    if (!entityType || entityType === 'article') {
        queries.push(db.prepare(`SELECT id FROM articles WHERE site_id = ? AND deleted_at IS NULL AND id != ? AND translation_group_id = ? LIMIT 1`).bind(siteId, excludeId, existingTgId));
    }
    queries.push(db.prepare(`SELECT settings FROM sites WHERE id = ? LIMIT 1`).bind(siteId));
    const res = await db.batch(queries);
    const peerHits = res.slice(0, queries.length - 1);
    if (peerHits.some((r) => (r?.results?.length || 0) > 0)) return true;
    const settingsRaw = (res[queries.length - 1]?.results?.[0] as { settings?: string } | undefined)?.settings;
    const customNames = extractCustomTranslationGroupNames(settingsRaw, entityType);
    return Boolean(customNames[existingTgId]);
}

export async function resolveAndValidateEntityTranslationGroupInDb(
    db: D1Database,
    params: {
        siteId: string;
        entityType: 'page' | 'article';
        entityId?: string | null;
        isEdit: boolean;
        rawExplicitTg?: unknown;
        hasExplicitTgField: boolean;
        existingTgId?: string | null;
        locale: string;
        pageType?: string;
    }
): Promise<string> {
    const genGroupId = () => `tg_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const normTg = normalizeTranslationGroupKey(params.rawExplicitTg);
    let finalTgId: string;
    if (normTg) {
        finalTgId = normTg;
    } else if (!params.isEdit) {
        finalTgId = genGroupId();
    } else {
        const prevTg = String(params.existingTgId || '').trim();
        if (!params.hasExplicitTgField) {
            finalTgId = prevTg || genGroupId();
        } else if (prevTg && await shouldDetachIntoFreshTranslationGroup(db, params.siteId, prevTg, params.entityId, params.entityType)) {
            finalTgId = genGroupId();
        } else {
            finalTgId = prevTg || genGroupId();
        }
    }

    await assertTranslationGroupConstraints(db, {
        siteId: params.siteId,
        entityType: params.entityType,
        entityId: params.isEdit ? params.entityId : null,
        translationGroupId: finalTgId,
        locale: params.locale,
        pageType: params.pageType
    });

    return finalTgId;
}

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
    ).all<any>();

    return (results || [])
        .filter((r: any) => !r.password && !isRestrictedAccess(r.visibility))
        .map(({ visibility: _v, password: _p, ...rest }: any) => rest);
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
    if (entityType === 'article') {
        return await db.prepare(
            `SELECT id, translation_group_id, slug, locale, 'article' as type FROM articles WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC LIMIT 1`
        ).bind(...artBind, nodeIdOrSlug).first<any>();
    }
    if (entityType === 'page') {
        return await db.prepare(
            `SELECT id, translation_group_id, slug, locale, 'page' as type FROM pages WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC LIMIT 1`
        ).bind(...pageBind, nodeIdOrSlug).first<any>();
    }
    return await db.prepare(
        `SELECT id, translation_group_id, slug, locale, type FROM (
            SELECT id, translation_group_id, slug, locale, 'article' as type FROM articles WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL
            UNION ALL
            SELECT id, translation_group_id, slug, locale, 'page' as type FROM pages WHERE ${siteFilter}(id = ? OR slug = ?) AND deleted_at IS NULL
         )
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC
         LIMIT 1`
    ).bind(...artBind, ...pageBind, nodeIdOrSlug).first<any>();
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

export function extractCustomTranslationGroupNames(settings: unknown, entityType?: 'article' | 'page'): Record<string, string> {
    const parsed = (settings && typeof settings === 'object' && !Array.isArray(settings))
        ? (settings as Record<string, any>)
        : parseJson<Record<string, any>>(settings, {});
    const raw = parsed?.translation_group_names;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const result: Record<string, string> = {};
    const types: Array<'article' | 'page'> = entityType ? [entityType] : ['article', 'page'];
    for (const t of types) {
        const scoped = raw[t];
        if (scoped && typeof scoped === 'object' && !Array.isArray(scoped)) {
            for (const [id, name] of Object.entries(scoped)) {
                const key = String(id || '').trim();
                const val = typeof name === 'string' ? name.trim() : '';
                if (key && val) result[key] = val;
            }
        }
    }
    return result;
}

export function mergeTranslationGroupRows(
    rows: Array<{ id: string; name: string; locales_csv?: string | null }>,
    customNames: Record<string, string>
): Array<{ id: string; name: string; locales: string[]; isCustomName?: boolean }> {
    const merged = new Map<string, { name: string; locales: string[]; isCustomName: boolean }>();
    for (const row of rows) {
        if (!row?.id) continue;
        const locales = Array.from(new Set(
            String(row.locales_csv || '')
                .split(',')
                .map(s => s.trim())
                .filter(Boolean)
        ));
        merged.set(row.id, {
            name: customNames[row.id] || row.name || row.id,
            locales,
            isCustomName: Boolean(customNames[row.id])
        });
    }
    for (const [id, name] of Object.entries(customNames)) {
        if (!merged.has(id)) merged.set(id, { name, locales: [], isCustomName: true });
    }
    return Array.from(merged.entries())
        .map(([id, entry]) => ({ id, name: entry.name, locales: entry.locales, isCustomName: entry.isCustomName }))
        .sort((a, b) => a.id.localeCompare(b.id));
}

export async function findTranslationGroups(
    db: D1Database,
    siteId: string,
    entityType?: 'article' | 'page'
): Promise<Array<{ id: string; name: string; locales: string[]; isCustomName?: boolean }>> {
    const sourceSql = entityType === 'article'
        ? `SELECT site_id, translation_group_id as tg_id, locale, title FROM articles WHERE site_id = ? AND deleted_at IS NULL`
        : entityType === 'page'
            ? `SELECT site_id, translation_group_id as tg_id, locale, title FROM pages WHERE site_id = ? AND deleted_at IS NULL`
            : `SELECT site_id, translation_group_id as tg_id, locale, title FROM articles WHERE site_id = ? AND deleted_at IS NULL
               UNION ALL
               SELECT site_id, translation_group_id as tg_id, locale, title FROM pages WHERE site_id = ? AND deleted_at IS NULL`;
    const binds = entityType ? [siteId] : [siteId, siteId];
    const [groupsRes, siteRes] = await db.batch([
        db.prepare(`
            SELECT tg_id as id,
                   COALESCE(MAX(CASE WHEN LOWER(locale) = LOWER(s.default_locale) THEN title END), MAX(title), tg_id) as name,
                   GROUP_CONCAT(DISTINCT locale) as locales_csv
            FROM (${sourceSql}) g
            LEFT JOIN sites s ON s.id = g.site_id
            WHERE g.tg_id IS NOT NULL AND g.tg_id != ''
            GROUP BY g.tg_id
            ORDER BY g.tg_id ASC
        `).bind(...binds),
        db.prepare(`SELECT settings FROM sites WHERE id = ? LIMIT 1`).bind(siteId)
    ]);
    const rows = (groupsRes?.results || []) as Array<{ id: string; name: string; locales_csv?: string | null }>;
    const siteRow = siteRes?.results?.[0] as { settings?: string } | undefined;
    return mergeTranslationGroupRows(rows, extractCustomTranslationGroupNames(siteRow?.settings, entityType));
}

export const getTranslationGroupsData = (db: D1Database, siteId: string, entityType?: 'article' | 'page') =>
    findTranslationGroups(db, siteId, entityType);

export function buildDeleteTranslationGroupStatements(
    db: D1Database,
    groupId: string,
    siteId: string,
    entityType?: 'article' | 'page'
): D1PreparedStatement[] {
    const stmts: D1PreparedStatement[] = [];
    if (!entityType || entityType === 'article') {
        stmts.push(db.prepare(`UPDATE articles SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id') WHERE translation_group_id = ? AND site_id = ?`).bind(groupId, siteId));
    }
    if (!entityType || entityType === 'page') {
        stmts.push(db.prepare(`UPDATE pages SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id') WHERE translation_group_id = ? AND site_id = ?`).bind(groupId, siteId));
    }
    return stmts;
}

export function buildJoinTranslationGroupStatements(
    db: D1Database,
    nodeId: string,
    groupId: string,
    siteId?: string
): D1PreparedStatement[] {
    return siteId
        ? [
            db.prepare(`UPDATE articles SET translation_group_id = ?, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(groupId, nodeId, siteId),
            db.prepare(`UPDATE pages SET translation_group_id = ?, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(groupId, nodeId, siteId)
        ]
        : [
            db.prepare(`UPDATE articles SET translation_group_id = ?, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(groupId, nodeId),
            db.prepare(`UPDATE pages SET translation_group_id = ?, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(groupId, nodeId)
        ];
}

export function buildLeaveTranslationGroupStatements(
    db: D1Database,
    nodeId: string,
    siteId?: string
): D1PreparedStatement[] {
    return siteId
        ? [
            db.prepare(`UPDATE articles SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(nodeId, siteId),
            db.prepare(`UPDATE pages SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`).bind(nodeId, siteId)
        ]
        : [
            db.prepare(`UPDATE articles SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(nodeId),
            db.prepare(`UPDATE pages SET translation_group_id = NULL, metadata = json_remove(COALESCE(metadata, '{}'), '$.translation_group_id'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(nodeId)
        ];
}

export function buildClearWikiRelationsStatement(db: D1Database, sourceId: string): D1PreparedStatement {
    return db.prepare(`DELETE FROM content_relations WHERE source_id = ? AND relation_type = 'wiki_link'`).bind(sourceId);
}

function buildWikiSlugLookupMaps(rows: Array<{ id: string; slug: string; title: string }>, normalizePath = false): Map<string, string> {
    const map = new Map<string, string>();
    for (const r of rows) {
        if (r.slug) {
            if (!map.has(r.slug)) map.set(r.slug, r.id);
            const stripped = r.slug === '/' ? '/' : r.slug.replace(/^\/+/, '');
            if (stripped && !map.has(stripped)) map.set(stripped, r.id);
            if (normalizePath && !map.has(stripped.toLowerCase())) map.set(stripped.toLowerCase(), r.id);
        }
        if (r.title && !map.has(r.title)) map.set(r.title, r.id);
    }
    return map;
}

export async function findWikiTargetsBatch(
    db: D1Database,
    siteId: string,
    targetSlugs: string[],
    preferredLocale?: string
): Promise<Map<string, { id: string; type: 'article' | 'page' | 'micro' }>> {
    const out = new Map<string, { id: string; type: 'article' | 'page' | 'micro' }>();
    if (!targetSlugs || targetSlugs.length === 0) return out;

    const nowIso = new Date().toISOString();
    const prefOrder = preferredLocale ? `ORDER BY CASE WHEN LOWER(locale) = LOWER(?) THEN 0 ELSE 1 END ASC` : '';
    const pubCond = `site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL`;
    const binds = preferredLocale ? [siteId, nowIso, preferredLocale] : [siteId, nowIso];

    const [artRes, pageRes, microRes] = await Promise.all([
        db.prepare(`SELECT id, slug, title FROM articles WHERE ${pubCond} ${prefOrder} LIMIT 1000`).bind(...binds).all<{ id: string; slug: string; title: string }>(),
        db.prepare(`SELECT id, slug, title FROM pages WHERE ${pubCond} ${prefOrder} LIMIT 1000`).bind(...binds).all<{ id: string; slug: string; title: string }>(),
        db.prepare(`SELECT id, slug, title FROM micros WHERE ${pubCond} ${prefOrder} LIMIT 1000`).bind(...binds).all<{ id: string; slug: string; title: string }>()
    ]);

    const exactArt = buildWikiSlugLookupMaps(artRes.results || [], true);
    const exactPage = buildWikiSlugLookupMaps(pageRes.results || [], true);
    const exactMicro = buildWikiSlugLookupMaps(microRes.results || [], false);

    const lookupInMap = (map: Map<string, string>, rawKey: string, allowPathNorm: boolean): string | undefined => {
        const noSlash = rawKey === '/' ? '/' : rawKey.replace(/^\/+/, '');
        const cleanCand = noSlash === '/' ? '/' : normalizeContentSlug(noSlash, 'article');
        return map.get(rawKey)
            || map.get(noSlash)
            || (allowPathNorm ? map.get(noSlash.toLowerCase()) : undefined)
            || (cleanCand ? map.get(cleanCand) : undefined);
    };

    for (const rawTarget of targetSlugs) {
        const parsed = parseWikiReference(rawTarget);
        const targetType = parsed?.targetType;
        const targetKey = parsed ? parsed.targetKey : String(rawTarget || '').trim();
        if (!targetKey) continue;

        if (!targetType || targetType === 'article') {
            const artId = lookupInMap(exactArt, targetKey, true);
            if (artId) {
                out.set(rawTarget, { id: artId, type: 'article' });
                continue;
            }
            if (targetType === 'article') continue;
        }
        if (!targetType || targetType === 'page') {
            const pageId = lookupInMap(exactPage, targetKey, true);
            if (pageId) {
                out.set(rawTarget, { id: pageId, type: 'page' });
                continue;
            }
            if (targetType === 'page') continue;
        }
        if (!targetType || targetType === 'micro') {
            const microId = lookupInMap(exactMicro, targetKey, false);
            if (microId) {
                out.set(rawTarget, { id: microId, type: 'micro' });
            }
        }
    }
    return out;
}

export async function resolveWikiLinkTargetsMap(
    db: D1Database,
    siteId: string,
    rawTargets: string[],
    currentLocale: string,
    defaultLocale: string
): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const targets = Array.from(new Set(rawTargets.map(t => String(t || '').trim()).filter(Boolean)));
    if (targets.length === 0) return out;

    const nowIso = new Date().toISOString();
    const pubSql = (tbl: 'articles' | 'pages') => `
        SELECT slug, title, locale
        FROM ${tbl}
        WHERE site_id = ? AND status = 'published' AND (visibility = 'public' OR visibility IS NULL) AND (published_at IS NULL OR REPLACE(published_at, ' ', 'T') <= ?) AND deleted_at IS NULL
        ORDER BY CASE WHEN LOWER(locale) = LOWER(?) THEN 0 ELSE 1 END ASC
        LIMIT 1000
    `;
    const locArg = currentLocale || defaultLocale;
    const [artRes, pageRes] = await Promise.all([
        db.prepare(pubSql('articles')).bind(siteId, nowIso, locArg).all<{ slug: string; title: string; locale: string }>(),
        db.prepare(pubSql('pages')).bind(siteId, nowIso, locArg).all<{ slug: string; title: string; locale: string }>()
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
        } else {
            out[rawTarget] = buildLocalizedRoutePath(cleanCand, locArg, defaultLocale);
        }
    }
    return out;
}

export async function findInboundRelationSourcePaths(
    db: D1Database,
    siteId: string,
    entityId: string,
    slugCandidates: string[],
    defaultLocale: string
): Promise<string[]> {
    const cleanCands = Array.from(new Set(slugCandidates.flatMap(s => {
        const clean = String(s || '').trim().toLowerCase();
        return clean ? [clean, `article:${clean}`, `page:${clean}`, `micro:${clean}`] : [];
    })));
    const ph = cleanCands.length > 0 ? cleanCands.map(() => '?').join(', ') : `'__none__'`;
    const { results } = await db.prepare(`
        SELECT DISTINCT a.slug, a.locale
        FROM content_relations r
        JOIN articles a ON a.id = r.source_id
        WHERE r.site_id = ? AND (r.target_id = ? OR LOWER(r.target_slug) IN (${ph})) AND a.deleted_at IS NULL
        UNION
        SELECT DISTINCT p.slug, p.locale
        FROM content_relations r
        JOIN pages p ON p.id = r.source_id
        WHERE r.site_id = ? AND (r.target_id = ? OR LOWER(r.target_slug) IN (${ph})) AND p.deleted_at IS NULL
    `).bind(
        siteId, entityId, ...(cleanCands.length > 0 ? cleanCands : []),
        siteId, entityId, ...(cleanCands.length > 0 ? cleanCands : [])
    ).all<{ slug: string; locale: string }>();

    const rows = results || [];
    const paths = rows.map(r => {
        const cleanSlug = String(r.slug || '').replace(/^\/+|\/+$/g, '');
        return buildLocalizedRoutePath(cleanSlug || '/', r.locale || defaultLocale, defaultLocale);
    });
    return Array.from(new Set(paths));
}

export function buildInsertContentRelationStatement(
    db: D1Database,
    params: {
        id: string;
        siteId: string;
        sourceId: string;
        sourceType: string;
        targetId: string | null;
        targetType: string;
        targetSlug: string;
        relationType?: string;
        createdAt: string;
    }
): D1PreparedStatement {
    return db.prepare(
        `INSERT INTO content_relations (id, site_id, source_id, source_type, target_id, target_type, target_slug, relation_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
        params.id,
        params.siteId,
        params.sourceId,
        params.sourceType,
        params.targetId,
        params.targetType,
        params.targetSlug,
        params.relationType || 'wiki_link',
        params.createdAt
    );
}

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
