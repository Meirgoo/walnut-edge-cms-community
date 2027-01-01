import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { getTrashListData, normalizeTrashCategory } from '../../engine/core/dal/trash.dal';
import { getAdminLocale, t } from '../../engine/core/i18n';
import { TrashListPage } from '../pages/TrashList';
import { getAdminRouteContext } from './context';
import { runAdminPipeline, resolveAdminErrorStatus } from './pipeline';
import { renderStatusBadge, asciiSafeJson } from './common-ui';

export const trashRouter = new Hono<AppHonoEnv>();

async function renderTrashError(c: any, err: any) {
    const locale = getAdminLocale(c);
    if (c.req.header('HX-Request')) {
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: String(err?.message || t(locale, 'common.error')), type: 'error' } }));
    }
    return c.html(await renderStatusBadge(err?.message || t(locale, 'common.error'), 'text-red-500'), resolveAdminErrorStatus(err));
}

function parseEntityIds(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(v => String(v || '').trim()).filter(Boolean);
    if (typeof raw === 'string') return raw.split(',').map(v => v.trim()).filter(Boolean);
    return [];
}

trashRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const activeTab = normalizeTrashCategory(c.req.query('tab'));

    const { groups, articleCount, pageCount, microCount, datasetCount } = await getTrashListData(ctx.db, ctx.activeSiteId);

    return c.html(
        <TrashListPage
            groups={groups}
            {...ctx}
            activeTab={activeTab}
            articleCount={articleCount}
            pageCount={pageCount}
            microCount={microCount}
            datasetCount={datasetCount}
        />
    );
});

const handleRestore = (action: string, getPayload: (c: any) => any) => async (c: any) => {
    try {
        await runAdminPipeline(c, action, getPayload(c));
        c.header('HX-Refresh', 'true');
        return c.body(null, 200);
    } catch (err: any) {
        return await renderTrashError(c, err);
    }
};

trashRouter.post('/api/restore/:id', handleRestore('CONTENT_RESTORE', c => ({ id: c.req.param('id') })));

trashRouter.post('/api/restore-version/:versionId', handleRestore('VERSION_RESTORE', c => ({ id: c.req.query('id') || '', versionId: c.req.param('versionId') })));

async function parseTrashBatchIds(c: any): Promise<string[]> {
    const ct = c.req.header('content-type') || '';
    if (ct.includes('application/json')) {
        const body = await c.req.json().catch(() => ({})) as Record<string, any>;
        return parseEntityIds(body.ids);
    }
    const formData = await c.req.parseBody().catch(() => ({})) as Record<string, any>;
    return parseEntityIds(formData.ids);
}

function createTrashBatchHandler(action: 'CONTENT_BATCH_RESTORE' | 'CONTENT_BATCH_HARD_DELETE') {
    return async (c: any) => {
        const locale = getAdminLocale(c);
        const ids = await parseTrashBatchIds(c);
        if (!ids.length) return c.json({ success: false, error: t(locale, 'common.no_items_selected') }, 400);
        if (ids.length > 40) return c.json({ success: false, code: 'BATCH_LIMIT_EXCEEDED', error: t(locale, 'common.batch_limit_exceeded', { max: 40 }) }, 422);

        try {
            await runAdminPipeline(c, action, { ids });
            return c.json({ success: true, count: ids.length });
        } catch (err: any) {
            return c.json({ error: err.message }, resolveAdminErrorStatus(err));
        }
    };
}

trashRouter.post('/api/batch-restore', createTrashBatchHandler('CONTENT_BATCH_RESTORE'));

trashRouter.delete('/api/hard-delete/:id', async (c) => {
    try {
        await runAdminPipeline(c, 'CONTENT_PURGE', { id: c.req.param('id') });
        return c.body(null, 200);
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || t(getAdminLocale(c), 'common.delete_failed') }, resolveAdminErrorStatus(err));
    }
});

trashRouter.delete('/api/hard-delete-version/:versionId', async (c) => {
    try {
        await runAdminPipeline(c, 'VERSION_HARD_DELETE', { versionId: c.req.param('versionId') });
        return c.body(null, 200);
    } catch (err: any) {
        return c.json({ success: false, error: err?.message || t(getAdminLocale(c), 'common.delete_failed') }, resolveAdminErrorStatus(err));
    }
});

trashRouter.post('/api/batch-hard-delete', createTrashBatchHandler('CONTENT_BATCH_HARD_DELETE'));

trashRouter.post('/api/empty', async (c) => {
    const siteId = c.get('siteId') || '';
    const category = normalizeTrashCategory(c.req.query('category'));

    try {
        await runAdminPipeline(c, 'TRASH_EMPTY', { siteId, category });
        const target = `/admin/trash?tab=${category}`;
        if (c.req.header('HX-Request')) {
            c.header('HX-Redirect', target);
            return c.body(null, 200);
        }
        return c.redirect(target);
    } catch (err: any) {
        return await renderTrashError(c, err);
    }
});
