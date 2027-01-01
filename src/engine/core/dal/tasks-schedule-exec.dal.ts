import type { D1Database } from '@cloudflare/workers-types';
import { invalidateSiteCache, markTranslationGroupPeersDirty, buildMarkHomeAndSitemapRoutesDirtyStatement } from './cache-index.dal';
import { findInboundRelationSourcePaths } from './relations.dal';
import { findSiteById } from './sites.dal';
import { buildLocalizedRoutePath } from '../locale-utils';
import { buildUnpublishNodesByIdStatements } from './tasks.dal';

export async function executePublishDueArticles(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString()
): Promise<number> {
    const results = await db.batch(
        (['articles', 'pages', 'micros'] as const).map((tbl) =>
            db.prepare(`
                UPDATE ${tbl}
                SET status = 'published',
                    published_at = COALESCE(NULLIF(published_at, ''), ?),
                    updated_at = ?
                WHERE site_id = ? AND status = 'scheduled' AND deleted_at IS NULL
                  AND NULLIF(published_at, '') IS NOT NULL
                  AND REPLACE(published_at, ' ', 'T') <= ?
            `).bind(nowIso, nowIso, siteId, nowIso)
        )
    );
    return results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0);
}

export async function executeUnpublishDueContent(
    db: D1Database,
    siteId: string,
    nowIso: string = new Date().toISOString(),
    explicitEnv?: Record<string, any>
): Promise<number> {
    const batchRes = await db.batch(
        (['articles', 'pages', 'micros'] as const).map((tbl) =>
            db.prepare(`
                SELECT id, slug, locale, ${tbl === 'micros' ? 'NULL as translation_group_id' : 'translation_group_id'} FROM ${tbl}
                WHERE site_id = ? AND status = 'published' AND deleted_at IS NULL
                  AND NULLIF(json_extract(metadata, '$.unpublish_at'), '') IS NOT NULL
                  AND REPLACE(json_extract(metadata, '$.unpublish_at'), ' ', 'T') <= ?
            `).bind(siteId, nowIso)
        )
    );
    const rows = batchRes.flatMap((res) => (res?.results || []) as Array<{ id: string; slug: string; locale?: string; translation_group_id?: string | null }>);
    if (rows.length === 0) return 0;

    const site = await findSiteById(db, siteId).catch(() => null);
    const defaultLocale = site?.default_locale || 'zh-CN';
    const stmts = [
        ...rows.flatMap(r => buildUnpublishNodesByIdStatements(db, r.id, siteId)),
        buildMarkHomeAndSitemapRoutesDirtyStatement(db, siteId, nowIso)
    ];
    for (let i = 0; i < stmts.length; i += 45) {
        await db.batch(stmts.slice(i, i + 45));
    }
    const affectedSet = new Set<string>(
        rows.map(r => buildLocalizedRoutePath(r.slug === '/' ? '/' : `/${String(r.slug || '').replace(/^\/+/, '')}`, r.locale || defaultLocale, defaultLocale))
    );
    const dirtySet = new Set<string>();
    for (const r of rows) {
        const peerPaths = await markTranslationGroupPeersDirty(db, siteId, r.id, r.translation_group_id);
        peerPaths.forEach(p => affectedSet.add(p));
        const inPaths = await findInboundRelationSourcePaths(db, siteId, r.id, r.slug ? [r.slug] : [], defaultLocale);
        inPaths.forEach(p => {
            dirtySet.add(p);
            affectedSet.add(p);
        });
    }
    await invalidateSiteCache(db, {
        siteId,
        invalidateSiteMemory: false,
        invalidateQuery: true,
        dependencies: ['article:*', 'page:*', 'micro:*'],
        dirtyPaths: Array.from(dirtySet),
        purgePaths: Array.from(affectedSet),
        includeSystemFeeds: true,
        siteOverride: site,
        env: explicitEnv
    });
    return rows.length;
}
