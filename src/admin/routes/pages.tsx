import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { getPagesListData, findPagesListBundle, getPageEditorInitData } from '../../engine/core/dal/pages.dal';
import { findContentEntityById, findLatestActiveVersion } from '../../engine/core/dal/content-read.dal';
import { findEntityVersions } from '../../engine/core/dal/versions.dal';
import { getTranslationGroupsData } from '../../engine/core/dal/relations.dal';
import { findSchemasBySite, findDatasetCollectionsBySite } from '../../engine/core/dal/datasets.dal';
import { getAdminLocale, buildLocalizedRoutePath, t } from '../../engine/core/i18n';
import { parseJson } from '../../engine/core/utils';
import { isFeatureEnabled } from '../../engine/kernel';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { PagesListPage, PageRow } from '../pages/PagesList';
import { PageEditorPage } from '../pages/PageEditor';
import {
    getAdminRouteContext,
    hasCommercialFeature,
    parseNodeMetadata,
    runAdminPipeline,
    handleSaveEntity,
    resolveAdminListPagination,
    createDeleteRouteHandler,
    createBatchSoftDeleteHandler,
    createBatchPrefixReplaceHandler,
    createExportSelectedHandler,
    createBatchImportHandler,
    handleCreateFromJsonRequest,
    resolveAdminErrorStatus,
    mountTranslationGroupRoutes
} from './common';

export const pagesRouter = new Hono<AppHonoEnv>();

pagesRouter.get('/', async (c) => {
    const activeSiteId = c.get('siteId') || '';
    const paging = resolveAdminListPagination(c, c.get('user'), 200);
    const tDbStart = performance.now();
    const {
        pages,
        templates,
        publishedRoutePages,
        trashCount,
        totalCount,
        totalRows,
        sites,
        themeComponents,
        datasetCollections,
        datasetSchemas,
        siteTaxonomy,
        recentMedia,
        externalExtensions,
        slotQuotas,
        mdComponents
    } = await findPagesListBundle(getRequestDb(c, 'first-primary') ?? c.env.DB, activeSiteId, paging);
    c.header('Server-Timing', `db;dur=${(performance.now() - tDbStart).toFixed(2)}`);
    const ctx = await getAdminRouteContext(c, sites);

    const computePageRoute = (p: any): string => {
        const raw = (p.slug || '').trim();
        if (!raw || raw === '/' || raw === 'index') return '/';
        const clean = raw.replace(/^\/+|\/+$/g, '');
        return clean ? `/${clean}` : '/';
    };

    const activeSite = sites.find((s: any) => s.id === activeSiteId) || sites[0];
    const defaultLocale = activeSite?.default_locale || 'zh-CN';

    const pageRows: PageRow[] = pages.map(p => {
        const metaObj = parseNodeMetadata(p.metadata);
        const tplId = metaObj.template_page_id || '';
        const tplNode = templates.find(t => t.id === tplId || t.slug === tplId)
            || pages.find(tp => tp.id === tplId || tp.slug === tplId);
        const tplLabel = tplNode ? tplNode.title : '-';
        const pageType = metaObj.page_type || 'single';
        const pageLocale = p.locale || defaultLocale;
        const baseRoute = computePageRoute(p);
        const normRoute = pageType === 'template'
            ? baseRoute
            : buildLocalizedRoutePath(baseRoute, pageLocale, defaultLocale);

        return {
            id: p.id,
            slug: p.slug,
            route_path: normRoute,
            title: p.title,
            page_type: pageType,
            template_title: tplLabel,
            locale: pageLocale,
            status: p.status,
            translation_group_id: p.translation_group_id || undefined,
            updated_at: p.updated_at
        };
    });

    const existingRoutes = (publishedRoutePages || pages)
        .filter((p: any) => {
            const metaObj = parseNodeMetadata(p.metadata);
            return (metaObj.page_type || 'single') !== 'template' && p.status === 'published';
        })
        .map((p: any) => ({
            slug: p.slug,
            path: buildLocalizedRoutePath(computePageRoute(p), p.locale || defaultLocale, defaultLocale),
            title: p.title,
            locale: p.locale || defaultLocale,
            ...(p.translation_group_id ? { translation_group: p.translation_group_id } : {})
        }));

    return c.html(
        <PagesListPage
            pages={pageRows}
            templates={templates}
            pagination={{ page: paging.page, limit: paging.limit, total: totalCount, totalRows }}
            themeComponents={themeComponents}
            datasetCollections={datasetCollections}
            datasetSchemas={datasetSchemas}
            siteTaxonomy={siteTaxonomy}
            recentMedia={recentMedia}
            externalExtensions={externalExtensions}
            slotQuotas={slotQuotas}
            mdComponents={mdComponents}
            existingRoutes={existingRoutes}
            trashCount={trashCount}
            {...ctx}
        />
    );
});

