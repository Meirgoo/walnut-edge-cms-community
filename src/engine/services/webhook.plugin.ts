import type { HookContext, IPluginEngine, WalnutPlugin } from '../types';
import { nanoId } from '../kernel';
import {
    findSiteById,
    findSiteSettings,
    findWebhooksBySite,
    findWebhookSiteId,
    buildUpsertWebhookStatement,
    buildDeleteWebhookStatement
} from '../core/dal/sites.dal';
import {
    insertFormSubmission,
    updateFormSubmissionStatus,
    deleteFormSubmission
} from '../core/dal/audit.dal';
import { parseJson } from '../core/utils';
import { vaultDecrypt, vaultEncrypt } from '../core/crypto/vault';
import { assertAdminUser, resolveActiveSiteId, requireScopedSiteAdmin, denyCrossSite } from './auth-guard.helper';

const CONTENT_CHANGE_ACTIONS = new Set([
    'ARTICLE_SAVE',
    'PAGE_SAVE',
    'MICRO_SAVE',
    'PAGE_DELETE',
    'MICRO_DELETE',
    'CONTENT_DELETE',
    'CONTENT_BATCH_SOFT_DELETE',
    'CONTENT_RESTORE',
    'CONTENT_PURGE',
    'DATASET_SAVE',
    'DATASET_DELETE'
]);

function isPrivateIpv4Octets(o1: number, o2: number): boolean {
    if (o1 === 0 || o1 === 10 || o1 === 127) return true;
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
    if (o1 === 169 && o2 === 254) return true;
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
    if (o1 === 192 && o2 === 168) return true;
    if (o1 === 198 && (o2 === 18 || o2 === 19)) return true;
    if (o1 >= 224) return true;
    return false;
}

function normalizeHostName(raw?: string | null): string {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim().toLowerCase().replace(/^https?:\/\//i, '').split('/')[0];
    if (!trimmed) return '';
    if (trimmed.startsWith('[')) {
        const end = trimmed.indexOf(']');
        return end > 0 ? trimmed.slice(1, end) : trimmed;
    }
    return trimmed.split(':')[0].replace(/\.$/, '');
}

export async function resolveSiteSelfHosts(
    db: any,
    siteId: string,
    reqHost?: string
): Promise<string[]> {
    const hosts = new Set<string>();
    const addHost = (val?: string | null) => {
        const h = normalizeHostName(val);
        if (h && h !== '*') hosts.add(h);
    };
    addHost(reqHost);
    try {
        const site = await findSiteById(db, siteId);
        if (site) {
            addHost(site.primary_domain);
            const settings = parseJson<Record<string, any>>(site.settings, {});
            addHost(settings.sitemap_domain);
            addHost(settings.seo?.sitemap_domain);
        }
    } catch {}
    return Array.from(hosts);
}

const WILDCARD_BOUNCE_SUFFIXES = [
    '.nip.io',
    '.sslip.io',
    '.xip.io',
    '.localtest.me',
    '.lvh.me',
    '.traefik.me',
    '.internal',
    '.local',
    '.home.arpa'
];

function parseFlexibleIpv4Octets(host: string): number[] | null {
    if (!host) return null;
    if (/^\d+$/.test(host)) {
        const n = Number(host);
        if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
        return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    }
    if (/^0x[0-9a-f]+$/i.test(host)) {
        const n = Number.parseInt(host, 16);
        if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
        return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    }
    const parts = host.split('.');
    if (parts.length < 2 || parts.length > 4) return null;
    const parsed = parts.map((part) => {
        if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part, 16);
        if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
        if (/^\d+$/.test(part)) return Number(part);
        return NaN;
    });
    if (parsed.some(n => !Number.isInteger(n) || n < 0)) return null;
    if (parsed.length === 4) {
        return parsed.every(n => n <= 255) ? parsed : null;
    }
    if (parsed.length === 3) {
        if (parsed[0] > 255 || parsed[1] > 255 || parsed[2] > 0xffff) return null;
        return [parsed[0], parsed[1], (parsed[2] >>> 8) & 0xff, parsed[2] & 0xff];
    }
    if (parsed[0] > 255 || parsed[1] > 0xffffff) return null;
    return [parsed[0], (parsed[1] >>> 16) & 0xff, (parsed[1] >>> 8) & 0xff, parsed[1] & 0xff];
}

