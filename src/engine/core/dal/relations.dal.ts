import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { buildLocalizedRoutePath, normalizeLocaleCode } from '../locale-utils';
import type { MicroProgress } from '../../types';
import { isRestrictedAccess, parseJson, buildPublicAccessSqlPredicate, buildRobotsIndexableSqlPredicate } from './content-common';
import { normalizeContentSlug, normalizeTaxonomySlug, parseWikiReference } from '../../../shared/content-rules';

const TRANSLATION_GROUP_KEY_RE = /^[a-z0-9_-]+$/;
export const MAX_TRANSLATION_GROUP_LENGTH = 64;

export {
    getNodeBacklinks,
    getArticleNavigationAndRelated,
    findPeerTranslationNodes,
    findNodeTranslationInfo,
    getPeerTranslationLinks,
    resolveWikiLinkTargetsMap,
    type ArticleNavSummary
} from './relations-read.dal';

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

function expandInboundTargetSlugCandidates(slugCandidates: string[]): string[] {
    return Array.from(new Set(slugCandidates.flatMap((s) => {
        const clean = String(s || '').trim().toLowerCase();
        if (!clean) return [];
        const bare = clean === '/' ? '/' : clean.replace(/^\/+/, '');
        const items = [clean, bare];
        if (bare !== '/') items.push(`/${bare}`);
        items.push(`article:${bare}`, `page:${bare}`, `micro:${bare}`);
        return items;
    })));
}

export async function backfillBrokenWikiRelationTargets(
    db: D1Database,
    siteId: string,
    entityId: string,
    entityType: 'article' | 'page',
    slugCandidates: string[]
): Promise<void> {
    const cleanCands = expandInboundTargetSlugCandidates(slugCandidates);
    if (!entityId || cleanCands.length === 0) return;
    const ph = cleanCands.map(() => '?').join(', ');
    await db.prepare(`
        UPDATE content_relations
        SET target_id = ?, target_type = ?
        WHERE site_id = ?
          AND relation_type = 'wiki_link'
          AND target_id IS NULL
          AND LOWER(target_slug) IN (${ph})
    `).bind(entityId, entityType, siteId, ...cleanCands).run();
}

export async function findInboundRelationSourcePaths(
    db: D1Database,
    siteId: string,
    entityId: string,
    slugCandidates: string[],
    defaultLocale: string
): Promise<string[]> {
    const cleanCands = expandInboundTargetSlugCandidates(slugCandidates);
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
