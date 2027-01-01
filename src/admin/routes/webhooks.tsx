import { Hono } from 'hono';
import { raw } from 'hono/html';
import type { AppHonoEnv } from '../../engine/types';
import { findWebhookDispatchLogs, findFormSubmissionsBySite } from '../../engine/core/dal/audit.dal';
import { findWebhooksBySite, findSiteSettings } from '../../engine/core/dal/sites.dal';
import { formatSiteDateTime, getUserTimezone, getAdminLocale, t } from '../../engine/core/i18n';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { vaultDecrypt } from '../../engine/core/crypto/vault';
import type { WebhookConfigItem, WebhookLogItem } from '../pages/AuditList';
import { AdminLayout } from '../layout';
import { escapeHtml, parseJson } from '../../engine/core/utils';
import { getAdminRouteContext } from './context';
import { runAdminPipeline, resolveAdminErrorStatus } from './pipeline';

const webhooksRouter = new Hono<AppHonoEnv>();

function maskEncryptedOrQuerySecretUrl(rawUrl: unknown): string {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    if (str.startsWith('enc:v1:')) return '••••••••';
    try {
        const u = new URL(str);
        const sensitiveKeys = new Set(['token', 'secret', 'key', 'access_token', 'sign', 'signature', 'password', 'auth', 'webhook']);
        for (const k of Array.from(u.searchParams.keys())) {
            if (sensitiveKeys.has(k.toLowerCase()) || /token|secret|key|sign|auth|pass/i.test(k)) {
                u.searchParams.set(k, '••••••••');
            }
        }
        return u.toString();
    } catch {
        return str;
    }
}

export function extractWebhookConfigsFromSettings(_settingsJson?: string | null, dbWebhooks?: any[]): WebhookConfigItem[] {
    if (Array.isArray(dbWebhooks) && dbWebhooks.length > 0) {
        return dbWebhooks.map((r: any) => ({
            id: r.id,
            form_id: r.form_id || 'default',
            name: r.name,
            form_webhook_url: maskEncryptedOrQuerySecretUrl(r.url),
            form_webhook_secret: null,
            has_secret: Boolean(r.secret),
            is_active: r.is_active !== 0 ? 1 : 0
        }));
    }
    return [];
}

export async function resolveWebhookConfigsForAdmin(
    db: any,
    env: any,
    siteId: string,
    _settingsJson?: string | null,
    dbWebhooks?: any[]
): Promise<WebhookConfigItem[]> {
    const sourceRows = Array.isArray(dbWebhooks) && dbWebhooks.length > 0 ? dbWebhooks : [];
    if (sourceRows.length === 0) return [];
    return Promise.all(sourceRows.map(async (r: any) => {
        const rawUrl = String(r.url || '');
        let decryptedUrl = rawUrl;
        if (rawUrl.startsWith('enc:v1:')) {
            const formId = r.form_id || 'default';
            decryptedUrl = await vaultDecrypt(rawUrl, siteId, `webhook_url_${formId}`, env, db).catch(() => '');
            if (!decryptedUrl && formId === 'default') {
                decryptedUrl = await vaultDecrypt(rawUrl, siteId, 'form_webhook_url', env, db).catch(() => '');
            }
            if (!decryptedUrl || decryptedUrl.startsWith('enc:v1:')) decryptedUrl = '••••••••';
        }
        return {
            id: r.id,
            form_id: r.form_id || 'default',
            name: r.name,
            form_webhook_url: decryptedUrl === '••••••••' ? '••••••••' : maskEncryptedOrQuerySecretUrl(decryptedUrl),
            form_webhook_secret: null,
            has_secret: Boolean(r.secret),
            is_active: r.is_active !== 0 ? 1 : 0
        };
    }));
}

