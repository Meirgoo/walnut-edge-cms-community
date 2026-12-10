import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Site, SiteThemeConfigEntry } from '../../types';
import { invalidateQueryCache } from './index';
import { getRawD1Database } from './d1-session';
import { isLocalHost, sanitizeHostHeader, normalizeHostKey } from '../url';
import { parseJson } from '../utils';
import { decodeBase64UrlText } from '../crypto/vault';

const MAX_SITE_MEMORY_CACHE = 200;
let dbCacheSeq = 0;
const dbCacheIdMap = new WeakMap<object, number>();
function getDbCachePrefix(db: D1Database): string {
    const raw = (getRawD1Database(db) || db) as object;
    let id = dbCacheIdMap.get(raw);
    if (!id) {
        id = ++dbCacheSeq;
        dbCacheIdMap.set(raw, id);
    }
    return String(id);
}

export const INSTANCE_LICENSE_META_KEY = 'instance_license_key';
export const INSTANCE_WHITELABEL_META_KEY = 'instance_whitelabel';
export const INSTANCE_OEM_SEAL_KEY = 'oem_seal';

export interface InstanceCommercialMeta {
    hasLicenseRow: boolean;
    licenseKey: string;
    whitelabel: Record<string, any> | null;
    oemSeal: Record<string, any> | null;
}

const siteMemoryCache = new Map<string, { site: Site; expiresAt: number }>();
let masterSiteIdCache = new WeakMap<object, { id: string; expiresAt: number }>();
let oemSealCacheByDb = new WeakMap<object, Map<string, { seal: Record<string, any> | null; expiresAt: number }>>();
let instanceCommercialMetaCacheByDb = new WeakMap<object, { data: InstanceCommercialMeta; expiresAt: number }>();

export async function loadInstanceCommercialMeta(db: D1Database): Promise<InstanceCommercialMeta> {
    const now = Date.now();
    const rawKey = (getRawD1Database(db) || db) as object;
    const cached = instanceCommercialMetaCacheByDb.get(rawKey);
    if (cached && cached.expiresAt > now) {
        return cached.data;
    }
    const empty: InstanceCommercialMeta = { hasLicenseRow: false, licenseKey: '', whitelabel: null, oemSeal: null };
    try {
        const { results } = await db.prepare(
            `SELECT key, value FROM system_meta WHERE key IN (?, ?, ?)`
        ).bind(INSTANCE_LICENSE_META_KEY, INSTANCE_WHITELABEL_META_KEY, INSTANCE_OEM_SEAL_KEY).all<{ key: string; value: string }>();

        const data: InstanceCommercialMeta = { ...empty };
        for (const row of results || []) {
            if (row.key === INSTANCE_LICENSE_META_KEY) {
                data.hasLicenseRow = true;
                data.licenseKey = String(row.value || '').trim();
            } else if (row.key === INSTANCE_WHITELABEL_META_KEY) {
                const parsed = parseJson<Record<string, any> | null>(row.value, null);
                if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
                    data.whitelabel = parsed;
                }
            } else if (row.key === INSTANCE_OEM_SEAL_KEY) {
                const parsed = parseJson<Record<string, any> | null>(row.value, null);
                if (parsed && typeof parsed === 'object' && parsed.isCommercial !== false && parsed.tier !== 'community') {
                    data.oemSeal = parsed;
                }
            }
        }
        instanceCommercialMetaCacheByDb.set(rawKey, { data, expiresAt: now + 60000 });
        return data;
    } catch {
        return empty;
    }
}

export async function resolveOemSealKey(db: D1Database, _siteId?: string | null): Promise<string> {
    return INSTANCE_OEM_SEAL_KEY;
}

function setBoundedSiteCacheEntry(key: string, value: { site: Site; expiresAt: number }): void {
    const now = Date.now();
    if (siteMemoryCache.size >= MAX_SITE_MEMORY_CACHE) {
        for (const [k, v] of siteMemoryCache.entries()) {
            if (v.expiresAt <= now) siteMemoryCache.delete(k);
        }
        while (siteMemoryCache.size >= MAX_SITE_MEMORY_CACHE) {
            const firstKey = siteMemoryCache.keys().next().value;
            if (!firstKey) break;
            siteMemoryCache.delete(firstKey);
        }
    }
    siteMemoryCache.set(key, value);
}