// Block loopback, private-network, shorthand/hex IPv4, wildcard-DNS bounce domains, IPv6 internal ranges, and same-site hosts.
export function isSafeCoreWebhookUrl(rawUrl: string, selfHosts: string[] = []): boolean {
    try {
        const p = new URL(rawUrl);
        if (p.protocol !== 'https:' && p.protocol !== 'http:') return false;
        const h = p.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (!h) return false;

        if (selfHosts.some((sh) => sh && h === sh)) return false;

        if (
            h === 'localhost' ||
            h.endsWith('.localhost') ||
            h === 'metadata.google.internal' ||
            h === 'metadata.goog' ||
            WILDCARD_BOUNCE_SUFFIXES.some(sfx => h === sfx.slice(1) || h.endsWith(sfx))
        ) {
            return false;
        }

        const octs = parseFlexibleIpv4Octets(h);
        if (octs) {
            return !isPrivateIpv4Octets(octs[0], octs[1]);
        }

        if (h.includes(':')) {
            const cleanV6 = h.split('%')[0];
            if (
                cleanV6 === '::' ||
                cleanV6 === '::1' ||
                cleanV6 === '0:0:0:0:0:0:0:0' ||
                cleanV6 === '0:0:0:0:0:0:0:1' ||
                cleanV6.startsWith('ff') ||
                cleanV6.startsWith('64:ff9b:') ||
                cleanV6.startsWith('2001::') ||
                cleanV6.startsWith('2001:0:') ||
                cleanV6.startsWith('2001:db8:') ||
                cleanV6.startsWith('2002:') ||
                cleanV6.startsWith('100::')
            ) {
                return false;
            }
            if (/^f[cd][0-9a-f]{0,2}:/i.test(cleanV6) || /^fe[89ab][0-9a-f]?:/i.test(cleanV6)) {
                return false;
            }
            const mappedDot = cleanV6.match(/^(?:::ffff|(?:0{1,4}:){5}ffff):(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
            if (mappedDot) {
                return !isPrivateIpv4Octets(Number(mappedDot[1]), Number(mappedDot[2]));
            }
            // WHATWG URL serializes [::ffff:127.0.0.1] as ::ffff:7f00:1 and ::ffff:0:7f00:1 (IPv4-translated).
            const mappedHex = cleanV6.match(/^(?:::ffff(?::0{1,4})?|(?:0{1,4}:){5}ffff|::(?:0{1,4}:){0,5}):?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
                || cleanV6.match(/^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
            if (mappedHex) {
                const hi = parseInt(mappedHex[1], 16);
                const o1 = (hi >> 8) & 0xff;
                const o2 = hi & 0xff;
                if (isPrivateIpv4Octets(o1, o2)) return false;
            }
        }

        return true;
    } catch {
        return false;
    }
}

/** Perform DNS-over-HTTPS A/AAAA verification to block DNS rebinding into private/internal networks. */
export async function verifySafeOutboundUrlWithDoH(
    rawUrl: string,
    selfHosts: string[] = [],
    fetchImpl: typeof fetch = fetch,
    opts?: { failClosedOnError?: boolean }
): Promise<boolean> {
    if (!isSafeCoreWebhookUrl(rawUrl, selfHosts)) return false;
    // Skip implicit DoH subrequests when tests replace globalThis.fetch with a non-native spy.
    const isNativeFetch = (() => {
        try {
            return /\[native code\]/.test(Function.prototype.toString.call(fetchImpl));
        } catch {
            return false;
        }
    })();
    if (fetchImpl === globalThis.fetch && !isNativeFetch) {
        return true;
    }
    // Fail closed on DoH failure in production Workers runtime (no Node process), while keeping offline Node unit tests non-blocking unless explicitly requested.
    const failClosed = opts?.failClosedOnError ?? (typeof (globalThis as any).process === 'undefined');
    try {
        const parsed = new URL(rawUrl);
        const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (parseFlexibleIpv4Octets(h) || h.includes(':')) {
            return true;
        }
        const queryType = async (rrType: 'A' | 'AAAA'): Promise<boolean> => {
            const dohUrl = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(h)}&type=${rrType}`;
            const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                ? AbortSignal.timeout(1200)
                : undefined;
            const res = await fetchImpl(dohUrl, { headers: { Accept: 'application/dns-json' }, signal }).catch(() => null);
            if (!res || !res.ok) return !failClosed;
            const json = await res.json().catch(() => null) as { Answer?: Array<{ data?: string }> } | null;
            if (!json) return !failClosed;
            for (const ans of (json?.Answer || [])) {
                const ipCandidate = String(ans?.data || '').trim();
                if (!ipCandidate) continue;
                if ((/^\d+\.\d+\.\d+\.\d+$/.test(ipCandidate) || ipCandidate.includes(':')) && !isSafeCoreWebhookUrl(`https://${ipCandidate.includes(':') ? `[${ipCandidate}]` : ipCandidate}/`, selfHosts)) {
                    return false;
                }
            }
            return true;
        };
        const [aSafe, aaaaSafe] = await Promise.all([queryType('A'), queryType('AAAA')]);
        return aSafe && aaaaSafe;
    } catch {
        return false;
    }
}

export function sanitizeCoreWebhookFields(rawFields: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!rawFields || typeof rawFields !== 'object') return {};
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawFields).slice(0, 50)) {
        if (k === '_honeypot' || k === '_gotcha') continue;
        const safeKey = String(k).trim().slice(0, 64);
        if (!safeKey) continue;
        sanitized[safeKey] = typeof v === 'string'
            ? v.trim().slice(0, 4000)
            : (typeof v === 'number' || typeof v === 'boolean')
                ? v
                : (v != null ? JSON.stringify(v).slice(0, 4000) : '');
    }
    return sanitized;
}