export async function fetchWebhookLogs(db: any, siteId: string, limit = 100): Promise<WebhookLogItem[]> {
    try {
        const rows = await findWebhookDispatchLogs(db, siteId, limit);

        return rows.map((r: any) => ({
            id: r.id,
            site_id: r.site_id,
            form_id: r.form_id || 'default',
            target_url: maskEncryptedOrQuerySecretUrl(r.target_url),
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

webhooksRouter.get('/inbox', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
    const rows = await findFormSubmissionsBySite(ctx.db, activeSiteId, 100);
    const timezone = getUserTimezone(ctx.user, ctx.activeSite);
    const loc = ctx.locale;

    const rowsHtml = rows.length === 0
        ? `<tr><td colspan="5" class="py-10 text-center text-xs text-[var(--admin-text-muted)]">${escapeHtml(t(loc, 'webhooks.inbox_empty'))}</td></tr>`
        : rows.map((row) => {
            const stateCls = row.delivery_state === 'fallback_failed'
                ? 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20'
                : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20';
            const statusCls = row.status === 'unread' ? 'w-badge-accent' : 'w-badge-chrome';
            return `<tr id="inbox-row-${escapeHtml(row.id)}" class="w-tr">
                <td class="py-3 px-4 align-top">
                    <div class="font-semibold text-xs text-[var(--admin-text)]">${escapeHtml(row.form_name || row.form_id)}</div>
                    <div class="text-[11px] font-mono text-[var(--admin-text-muted)]">${escapeHtml(row.form_id)} · ${escapeHtml(row.client_ip || '-')}</div>
                    <div class="text-[11px] font-mono text-[var(--admin-text-muted)] mt-0.5">${escapeHtml(formatSiteDateTime(row.created_at, loc, timezone))}</div>
                </td>
                <td class="py-3 px-4 align-top max-w-md"><pre class="text-[11px] font-mono whitespace-pre-wrap break-all text-[var(--admin-text)] bg-[var(--admin-chrome)] rounded-lg p-2 border border-[var(--admin-border)]">${escapeHtml(row.payload)}</pre>${row.last_error ? `<div class="text-[11px] text-red-500 mt-1 font-mono">${escapeHtml(row.last_error)}</div>` : ''}</td>
                <td class="py-3 px-4 align-top"><span class="inline-block px-2 py-0.5 rounded-full text-[11px] font-mono border ${stateCls}">${escapeHtml(row.delivery_state)}</span></td>
                <td class="py-3 px-4 align-top"><span class="inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border ${statusCls}">${escapeHtml(row.status)}</span></td>
                <td class="py-3 px-4 align-top text-right whitespace-nowrap space-x-2">
                    <button type="button" hx-post="/admin/webhooks/api/inbox/${encodeURIComponent(row.id)}/status?status=${row.status === 'read' ? 'archived' : 'read'}" hx-target="#status-message" class="text-xs font-semibold text-[var(--admin-accent-text)] hover:underline cursor-pointer">${escapeHtml(row.status === 'read' ? t(loc, 'webhooks.inbox_archive') : t(loc, 'webhooks.inbox_mark_read'))}</button>
                    <button type="button" hx-delete="/admin/webhooks/api/inbox/${encodeURIComponent(row.id)}" hx-target="#inbox-row-${escapeHtml(row.id)}" hx-swap="outerHTML" class="text-xs font-semibold text-red-600 hover:underline cursor-pointer">${escapeHtml(t(loc, 'webhooks.delete'))}</button>
                </td>
            </tr>`;
        }).join('');

    return c.html(
        <AdminLayout title={t(loc, 'webhooks.inbox_title')} {...ctx} locale={loc}>
            {raw(`
                <div class="w-full h-full overflow-y-auto p-4 sm:p-6">
                    <div class="max-w-6xl mx-auto space-y-5">
                    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--admin-border)] pb-4">
                        <div>
                            <h1 class="text-lg font-bold text-[var(--admin-text)] flex items-center gap-2">
                                <span class="material-symbols-outlined text-[20px]">inbox</span>
                                <span>${escapeHtml(t(loc, 'webhooks.inbox_title'))}</span>
                            </h1>
                            <p class="text-xs text-[var(--admin-text-muted)] mt-1">${escapeHtml(t(loc, 'webhooks.inbox_subtitle'))}</p>
                        </div>
                        <a href="/admin/settings" class="w-btn-chrome gap-1.5">
                            <span class="material-symbols-outlined text-[15px]">settings</span>
                            <span>${escapeHtml(t(loc, 'nav.settings'))}</span>
                        </a>
                    </div>
                    <div id="status-message" class="min-h-5 text-xs"></div>
                    <div class="w-card overflow-hidden shadow-sm">
                        <div class="overflow-x-auto">
                            <table class="w-full text-left border-collapse">
                                <thead>
                                    <tr class="w-th-row">
                                        <th class="py-2.5 px-4">${escapeHtml(t(loc, 'webhooks.form_id'))}</th>
                                        <th class="py-2.5 px-4">${escapeHtml(t(loc, 'webhooks.payload'))}</th>
                                        <th class="py-2.5 px-4">${escapeHtml(t(loc, 'webhooks.inbox_delivery'))}</th>
                                        <th class="py-2.5 px-4">${escapeHtml(t(loc, 'webhooks.status'))}</th>
                                        <th class="py-2.5 px-4 text-right">${escapeHtml(t(loc, 'webhooks.actions'))}</th>
                                    </tr>
                                </thead>
                                <tbody>${rowsHtml}</tbody>
                            </table>
                        </div>
                    </div>
                    </div>
                </div>
            `)}
        </AdminLayout>
    );
});

webhooksRouter.get('/api/inbox', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const activeSiteId = ctx.activeSite?.id || ctx.siteId || '';
    const items = await findFormSubmissionsBySite(ctx.db, activeSiteId, Number(c.req.query('limit') || 100));
    return c.json({ success: true, items, total: items.length });
});

webhooksRouter.post('/api/inbox/:id/status', async (c) => {
    const id = c.req.param('id');
    const locale = getAdminLocale(c);
    const body = await c.req.json().catch(() => ({})) as { status?: string };
    const status = (c.req.query('status') || body.status || 'read') as 'unread' | 'read' | 'archived';
    const siteId = c.get('siteId') || '';
    try {
        await runAdminPipeline(c, 'FORM_INBOX_UPDATE_STATUS', { id, status, siteId }, siteId);
        if (c.req.header('HX-Request')) {
            return c.html(`<span class="text-xs font-semibold text-green-600">${escapeHtml(t(locale, 'common.success'))}</span>`);
        }
        return c.json({ success: true, id, status });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Failed' }, resolveAdminErrorStatus(e));
    }
});

webhooksRouter.delete('/api/inbox/:id', async (c) => {
    const id = c.req.param('id');
    const siteId = c.get('siteId') || '';
    try {
        await runAdminPipeline(c, 'FORM_INBOX_DELETE', { id, siteId }, siteId);
        if (c.req.header('HX-Request')) return c.body(null, 200);
        return c.json({ success: true, id });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || 'Failed' }, resolveAdminErrorStatus(e));
    }
});

webhooksRouter.get('/', (c) => c.redirect('/admin/audit?tab=webhooks', 302));

webhooksRouter.post('/api/save', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const body = await c.req.json();
        const siteId = c.get('siteId') || body.site_id || '';
        const result = await runAdminPipeline(c, 'WEBHOOK_CONFIG_SAVE', { ...body, site_id: siteId }, siteId);
        return c.json({ success: true, data: result });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.save_failed') }, resolveAdminErrorStatus(e));
    }
});