pagesRouter.get('/new', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const tgId = c.req.query('translation_group_id') || '';
    const sourceId = c.req.query('source_id') || '';
    const targetLocale = c.req.query('locale') || '';

    const sourceNode = sourceId ? await findContentEntityById(ctx.db, sourceId, undefined, ctx.activeSiteId) : null;
    const [initData, translationGroups, sourceVer] = await Promise.all([
        getPageEditorInitData(ctx.db, ctx.activeSiteId),
        getTranslationGroupsData(ctx.db, ctx.activeSiteId, 'page'),
        (sourceId && sourceNode) ? findLatestActiveVersion(ctx.db, sourceId, ctx.activeSiteId) : Promise.resolve(null)
    ]);

    const srcMeta = sourceNode ? parseNodeMetadata(sourceNode.metadata) : {};
    const sourceTgId = sourceNode ? String((sourceNode as any).translation_group_id || '').trim() : '';
    const effectiveTgId = tgId || sourceTgId;
    const initialMeta: Record<string, any> = {
        ...(srcMeta.template_page_id ? { template_page_id: srcMeta.template_page_id } : {}),
        ...(srcMeta.page_type ? { page_type: srcMeta.page_type } : {}),
        ...(effectiveTgId ? { translation_group_id: effectiveTgId } : {})
    };
    const initialContentRaw = sourceVer?.content_raw || '[]';
    const siteDefaultLocale = ctx.activeSite?.default_locale || 'zh-CN';
    const peerTranslations = effectiveTgId
        ? initData.existingPages
            .filter((p: any) => p.translation_group_id === effectiveTgId)
            .map((p: any) => ({ id: p.id, title: p.title, slug: p.slug, locale: p.locale || siteDefaultLocale }))
        : [];

    return c.html(
        <PageEditorPage
            node={{
                type: 'page',
                locale: targetLocale || (sourceNode ? (sourceNode.locale === 'zh-CN' ? 'en-US' : 'zh-CN') : siteDefaultLocale),
                summary: '',
                content_raw: initialContentRaw,
                metadata: JSON.stringify(initialMeta)
            }}
            isEdit={false}
            templateSinglePages={initData.templatePages}
            translationGroups={translationGroups}
            peerTranslations={peerTranslations}
            {...initData}
            {...ctx}
        />
    );
});

pagesRouter.get('/edit/:id', async (c) => {
    const id = c.req.param('id');
    const ctx = await getAdminRouteContext(c);

    const pageNode = await findContentEntityById(ctx.db, id, undefined, ctx.activeSiteId);
    if (!pageNode) return c.redirect('/admin/pages');
    const [latestVer, versions, initData, translationGroups] = await Promise.all([
        findLatestActiveVersion(ctx.db, id),
        findEntityVersions(ctx.db, 'page', id),
        getPageEditorInitData(ctx.db, ctx.activeSiteId, id),
        getTranslationGroupsData(ctx.db, ctx.activeSiteId, 'page')
    ]);

    const tgId = (pageNode as any).translation_group_id || '';
    const siteDefaultLocale = ctx.activeSite?.default_locale || 'zh-CN';
    const peerTranslations = tgId
        ? initData.existingPages
            .filter((p: any) => p.id !== id && p.translation_group_id === tgId)
            .map((p: any) => ({ id: p.id, title: p.title, slug: p.slug, locale: p.locale || siteDefaultLocale }))
        : [];

    return c.html(
        <PageEditorPage
            node={pageNode}
            latestVersion={latestVer}
            versions={versions}
            isEdit={true}
            templateSinglePages={initData.templatePages}
            translationGroups={translationGroups}
            peerTranslations={peerTranslations}
            {...initData}
            {...ctx}
        />
    );
});

pagesRouter.post('/api/save', handleSaveEntity);

pagesRouter.post('/api/set-default-template', async (c) => {
    const formData = await c.req.parseBody();
    const sessionSiteId = String(c.get('siteId') || '').trim();
    const submittedSiteId = String(formData.site_id || '').trim();
    if (submittedSiteId && sessionSiteId && submittedSiteId !== sessionSiteId && !c.get('isSuperAdmin')) {
        return c.json({ success: false, error: 'FORBIDDEN_CROSS_SITE_ACCESS' }, 403);
    }
    const siteId = (c.get('isSuperAdmin') && submittedSiteId) ? submittedSiteId : (sessionSiteId || submittedSiteId);
    const templateId = (formData.template_page_id as string) || '';
    const locale = getAdminLocale(c);

    if (!siteId) return c.json({ success: false, error: t(locale, 'common.missing_site_id') }, 400);

    try {
        await runAdminPipeline(c, 'PAGE_SET_DEFAULT_TEMPLATE', { siteId, templateId });
        return c.json({ success: true, message: t(locale, 'pages.default_template_set') });
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || 'Error' }, resolveAdminErrorStatus(err));
    }
});