export function peekLicenseOemFromKey(licenseKey?: string | null): {
    mode?: 'customizable' | 'enforced';
    require_key_to_modify?: boolean;
    hide_license_detail?: boolean;
    whitelabel?: Record<string, any>;
} | null {
    if (!licenseKey || typeof licenseKey !== 'string') return null;
    const parts = licenseKey.trim().split('.');
    const rawB64 = (parts.length === 5 && parts[0] === 'lic')
        ? parts[3]
        : ((parts.length === 4 && parts[0] === 'WLT')
            ? parts[2]
            : (parts.length === 2 ? parts[0] : null));
    if (!rawB64) return null;
    try {
        const parsed = JSON.parse(decodeBase64UrlText(rawB64));
        if (parsed && parsed.oem && typeof parsed.oem === 'object') {
            return parsed.oem;
        }
    } catch {}
    return null;
}

export function resolveEffectiveSiteLicenseKey(
    site?: Partial<Site> | null,
    settingsInput?: Record<string, any> | null
): string {
    const instanceLicenseKey = String((site as any)?.__instance_license_key || '').trim();
    if ((site as any)?.__has_instance_license_row) {
        return instanceLicenseKey;
    }
    const settings = settingsInput !== undefined
        ? (settingsInput || {})
        : (site?.settings ? (typeof site.settings === 'string' ? parseJson(site.settings, {}) : site.settings) : {});
    return String(instanceLicenseKey || (site as any)?.license_key || (settings as any)?.license_key || '').trim();
}

export interface ResolvedSiteBrandInfo {
    brandName: string;
    systemTitle: string;
    providerName: string;
    copyrightText: string;
    logoUrl: string;
    faviconUrl: string;
    supportUrl: string;
    hidePoweredBy: boolean;
    customPoweredBy: string;
    poweredByBrand: string;
    oemMode?: 'customizable' | 'enforced';
    hideLicenseDetail: boolean;
    requireKeyToModify: boolean;
    hasStickyWhitelabel: boolean;
    isCustomWhitelabel: boolean;
    effectiveWhitelabel: Record<string, any>;
}

export function resolveSiteBrandInfo(
    site?: Partial<Site> | null,
    oemSealInput?: string | Record<string, any> | null,
    instanceWhitelabelInput?: Record<string, any> | null,
    verifiedLicense?: { valid?: boolean; whiteLabelAllowed?: boolean; oem?: any } | null
): ResolvedSiteBrandInfo {
    const settings: Record<string, any> = site?.settings
        ? (typeof site.settings === 'string' ? parseJson(site.settings, {}) : site.settings)
        : {};
    const licenseKey = resolveEffectiveSiteLicenseKey(site, settings);

    let sealWl: Record<string, any> | null = null;
    const rawSeal = oemSealInput ?? (site as any)?.__oem_seal ?? null;
    if (rawSeal) {
        sealWl = typeof rawSeal === 'string' ? parseJson(rawSeal, null) : rawSeal;
    }

    const rawPeekOem = peekLicenseOemFromKey(licenseKey);
    const hasVerifiedOem = Boolean(verifiedLicense?.valid && verifiedLicense?.oem);
    const canTrustPeekOem = Boolean(hasVerifiedOem || (sealWl && verifiedLicense?.valid !== false));
    const peekOem = hasVerifiedOem ? verifiedLicense!.oem : (canTrustPeekOem ? rawPeekOem : null);
    const peekWl = (peekOem?.whitelabel && typeof peekOem.whitelabel === 'object') ? peekOem.whitelabel : null;

    const isCommunityBuild = typeof (globalThis as any).__BUILD_EDITION__ === 'string' && (globalThis as any).__BUILD_EDITION__ === 'community';
    const allowCustomInstanceWl = !isCommunityBuild && (
        verifiedLicense
            ? Boolean(verifiedLicense.valid && verifiedLicense.whiteLabelAllowed)
            : Boolean(licenseKey)
    );
    const globalWl = allowCustomInstanceWl
        ? (instanceWhitelabelInput !== undefined ? instanceWhitelabelInput : ((site as any)?.__instance_whitelabel || null))
        : null;
    const dbWl = (globalWl && typeof globalWl === 'object')
        ? globalWl
        : (allowCustomInstanceWl && settings.whitelabel && typeof settings.whitelabel === 'object' ? settings.whitelabel : null);

    const effectiveWhitelabel: Record<string, any> = {};
    const layers = peekOem?.mode === 'enforced'
        ? [dbWl, sealWl, peekWl]
        : [sealWl, peekWl, dbWl];

    for (const layer of layers) {
        if (!layer || typeof layer !== 'object') continue;
        for (const [k, v] of Object.entries(layer)) {
            if (v !== undefined && v !== null && v !== '') {
                effectiveWhitelabel[k] = v;
            }
        }
    }

    const internalSiteName = String(site?.name || settings.site_name || '').trim();
    const explicitPublicBrand = String(settings.brand_name || '').trim();
    const publicBaseName = explicitPublicBrand || internalSiteName;
    const wlBrand = effectiveWhitelabel.brand_name || effectiveWhitelabel.system_title || effectiveWhitelabel.provider_name || '';
    const hasStickyWhitelabel = Boolean(wlBrand || effectiveWhitelabel.logo_url || effectiveWhitelabel.copyright_text || effectiveWhitelabel.copyright);

    const brandName = wlBrand || publicBaseName || 'Content Management System';
    const systemTitle = effectiveWhitelabel.system_title || effectiveWhitelabel.brand_name || (internalSiteName ? `${internalSiteName} Admin` : 'Content Management System');
    const providerName = effectiveWhitelabel.provider_name || effectiveWhitelabel.brand_name || effectiveWhitelabel.system_title || publicBaseName || 'Content Management System';
    const copyrightText = effectiveWhitelabel.copyright_text || effectiveWhitelabel.copyright || settings.copyright || `Copyright ${new Date().getFullYear()} ${brandName}`;
    const logoUrl = effectiveWhitelabel.logo_url || settings.logo_url || '';
    const faviconUrl = effectiveWhitelabel.favicon_url || settings.favicon_url || '/favicon.ico';
    const supportUrl = effectiveWhitelabel.support_url || '';
    const hidePoweredBy = Boolean(effectiveWhitelabel.hide_powered_by || effectiveWhitelabel.remove_powered_by);
    const customPoweredBy = effectiveWhitelabel.custom_powered_by || '';
    const poweredByBrand = wlBrand;
    const isStockBrand = (!wlBrand || /^walnut(?:\s+edge)?(?:\s+cms)?$/i.test(String(wlBrand).trim()))
        && !effectiveWhitelabel.logo_url
        && !effectiveWhitelabel.copyright_text
        && !effectiveWhitelabel.copyright
        && !hidePoweredBy;
    const isCustomWhitelabel = Boolean(!isStockBrand && hasStickyWhitelabel);

    return {
        brandName,
        systemTitle,
        providerName,
        copyrightText,
        logoUrl,
        faviconUrl,
        supportUrl,
        hidePoweredBy,
        customPoweredBy,
        poweredByBrand,
        oemMode: peekOem?.mode,
        hideLicenseDetail: Boolean(peekOem?.hide_license_detail),
        requireKeyToModify: Boolean(peekOem?.require_key_to_modify),
        hasStickyWhitelabel,
        isCustomWhitelabel,
        effectiveWhitelabel
    };
}

