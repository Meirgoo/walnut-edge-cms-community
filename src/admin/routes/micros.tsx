import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { getMicrosListData } from '../../engine/core/dal/micro-contents.dal';
import { createHookContext } from '../../engine/kernel';
import { findContentEntityById, findLatestActiveVersion } from '../../engine/core/dal/content-read.dal';
import { getContentEditorInitData } from '../../engine/core/dal/dashboard.dal';
import { findNewArticleEditorDependencies } from '../../engine/core/dal/articles.dal';
import { findPublishedTheme } from '../../engine/core/dal/themes.dal';
import { parseJson } from '../../engine/core/utils';
import { t } from '../../engine/core/i18n';
import { MicroListPage, MicroRow } from '../pages/MicroContentList';
import { ContentEditorPage } from '../pages/ContentEditor';
import {
    getAdminRouteContext,
    parseNodeMetadata,
    extractNodeCategory,
    handleSaveEntity,
    resolveAdminListPagination,
    createDeleteRouteHandler,
    createBatchSoftDeleteHandler,
    createBatchCategoryHandler,
    createExportSelectedHandler,
    createBatchImportHandler
} from './common';

export const microsRouter = new Hono<AppHonoEnv>();

microsRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const activeType = c.req.query('type') || 'all';
    const paging = resolveAdminListPagination(c, ctx.currentUser, 200);

    const [{ items: nodes, trashCount, totalCount }, theme, deps] = await Promise.all([
        getMicrosListData(ctx.db, ctx.activeSiteId, paging),
        findPublishedTheme(ctx.db, ctx.activeSiteId),
        findNewArticleEditorDependencies(ctx.db, ctx.activeSiteId)
    ]);
    const themeMeta = parseJson<Record<string, any>>(theme?.metadata, {});

    const microRows: MicroRow[] = nodes.map(n => {
        const metaObj = parseNodeMetadata(n.metadata);
        return {
            ...n,
            summary: n.summary || '',
            category: extractNodeCategory(metaObj)
        };
    });

    return c.html(
        <MicroListPage
            micros={microRows}
            activeType={activeType}
            trashCount={trashCount}
            pagination={{ page: paging.page, limit: paging.limit, total: totalCount }}
            mdComponents={themeMeta.md_components || {}}
            themeLocales={themeMeta.locales}
            siteNodes={deps.siteNodes || []}
            existingProgress={deps.existingProgress || []}
            {...ctx}
        />
    );
});

microsRouter.get('/new', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const deps = await findNewArticleEditorDependencies(ctx.db, ctx.activeSiteId);
    const themeMeta = deps.themeMeta || {};

    return c.html(
        <ContentEditorPage
            type="micro"
            node={{ type: 'micro' }}
            isEdit={false}
            peerTranslations={[]}
            mdComponents={themeMeta.md_components || {}}
            themeLocales={themeMeta.locales}
            {...deps}
            {...ctx}
        />
    );
});

microsRouter.get('/edit/:id', async (c) => {
    const id = c.req.param('id');
    const ctx = await getAdminRouteContext(c);

    const node = await findContentEntityById(ctx.db, id, 'micro', ctx.activeSiteId);
    if (!node) return c.redirect('/admin/micros');

    const deps = await getContentEditorInitData(ctx.db, ctx.activeSiteId, node);
    const themeMeta = deps.themeMeta || {};

    return c.html(
        <ContentEditorPage
            type="micro"
            node={node}
            isEdit={true}
            mdComponents={themeMeta.md_components || {}}
            themeLocales={themeMeta.locales}
            {...deps}
            {...ctx}
        />
    );
});

microsRouter.post('/api/save', handleSaveEntity);

microsRouter.delete('/api/delete/:id', createDeleteRouteHandler('CONTENT_DELETE'));

microsRouter.post('/api/batch-delete', createBatchSoftDeleteHandler());
microsRouter.post('/api/batch-category', createBatchCategoryHandler());

microsRouter.post('/api/convert-to-article/:id', async (c) => {
    const id = c.req.param('id');
    const ctx = await getAdminRouteContext(c);
    const pluginEngine = c.get('pluginEngine');

    try {
        const node = await findContentEntityById(ctx.db, id, 'micro', ctx.activeSiteId);
        if (!node) {
            return c.json({ success: false, error: t(ctx.locale, 'articles.node_not_found') }, 404);
        }

        const latestVersion = await findLatestActiveVersion(ctx.db, node.id);
        const contentRaw = latestVersion?.content_raw || (node as any).content_raw || '';

        const metaObj = parseNodeMetadata(node.metadata);
        const category = extractNodeCategory(metaObj);
        const siteDefaultLocale = ctx.activeSite?.default_locale || 'zh-CN';

        const newSlug = `article-${Date.now().toString(36)}`;
        const createArticleCtx = createHookContext({
            action: 'ARTICLE_SAVE',
            data: {
                siteId: ctx.activeSiteId,
                slug: newSlug,
                type: 'article',
                locale: node.locale || siteDefaultLocale,
                title: node.title || t(ctx.locale, 'common.untitled'),
                summary: '',
                contentRaw: contentRaw,
                status: 'draft',
                category,
                metadata: metaObj,
                commitMessage: 'Converted from micro to article draft',
                isEdit: false
            },
            c,
            siteId: ctx.activeSiteId
        });
        const articleResult = await pluginEngine.runPipeline(createArticleCtx);
        const newArticleId = articleResult?.node?.id || articleResult?.id;

        const updateMicroCtx = createHookContext({
            action: 'MICRO_SAVE',
            data: {
                id: node.id,
                siteId: ctx.activeSiteId,
                slug: node.slug,
                type: 'micro',
                locale: node.locale || siteDefaultLocale,
                title: node.title,
                contentRaw: contentRaw,
                progress: node.progress || '',
                status: 'archived',
                category,
                metadata: metaObj,
                commitMessage: 'Converted to article draft, original micro archived',
                isEdit: true
            },
            c,
            siteId: ctx.activeSiteId
        });
        await pluginEngine.runPipeline(updateMicroCtx);

        return c.json({ success: true, articleId: newArticleId });
    } catch (e: any) {
        console.error('Failed to convert micro to article:', e);
        return c.json({ success: false, error: e.message || t(ctx.locale, 'common.error') }, 500);
    }
});

microsRouter.get('/api/export-selected', createExportSelectedHandler('micro'));
microsRouter.post('/api/batch-import', createBatchImportHandler('micro'));