webhooksRouter.delete('/api/:id', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const id = c.req.param('id');
        const siteId = c.get('siteId') || '';
        await runAdminPipeline(c, 'WEBHOOK_CONFIG_DELETE', { id, siteId }, siteId);
        return c.json({ success: true });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.delete_failed') }, resolveAdminErrorStatus(e));
    }
});

webhooksRouter.post('/api/test/:id', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const id = c.req.param('id');
        const siteId = c.get('siteId') || '';
        const db = getRequestDb(c, 'first-primary') ?? c.env.DB;

        const dbWebhooks = await findWebhooksBySite(db, siteId);
        let matched: any = dbWebhooks.find((w) => w.id === id);
        if (!matched) {
            const parsed = await findSiteSettings(db, siteId);
            matched = Array.isArray(parsed?.webhooks) ? parsed.webhooks.find((w: any) => w.id === id) : null;
        }
        if (!matched) {
            return c.json({ success: false, error: 'Webhook not found' }, 404);
        }
        const targetFormId = matched.form_id || 'default';
        const targetName = matched.name || 'Test Form';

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
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.test_dispatch_failed') }, resolveAdminErrorStatus(e));
    }
});

webhooksRouter.get('/api/logs', async (c) => {
    const locale = getAdminLocale(c);
    try {
        const siteId = c.get('siteId') || '';
        const logs = await fetchWebhookLogs(getRequestDb(c, 'first-primary') ?? c.env.DB, siteId);
        return c.json({ success: true, data: logs });
    } catch (e: any) {
        return c.json({ success: false, error: e?.message || t(locale, 'webhooks.query_logs_failed') }, resolveAdminErrorStatus(e));
    }
});

export { webhooksRouter };
