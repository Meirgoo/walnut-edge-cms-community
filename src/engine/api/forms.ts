import type { Context } from 'hono';
import type { AppHonoEnv } from '../types';
import { findSiteById, resolveSiteWithMemoryCache } from '../core/dal/site-fast.dal';
import { resolveMasterSiteId } from '../core/dal/sites.dal';
import { getRequestDb } from '../core/dal/d1-session';
import { checkQueryRateLimit } from '../core/dal/runtime-cache.dal';
import { resolveCurrentUser } from '../core/auth/session';
import { createHookContext } from '../kernel';
import { DEFAULT_DEV_HOST } from '../core/url';
import { isSiteAdminUser, verifySameOriginRequest, parseJson, extractClientIp, getCookieValue } from '../core/utils';
import { resolveApiReadAccess } from './access';

export async function handleWebhookSubmit(c: Context<AppHonoEnv>) {
    try {
        const maxFormBytes = 512 * 1024;
        const contentLen = Number(c.req.header('content-length') || 0);
        if (contentLen > maxFormBytes) {
            return c.json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds 512KB limit' }, 413);
        }
        // Stream-read body with strict 512KB byte ceiling so chunked transfers cannot OOM the isolate.
        let rawBuf: ArrayBuffer;
        if (c.req.raw.body && typeof c.req.raw.body.getReader === 'function') {
            const reader = c.req.raw.body.getReader();
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                totalBytes += value.byteLength;
                if (totalBytes > maxFormBytes) {
                    await reader.cancel().catch(() => {});
                    return c.json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds 512KB limit' }, 413);
                }
                chunks.push(value);
            }
            const merged = new Uint8Array(totalBytes);
            let off = 0;
            for (const ch of chunks) {
                merged.set(ch, off);
                off += ch.byteLength;
            }
            rawBuf = merged.buffer;
        } else {
            rawBuf = await c.req.arrayBuffer();
            if (rawBuf.byteLength > maxFormBytes) {
                return c.json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds 512KB limit' }, 413);
            }
        }
        const contentType = (c.req.header('content-type') || '').toLowerCase();
        let rawPayload: Record<string, any> = {};
        if (contentType.includes('application/json')) {
            const rawText = new TextDecoder().decode(rawBuf);
            const parsed = rawText.trim() ? JSON.parse(rawText) : {};
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return c.json({ success: false, error: 'Invalid JSON object payload' }, 400);
            }
            rawPayload = parsed;
        } else if (contentType.includes('multipart/form-data')) {
            const fd = await new Request(c.req.url, {
                method: c.req.method,
                headers: c.req.raw.headers,
                body: rawBuf
            }).formData();
            fd.forEach((v, k) => {
                rawPayload[k] = typeof v === 'string' ? v : (v as File)?.name || '';
            });
        } else {
            const rawText = new TextDecoder().decode(rawBuf);
            rawPayload = Object.fromEntries(new URLSearchParams(rawText).entries());
        }

        const db = getRequestDb(c, 'first-primary');
        const host = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;
        const resolvedSite = db ? await resolveSiteWithMemoryCache(db, host) : null;
        const hostSiteId = c.get('siteId') || resolvedSite?.id || (db ? await resolveMasterSiteId(db) : 'site_default');
        const requestedSiteId = String(rawPayload.siteId || rawPayload.site_id || '').trim();
        const user = c.get('user') || await resolveCurrentUser(c).catch(() => null);
        const siteId = (requestedSiteId && requestedSiteId !== hostSiteId && user?.global_role === 'superadmin')
            ? requestedSiteId
            : hostSiteId;
        if (!checkQueryRateLimit(`webhook:${extractClientIp(c)}:${siteId}`, 60)) {
            return c.json({ success: false, code: 'TOO_MANY_REQUESTS', error: 'Too many requests' }, 429);
        }
        const authHeader = c.req.header('authorization') || '';
        const hasBearer = authHeader.startsWith('Bearer ') || Boolean(c.req.header('x-api-key'));
        let verifiedBearerOk = false;
        if (db && hasBearer) {
            const tokenCheck = await resolveApiReadAccess(c, db, siteId, false, 'forms:submit');
            if ('err' in tokenCheck) return tokenCheck.err;
            verifiedBearerOk = true;
        }
        if (db) {
            const site = (resolvedSite && resolvedSite.id === siteId) ? resolvedSite : await findSiteById(db, siteId);
            if (site) {
                const settings = parseJson<Record<string, any>>(site.settings, {});
                const rawMode = settings.site_mode as string | undefined;
                const isInternal = rawMode === 'internal' || rawMode === 'maintenance' || settings.routing?.maintenance_mode === 1;
                const hasSessionCookie = Boolean(getCookieValue(c.req.header('cookie') || '', 'edge_session'));
                const hasAdmin = isSiteAdminUser(user);
                if (hasAdmin && hasSessionCookie) {
                    const originCheck = verifySameOriginRequest(c, host);
                    if (!originCheck.valid) {
                        return c.json({ success: false, code: 'CSRF_BLOCKED', error: originCheck.error || 'Forbidden' }, 403);
                    }
                }
                if (isInternal && !hasAdmin && !verifiedBearerOk) {
                    return c.json({ success: false, code: 'INTERNAL_MODE_FORBIDDEN', error: 'Forbidden: Internal mode blocks unauthenticated form submissions' }, 403);
                }
            }
        }
        const paramFormId = c.req.param('form_id');
        const formId = (paramFormId || rawPayload.form_id || rawPayload.formId || rawPayload.form_name || rawPayload.formName || 'default') as string;
        const formName = (rawPayload.form_name || rawPayload.formName || formId) as string;
        if (!checkQueryRateLimit(`form_burst:${extractClientIp(c)}:${siteId}:${formId}`, 20)) {
            return c.json({ success: false, code: 'TOO_MANY_REQUESTS', error: 'Too many requests for this form' }, 429);
        }

        // Strip caller-supplied webhookUrl so the Worker cannot be abused as an SSRF or flood relay.
        const rawFieldsObj: Record<string, unknown> =
            rawPayload.fields && typeof rawPayload.fields === 'object'
                ? (rawPayload.fields as Record<string, unknown>)
                : Object.fromEntries(
                      Object.entries(rawPayload).filter(
                          ([k]) => !['siteId', 'site_id', 'formName', 'form_name', 'formId', 'form_id', 'webhookUrl', 'webhook_url'].includes(k)
                      )
                  );

        // Enforce field count and value length limits across both community and commercial editions.
        const fields: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawFieldsObj).slice(0, 50)) {
            const safeKey = String(k).trim().slice(0, 64);
            if (!safeKey) continue;
            fields[safeKey] = typeof v === 'string'
                ? v.slice(0, 4000)
                : (typeof v === 'number' || typeof v === 'boolean' || v == null)
                    ? v
                    : JSON.stringify(v).slice(0, 4000);
        }

        const pluginEngine = c.get('pluginEngine');
        const txContext = createHookContext({
            action: 'WEBHOOK_SUBMIT',
            data: {
                siteId,
                formId,
                formName,
                fields
            },
            c,
            siteId
        });

        const result = await pluginEngine.runPipeline(txContext);
        return c.json({ success: true, data: result });
    } catch (e: any) {
        const msg = String(e?.message || 'Webhook submission failed');
        if (msg.includes('TOO_MANY_REQUESTS') || msg.includes('BLOCKED_BY_API_SHIELD')) {
            return c.json({ success: false, error: msg }, 429);
        }
        if (msg.includes('LICENSE_')) {
            return c.json({ success: false, error: msg }, 403);
        }
        return c.json({ success: false, error: msg }, 400);
    }
}