pagesRouter.delete('/api/delete/:id', createDeleteRouteHandler('CONTENT_DELETE'));

pagesRouter.post('/api/batch-delete', createBatchSoftDeleteHandler());

pagesRouter.get('/api/bulk-landing-options', async (c) => {
    if (!isFeatureEnabled('bulkLanding', c.env) || !hasCommercialFeature(c, 'cms:bulk_landing')) return c.notFound();
    const ctx = await getAdminRouteContext(c);
    const [{ pages }, schemas, collections] = await Promise.all([
        getPagesListData(ctx.db, ctx.activeSiteId),
        findSchemasBySite(ctx.db, ctx.activeSiteId),
        findDatasetCollectionsBySite(ctx.db, ctx.activeSiteId)
    ]);

    const masters: Array<{ id: string; title: string; slug: string }> = [];
    const blueprints: Array<{ id: string; title: string; slug: string }> = [];
    for (const p of pages) {
        const meta = parseNodeMetadata(p.metadata);
        if (meta.page_type !== 'template') continue;
        const blks = parseJson<any[]>((p as any).content_raw, []);
        const hasSlot = Array.isArray(blks) && blks.some((b: any) => b && b.component === '@slot:page_content');
        const item = { id: p.id, title: p.title, slug: p.slug };
        if (hasSlot) masters.push(item);
        else blueprints.push(item);
    }

    const dsSlugSet = new Map<string, string>();
    for (const col of collections || []) {
        if (col.slug) dsSlugSet.set(col.slug, col.name || col.slug);
    }
    for (const s of schemas || []) {
        if (s.slug && !dsSlugSet.has(s.slug)) dsSlugSet.set(s.slug, s.title || s.slug);
    }
    const datasetCollections = Array.from(dsSlugSet.entries()).map(([slug, title]) => ({ slug, title }));

    return c.json({ success: true, masters, blueprints, datasets: datasetCollections });
});

pagesRouter.post('/api/bulk-landing', async (c) => {
    if (!isFeatureEnabled('bulkLanding', c.env)) return c.notFound();
    if (!hasCommercialFeature(c, 'cms:bulk_landing')) {
        return c.json({ success: false, error: 'LICENSE_REQUIRED' }, 403);
    }
    const siteId = c.get('siteId') || '';

    try {
        const body = await c.req.json();
        const result = await runAdminPipeline(c, 'BULK_LANDING_GENERATE', {
            siteId,
            templatePageId: body.templatePageId || body.template_page_id,
            masterTemplateId: body.masterTemplateId || body.master_template_id,
            blueprintPageId: body.blueprintPageId || body.blueprint_page_id,
            datasetSchemaSlug: body.datasetSchemaSlug || body.dataset_schema_slug,
            locale: body.locale,
            status: body.status || 'published',
            slugPattern: body.slugPattern || body.slug_pattern,
            titlePattern: body.titlePattern || body.title_pattern,
            summaryPattern: body.summaryPattern || body.summary_pattern,
            contentTemplate: body.contentTemplate || body.content_template,
            variablesList: body.variablesList || body.variables_list || [],
            skipConflicts: body.skipConflicts !== false
        });

        return c.json({ success: true, data: result, ...result });
    } catch (err: any) {
        const msg = String(err?.message || 'Failed to generate bulk landing pages');
        const status = msg.includes('LICENSE_') || msg.includes('ACTION_NOT_REGISTERED') || msg.includes('UNAUTHORIZED') ? 403 : 400;
        return c.json({ success: false, error: msg }, status);
    }
});

pagesRouter.post('/api/batch-replace-prefix', createBatchPrefixReplaceHandler());
mountTranslationGroupRoutes(pagesRouter, 'page');
pagesRouter.get('/api/export-selected', createExportSelectedHandler('page'));
pagesRouter.post('/api/batch-import', createBatchImportHandler('page'));
pagesRouter.post('/api/create-from-json', (c) =>
    handleCreateFromJsonRequest(c, 'page', 'pages.import_invalid_json', (siteId, payload, grantedDomains) =>
        runAdminPipeline(c, 'PAGE_CREATE_FROM_JSON', { siteId, payload, grantedDomains })
    )
);