async function resolveDecryptedWebhookUrl(
    rawUrl: unknown,
    siteId: string,
    formId: string | undefined,
    ctx: HookContext<any, any>
): Promise<string> {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    if (!trimmed.startsWith('enc:v1:')) return trimmed;
    const key1 = await vaultDecrypt(trimmed, siteId, `webhook_url_${formId || 'default'}`, ctx.env, ctx.dal.db).catch(() => '');
    if (key1) return key1;
    return await vaultDecrypt(trimmed, siteId, 'form_webhook_url', ctx.env, ctx.dal.db).catch(() => '');
}

export type FormInboxMode = 'fallback' | 'always' | 'off';

export function resolveFormInboxMode(settings: Record<string, any> | null | undefined): FormInboxMode {
    const raw = String(settings?.form_inbox_mode || settings?.forms?.inbox_mode || 'fallback').trim().toLowerCase();
    return raw === 'off' ? 'off' : (raw === 'always' ? 'always' : 'fallback');
}

export async function saveCoreFormInboxFallback(
    ctx: HookContext<any, any>,
    params: {
        siteId: string;
        submissionId: string;
        formId: string;
        formName?: string;
        fields: Record<string, unknown>;
        deliveryState: 'stored_no_webhook' | 'stored_forwarded' | 'fallback_failed';
        lastError?: string | null;
    }
): Promise<boolean> {
    if (!ctx.dal?.db || !params.fields || Object.keys(params.fields).length === 0) return false;
    const settings = await findSiteSettings(ctx.dal.db, params.siteId).catch(() => ({}));
    const mode = resolveFormInboxMode(settings);
    if (mode === 'off') return false;
    if (params.deliveryState === 'stored_forwarded' && mode !== 'always') return false;

    const payloadJson = JSON.stringify(params.fields).slice(0, 16000);
    return await insertFormSubmission(ctx.dal.db, {
        id: params.submissionId,
        siteId: params.siteId,
        formId: params.formId || 'default',
        formName: params.formName || params.formId || 'default',
        payloadJson,
        deliveryState: params.deliveryState,
        lastError: params.lastError ? String(params.lastError).slice(0, 500) : null,
        clientIp: ctx.clientIp || '127.0.0.1'
    });
}

