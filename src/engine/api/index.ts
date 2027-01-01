import { Hono, type Context } from 'hono';
import type { AppHonoEnv, Site } from '../types';
import { createSubAppDispatcher } from '../../shared/hono-subapp';
import {
    D1_BOOKMARK_COOKIE,
    D1_BOOKMARK_HEADER,
    getRequestDb,
    getRequestEnv
} from '../core/dal/d1-session';
import { checkQueryRateLimit } from '../core/dal/runtime-cache.dal';
import {
    attachInstanceMetaToSites,
    findSiteById,
    peekSiteEdgeLiteFromMemoryCache,
    resolveColdVisitorEdgeBatch,
    resolveSitePublicName
} from '../core/dal/site-fast.dal';
import { DEFAULT_DEV_HOST } from '../core/url';
import { extractClientIp, getCookieValue, isSiteAdminUser, parseJson } from '../core/utils-core';

export const apiApp = new Hono<AppHonoEnv>();

// Inline zero-dependency health endpoint so probes never pull heavy API/DAL chunks.
apiApp.get('/health', (c) => c.json({
    status: 'ok',
    timestamp: new Date().toISOString()
}));

// Inline lightweight status endpoint so cold /api/status requests never pull public-queries.ts or kernel.ts.
apiApp.get('/status', async (c) => {
    const rawDb = (c.env as any)?.DB as D1Database | undefined;
    if (!rawDb) return c.json({ status: 'error', error: 'Database unavailable' }, 500);
    const clientIp = extractClientIp(c);
    if (!checkQueryRateLimit(clientIp, 60)) {
        return c.json({ error: 'Too Many Requests', message: 'Rate limit exceeded, please try again later.' }, 429);
    }

    const cookieStr = c.req.header('cookie') || '';
    const hasAuthHint = Boolean(
        getCookieValue(cookieStr, 'edge_session')
        || c.req.header('cf-access-jwt-assertion')
        || c.req.header('Cf-Access-Jwt-Assertion')
        || c.req.header('X-Edge-Dev-Auth')
    );
    const hasBookmark = Boolean(
        c.req.header(D1_BOOKMARK_HEADER)
        || getCookieValue(cookieStr, D1_BOOKMARK_COOKIE)
    );
    const requestedSiteId = c.req.query('site_id')?.trim() || '';

    let user = c.get('user');
    if (!user && hasAuthHint) {
        const { resolveCurrentUser } = await import('../core/auth/session');
        const resolved = await resolveCurrentUser(c).catch(() => null);
        if (resolved) {
            user = resolved;
            c.set('user', resolved);
        }
    }

    const db = (hasBookmark || hasAuthHint || requestedSiteId) ? (getRequestDb(c) || rawDb) : rawDb;
    const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
    let site: Site | null = (c.get('site' as any) as Site | null) || null;
    if (!site && !hasBookmark) {
        const memSite = peekSiteEdgeLiteFromMemoryCache(rawDb, host, false);
        if (memSite) {
            if (!(memSite as any).__instance_meta_attached) {
                await attachInstanceMetaToSites(rawDb, [memSite]);
            }
            site = memSite;
        }
    }
    if (!site) {
        const batchRes = await resolveColdVisitorEdgeBatch(db, host, null, {
            includeRoute: false,
            includeInstanceMeta: true,
            directUnconstrainedRawDb: hasBookmark ? null : rawDb
        });
        site = batchRes.site;
    }
    if (!site) {
        const { resolveMasterSiteId } = await import('../core/dal/sites.dal');
        const masterId = await resolveMasterSiteId(db);
        site = masterId ? await findSiteById(db, masterId) : null;
    }

    const hostSiteId = c.get('siteId') || site?.id || '';
    let canAdminTarget = isSiteAdminUser(user);
    if (requestedSiteId && requestedSiteId !== hostSiteId) {
        let canAccessRequested = Boolean(user && user.global_role === 'superadmin');
        if (!canAccessRequested && user?.id) {
            const { findSiteMemberRole } = await import('../core/dal/auth.dal');
            canAccessRequested = (await findSiteMemberRole(db, requestedSiteId, user.id)) === 'admin';
        }
        if (!canAccessRequested) {
            return c.json({ error: 'Forbidden', code: 'FORBIDDEN_CROSS_SITE_ACCESS' }, 403);
        }
        site = await findSiteById(db, requestedSiteId);
        canAdminTarget = true;
    }

    if (!site) return c.json({ status: 'not_found', site_id: requestedSiteId || hostSiteId }, 404);
    const settings = parseJson<Record<string, any>>(site.settings, {});
    const rawMode = settings.site_mode as string | undefined;
    const siteMode = (rawMode === 'internal' || rawMode === 'maintenance' || settings.routing?.maintenance_mode === 1) ? 'internal' : 'standard';
    const internalStatus = siteMode === 'internal' ? Number(settings.internal?.status_code || 503) : 200;
    const isInternal = siteMode === 'internal';
    return c.json({
        status: 'ok',
        headless: true,
        site_id: site.id,
        name: resolveSitePublicName(site),
        ...(isInternal && !canAdminTarget ? {} : { primary_domain: site.primary_domain }),
        default_locale: site.default_locale || 'zh-CN',
        site_mode: siteMode,
        internal_status: internalStatus,
        ...(isInternal && !canAdminTarget ? {} : { site_description: String(settings?.seo?.description ?? '') }),
        timestamp: new Date().toISOString()
    });
});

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
apiApp.get('/articles', dispatchPublicQueries);
apiApp.get('/micros', dispatchPublicQueries);
apiApp.get('/datasets', dispatchPublicQueries);
apiApp.get('/media', dispatchPublicQueries);
apiApp.get('/feed', dispatchPublicQueries);
apiApp.get('/search', dispatchPublicQueries);
