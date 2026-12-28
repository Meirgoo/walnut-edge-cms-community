import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Site, SiteThemeConfigEntry } from '../../types';
import { isLocalHost, sanitizeHostHeader, normalizeHostKey } from '../url';
import { parseJson } from '../utils';
import {
    INSTANCE_LICENSE_META_KEY,
    INSTANCE_WHITELABEL_META_KEY,
    INSTANCE_OEM_SEAL_KEY,
    getMasterSiteIdCacheEntry,
    setMasterSiteIdCacheEntry,
    getSystemMetaValue,
    loadInstanceCommercialMeta,
    resolveOemSealKey,
    peekLicenseOemFromKey,
    resolveEffectiveSiteLicenseKey,
    resolveSiteBrandInfo,
    resolveSitePublicName,
    resolveSiteThemeConfig,
    invalidateSiteMemoryCache,
    findSiteByPrimaryDomain,
    findWildcardOrDefaultSite,
    attachInstanceMetaToSites,
    resolveSiteBasicWithMemoryCache,
    resolveSiteWithMemoryCache,
    findSiteById,
    type InstanceCommercialMeta,
    type ResolvedSiteBrandInfo
} from './site-fast.dal';

export {
    INSTANCE_LICENSE_META_KEY,
    INSTANCE_WHITELABEL_META_KEY,
    INSTANCE_OEM_SEAL_KEY,
    getSystemMetaValue,
    loadInstanceCommercialMeta,
    resolveOemSealKey,
    peekLicenseOemFromKey,
    resolveEffectiveSiteLicenseKey,
    resolveSiteBrandInfo,
    resolveSitePublicName,
    resolveSiteThemeConfig,
    invalidateSiteMemoryCache,
    findSiteByPrimaryDomain,
    findWildcardOrDefaultSite,
    attachInstanceMetaToSites,
    resolveSiteBasicWithMemoryCache,
    resolveSiteWithMemoryCache,
    findSiteById,
    type InstanceCommercialMeta,
    type ResolvedSiteBrandInfo
};

export async function findActiveSites(db: D1Database): Promise<Site[]> {
    try {
        const { results } = await db.prepare(
            `SELECT * FROM sites WHERE status = 'active' ORDER BY created_at ASC`
        ).all<Site>();
        return await attachInstanceMetaToSites(db, results || []);
    } catch {
        return [];
    }
}

export async function findSiteDomainConflict(
    db: D1Database,
    excludeSiteId: string,
    domain: string
): Promise<{ id: string; primary_domain: string } | null> {
    const clean = normalizeHostKey(domain) || domain.trim().toLowerCase();
    if (!clean || clean === '*') return null;
    const bare = clean.includes(':') ? clean.split(':')[0] : clean;
    try {
        return await db.prepare(
            `SELECT id, primary_domain FROM sites WHERE id != ? AND LOWER(primary_domain) IN (?, ?) LIMIT 1`
        ).bind(excludeSiteId, clean, bare).first<{ id: string; primary_domain: string }>();
    } catch {
        return null;
    }
}

export async function resolveMasterSiteId(db: D1Database): Promise<string> {
    const cached = getMasterSiteIdCacheEntry(db);
    if (cached) {
        return cached;
    }
    try {
        const val = String((await getSystemMetaValue(db, 'master_site_id')) || '').trim();
        const resolved = val || 'site_default';
        setMasterSiteIdCacheEntry(db, resolved);
        return resolved;
    } catch {
        return 'site_default';
    }
}

