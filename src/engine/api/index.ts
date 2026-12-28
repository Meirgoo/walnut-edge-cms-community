import { Hono, type Context } from 'hono';
import type { AppHonoEnv } from '../types';
import { createSubAppDispatcher } from '../../shared/hono-subapp';
import { getRequestEnv } from '../core/dal/d1-session';

export { handleMediaUpload } from './media-upload';

export const apiApp = new Hono<AppHonoEnv>();

// Inline zero-dependency health endpoint so probes never pull heavy API/DAL chunks.
apiApp.get('/health', (c) => c.json({
    status: 'ok',
    timestamp: new Date().toISOString()
}));

apiApp.post('/upload', async (c) => {
    const { handleMediaUpload } = await import('./media-upload');
    return handleMediaUpload(c);
});

const dispatchForms = async (c: Context<AppHonoEnv>) => {
    const { handleWebhookSubmit } = await import('./forms');
    return handleWebhookSubmit(c);
};
apiApp.post('/forms/submit/:form_id', dispatchForms);
apiApp.post('/forms/submit', dispatchForms);
apiApp.post('/webhooks/submit/:form_id', dispatchForms);
apiApp.post('/webhooks/submit', dispatchForms);

const dispatchQuickActions = createSubAppDispatcher<AppHonoEnv>(
    ['/api/quick-actions', '/quick-actions'],
    async () => (await import('./quick-actions')).quickActionsRouter,
    getRequestEnv
);
apiApp.all('/quick-actions', dispatchQuickActions);
apiApp.all('/quick-actions/*', dispatchQuickActions);

const dispatchEcosystem = createSubAppDispatcher<AppHonoEnv>(
    ['/api', '/'],
    async () => (await import('./ecosystem')).ecosystemRouter,
    getRequestEnv
);
apiApp.all('/ecosystem/*', dispatchEcosystem);
apiApp.all('/v1/*', dispatchEcosystem);

const dispatchPublicQueries = createSubAppDispatcher<AppHonoEnv>(
    ['/api', '/'],
    async () => (await import('./public-queries')).publicQueriesRouter,
    getRequestEnv
);
apiApp.get('/status', dispatchPublicQueries);
apiApp.get('/articles', dispatchPublicQueries);
apiApp.get('/micros', dispatchPublicQueries);
apiApp.get('/datasets', dispatchPublicQueries);
apiApp.get('/media', dispatchPublicQueries);
apiApp.get('/feed', dispatchPublicQueries);
apiApp.get('/search', dispatchPublicQueries);