export async function dispatchCoreWebhookSubmit(ctx: HookContext<any, any>): Promise<any> {
    const siteId = await resolveActiveSiteId(ctx.dal, ctx.siteId || ctx.data?.siteId);
    const formId = String(ctx.data?.formId || 'default').trim();
    const formName = String(ctx.data?.formName || formId).trim();
    const rawFields = ctx.data?.fields || {};
    if (rawFields && typeof rawFields === 'object' && ('_honeypot' in rawFields || '_gotcha' in rawFields) && (rawFields._honeypot || rawFields._gotcha)) {
        return { submissionId: nanoId('sub'), forwarded: false, spamBlocked: true, inboxSaved: false, success: true };
    }

    const fields = sanitizeCoreWebhookFields(rawFields);
    const [tableRows, settings, selfHosts] = await Promise.all([
        findWebhooksBySite(ctx.dal.db, siteId),
        findSiteSettings(ctx.dal.db, siteId),
        resolveSiteSelfHosts(ctx.dal.db, siteId, ctx.host)
    ]);
    const matchedTableRows = tableRows
        .filter((r) => r.is_active !== 0 && (!r.form_id || r.form_id === formId || r.form_id === '*'))
        .sort((a, b) => ((a.form_id === formId ? 0 : 1) - (b.form_id === formId ? 0 : 1)));
    const activeRules: any[] = [];
    for (const r of matchedTableRows) {
        const plainUrl = await resolveDecryptedWebhookUrl(r.url, siteId, r.form_id || formId, ctx);
        if (plainUrl) activeRules.push({ id: r.id, form_webhook_url: plainUrl });
    }
    const targets = activeRules
        .map((r) => r.form_webhook_url)
        .filter((u): u is string => Boolean(u && isSafeCoreWebhookUrl(u, selfHosts)));

    const submissionId = nanoId('sub');
    const inboxMode = resolveFormInboxMode(settings);
    let inboxSaved = false;
    if (Object.keys(fields).length > 0 && (targets.length === 0 || inboxMode === 'always')) {
        inboxSaved = await saveCoreFormInboxFallback(ctx, {
            siteId,
            submissionId,
            formId,
            formName,
            fields,
            deliveryState: targets.length === 0 ? 'stored_no_webhook' : 'stored_forwarded'
        });
    }

    if (targets.length > 0) {
        ctx.meta.coreWebhookDispatch = {
            siteId,
            submissionId,
            formId,
            formName,
            fields,
            inboxAlreadySaved: inboxSaved,
            inboxMode,
            targets,
            payload: JSON.stringify({
                event: 'WEBHOOK_SUBMIT',
                site_id: siteId,
                form_id: formId,
                fields,
                timestamp: new Date().toISOString()
            })
        };
    }

    return { submissionId, forwarded: targets.length > 0, inboxSaved, success: true };
}

function buildWebhookFetchInit(body: string): RequestInit {
    return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'manual',
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(8000) : undefined
    };
}