export function buildSetMasterSiteIdStatement(db: D1Database, siteId: string): D1PreparedStatement {
    return db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES ('master_site_id', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(siteId);
}

export async function autoClaimSiteDomainIfEligible(db: D1Database, site: Site, host: string): Promise<boolean> {
    try {
        const rawHost = sanitizeHostHeader(host).toLowerCase();
        const cleanHost = rawHost.split(':')[0];
        if (!cleanHost || isLocalHost(cleanHost)) return false;
        if (cleanHost.endsWith('.workers.dev') || cleanHost.endsWith('.pages.dev')) return false;

        const currentDomain = (site.primary_domain || '').trim().toLowerCase().split(':')[0];
        const isEligiblePlaceholder = currentDomain === '*' || currentDomain === 'localhost' || isLocalHost(currentDomain);
        if (!isEligiblePlaceholder) return false;

        // Guard against stealing a domain already owned by another site in multi-site deployments.
        const existingOwner = await db.prepare(
            `SELECT id FROM sites WHERE (LOWER(primary_domain) = ? OR LOWER(primary_domain) = ?) AND id != ? LIMIT 1`
        ).bind(cleanHost, rawHost, site.id).first<{ id: string }>();
        if (existingOwner) return false;

        await db.prepare(
            `UPDATE sites SET primary_domain = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        ).bind(cleanHost, site.id).run();

        site.primary_domain = cleanHost;
        invalidateSiteMemoryCache();
        return true;
    } catch {
        return false;
    }
}

export async function findFirstActiveSite(db: D1Database): Promise<Site | null> {
    try {
        return await db.prepare(
            `SELECT * FROM sites WHERE status = 'active' LIMIT 1`
        ).first<Site>();
    } catch {
        return null;
    }
}

export async function getSiteSettingsString(db: D1Database, siteId: string): Promise<string | null> {
    try {
        const res = await db.prepare(
            `SELECT settings FROM sites WHERE id = ?`
        ).bind(siteId).first<{ settings?: string }>();
        return res?.settings || null;
    } catch {
        return null;
    }
}

export async function findSiteSettings(db: D1Database, siteId: string): Promise<Record<string, any>> {
    const raw = await getSiteSettingsString(db, siteId);
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

export function buildCreateSiteStatement(
    db: D1Database,
    site: {
        id: string;
        name: string;
        primaryDomain: string;
        defaultLocale: string;
        themeId?: string;
        themeConfigJson?: string;
        settingsJson: string;
        createdAt?: string;
    }
): D1PreparedStatement {
    const nowIso = site.createdAt || new Date().toISOString();
    return db.prepare(`
        INSERT INTO sites (id, name, primary_domain, default_locale, theme_id, theme_config, settings, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).bind(
        site.id,
        site.name,
        site.primaryDomain,
        site.defaultLocale,
        site.themeId || 'theme_univers',
        site.themeConfigJson || '{}',
        site.settingsJson,
        nowIso,
        nowIso
    );
}

export function buildUpsertSystemMetaStatement(db: D1Database, key: string, value: string): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).bind(key, value);
}

export function buildUpdateSiteSettingsStatement(
    db: D1Database,
    params: {
        siteId: string;
        name: string;
        primaryDomain: string;
        defaultLocale: string;
        themeConfigJson?: string;
        settingsJson: string;
        robotsTxt?: string | null;
    }
): D1PreparedStatement {
    return db.prepare(`
        UPDATE sites 
        SET name = ?, primary_domain = ?, default_locale = ?,
            theme_config = COALESCE(?, theme_config),
            settings = ?, robots_txt = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(
        params.name,
        params.primaryDomain,
        params.defaultLocale,
        params.themeConfigJson !== undefined ? params.themeConfigJson : null,
        params.settingsJson,
        params.robotsTxt ?? null,
        params.siteId
    );
}

export function buildSwitchSiteThemeStatement(
    db: D1Database,
    siteId: string,
    themeId: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE sites 
        SET theme_id = ?, updated_at = CURRENT_TIMESTAMP 
        WHERE id = ?
    `).bind(themeId, siteId);
}

export function buildDeleteSiteStatement(
    db: D1Database,
    siteId: string
): D1PreparedStatement {
    return db.prepare(`DELETE FROM sites WHERE id = ?`).bind(siteId);
}

export async function countAllSites(db: D1Database): Promise<number> {
    const row = await db.prepare(`SELECT COUNT(*) as total FROM sites`).first<{ total: number }>();
    return Number(row?.total || 0);
}

export function buildCascadeDeleteSiteStatements(
    db: D1Database,
    siteId: string
): D1PreparedStatement[] {
    // Delete child version rows before parent tables and the root site row.
    return [
        db.prepare(`DELETE FROM entity_versions WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM site_routes WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM content_relations WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM site_members WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM media_assets WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM scheduled_tasks WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM webhooks WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM api_tokens WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM dataset_collections WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM datasets WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM themes WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM pages WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM micros WHERE site_id = ?`).bind(siteId),
        db.prepare(`DELETE FROM articles WHERE site_id = ?`).bind(siteId),
        buildDeleteSiteStatement(db, siteId)
    ];
}

export async function deleteOptionalSiteScopedRows(
    db: D1Database,
    siteId: string
): Promise<void> {
    // Commercial tables may not be provisioned in community databases.
    const optionalTables = ['audit_logs', 'traffic_metrics', 'webhook_logs', 'ip_blocklist', 'form_submissions'] as const;
    for (const table of optionalTables) {
        try {
            await db.prepare(`DELETE FROM ${table} WHERE site_id = ?`).bind(siteId).run();
        } catch {}
    }
}

export function buildUpdateSiteSettingsOnlyStatement(
    db: D1Database,
    siteId: string,
    settingsJson: string
): D1PreparedStatement {
    return db.prepare(`UPDATE sites SET settings = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(settingsJson, siteId);
}

export async function setSystemMetaValue(db: D1Database, key: string, value: string): Promise<void> {
    await db.prepare('INSERT OR REPLACE INTO system_meta (key, value) VALUES (?, ?)').bind(key, value).run();
}

export async function ensureSystemMetaValue(db: D1Database, key: string, fallbackValue: string): Promise<string> {
    await db.prepare('INSERT OR IGNORE INTO system_meta (key, value) VALUES (?, ?)').bind(key, fallbackValue).run();
    return (await getSystemMetaValue(db, key)) || fallbackValue;
}

export interface CoreWebhookRow {
    id: string;
    site_id: string;
    form_id?: string;
    name: string;
    url: string;
    events: string;
    secret?: string | null;
    is_active: number;
    created_at?: string;
    transform_template?: string | null;
    custom_headers?: string | null;
    max_retries?: number | null;
}

export async function findWebhooksBySite(db: D1Database, siteId: string): Promise<CoreWebhookRow[]> {
    try {
        const { results } = await db.prepare(
            `SELECT * FROM webhooks WHERE site_id = ? ORDER BY created_at DESC`
        ).bind(siteId).all<CoreWebhookRow>();
        return (results || []).map((row) => {
            if (!row.form_id && row.events) {
                try {
                    const ev = JSON.parse(row.events);
                    if (Array.isArray(ev) && ev[0]) row.form_id = String(ev[0]);
                } catch {}
            }
            if (!row.form_id) row.form_id = 'default';
            return row;
        });
    } catch {
        return [];
    }
}

export async function findWebhookSiteId(db: D1Database, id: string): Promise<string | null> {
    const row = await db.prepare(`SELECT site_id FROM webhooks WHERE id = ? LIMIT 1`).bind(id).first<{ site_id: string }>();
    return row?.site_id || null;
}

export function buildUpsertWebhookStatement(
    db: D1Database,
    row: { id: string; siteId: string; formId?: string; name: string; url: string; eventsJson: string; secret?: string | null; isActive: number }
): D1PreparedStatement {
    const formId = (row.formId || 'default').trim() || 'default';
    return db.prepare(`
        INSERT INTO webhooks (id, site_id, form_id, name, url, events, secret, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            form_id = excluded.form_id,
            name = excluded.name,
            url = excluded.url,
            events = excluded.events,
            secret = excluded.secret,
            is_active = excluded.is_active
        WHERE webhooks.site_id = excluded.site_id
    `).bind(row.id, row.siteId, formId, row.name, row.url, row.eventsJson, row.secret || null, row.isActive);
}

export function buildDeleteWebhookStatement(db: D1Database, siteId: string, id: string): D1PreparedStatement {
    return db.prepare(`DELETE FROM webhooks WHERE id = ? AND site_id = ?`).bind(id, siteId);
}

export interface SiteVaultSecuritySummary {
    mode: 'env_session_secret' | 'db_system_salt' | 'dev_fallback' | 'unavailable';
    hasEnvSessionSecret: boolean;
    hasDbSystemSalt: boolean;
    totalEncrypted: number;
    legacySaltCount: number;
    failedCount: number;
}

export interface VaultReencryptSummary {
    migratedCount: number;
    skippedAlreadyCurrent: number;
    failedCount: number;
    touchedSites: string[];
}

async function processVaultSecretsPass(
    db: D1Database,
    env: Record<string, any> | undefined,
    opts: { siteId?: string; reencrypt?: boolean; oldSessionSecret?: string }
): Promise<{
    totalEncrypted: number;
    legacySaltCount: number;
    skippedAlreadyCurrent: number;
    migratedCount: number;
    failedCount: number;
    touchedSites: string[];
}> {
    const { vaultDecryptDetailed, vaultEncrypt } = await import('../crypto/vault');
    const cleanSiteId = opts.siteId && opts.siteId !== 'all' ? opts.siteId.trim() : '';

    const siteQuery = cleanSiteId
        ? db.prepare(`SELECT id, settings FROM sites WHERE id = ?`).bind(cleanSiteId)
        : db.prepare(`SELECT id, settings FROM sites WHERE status != 'deleted'`);
    const webhookQuery = cleanSiteId
        ? db.prepare(`SELECT id, site_id, form_id, url, secret FROM webhooks WHERE site_id = ?`).bind(cleanSiteId)
        : db.prepare(`SELECT id, site_id, form_id, url, secret FROM webhooks`);

    const [siteRes, webhookRes] = await db.batch([siteQuery, webhookQuery]);
    const siteRows = (siteRes?.results || []) as Array<{ id: string; settings?: string | null }>;
    const webhookRows = (webhookRes?.results || []) as Array<{ id: string; site_id: string; form_id?: string | null; url: string; secret?: string | null }>;

    let totalEncrypted = 0;
    let legacySaltCount = 0;
    let skippedAlreadyCurrent = 0;
    let migratedCount = 0;
    let failedCount = 0;
    const touchedSet = new Set<string>();
    const updateStmts: D1PreparedStatement[] = [];

    const handleField = async (
        cipher: string,
        siteId: string,
        fieldName: string,
        fallbackFieldName?: string
    ): Promise<{ nextVal: string; changed: boolean }> => {
        if (!cipher || !cipher.startsWith('enc:v1:')) {
            return { nextVal: cipher, changed: false };
        }
        totalEncrypted++;
        let res = await vaultDecryptDetailed(cipher, siteId, fieldName, env, db, opts.oldSessionSecret);
        if (!res.ok && fallbackFieldName) {
            res = await vaultDecryptDetailed(cipher, siteId, fallbackFieldName, env, db, opts.oldSessionSecret);
        }
        if (!res.ok) {
            failedCount++;
            return { nextVal: cipher, changed: false };
        }
        if (res.source === 'primary') {
            skippedAlreadyCurrent++;
            return { nextVal: cipher, changed: false };
        }
        if (res.source === 'legacy_system_salt') {
            legacySaltCount++;
        }
        if (opts.reencrypt && (res.source === 'legacy_system_salt' || res.source === 'legacy_extra_secret')) {
            const sealed = await vaultEncrypt(res.plaintext, siteId, fieldName, env, db);
            migratedCount++;
            return { nextVal: sealed, changed: sealed !== cipher };
        }
        return { nextVal: cipher, changed: false };
    };

    for (const sRow of siteRows) {
        if (!sRow.settings || !sRow.settings.includes('enc:v1:')) continue;
        const parsed = parseJson<Record<string, any>>(sRow.settings, {});
        let siteModified = false;

        for (const [jsonKey, aadField] of [
            ['cf_api_token', 'cf_api_token'],
            ['form_webhook_url', 'form_webhook_url']
        ] as const) {
            if (typeof parsed[jsonKey] === 'string' && parsed[jsonKey].startsWith('enc:v1:')) {
                const res = await handleField(parsed[jsonKey], sRow.id, aadField);
                if (res.changed) {
                    parsed[jsonKey] = res.nextVal;
                    siteModified = true;
                }
            }
        }

        if (Array.isArray(parsed.external_workers)) {
            for (const worker of parsed.external_workers) {
                if (!worker || typeof worker !== 'object') continue;
                if (worker.transport === 'http' && typeof worker.endpoint === 'string' && worker.endpoint.startsWith('enc:v1:')) {
                    const epRes = await handleField(worker.endpoint, sRow.id, 'worker_bridge_endpoint');
                    if (epRes.changed) {
                        worker.endpoint = epRes.nextVal;
                        siteModified = true;
                    }
                }
                if (typeof worker.secret === 'string' && worker.secret.startsWith('enc:v1:')) {
                    const secRes = await handleField(worker.secret, sRow.id, 'worker_bridge_secret');
                    if (secRes.changed) {
                        worker.secret = secRes.nextVal;
                        siteModified = true;
                    }
                }
            }
        }

        if (siteModified) {
            touchedSet.add(sRow.id);
            updateStmts.push(buildUpdateSiteSettingsOnlyStatement(db, sRow.id, JSON.stringify(parsed)));
        }
    }

    for (const wh of webhookRows) {
        const hasEncUrl = typeof wh.url === 'string' && wh.url.startsWith('enc:v1:');
        const hasEncSecret = typeof wh.secret === 'string' && wh.secret.startsWith('enc:v1:');
        if (!hasEncUrl && !hasEncSecret) continue;

        const formId = (wh.form_id || 'default').trim() || 'default';
        let nextUrl = wh.url;
        let nextSecret = wh.secret || null;
        let whChanged = false;

        if (hasEncUrl) {
            const urlRes = await handleField(wh.url, wh.site_id, `webhook_url_${formId}`, 'form_webhook_url');
            if (urlRes.changed) {
                nextUrl = urlRes.nextVal;
                whChanged = true;
            }
        }
        if (hasEncSecret && wh.secret) {
            const secRes = await handleField(wh.secret, wh.site_id, `webhook_secret_${formId}`);
            if (secRes.changed) {
                nextSecret = secRes.nextVal;
                whChanged = true;
            }
        }

        if (whChanged) {
            touchedSet.add(wh.site_id);
            updateStmts.push(
                db.prepare(`UPDATE webhooks SET url = ?, secret = ? WHERE id = ? AND site_id = ?`)
                    .bind(nextUrl, nextSecret, wh.id, wh.site_id)
            );
        }
    }

    if (opts.reencrypt && updateStmts.length > 0) {
        const BATCH_SIZE = 45;
        for (let i = 0; i < updateStmts.length; i += BATCH_SIZE) {
            await db.batch(updateStmts.slice(i, i + BATCH_SIZE));
        }
        for (const sid of touchedSet) {
            invalidateSiteMemoryCache(sid);
        }
    }

    return {
        totalEncrypted,
        legacySaltCount,
        skippedAlreadyCurrent,
        migratedCount,
        failedCount,
        touchedSites: Array.from(touchedSet)
    };
}

export async function inspectSiteVaultSecurity(
    db: D1Database,
    env: Record<string, any> | undefined,
    siteId?: string
): Promise<SiteVaultSecuritySummary> {
    const { resolveVaultKeyStatus } = await import('../crypto/vault');
    const status = await resolveVaultKeyStatus(env, db);
    const stats = await processVaultSecretsPass(db, env, { siteId, reencrypt: false });
    return {
        ...status,
        totalEncrypted: stats.totalEncrypted,
        legacySaltCount: stats.legacySaltCount,
        failedCount: stats.failedCount
    };
}

export async function reencryptSiteVaultSecrets(
    db: D1Database,
    env: Record<string, any> | undefined,
    opts: { siteId?: string; oldSessionSecret?: string } = {}
): Promise<VaultReencryptSummary> {
    const rawEnvSecret = env?.SESSION_SECRET;
    if (typeof rawEnvSecret !== 'string' || !rawEnvSecret.trim()) {
        throw new Error('SESSION_SECRET_REQUIRED_FOR_REENCRYPT');
    }
    const res = await processVaultSecretsPass(db, env, {
        siteId: opts.siteId,
        reencrypt: true,
        oldSessionSecret: opts.oldSessionSecret
    });
    return {
        migratedCount: res.migratedCount,
        skippedAlreadyCurrent: res.skippedAlreadyCurrent,
        failedCount: res.failedCount,
        touchedSites: res.touchedSites
    };
}
