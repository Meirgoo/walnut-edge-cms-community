import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { findArticlesListBundle, findNewArticleEditorDependencies } from '../../engine/core/dal/articles.dal';
import { findContentEntityById } from '../../engine/core/dal/content-read.dal';
import { getContentEditorInitData } from '../../engine/core/dal/dashboard.dal';
import { getAdminLocale, getUserTimezone, getSiteSupportedLocales, normalizeLocaleCode, t } from '../../engine/core/i18n';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { ArtifactListPage, ArticleRow } from '../pages/ArtifactList';
import { ContentEditorPage } from '../pages/ContentEditor';
import { resolveAdminErrorStatus } from './pipeline';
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
    const type = c.req.param('type') || 'article';
    const sourceId = c.req.query('source_id') || '';
    const tgId = c.req.query('translation_group_id') || '';
    const requestedLocale = c.req.query('locale') || '';

    const [deps, sourceNode] = await Promise.all([
        findNewArticleEditorDependencies(ctx.db, ctx.activeSiteId),
        (type === 'article' && sourceId)
            ? findContentEntityById(ctx.db, sourceId, 'article', ctx.activeSiteId)
            : Promise.resolve(null)
    ]);
    const themeMeta = deps.themeMeta || {};
    const siteDefaultLocale = normalizeLocaleCode(ctx.activeSite?.default_locale || 'zh-CN') || 'zh-CN';
    const supportedLocales = getSiteSupportedLocales(ctx.activeSite);
    const srcMeta = sourceNode ? parseNodeMetadata(sourceNode.metadata) : {};
    const effectiveTgId = (tgId || (sourceNode ? String((sourceNode as any).translation_group_id || '').trim() : '')).trim();
    const peerTranslations = effectiveTgId
        ? (deps.siteNodes || [])
            .filter(n => n.type === 'article' && n.translation_group_id === effectiveTgId)
            .map(n => ({ id: n.id, title: n.title, slug: n.slug, locale: n.locale || siteDefaultLocale }))
        : (sourceNode
            ? [{ id: sourceNode.id, title: sourceNode.title, slug: sourceNode.slug, locale: sourceNode.locale || siteDefaultLocale }]
            : []);

    const takenLocales = new Set(peerTranslations.map(p => normalizeLocaleCode(p.locale)));
    if (sourceNode?.locale) takenLocales.add(normalizeLocaleCode(sourceNode.locale));
    const fallbackLocale = supportedLocales.find(code => !takenLocales.has(normalizeLocaleCode(code)))
        || (sourceNode ? (normalizeLocaleCode(sourceNode.locale) === 'zh-CN' ? 'en-US' : 'zh-CN') : siteDefaultLocale);
    const targetLocale = requestedLocale ? (normalizeLocaleCode(requestedLocale) || fallbackLocale) : fallbackLocale;

    const initialMeta: Record<string, any> = {};
    if (srcMeta.template_page_id) initialMeta.template_page_id = srcMeta.template_page_id;
    if (srcMeta.category) initialMeta.category = srcMeta.category;
    if (Array.isArray(srcMeta.tags) && srcMeta.tags.length > 0) initialMeta.tags = srcMeta.tags;
    if (srcMeta.schema_type) initialMeta.schema_type = srcMeta.schema_type;

    const initialNode: Record<string, any> = {
        type: type as any,
        ...(sourceNode || effectiveTgId ? {
            locale: targetLocale,
            ...(sourceNode?.slug ? { slug: sourceNode.slug } : {}),
            ...(sourceNode?.progress ? { progress: sourceNode.progress } : {}),
            ...(sourceNode?.cover_image_url ? { cover_image_url: sourceNode.cover_image_url } : {}),
            ...(effectiveTgId ? { translation_group_id: effectiveTgId } : {}),
            metadata: JSON.stringify(initialMeta)
        } : {})
    };

    return c.html(
        <ContentEditorPage
            type={type}
            node={initialNode}
            isEdit={false}
            peerTranslations={peerTranslations}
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

    const deps = await getContentEditorInitData(ctx.db, ctx.activeSiteId, node);
    const themeMeta = deps.themeMeta || {};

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
        return c.json({ success: false, error: err?.message || 'Delete failed' }, resolveAdminErrorStatus(err));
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
            publishedAt: body.publishedAt !== undefined ? body.publishedAt : body.published_at,
            timezone: getUserTimezone(c.get('user'), c.get('site')),
            progress: body.progress,
            translationGroupId: body.translationGroupId,
            expectedVersionId: body.expectedVersionId ?? body.expected_version_id,
            commitMessage: body.commitMessage ?? body.commit_message,
            metadata: body.metadata
        });
        return c.json({ success: true, ...res });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Chunk save failed' }, resolveAdminErrorStatus(err) as any);
    }
});