/** Resolve public-facing site brand name for SSR/feeds/SEO while keeping sites.name as admin-internal label when brand_name is set. */
export function resolveSitePublicName(site?: Partial<Site> | null): string {
    const settings = typeof site?.settings === 'string'
        ? parseJson<Record<string, any>>(site.settings, {})
        : ((site?.settings && typeof site.settings === 'object') ? site.settings : {});
    const brandInfo = resolveSiteBrandInfo(site);
    if (brandInfo.isCustomWhitelabel) {
        const wlPublic = String(
            brandInfo.effectiveWhitelabel?.brand_name
            || brandInfo.effectiveWhitelabel?.system_title
            || brandInfo.brandName
            || ''
        ).trim();
        if (wlPublic) return wlPublic;
    }
    const explicitBrand = String(settings.brand_name || '').trim();
    if (explicitBrand) return explicitBrand;
    const internalName = String(site?.name || '').trim();
    if (internalName) return internalName;
    return brandInfo.brandName || 'Content Management System';
}

async function loadOemSeal(db: D1Database, siteId?: string | null): Promise<Record<string, any> | null> {
    const now = Date.now();
    const rawKey = (getRawD1Database(db) || db) as object;
    const sealKey = await resolveOemSealKey(db, siteId);
    let siteMap = oemSealCacheByDb.get(rawKey);
    const cached = siteMap?.get(sealKey);
    if (cached && cached.expiresAt > now) return cached.seal;
    try {
        const raw = await getSystemMetaValue(db, sealKey);
        const parsed = raw ? parseJson(raw, null) : null;
        if (!siteMap) {
            siteMap = new Map();
            oemSealCacheByDb.set(rawKey, siteMap);
        }
        siteMap.set(sealKey, { seal: parsed, expiresAt: now + 60000 });
        return parsed;
    } catch {
        return null;
    }
}

