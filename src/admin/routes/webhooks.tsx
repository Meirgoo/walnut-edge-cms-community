import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine';
import type { WebhookConfigItem, WebhookLogItem } from '../pages/AuditList';
import { findWebhookDispatchLogs, findWebhooksBySite, findSiteSettings, getAdminLocale, t } from '../../engine';
import { runAdminPipeline, parseJson } from './common';

const webhooksRouter = new Hono<AppHonoEnv>();

export function extractWebhookConfigsFromSettings(settingsJson?: string | null, dbWebhooks?: any[]): WebhookConfigItem[] {
    if (Array.isArray(dbWebhooks) && dbWebhooks.length > 0) {
        return dbWebhooks.map((r: any) => ({
            id: r.id,
            form_id: r.form_id || 'default',
            name: r.name,
            form_webhook_url: r.url,
            form_webhook_secret: r.secret || null,
            is_active: r.is_active !== 0 ? 1 : 0
        }));
    }
    if (!settingsJson) return [];
    const parsed = parseJson<Record<string, any>>(settingsJson, {});
    if (Array.isArray(parsed.webhooks)) {
        return parsed.webhooks;
    }
    if (parsed.form_webhook_url) {
        return [{
            id: 'whk_default',
            form_id: 'default',
            name: 'Default Form Forwarding',
            form_webhook_url: parsed.form_webhook_url,
            form_webhook_secret: parsed.form_webhook_secret || null,
            is_active: 1
        }];
    }
    return [];
}

export async function fetchWebhookLogs(db: any, siteId: string, limit = 100): Promise<WebhookLogItem[]> {
    try {
        const rows = await findWebhookDispatchLogs(db, siteId, limit);

        return rows.map((r: any) => ({
            id: r.id,
            site_id: r.site_id,
            form_id: r.form_id || 'default',
            target_url: r.target_url || '',
            platform: r.platform || 'custom',
            status_code: Number(r.status_code || 0),
            payload: r.payload || null,
            response_body: r.response_body || null,
            error_message: r.error_message || null,
            client_ip: r.client_ip || '',
            created_at: r.created_at
        }));
    } catch {
        return [];
    }
}

webhooksRouter.get('/', (c) => c.redirect('/admin/audit?tab=webhooks', 302));

webhooksRouter.post('/api/test/:id', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const id = c.req.param('id');
        const siteId = c.get('siteId') || '';
        const db = c.env.DB;

        const dbWebhooks = await findWebhooksBySite(db, siteId);
        let matched: any = dbWebhooks.find((w) => w.id === id);
        if (!matched) {
            const parsed = await findSiteSettings(db, siteId);
            matched = Array.isArray(parsed?.webhooks) ? parsed.webhooks.find((w: any) => w.id === id) : null;
        }
        const targetFormId = matched?.form_id || 'default';
        const targetName = matched?.name || 'Test Form';

        const result = await runAdminPipeline(c, 'WEBHOOK_SUBMIT', {
            siteId,
            formId: targetFormId,
            formName: targetName,
            fields: {
                test_event: 'ping_test',
                message: t(locale, 'webhooks.mock_test_content'),
                timestamp: new Date().toISOString()
            }
        }, siteId);

        return c.json({ success: true, data: result });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.test_dispatch_failed') }, 400);
    }
});

webhooksRouter.get('/api/logs', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const siteId = c.get('siteId') || '';
        const logs = await fetchWebhookLogs(c.env.DB, siteId);
        return c.json({ success: true, data: logs });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.query_logs_failed') }, 400);
    }
});

export { webhooksRouter };
