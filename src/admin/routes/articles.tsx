import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine';
import {
    findArticlesListBundle,
    findNewArticleEditorDependencies,
    findContentEntityById,
    getContentEditorInitData,
    findPublishedTheme,
    parseJson,
    getAdminLocale,
    getUserTimezone,
    t,
    getRequestDb
} from '../../engine';
import { ArtifactListPage, ArticleRow } from '../pages/ArtifactList';
import { ContentEditorPage } from '../pages/ContentEditor';
import {
    getAdminRouteContext,
    parseNodeMetadata,
    extractNodeCategory,
    renderStatusBadge,
    runAdminPipeline,
    handleSaveEntity,
    resolveAdminListPagination,
    createDeleteRouteHandler,
    createBatchSoftDeleteHandler,
    createBatchCategoryHandler,
    createBatchPrefixReplaceHandler,
    createExportSelectedHandler,
    createBatchImportHandler,
    handleCreateFromJsonRequest,
    mountTranslationGroupRoutes
} from './common';

export const articlesRouter = new Hono<AppHonoEnv>();

articlesRouter.get('/trash', (c) => {
    const search = new URL(c.req.url).search || '';
    return c.redirect(`/admin/trash${search}`);
});

articlesRouter.get('/', async (c) => {
    const activeSiteId = c.get('siteId') || '';
    const paging = resolveAdminListPagination(c, c.get('user'), 200);
    const tDbStart = performance.now();
    const reqDb = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const {
        articles: nodes,
        trashCount,
        totalCount,
        totalRows,
        sites,
        templatePages,
        mdComponents,
        mdComponentsMap,
        themeLocales,
        siteTaxonomy,
        recentMedia,
        existingRoutes
    } = await findArticlesListBundle(reqDb, activeSiteId, paging);
    c.header('Server-Timing', `db;dur=${(performance.now() - tDbStart).toFixed(2)}`);
    const ctx = await getAdminRouteContext(c, sites);
    const siteDefaultLocale = ctx.activeSite?.default_locale || 'zh-CN';

    const articleRows: ArticleRow[] = nodes.map(node => {
        const metaObj = parseNodeMetadata(node.metadata);
        return {
            id: node.id,
            slug: node.slug,
            type: node.type,
            title: node.title,
            locale: node.locale || siteDefaultLocale,
            progress: node.progress,
            status: node.status,
            tags: Array.isArray(metaObj.tags) ? metaObj.tags : [],
            category: extractNodeCategory(metaObj),
            translation_group_id: node.translation_group_id || undefined,
            translation_group_name: node.translation_group_name || undefined,
            updated_at: node.updated_at
        };
    });

    return c.html(
        <ArtifactListPage
            items={articleRows}
            trashCount={trashCount}
            pagination={{ page: paging.page, limit: paging.limit, total: totalCount, totalRows }}
            templatePages={templatePages}
            mdComponents={mdComponents}
            mdComponentsMap={mdComponentsMap}
            themeLocales={themeLocales}
            siteTaxonomy={siteTaxonomy}
            recentMedia={recentMedia}
            existingRoutes={existingRoutes}
            {...ctx}
        />
    );
});

articlesRouter.get('/new/:type', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const type = c.req.param('type');

    const [deps, theme] = await Promise.all([
        findNewArticleEditorDependencies(ctx.db, ctx.activeSiteId),
        findPublishedTheme(ctx.db, ctx.activeSiteId)
    ]);
    const themeMeta = parseJson<Record<string, any>>(theme?.metadata, {});

    return c.html(
        <ContentEditorPage
            type={type || 'article'}
            node={{ type: (type as any) || 'article' }}
            isEdit={false}
            peerTranslations={[]}
            mdComponents={themeMeta.md_components || {}}
            themeLocales={themeMeta.locales}
            {...deps}
            {...ctx}
        />
    );
});

articlesRouter.get('/edit/:id', async (c) => {
    const id = c.req.param('id');
    const ctx = await getAdminRouteContext(c);

    const node = await findContentEntityById(ctx.db, id, undefined, ctx.activeSiteId);
    if (!node) return c.redirect('/admin/articles');

    const [deps, theme] = await Promise.all([
        getContentEditorInitData(ctx.db, ctx.activeSiteId, node),
        findPublishedTheme(ctx.db, ctx.activeSiteId)
    ]);
    const themeMeta = parseJson<Record<string, any>>(theme?.metadata, {});

    return c.html(
        <ContentEditorPage
            type={node.type || 'article'}
            node={node}
            isEdit={true}
            mdComponents={themeMeta.md_components || {}}
            themeLocales={themeMeta.locales}
            {...deps}
            {...ctx}
        />
    );
});

articlesRouter.post('/api/save', handleSaveEntity);

articlesRouter.delete('/api/delete/:id', createDeleteRouteHandler('CONTENT_DELETE'));

articlesRouter.delete('/api/version/:id', async (c) => {
    const versionId = c.req.param('id');
    const entityId = c.req.query('id') || '';

    try {
        await runAdminPipeline(c, 'VERSION_DELETE', { id: entityId, versionId });
        return c.body(null, 200);
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Delete failed' }, 400);
    }
});

articlesRouter.post('/api/batch-delete', createBatchSoftDeleteHandler());

articlesRouter.post('/api/batch-category', createBatchCategoryHandler());
articlesRouter.post('/api/batch-replace-prefix', createBatchPrefixReplaceHandler());

mountTranslationGroupRoutes(articlesRouter, 'article');

articlesRouter.get('/api/export-selected', createExportSelectedHandler('article'));
articlesRouter.post('/api/batch-import', createBatchImportHandler('article'));
articlesRouter.post('/api/create-from-json', (c) =>
    handleCreateFromJsonRequest(c, 'article', 'articles.import_invalid_json', (siteId, payload, grantedDomains) =>
        runAdminPipeline(c, 'ARTICLE_CREATE_FROM_JSON', { siteId, payload, grantedDomains })
    )
);

articlesRouter.post('/api/save-chunk', async (c) => {
    const siteId = c.get('siteId') || '';
    try {
        const body = await c.req.json();
        const res = await runAdminPipeline<any, { id: string; versionId: string; chunkMode: string }>(c, 'ARTICLE_CHUNK_SAVE', {
            siteId,
            articleId: body.articleId || body.id,
            versionId: body.versionId,
            chunkMode: body.chunkMode || 'init',
            chunkText: String(body.chunkText || ''),
            title: body.title,
            slug: body.slug,
            summary: body.summary,
            coverImageUrl: body.coverImageUrl ?? body.cover_image_url,
            locale: body.locale,
            status: body.status,
            visibility: body.visibility,
            publishedAt: body.publishedAt || body.published_at,
            timezone: getUserTimezone(c.get('user'), c.get('site')),
            progress: body.progress,
            translationGroupId: body.translationGroupId,
            metadata: body.metadata
        });
        return c.json({ success: true, ...res });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Chunk save failed' }, 400);
    }
});