export function invalidateSiteMemoryCache(siteIdOrDomain?: string): void {
    invalidateQueryCache(siteIdOrDomain);
    masterSiteIdCache = new WeakMap<object, { id: string; expiresAt: number }>();
    oemSealCacheByDb = new WeakMap<object, Map<string, { seal: Record<string, any> | null; expiresAt: number }>>();
    instanceCommercialMetaCacheByDb = new WeakMap<object, { data: InstanceCommercialMeta; expiresAt: number }>();
    if (!siteIdOrDomain) {
        siteMemoryCache.clear();
        return;
    }
    const normTarget = normalizeHostKey(siteIdOrDomain);
    for (const [key, entry] of siteMemoryCache.entries()) {
        const keyHost = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
        const entryDomainNorm = normalizeHostKey(entry.site.primary_domain);
        if (
            key === siteIdOrDomain ||
            keyHost === siteIdOrDomain ||
            (normTarget && (keyHost === normTarget || entryDomainNorm === normTarget)) ||
            entry.site.id === siteIdOrDomain ||
            entry.site.primary_domain === siteIdOrDomain
        ) {
            siteMemoryCache.delete(key);
        }
    }
}

export async function resolveSiteWithMemoryCache(db: D1Database, host: string): Promise<Site | null> {
    try {
        const now = Date.now();
        const dbPrefix = getDbCachePrefix(db);
        const hostKey = normalizeHostKey(host) || host;
        const exactKey = `${dbPrefix}:${hostKey}`;
        const cachedExact = siteMemoryCache.get(exactKey);
        if (cachedExact && cachedExact.expiresAt > now) {
            return cachedExact.site;
        }

        let site = await findSiteByPrimaryDomain(db, hostKey);

        // Do not fall back to master/wildcard site if this host explicitly matches a suspended tenant.
        if (!site) {
            const norm = normalizeHostKey(hostKey) || hostKey.trim().toLowerCase();
            const bare = norm.includes(':') ? norm.split(':')[0] : norm;
            const suspendedMatch = await db.prepare(
                `SELECT status FROM sites WHERE LOWER(primary_domain) IN (?, ?) LIMIT 1`
            ).bind(norm, bare).first<{ status?: string }>().catch(() => null);
            if (suspendedMatch && suspendedMatch.status !== 'active') {
                return null;
            }
            site = await findWildcardOrDefaultSite(db);
        }

        if (site) {
            site.settings = parseJson(site.settings, {});
            const [instMeta, legacySeal] = await Promise.all([
                loadInstanceCommercialMeta(db),
                loadOemSeal(db, site.id)
            ]);
            const effectiveSeal = instMeta.oemSeal || legacySeal;
            if (effectiveSeal) (site as any).__oem_seal = effectiveSeal;
            if (instMeta.whitelabel) (site as any).__instance_whitelabel = instMeta.whitelabel;
            if (instMeta.hasLicenseRow) {
                (site as any).__has_instance_license_row = true;
                (site as any).__instance_license_key = instMeta.licenseKey;
            }
            const entry = { site, expiresAt: now + 5000 };
            // Short per-isolate TTL (5s) + bounded 200-entry cache balances zero repeat queries against Host floods.
            setBoundedSiteCacheEntry(exactKey, entry);
            if (site.primary_domain) {
                const normDomain = normalizeHostKey(site.primary_domain) || site.primary_domain;
                if (normDomain !== '*') {
                    setBoundedSiteCacheEntry(`${dbPrefix}:${normDomain}`, entry);
                }
            }
        }
        return site;
    } catch {
        return null;
    }
}

export async function attachInstanceMetaToSites<T extends Site>(db: D1Database, sites: T[]): Promise<T[]> {
    if (!sites || sites.length === 0) return sites;
    const instMeta = await loadInstanceCommercialMeta(db);
    await Promise.all(sites.map(async (s) => {
        const seal = instMeta.oemSeal || await loadOemSeal(db, s.id);
        if (seal) (s as any).__oem_seal = seal;
        if (instMeta.whitelabel) (s as any).__instance_whitelabel = instMeta.whitelabel;
        if (instMeta.hasLicenseRow) {
            (s as any).__has_instance_license_row = true;
            (s as any).__instance_license_key = instMeta.licenseKey;
        }
    }));
    return sites;
}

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

export async function findSiteById(db: D1Database, siteId: string): Promise<Site | null> {
    try {
        const site = await db.prepare(
            `SELECT * FROM sites WHERE id = ? LIMIT 1`
        ).bind(siteId).first<Site>();
        if (site) {
            await attachInstanceMetaToSites(db, [site]);
        }
        return site;
    } catch {
        return null;
    }
}