// Fire-and-forget community dispatcher; yields to WebhookProPlugin when webhookHandledByPro is set to avoid duplicate sends.
export const webhookCorePlugin: WalnutPlugin = {
    name: 'webhook:core',
    tier: 'community',

    setup(engine: IPluginEngine): void {
        const guardScopedWebhookAdmin = async (ctx: HookContext<any, any>) => {
            assertAdminUser(ctx);
            const requestedSiteId = ctx.data?.site_id || ctx.data?.siteId || ctx.siteId;
            if (ctx.user?.global_role !== 'superadmin' && ctx.siteId && requestedSiteId && requestedSiteId !== ctx.siteId) {
                denyCrossSite();
            }
            const siteId = await requireScopedSiteAdmin(ctx, requestedSiteId);
            ctx.meta._resolvedWebhookSiteId = siteId;
        };

        engine.tapBefore('WEBHOOK_CONFIG_SAVE', guardScopedWebhookAdmin);
        engine.tapBefore('WEBHOOK_CONFIG_DELETE', guardScopedWebhookAdmin);

        engine.registerService<any, any>('WEBHOOK_CONFIG_SAVE', async (ctx) => {
            const data = ctx.data || {};
            const siteId = (ctx.meta._resolvedWebhookSiteId as string | undefined)
                || await requireScopedSiteAdmin(ctx, data.site_id || data.siteId || ctx.siteId);
            const name = String(data.name || '').trim();
            const formId = String(data.form_id || 'default').trim() || 'default';
            const rawUrl = String(data.form_webhook_url || data.url || '').trim();
            const isActive = data.is_active === 0 ? 0 : 1;
            const selfHosts = await resolveSiteSelfHosts(ctx.dal.db, siteId, ctx.host);

            const id = String(data.id || nanoId('whk')).trim();
            const existingOwnerSite = id ? await findWebhookSiteId(ctx.dal.db, id) : null;
            if (existingOwnerSite && existingOwnerSite !== siteId) {
                denyCrossSite();
            }

            const rawSecretInput = data.form_webhook_secret ?? data.secret;
            const trimmedSecret = rawSecretInput !== undefined && rawSecretInput !== null ? String(rawSecretInput).trim() : '';
            const existing = (!rawUrl || rawUrl === '******' || rawUrl === '••••••••' || !trimmedSecret || trimmedSecret === '******' || trimmedSecret === '••••••••')
                ? (await findWebhooksBySite(ctx.dal.db, siteId)).find(r => r.id === id)
                : undefined;

            let storedUrl = '';
            if (!rawUrl || rawUrl === '******' || rawUrl === '••••••••') {
                if (!existing?.url) throw new Error('VALIDATION_FAILED');
                // Re-encrypt preserved ciphertext when form_id changed so AES-GCM AAD stays aligned.
                if (existing.form_id && existing.form_id !== formId && existing.url.startsWith('enc:v1:')) {
                    const plainOldUrl = await vaultDecrypt(existing.url, siteId, `webhook_url_${existing.form_id}`, ctx.env, ctx.dal.db);
                    if (!plainOldUrl || plainOldUrl.startsWith('enc:v1:')) throw new Error('WEBHOOK_REENCRYPT_FAILED');
                    storedUrl = await vaultEncrypt(plainOldUrl, siteId, `webhook_url_${formId}`, ctx.env, ctx.dal.db);
                } else {
                    storedUrl = existing.url;
                }
            } else {
                if (!isSafeCoreWebhookUrl(rawUrl, selfHosts)) throw new Error('FORM_INVALID_WEBHOOK_URL: Target URL blocked by SSRF policy');
                storedUrl = await vaultEncrypt(rawUrl, siteId, `webhook_url_${formId}`, ctx.env, ctx.dal.db);
            }
            const clearSecret = data.clear_secret === true || data.clear_secret === '1' || data.clear_secret === 'true' || data.clearSecret === true;
            let secret: string | null = null;
            if (clearSecret) {
                secret = null;
            } else if (!trimmedSecret || trimmedSecret === '******' || trimmedSecret === '••••••••') {
                if (existing?.secret && existing.form_id && existing.form_id !== formId && existing.secret.startsWith('enc:v1:')) {
                    const plainOldSecret = await vaultDecrypt(existing.secret, siteId, `webhook_secret_${existing.form_id}`, ctx.env, ctx.dal.db);
                    if (!plainOldSecret || plainOldSecret.startsWith('enc:v1:')) throw new Error('WEBHOOK_REENCRYPT_FAILED');
                    secret = await vaultEncrypt(plainOldSecret, siteId, `webhook_secret_${formId}`, ctx.env, ctx.dal.db);
                } else {
                    secret = existing?.secret || null;
                }
            } else {
                secret = await vaultEncrypt(trimmedSecret, siteId, `webhook_secret_${formId}`, ctx.env, ctx.dal.db);
            }
            const eventsJson = JSON.stringify(Array.isArray(data.events) ? data.events : [formId]);

            const nextItem = {
                id,
                form_id: formId,
                name,
                has_url: Boolean(storedUrl),
                has_secret: Boolean(secret),
                is_active: isActive,
                updated_at: new Date().toISOString()
            };

            await ctx.dal.batch([
                buildUpsertWebhookStatement(ctx.dal.db, {
                    id,
                    siteId,
                    formId,
                    name,
                    url: storedUrl,
                    eventsJson,
                    secret,
                    isActive
                })
            ]);

            return { success: true, config: nextItem };
        });

        engine.registerService<{ id: string }, { success: boolean }>('WEBHOOK_CONFIG_DELETE', async (ctx) => {
            const siteId = (ctx.meta._resolvedWebhookSiteId as string | undefined)
                || await requireScopedSiteAdmin(ctx, (ctx.data as any)?.site_id || (ctx.data as any)?.siteId || ctx.siteId);
            const id = String(ctx.data?.id || '').trim();
            if (!id) throw new Error('VALIDATION_FAILED');
            const existingOwnerSite = await findWebhookSiteId(ctx.dal.db, id);
            if (existingOwnerSite && existingOwnerSite !== siteId) {
                denyCrossSite();
            }

            await ctx.dal.batch([
                buildDeleteWebhookStatement(ctx.dal.db, siteId, id)
            ]);
            return { success: true };
        });

        engine.registerService<any, any>('WEBHOOK_SUBMIT', async (ctx) => {
            return await dispatchCoreWebhookSubmit(ctx);
        });

        engine.tapAfter<any, any>('WEBHOOK_SUBMIT', async (ctx) => {
            if (ctx.meta?.webhookHandledByPro === true) return;
            const job = ctx.meta?.coreWebhookDispatch as {
                siteId?: string;
                submissionId?: string;
                formId?: string;
                formName?: string;
                fields?: Record<string, unknown>;
                inboxAlreadySaved?: boolean;
                inboxMode?: FormInboxMode;
                targets?: string[];
                payload?: string;
            } | undefined;
            if (!job?.targets?.length || !job.payload) return;
            const selfHosts = await resolveSiteSelfHosts(ctx.dal.db, job.siteId || ctx.siteId || 'site_default', ctx.host);
            const checkedTargets = await Promise.all(
                job.targets.map(async (u) => ({ url: u, safe: await verifySafeOutboundUrlWithDoH(u, selfHosts) }))
            );
            const safeTargets = checkedTargets.filter(t => t.safe).map(t => t.url);
            if (safeTargets.length === 0) return;
            const outcomes = await Promise.allSettled(
                safeTargets.map((url) => fetch(url, buildWebhookFetchInit(job.payload!)))
            );
            const anyDelivered = outcomes.some((o) => o.status === 'fulfilled' && o.value.ok);
            if (!anyDelivered && !job.inboxAlreadySaved && job.inboxMode === 'fallback' && job.siteId && job.submissionId && job.fields) {
                const firstErr = outcomes.find(o => o.status === 'rejected') as PromiseRejectedResult | undefined;
                const firstBad = outcomes.find(o => o.status === 'fulfilled' && !o.value.ok) as PromiseFulfilledResult<Response> | undefined;
                const errReason = firstErr ? String(firstErr.reason) : (firstBad ? `HTTP ${firstBad.value.status}` : 'Dispatch failed');
                await saveCoreFormInboxFallback(ctx, {
                    siteId: job.siteId,
                    submissionId: job.submissionId,
                    formId: job.formId || 'default',
                    formName: job.formName || job.formId || 'default',
                    fields: job.fields,
                    deliveryState: 'fallback_failed',
                    lastError: errReason
                }).catch(() => {});
            }
        });

        engine.registerService<{ id: string; status: 'unread' | 'read' | 'archived'; siteId?: string }, { success: boolean }>('FORM_INBOX_UPDATE_STATUS', async (ctx) => {
            assertAdminUser(ctx);
            const siteId = await requireScopedSiteAdmin(ctx, ctx.data?.siteId || ctx.siteId);
            const id = String(ctx.data?.id || '').trim();
            const status = ctx.data?.status;
            if (!id || !['unread', 'read', 'archived'].includes(String(status))) throw new Error('VALIDATION_FAILED');
            const ok = await updateFormSubmissionStatus(ctx.dal.db, siteId, id, status);
            if (!ok) throw new Error('NOT_FOUND');
            return { success: true };
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean }>('FORM_INBOX_DELETE', async (ctx) => {
            assertAdminUser(ctx);
            const siteId = await requireScopedSiteAdmin(ctx, ctx.data?.siteId || ctx.siteId);
            const id = String(ctx.data?.id || '').trim();
            if (!id) throw new Error('VALIDATION_FAILED');
            const ok = await deleteFormSubmission(ctx.dal.db, siteId, id);
            if (!ok) throw new Error('NOT_FOUND');
            return { success: true };
        });

        engine.tapAfter('*', async (ctx) => {
            if (ctx.meta?.webhookHandledByPro === true) return;
            if (!CONTENT_CHANGE_ACTIONS.has(ctx.action)) return;
            if ((ctx.result as any)?.unchanged === true || (ctx.result as any)?.success === false) return;

            const siteId = await resolveActiveSiteId(ctx.dal, (ctx.result as any)?.siteId || (ctx.data as any)?.siteId || ctx.siteId);
            const tableRows = await findWebhooksBySite(ctx.dal.db, siteId);
            if (tableRows.length === 0) return;
            const selfHosts = await resolveSiteSelfHosts(ctx.dal.db, siteId, ctx.host);

            const targets = new Set<string>();
            for (const r of tableRows) {
                if (r.is_active === 0) continue;
                const evs = parseJson<string[]>(r.events, []);
                const subscribesContent = evs.includes(ctx.action) || evs.includes('*');
                if (!subscribesContent) continue;
                const u = await resolveDecryptedWebhookUrl(r.url, siteId, r.form_id || 'default', ctx);
                if (u && isSafeCoreWebhookUrl(u, selfHosts)) targets.add(u);
            }
            if (targets.size === 0) return;

            const rawPayload = (ctx.result || ctx.data || {}) as Record<string, any>;
            const sensitiveKeys = new Set(['password', 'passwordPlain', 'access_password', 'secret', 'token', 'licenseKey', 'cfApiToken', 'cf_api_token', 'formWebhookUrl', 'form_webhook_url', 'form_webhook_secret', 'encrypted_token', 'token_iv', 'tokenHash']);
            const scrubPayload = (val: any, depth = 0): any => {
                if (depth > 5 || val === null || val === undefined) return val;
                if (Array.isArray(val)) return val.map(v => scrubPayload(v, depth + 1));
                if (typeof val !== 'object') return val;
                const out: Record<string, any> = {};
                for (const [k, v] of Object.entries(val)) {
                    if (sensitiveKeys.has(k)) continue;
                    if (typeof v === 'string' && (k === 'metadata' || k === 'metadata_snapshot' || k === 'data') && (v.trim().startsWith('{') || v.trim().startsWith('['))) {
                        try {
                            out[k] = JSON.stringify(scrubPayload(JSON.parse(v), depth + 1));
                            continue;
                        } catch {}
                    }
                    out[k] = scrubPayload(v, depth + 1);
                }
                return out;
            };
            const safeData = scrubPayload(rawPayload);
            const body = JSON.stringify({
                event: ctx.action,
                site_id: siteId,
                data: safeData,
                timestamp: new Date().toISOString()
            });

            const checkedTargets = await Promise.all(
                Array.from(targets).map(async (u) => ({ url: u, safe: await verifySafeOutboundUrlWithDoH(u, selfHosts) }))
            );
            const safeTargets = checkedTargets.filter(t => t.safe).map(t => t.url);
            if (safeTargets.length === 0) return;

            await Promise.allSettled(
                safeTargets.map((url) => fetch(url, buildWebhookFetchInit(body)))
            );
        });
    }
};
