import type { D1Database } from '@cloudflare/workers-types';
import type { Site, SiteThemeConfigEntry } from '../../types';
import { invalidateQueryCache } from './runtime-cache.dal';
import { getRawD1Database, runRequestScopedRead } from './d1-session';
import { normalizeHostKey } from '../url';
import { parseJson, createSingleFlightState, runSingleFlightValue, type SingleFlightState } from '../utils-core';
import { decodeBase64UrlText } from '../crypto/base64';

const MAX_SITE_MEMORY_CACHE = 200;
const SITE_MEMORY_CACHE_TTL_MS = 300_000;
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
    rawOemSeal: Record<string, any> | null;
}

const siteMemoryCache = new Map<string, { site: Site; expiresAt: number }>();
let masterSiteIdCache = new WeakMap<object, { id: string; expiresAt: number }>();
let instanceCommercialMetaCacheByDb = new WeakMap<object, SingleFlightState<InstanceCommercialMeta>>();

export function getMasterSiteIdCacheEntry(db: D1Database): string | null {
    const cacheKey = (getRawD1Database(db) || db) as object;
    const cached = masterSiteIdCache.get(cacheKey);
    return (cached && cached.expiresAt > Date.now()) ? cached.id : null;
}

export function setMasterSiteIdCacheEntry(db: D1Database, id: string): void {
    const cacheKey = (getRawD1Database(db) || db) as object;
    masterSiteIdCache.set(cacheKey, { id, expiresAt: Date.now() + 60_000 });
}

export async function getSystemMetaValue(db: D1Database, key: string): Promise<string | null> {
    const row = await db.prepare('SELECT value FROM system_meta WHERE key = ? LIMIT 1').bind(key).first<{ value: string }>();
    return row?.value ?? null;
}

export async function loadInstanceCommercialMeta(db: D1Database, bypassCache = false): Promise<InstanceCommercialMeta> {
    const empty: InstanceCommercialMeta = { hasLicenseRow: false, licenseKey: '', whitelabel: null, oemSeal: null, rawOemSeal: null };
    if (typeof (globalThis as any).__BUILD_EDITION__ === 'string' && (globalThis as any).__BUILD_EDITION__ === 'community') {
        return empty;
    }
    const rawKey = (getRawD1Database(db) || db) as object;
    let state = instanceCommercialMetaCacheByDb.get(rawKey);
    if (!state) {
        state = createSingleFlightState<InstanceCommercialMeta>();
        instanceCommercialMetaCacheByDb.set(rawKey, state);
    }
    try {
        return await runSingleFlightValue(
            state,
            async () => {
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
                        if (parsed && typeof parsed === 'object') {
                            data.rawOemSeal = parsed;
                            if (parsed.isCommercial !== false && parsed.tier !== 'community') {
                                data.oemSeal = parsed;
                            }
                        }
                    }
                }
                return data;
            },
            { ttlMs: 60_000, bypassCache }
        );
    } catch {
        return empty;
    }
}

export async function resolveOemSealKey(_db: D1Database, _siteId?: string | null): Promise<string> {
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
    const rawB64 = (parts.length === 5 && parts[0] === 'lic' && parts[1] === 'v1') ? parts[3] : null;
    if (!rawB64) return null;
    try {
        const parsed = JSON.parse(decodeBase64UrlText(rawB64));
        if (parsed && parsed.oem && typeof parsed.oem === 'object') {
            return parsed.oem;
        }
    } catch {}
    return null;
}

export function resolveEffectiveSiteLicenseKey(site?: Partial<Site> | null): string {
    return String((site as any)?.__instance_license_key || '').trim();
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
    const licenseKey = resolveEffectiveSiteLicenseKey(site);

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
    const dbWl = (globalWl && typeof globalWl === 'object') ? globalWl : null;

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

    const internalSiteName = String(site?.name || '').trim();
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
        primary_color: entry.primary_color ?? appearance.primary_color,
        primary_color_dark: entry.primary_color_dark ?? appearance.primary_color_dark,
        ...(entry.variants ? { variants: entry.variants } : {})
    };
}

export function invalidateSiteMemoryCache(siteIdOrDomain?: string): void {
    invalidateQueryCache(siteIdOrDomain);
    masterSiteIdCache = new WeakMap<object, { id: string; expiresAt: number }>();
    instanceCommercialMetaCacheByDb = new WeakMap<object, SingleFlightState<InstanceCommercialMeta>>();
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

export async function findWildcardOrDefaultSite(db: D1Database): Promise<Site | null> {
    try {
        const { results } = await db.prepare(
            `SELECT * FROM sites WHERE status = 'active'
             ORDER BY CASE
                 WHEN primary_domain = '*' THEN 0
                 WHEN primary_domain = 'localhost' THEN 1
                 WHEN primary_domain = 'localhost:8787' THEN 2
                 ELSE 3
             END, created_at ASC LIMIT 2`
        ).all<Site>();
        const list = results || [];
        if (list.length === 0) return null;
        const first = list[0];
        if (first.primary_domain === '*' || first.primary_domain === 'localhost' || first.primary_domain === 'localhost:8787') {
            return first;
        }
        return list.length === 1 ? first : null;
    } catch {
        return null;
    }
}

export async function attachInstanceMetaToSites<T extends Site>(db: D1Database, sites: T[]): Promise<T[]> {
    if (!sites || sites.length === 0) return sites;
    if (typeof (globalThis as any).__BUILD_EDITION__ === 'string' && (globalThis as any).__BUILD_EDITION__ === 'community') {
        for (const s of sites) (s as any).__instance_meta_attached = true;
        return sites;
    }
    const pending = sites.filter((s) => !(s as any).__instance_meta_attached);
    if (pending.length === 0) return sites;
    const instMeta = await loadInstanceCommercialMeta(db);
    const seal = instMeta.oemSeal || instMeta.rawOemSeal;
    for (const s of pending) {
        if (seal) (s as any).__oem_seal = seal;
        if (instMeta.whitelabel) (s as any).__instance_whitelabel = instMeta.whitelabel;
        if (instMeta.hasLicenseRow) {
            (s as any).__has_instance_license_row = true;
            (s as any).__instance_license_key = instMeta.licenseKey;
        }
        (s as any).__instance_meta_attached = true;
    }
    return sites;
}

/**
 * Lightweight site resolution for visitor POP edge fast-paths: skips system_meta/OEM queries on EDGE-HIT
 * while still validating active status, site_mode, default_locale, and force_https.
 */
export async function resolveSiteBasicWithMemoryCache(db: D1Database, host: string): Promise<Site | null> {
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
            const entry = { site, expiresAt: now + SITE_MEMORY_CACHE_TTL_MS };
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

export async function resolveSiteWithMemoryCache(db: D1Database, host: string): Promise<Site | null> {
    const site = await resolveSiteBasicWithMemoryCache(db, host);
    if (site) {
        await attachInstanceMetaToSites(db, [site]);
    }
    return site;
}

export async function findSiteById(db: D1Database, siteId: string): Promise<Site | null> {
    if (!siteId) return null;
    return runRequestScopedRead(db, `site:${siteId}`, async () => {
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
    });
}
