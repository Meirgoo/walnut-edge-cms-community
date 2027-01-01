import type { D1Database } from '@cloudflare/workers-types';
import { buildPageTypeNotInSqlPredicate, mapContentEntityRow, type ContentEntity } from './content-common';
import { normalizeLocaleCode } from '../locale-utils';
import { parseJson } from '../utils-core';

export async function findPublishedParameterizedPages(
    db: D1Database,
    siteId: string,
    includeDrafts = false
): Promise<Array<ContentEntity & { content_raw?: string }>> {
    if (!siteId) return [];
    const nowIso = new Date().toISOString();
    const statusClause = includeDrafts
        ? `p.status IN ('published', 'draft', 'scheduled')`
        : `p.status = 'published' AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?)`;
    const binds = includeDrafts ? [siteId] : [siteId, nowIso];
    const { results } = await db.prepare(`
        SELECT p.*, 'page' as type, COALESCE(v.content_raw, '') as content_raw
        FROM pages p
        LEFT JOIN entity_versions v ON v.id = p.current_version_id AND v.entity_type = 'page'
        WHERE p.site_id = ?
          AND p.slug LIKE '%:%'
          AND p.deleted_at IS NULL
          AND ${statusClause}
          AND ${buildPageTypeNotInSqlPredicate('p', ['template', 'redirect'])}
        ORDER BY p.updated_at DESC
        LIMIT 100
    `).bind(...binds).all<Record<string, unknown>>();
    return (results || []).map((r) => mapContentEntityRow(r, 'page'));
}

export async function findTranslatedTemplatePage(
    db: D1Database,
    siteId: string,
    translationGroupId: string,
    targetLocale: string,
    includeDrafts = false
): Promise<ContentEntity | null> {
    if (!translationGroupId || !targetLocale) return null;
    const statusFilter = includeDrafts ? `status IN ('published', 'draft', 'scheduled')` : `status = 'published'`;
    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND json_valid(metadata) = 1
           AND translation_group_id = ?
           AND json_extract(metadata, '$.page_type') = 'template'
           AND ${statusFilter}
           AND deleted_at IS NULL`
    ).bind(siteId, translationGroupId).all<Record<string, unknown>>();
    const targetNorm = normalizeLocaleCode(targetLocale).toLowerCase();
    const match = (rows.results || []).find((r: any) =>
        normalizeLocaleCode(r.locale || '').toLowerCase() === targetNorm
    );
    return match ? mapContentEntityRow(match, 'page') : null;
}

export async function findPageLookupTargetBySlug(
    db: D1Database,
    siteId: string,
    slug: string,
    mode: 'template' | 'parent',
    locale?: string
): Promise<ContentEntity | null> {
    const raw = String(slug || '').trim();
    if (!raw || !siteId) return null;
    const clean = raw.replace(/^\/+|\/+$/g, '');
    const candidateList = [raw, clean, clean ? `/${clean}` : '/'];
    if (!clean || raw === '/') candidateList.push('index');
    if (clean === 'index') candidateList.push('/');
    const candidates = Array.from(new Set(candidateList.filter(Boolean)));
    const placeholders = candidates.map(() => '?').join(', ');
    const typeClause = mode === 'template'
        ? `json_valid(metadata) = 1 AND json_extract(metadata, '$.page_type') = 'template'`
        : `(json_valid(metadata) = 0 OR COALESCE(json_extract(metadata, '$.page_type'), 'single') != 'template')`;

    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND deleted_at IS NULL
           AND ${typeClause}
           AND slug IN (${placeholders})
         ORDER BY CASE WHEN status = 'published' THEN 0 ELSE 1 END, updated_at DESC`
    ).bind(siteId, ...candidates).all<Record<string, unknown>>();

    const list = rows.results || [];
    if (!list.length) return null;
    if (locale) {
        const targetNorm = normalizeLocaleCode(locale).toLowerCase();
        const localeMatch = list.find((r: any) => normalizeLocaleCode(r.locale || '').toLowerCase() === targetNorm);
        if (localeMatch) return mapContentEntityRow(localeMatch, 'page');
    }
    return mapContentEntityRow(list[0], 'page');
}

export async function findPreferredArticleTemplatePage(
    db: D1Database,
    siteId: string,
    requestLocale?: string,
    siteDefaultLocale?: string,
    includeDrafts = false
): Promise<ContentEntity | null> {
    if (!siteId) return null;
    const statusFilter = includeDrafts ? `status IN ('published', 'draft', 'scheduled')` : `status = 'published'`;
    const rows = await db.prepare(
        `SELECT *, 'page' as type FROM pages
         WHERE site_id = ?
           AND ${statusFilter}
           AND deleted_at IS NULL
           AND (LOWER(slug) LIKE '%article%' OR metadata LIKE '%article-view%')
         ORDER BY updated_at DESC
         LIMIT 50`
    ).bind(siteId).all<Record<string, unknown>>();

    const reqNorm = requestLocale ? normalizeLocaleCode(requestLocale).toLowerCase() : '';
    const defNorm = siteDefaultLocale ? normalizeLocaleCode(siteDefaultLocale).toLowerCase() : '';
    let bestRow: any = null;
    let bestScore = 0;

    for (const row of (rows.results || [])) {
        const metaObj = parseJson<Record<string, any>>(row.metadata, {});
        if (metaObj?.page_type !== 'template') continue;

        const slugNorm = String(row.slug || '').trim().toLowerCase();
        const metaStr = typeof row.metadata === 'string' ? row.metadata.toLowerCase() : JSON.stringify(metaObj).toLowerCase();
        const isArticleSlug = slugNorm.includes('article');
        const hasArticleViewBlock = metaStr.includes('article-view');
        if (!isArticleSlug && !hasArticleViewBlock) continue;

        let score = 0;
        if (slugNorm === 'layout-article' || slugNorm === 'tpl-article-detail') score += 20;
        else if (isArticleSlug) score += 12;
        if (hasArticleViewBlock) score += 10;

        const rowLoc = normalizeLocaleCode(String(row.locale || defNorm || 'zh-CN')).toLowerCase();
        if (reqNorm && rowLoc === reqNorm) score += 100;
        else if (defNorm && rowLoc === defNorm) score += 40;

        if (score > bestScore) {
            bestScore = score;
            bestRow = row;
        }
    }

    return bestRow ? mapContentEntityRow(bestRow, 'page') : null;
}