export async function findSiteByPrimaryDomain(db: D1Database, domain: string): Promise<Site | null> {
    try {
        const norm = normalizeHostKey(domain) || domain.trim().toLowerCase();
        const bareHost = norm.includes(':') ? norm.split(':')[0] : norm;
        if (bareHost !== norm) {
            return await db.prepare(
                `SELECT * FROM sites WHERE status = 'active' AND LOWER(primary_domain) IN (?, ?) ORDER BY CASE WHEN LOWER(primary_domain) = ? THEN 0 ELSE 1 END LIMIT 1`
            ).bind(norm, bareHost, norm).first<Site>();
        }
        return await db.prepare(
            `SELECT * FROM sites WHERE LOWER(primary_domain) = ? AND status = 'active' LIMIT 1`
        ).bind(norm).first<Site>();
    } catch {
        return null;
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
    const cacheKey = (getRawD1Database(db) || db) as object;
    const now = Date.now();
    const cached = masterSiteIdCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
        return cached.id;
    }
    try {
        const row = await db.prepare('SELECT value FROM system_meta WHERE key = ? LIMIT 1').bind('master_site_id').first<{ value?: string | null }>();
        const val = typeof row?.value === 'string' ? row.value.trim() : '';
        const resolved = val || 'site_default';
        masterSiteIdCache.set(cacheKey, { id: resolved, expiresAt: now + 60000 });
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

export async function findWildcardOrDefaultSite(db: D1Database): Promise<Site | null> {
    try {
        const wildcardSite = await db.prepare(
            `SELECT * FROM sites WHERE status = 'active' AND primary_domain IN ('*', 'localhost', 'localhost:8787') ORDER BY CASE WHEN primary_domain = '*' THEN 0 WHEN primary_domain = 'localhost' THEN 1 ELSE 2 END LIMIT 1`
        ).first<Site>();
        if (wildcardSite) return wildcardSite;

        const activeList = await findActiveSites(db);
        if (activeList.length === 1) {
            return activeList[0];
        }
        return null;
    } catch {
        return null;
    }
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

export function resolveSiteThemeConfig(site?: Site | null): SiteThemeConfigEntry {
    if (!site) return {};
    const themeConfigMap = parseJson<Record<string, SiteThemeConfigEntry>>((site as any).theme_config, {});
    const settings = parseJson<Record<string, any>>(site.settings, {});
    const appearance = (settings.appearance && typeof settings.appearance === 'object') ? settings.appearance : {};
    const rawThemeId = String(site.theme_id || 'theme_univers').trim();
    const shortSlug = rawThemeId.replace(/^theme_/, '');
    const entry = themeConfigMap[rawThemeId]
        || (shortSlug ? themeConfigMap[shortSlug] : undefined)
        || (shortSlug ? themeConfigMap[`theme_${shortSlug}`] : undefined)
        || {};
    return {
        theme_mode: entry.theme_mode ?? appearance.theme_mode,
        brand_color: entry.brand_color ?? appearance.brand_color,
        primary_color: entry.primary_color ?? settings.primary_color ?? appearance.primary_color,
        primary_color_dark: entry.primary_color_dark ?? settings.primary_color_dark ?? appearance.primary_color_dark,
        ...(entry.variants ? { variants: entry.variants } : {})
    };
}

export function buildCreateSiteStatement(
    db: D1Database,
    site: {
        id: string;
        name: string;
        primaryDomain: string;
        defaultLocale: string;
        settingsJson: string;
        createdAt?: string;
    }
): D1PreparedStatement {
    const nowIso = site.createdAt || new Date().toISOString();
    return db.prepare(`
        INSERT INTO sites (id, name, primary_domain, default_locale, settings, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
    `).bind(
        site.id,
        site.name,
        site.primaryDomain,
        site.defaultLocale,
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
        licenseKey?: string;
        themeConfigJson?: string;
        settingsJson: string;
        robotsTxt?: string | null;
    }
): D1PreparedStatement {
    return db.prepare(`
        UPDATE sites 
        SET name = ?, primary_domain = ?, default_locale = ?,
            license_key = COALESCE(?, license_key),
            theme_config = COALESCE(?, theme_config),
            settings = ?, robots_txt = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(
        params.name,
        params.primaryDomain,
        params.defaultLocale,
        params.licenseKey !== undefined ? params.licenseKey : null,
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

export async function getSystemMetaValue(db: D1Database, key: string): Promise<string | null> {
    const row = await db.prepare('SELECT value FROM system_meta WHERE key = ? LIMIT 1').bind(key).first<{ value: string }>();
    return row?.value ?? null;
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
    if (typeof env?.SESSION_SECRET !== 'string' || !env.SESSION_SECRET.trim()) {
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
