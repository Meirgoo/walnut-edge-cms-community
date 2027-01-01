import type { D1Database } from '@cloudflare/workers-types';
import type { Site, SiteThemeConfigEntry } from '../../types';
import { getCachedQueryResult, invalidateQueryCache, setCachedQueryResult } from './runtime-cache.dal';
import { getRawD1Database, runDirectUnconstrainedBatch, runRequestScopedRead, runReadOnlySessionBatch } from './d1-session';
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
export const INSTANCE_PRO_SCHEMA_VERSION_KEY = 'pro_schema_version';

export interface InstanceCommercialMeta {
    hasLicenseRow: boolean;
    licenseKey: string;
    whitelabel: Record<string, any> | null;
    oemSeal: Record<string, any> | null;
    rawOemSeal: Record<string, any> | null;
    rawOemSealStr?: string | null;
    proSchemaVersion?: string | null;
}

const siteMemoryCache = new Map<string, { site: Site; expiresAt: number }>();
// Strictly isolated from siteMemoryCache so narrow visitor rows (stripped of custom_schemas/theme_config/robots_txt)
// never leak into dynamic SSR, /robots.txt, or admin handlers.
const siteEdgeLiteCache = new Map<string, { site: Site; expiresAt: number }>();
// Ultra-thin scalar probe cache (Path B) — never shares entries with siteMemoryCache or siteEdgeLiteCache.
const siteEdgeProbeCache = new Map<string, { probe: SiteEdgeScalarProbe; expiresAt: number }>();
let masterSiteIdCache = new WeakMap<object, { id: string; expiresAt: number }>();

export interface SiteEdgeScalarProbe {
    id: string;
    primary_domain: string;
    default_locale: string;
    status: string;
    updated_at: string;
    site_mode: string | null;
    maintenance_mode: number | boolean | null;
    force_https: number | boolean | null;
    edge_swr_ttl_seconds: number | null;
    edge_zero_d1_ttl_seconds: number | null;
}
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

export async function ensureSystemMetaValue(db: D1Database, key: string, fallbackValue: string): Promise<string> {
    await db.prepare('INSERT OR IGNORE INTO system_meta (key, value) VALUES (?, ?)').bind(key, fallbackValue).run();
    return (await getSystemMetaValue(db, key)) || fallbackValue;
}

function parseInstanceCommercialMetaRows(
    rows: Array<{ key: string; value: string }> | undefined | null
): InstanceCommercialMeta {
    const data: InstanceCommercialMeta = { hasLicenseRow: false, licenseKey: '', whitelabel: null, oemSeal: null, rawOemSeal: null, rawOemSealStr: null, proSchemaVersion: null };
    for (const row of rows || []) {
        if (row.key === INSTANCE_LICENSE_META_KEY) {
            data.hasLicenseRow = true;
            data.licenseKey = String(row.value || '').trim();
        } else if (row.key === INSTANCE_WHITELABEL_META_KEY) {
            const parsed = parseJson<Record<string, any> | null>(row.value, null);
            if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
                data.whitelabel = parsed;
            }
        } else if (row.key === INSTANCE_OEM_SEAL_KEY) {
            data.rawOemSealStr = String(row.value || '');
            const parsed = parseJson<Record<string, any> | null>(row.value, null);
            if (parsed && typeof parsed === 'object') {
                data.rawOemSeal = parsed;
                if (parsed.isCommercial !== false && parsed.tier !== 'community') {
                    data.oemSeal = parsed;
                }
            }
        } else if (row.key === INSTANCE_PRO_SCHEMA_VERSION_KEY) {
            data.proSchemaVersion = String(row.value || '').trim() || null;
        }
    }
    return data;
}

function applyInstanceMetaToSite<T extends Site>(site: T, instMeta: InstanceCommercialMeta): void {
    const seal = instMeta.oemSeal || instMeta.rawOemSeal;
    if (seal) (site as any).__oem_seal = seal;
    if (instMeta.whitelabel) (site as any).__instance_whitelabel = instMeta.whitelabel;
    if (instMeta.hasLicenseRow) {
        (site as any).__has_instance_license_row = true;
        (site as any).__instance_license_key = instMeta.licenseKey;
    }
    (site as any).__instance_meta_attached = true;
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
                    `SELECT key, value FROM system_meta WHERE key IN (?, ?, ?, ?)`
                ).bind(
                    INSTANCE_LICENSE_META_KEY,
                    INSTANCE_WHITELABEL_META_KEY,
                    INSTANCE_OEM_SEAL_KEY,
                    INSTANCE_PRO_SCHEMA_VERSION_KEY
                ).all<{ key: string; value: string }>();
                return parseInstanceCommercialMetaRows(results);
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

function setBoundedSiteMapEntry(
    targetMap: Map<string, { site: Site; expiresAt: number }>,
    key: string,
    value: { site: Site; expiresAt: number }
): void {
    const now = Date.now();
    if (targetMap.size >= MAX_SITE_MEMORY_CACHE) {
        for (const [k, v] of targetMap.entries()) {
            if (v.expiresAt <= now) targetMap.delete(k);
        }
        while (targetMap.size >= MAX_SITE_MEMORY_CACHE) {
            const firstKey = targetMap.keys().next().value;
            if (!firstKey) break;
            targetMap.delete(firstKey);
        }
    }
    targetMap.set(key, value);
}

function setBoundedSiteCacheEntry(key: string, value: { site: Site; expiresAt: number }): void {
    setBoundedSiteMapEntry(siteMemoryCache, key, value);
}

function setBoundedSiteEdgeLiteEntry(key: string, value: { site: Site; expiresAt: number }): void {
    setBoundedSiteMapEntry(siteEdgeLiteCache, key, value);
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
        siteEdgeLiteCache.clear();
        siteEdgeProbeCache.clear();
        return;
    }
    const normTarget = normalizeHostKey(siteIdOrDomain);
    for (const cacheMap of [siteMemoryCache, siteEdgeLiteCache]) {
        for (const [key, entry] of cacheMap.entries()) {
            const keyHost = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
            const entryDomainNorm = normalizeHostKey(entry.site.primary_domain);
            if (
                key === siteIdOrDomain ||
                keyHost === siteIdOrDomain ||
                (normTarget && (keyHost === normTarget || entryDomainNorm === normTarget)) ||
                entry.site.id === siteIdOrDomain ||
                entry.site.primary_domain === siteIdOrDomain
            ) {
                cacheMap.delete(key);
            }
        }
    }
    for (const [key, entry] of siteEdgeProbeCache.entries()) {
        const keyHost = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
        const entryDomainNorm = normalizeHostKey(entry.probe.primary_domain);
        if (
            key === siteIdOrDomain ||
            keyHost === siteIdOrDomain ||
            (normTarget && (keyHost === normTarget || entryDomainNorm === normTarget)) ||
            entry.probe.id === siteIdOrDomain ||
            entry.probe.primary_domain === siteIdOrDomain
        ) {
            siteEdgeProbeCache.delete(key);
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
    for (const s of pending) {
        applyInstanceMetaToSite(s, instMeta);
    }
    return sites;
}

const COLD_EDGE_ROUTE_COLS =
    'r.id, r.site_id, r.path, r.entity_type, r.entity_id, r.locale, r.translation_group_id, r.title, r.version, r.rendered_html, r.status_code, r.visibility, r.redirect_target, r.is_dirty, r.changefreq, r.priority, r.updated_at';

const COLD_EDGE_SITE_COLS =
    `id, name, primary_domain, default_locale, theme_id, status, updated_at, CASE WHEN json_valid(settings) THEN json_remove(settings, '$.custom_schemas') ELSE settings END AS settings`;

const COLD_EDGE_SITE_WITH_ROBOTS_COLS = `${COLD_EDGE_SITE_COLS}, robots_txt`;

const COLD_EDGE_PROBE_SCALAR_COLS =
    `id, primary_domain, default_locale, status, updated_at, `
    + `CASE WHEN json_valid(settings) THEN json_extract(settings, '$.site_mode') ELSE NULL END AS site_mode, `
    + `CASE WHEN json_valid(settings) THEN json_extract(settings, '$.routing.maintenance_mode') ELSE NULL END AS maintenance_mode, `
    + `CASE WHEN json_valid(settings) THEN json_extract(settings, '$.routing.force_https') ELSE NULL END AS force_https, `
    + `CASE WHEN json_valid(settings) THEN json_extract(settings, '$.routing.edge_swr_ttl_seconds') ELSE NULL END AS edge_swr_ttl_seconds, `
    + `CASE WHEN json_valid(settings) THEN json_extract(settings, '$.routing.edge_zero_d1_ttl_seconds') ELSE NULL END AS edge_zero_d1_ttl_seconds`;

function extractProbeFromCachedSite(site: Site): SiteEdgeScalarProbe {
    const s = (site.settings && typeof site.settings === 'object') ? site.settings : {};
    return {
        id: site.id,
        primary_domain: site.primary_domain || '*',
        default_locale: site.default_locale || 'zh-CN',
        status: site.status || 'active',
        updated_at: String(site.updated_at || ''),
        site_mode: typeof s.site_mode === 'string' ? s.site_mode : null,
        maintenance_mode: s.routing?.maintenance_mode ?? null,
        force_https: s.routing?.force_https ?? null,
        edge_swr_ttl_seconds: s.routing?.edge_swr_ttl_seconds ?? null,
        edge_zero_d1_ttl_seconds: s.routing?.edge_zero_d1_ttl_seconds ?? null
    };
}

function setBoundedSiteProbeEntry(key: string, value: { probe: SiteEdgeScalarProbe; expiresAt: number }): void {
    const now = Date.now();
    if (siteEdgeProbeCache.size >= MAX_SITE_MEMORY_CACHE) {
        for (const [k, v] of siteEdgeProbeCache.entries()) {
            if (v.expiresAt <= now) siteEdgeProbeCache.delete(k);
        }
        while (siteEdgeProbeCache.size >= MAX_SITE_MEMORY_CACHE) {
            const firstKey = siteEdgeProbeCache.keys().next().value;
            if (!firstKey) break;
            siteEdgeProbeCache.delete(firstKey);
        }
    }
    siteEdgeProbeCache.set(key, value);
}

/**
 * Zero-JSON.parse scalar probe for POP EDGE-HIT validation, ApiShield, and public API site resolution.
 * Preserves wildcard (`*`) fallback, suspended-tenant isolation, bookmark routing, and non-replicated rawDb fallback,
 * while strictly keeping results out of siteMemoryCache.
 */
export async function probeSiteEdgeScalar(
    db: D1Database,
    host: string,
    options?: { directUnconstrainedRawDb?: D1Database | null; bypassCache?: boolean }
): Promise<SiteEdgeScalarProbe | null> {
    if (!options?.bypassCache) {
        const memSite = peekSiteEdgeLiteFromMemoryCache(db, host, false);
        if (memSite) return extractProbeFromCachedSite(memSite);
        const dbPrefix = getDbCachePrefix(db);
        const hostKey = normalizeHostKey(host) || host;
        const cached = siteEdgeProbeCache.get(`${dbPrefix}:${hostKey}`);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.probe;
        }
    }

    const norm = normalizeHostKey(host) || host.trim().toLowerCase();
    const bareHost = norm.includes(':') ? norm.split(':')[0] : norm;
    const candidates = Array.from(new Set([
        norm,
        ...(bareHost !== norm ? [bareHost] : []),
        '*',
        'localhost',
        'localhost:8787'
    ]));
    const placeholders = candidates.map(() => '?').join(', ');
    const orderCases = candidates.map((_, idx) => `WHEN primary_domain = ? THEN ${idx}`).join(' ');
    const primaryQuery = {
        sql: `SELECT ${COLD_EDGE_PROBE_SCALAR_COLS} FROM sites WHERE primary_domain IN (${placeholders}) ORDER BY CASE ${orderCases} ELSE ${candidates.length} END, created_at ASC LIMIT 1`,
        params: [...candidates, ...candidates]
    };

    const runQuery = async (queries: Array<{ sql: string; params: unknown[] }>) => (
        options?.directUnconstrainedRawDb
            ? runDirectUnconstrainedBatch<SiteEdgeScalarProbe>(options.directUnconstrainedRawDb, queries)
            : runReadOnlySessionBatch<SiteEdgeScalarProbe>(db, queries)
    );

    try {
        const results = await runQuery([primaryQuery]);
        let row = results[0]?.results?.[0] || null;
        if (row) {
            // Do not fall back to wildcard when an exact-domain tenant is explicitly suspended.
            if (row.status !== 'active') return null;
        } else {
            // Preserve single-site fallback when the only active site has a non-wildcard domain.
            const fallbackRes = await runQuery([{
                sql: `SELECT ${COLD_EDGE_PROBE_SCALAR_COLS} FROM sites WHERE status = 'active' ORDER BY created_at ASC LIMIT 2`,
                params: []
            }]);
            const list = fallbackRes[0]?.results || [];
            if (list.length !== 1) return null;
            row = list[0];
        }

        const dbPrefix = getDbCachePrefix(db);
        const entry = { probe: row, expiresAt: Date.now() + SITE_MEMORY_CACHE_TTL_MS };
        setBoundedSiteProbeEntry(`${dbPrefix}:${norm}`, entry);
        if (row.primary_domain) {
            const normDomain = normalizeHostKey(row.primary_domain) || row.primary_domain;
            if (normDomain !== '*') {
                setBoundedSiteProbeEntry(`${dbPrefix}:${normDomain}`, entry);
            }
        }
        return row;
    } catch {
        return null;
    }
}

export function peekSiteBasicFromMemoryCache(db: D1Database, host: string): Site | null {
    const dbPrefix = getDbCachePrefix(db);
    const hostKey = normalizeHostKey(host) || host;
    const cached = siteMemoryCache.get(`${dbPrefix}:${hostKey}`);
    return (cached && cached.expiresAt > Date.now()) ? cached.site : null;
}

export function peekSiteEdgeLiteFromMemoryCache(db: D1Database, host: string, requireRobotsTxt = false): Site | null {
    const full = peekSiteBasicFromMemoryCache(db, host);
    if (full) return full;
    const dbPrefix = getDbCachePrefix(db);
    const hostKey = normalizeHostKey(host) || host;
    const cached = siteEdgeLiteCache.get(`${dbPrefix}:${hostKey}`);
    if (!cached || cached.expiresAt <= Date.now()) return null;
    if (requireRobotsTxt && !(cached.site as any).__has_robots_txt) return null;
    return cached.site;
}

export function peekParamPageSlugsFromMemoryCache(siteId: string): string[] | null {
    if (!siteId) return null;
    return getCachedQueryResult<string[]>(`routes:${siteId}:param_slugs`);
}

function cacheEdgeLiteSite(db: D1Database, normHost: string, site: Site, hasRobotsTxt: boolean): void {
    (site as any).__edge_lite = true;
    (site as any).__has_robots_txt = hasRobotsTxt;
    const dbPrefix = getDbCachePrefix(db);
    const entry = { site, expiresAt: Date.now() + SITE_MEMORY_CACHE_TTL_MS };
    setBoundedSiteEdgeLiteEntry(`${dbPrefix}:${normHost}`, entry);
    if (site.primary_domain) {
        const normDomain = normalizeHostKey(site.primary_domain) || site.primary_domain;
        if (normDomain !== '*') {
            setBoundedSiteEdgeLiteEntry(`${dbPrefix}:${normDomain}`, entry);
        }
    }
}

/**
 * Narrow site lookup exclusively for edge-hit POP checks and async SWR watermark validation.
 * Strips heavy custom_schemas/theme_config and stores results only in siteEdgeLiteCache.
 */
export async function resolveSiteEdgeLiteWithMemoryCache(
    db: D1Database,
    host: string,
    options?: { includeRobotsTxt?: boolean; directUnconstrainedRawDb?: D1Database | null; bypassCache?: boolean }
): Promise<Site | null> {
    const includeRobotsTxt = Boolean(options?.includeRobotsTxt);
    if (!options?.bypassCache) {
        const mem = peekSiteEdgeLiteFromMemoryCache(db, host, includeRobotsTxt);
        if (mem) return mem;
    }
    const norm = normalizeHostKey(host) || host.trim().toLowerCase();
    const bareHost = norm.includes(':') ? norm.split(':')[0] : norm;
    const cols = includeRobotsTxt ? COLD_EDGE_SITE_WITH_ROBOTS_COLS : COLD_EDGE_SITE_COLS;
    const query = bareHost !== norm
        ? {
            sql: `SELECT ${cols} FROM sites WHERE status = 'active' AND LOWER(primary_domain) IN (?, ?) ORDER BY CASE WHEN LOWER(primary_domain) = ? THEN 0 ELSE 1 END LIMIT 1`,
            params: [norm, bareHost, norm]
        }
        : {
            sql: `SELECT ${cols} FROM sites WHERE LOWER(primary_domain) = ? AND status = 'active' LIMIT 1`,
            params: [norm]
        };
    try {
        const execBatch = options?.directUnconstrainedRawDb
            ? runDirectUnconstrainedBatch<Site>(options.directUnconstrainedRawDb, [query])
            : runReadOnlySessionBatch<Site>(db, [query]);
        const results = await execBatch;
        const matched = results[0]?.results?.[0] || null;
        if (matched) {
            matched.settings = parseJson(matched.settings, {});
            cacheEdgeLiteSite(db, norm, matched, includeRobotsTxt);
            return matched;
        }
        return resolveSiteBasicWithMemoryCache(db, host);
    } catch {
        return resolveSiteBasicWithMemoryCache(db, host);
    }
}

/**
 * Single-RPC cold-start visitor read batch: combines narrow sites + prioritized site_routes
 * (exact path / optional alt-locale / dynamic /404) + published parameterized page slugs + system_meta
 * into one D1 read-replica batch() call to eliminate sequential round-trips on cold EDGE-MISS.
 */
export async function resolveColdVisitorEdgeBatch(
    db: D1Database,
    host: string,
    lookupPath: string | null,
    options?: {
        includeRoute?: boolean;
        includeInstanceMeta?: boolean;
        includeRobotsTxt?: boolean;
        fallback404Paths?: string[];
        altLocalePath?: string | null;
        includeParamSlugs?: boolean;
        directUnconstrainedRawDb?: D1Database | null;
    }
): Promise<{
    site: Site | null;
    routeRow?: any;
    fallback404Row?: any;
    hasAltLocaleMatch?: boolean;
    paramSlugs?: string[];
    routeQueried: boolean;
    metaAttached: boolean;
}> {
    const includeRoute = Boolean(options?.includeRoute && lookupPath);
    const includeInstanceMeta = options?.includeInstanceMeta !== false;
    const includeRobotsTxt = Boolean(options?.includeRobotsTxt);
    const includeParamSlugs = Boolean(options?.includeParamSlugs);
    const isCommunity = typeof (globalThis as any).__BUILD_EDITION__ === 'string' && (globalThis as any).__BUILD_EDITION__ === 'community';
    const rawKey = (getRawD1Database(db) || db) as object;
    const existingMetaState = instanceCommercialMetaCacheByDb.get(rawKey);
    const now = Date.now();
    const cachedMeta = (existingMetaState?.hasValue && (existingMetaState.expiresAt === 0 || now < existingMetaState.expiresAt))
        ? existingMetaState.value
        : undefined;
    const needMetaQuery = includeInstanceMeta && !isCommunity && !cachedMeta;

    const norm = normalizeHostKey(host) || host.trim().toLowerCase();
    const bareHost = norm.includes(':') ? norm.split(':')[0] : norm;
    const siteCols = includeRobotsTxt ? COLD_EDGE_SITE_WITH_ROBOTS_COLS : COLD_EDGE_SITE_COLS;
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    if (bareHost !== norm) {
        queries.push({
            sql: `SELECT ${siteCols} FROM sites WHERE status = 'active' AND LOWER(primary_domain) IN (?, ?) ORDER BY CASE WHEN LOWER(primary_domain) = ? THEN 0 ELSE 1 END LIMIT 1`,
            params: [norm, bareHost, norm]
        });
    } else {
        queries.push({
            sql: `SELECT ${siteCols} FROM sites WHERE LOWER(primary_domain) = ? AND status = 'active' LIMIT 1`,
            params: [norm]
        });
    }

    const altLocalePath = (options?.altLocalePath && options.altLocalePath !== lookupPath) ? options.altLocalePath : null;
    const fallback404Paths = Array.from(new Set((options?.fallback404Paths || []).filter((p) => Boolean(p) && p !== lookupPath && p !== altLocalePath)));

    let routeIdx = -1;
    if (includeRoute && lookupPath) {
        routeIdx = queries.length;
        const prioritizedPaths = [
            lookupPath,
            ...(altLocalePath ? [altLocalePath] : []),
            ...fallback404Paths
        ];
        if (prioritizedPaths.length === 1) {
            if (bareHost !== norm) {
                queries.push({
                    sql: `SELECT ${COLD_EDGE_ROUTE_COLS} FROM site_routes r INNER JOIN sites s ON r.site_id = s.id WHERE s.status = 'active' AND LOWER(s.primary_domain) IN (?, ?) AND r.path = ? ORDER BY CASE WHEN LOWER(s.primary_domain) = ? THEN 0 ELSE 1 END LIMIT 1`,
                    params: [norm, bareHost, lookupPath, norm]
                });
            } else {
                queries.push({
                    sql: `SELECT ${COLD_EDGE_ROUTE_COLS} FROM site_routes r INNER JOIN sites s ON r.site_id = s.id WHERE LOWER(s.primary_domain) = ? AND s.status = 'active' AND r.path = ? LIMIT 1`,
                    params: [norm, lookupPath]
                });
            }
        } else {
            const placeholders = prioritizedPaths.map(() => '?').join(', ');
            const orderCases = prioritizedPaths.map((_, i) => `WHEN r.path = ? THEN ${i}`).join(' ');
            if (bareHost !== norm) {
                queries.push({
                    sql: `SELECT ${COLD_EDGE_ROUTE_COLS} FROM site_routes r INNER JOIN sites s ON r.site_id = s.id WHERE s.status = 'active' AND LOWER(s.primary_domain) IN (?, ?) AND r.path IN (${placeholders}) ORDER BY CASE WHEN LOWER(s.primary_domain) = ? THEN 0 ELSE 1 END, CASE ${orderCases} ELSE ${prioritizedPaths.length} END LIMIT 1`,
                    params: [norm, bareHost, ...prioritizedPaths, norm, ...prioritizedPaths]
                });
            } else {
                queries.push({
                    sql: `SELECT ${COLD_EDGE_ROUTE_COLS} FROM site_routes r INNER JOIN sites s ON r.site_id = s.id WHERE LOWER(s.primary_domain) = ? AND s.status = 'active' AND r.path IN (${placeholders}) ORDER BY CASE ${orderCases} ELSE ${prioritizedPaths.length} END LIMIT 1`,
                    params: [norm, ...prioritizedPaths, ...prioritizedPaths]
                });
            }
        }
    }

    let paramSlugsIdx = -1;
    if (includeParamSlugs) {
        paramSlugsIdx = queries.length;
        const nowIso = new Date().toISOString();
        if (bareHost !== norm) {
            queries.push({
                sql: `SELECT p.slug, p.site_id FROM pages p INNER JOIN sites s ON p.site_id = s.id WHERE s.status = 'active' AND LOWER(s.primary_domain) IN (?, ?) AND p.slug LIKE '%:%' AND p.deleted_at IS NULL AND p.status = 'published' AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?) AND (p.metadata IS NULL OR json_valid(p.metadata) = 0 OR COALESCE(LOWER(TRIM(json_extract(p.metadata, '$.page_type'))), 'single') NOT IN ('template', 'redirect')) ORDER BY p.updated_at DESC LIMIT 100`,
                params: [norm, bareHost, nowIso]
            });
        } else {
            queries.push({
                sql: `SELECT p.slug, p.site_id FROM pages p INNER JOIN sites s ON p.site_id = s.id WHERE LOWER(s.primary_domain) = ? AND s.status = 'active' AND p.slug LIKE '%:%' AND p.deleted_at IS NULL AND p.status = 'published' AND (p.published_at IS NULL OR REPLACE(p.published_at, ' ', 'T') <= ?) AND (p.metadata IS NULL OR json_valid(p.metadata) = 0 OR COALESCE(LOWER(TRIM(json_extract(p.metadata, '$.page_type'))), 'single') NOT IN ('template', 'redirect')) ORDER BY p.updated_at DESC LIMIT 100`,
                params: [norm, nowIso]
            });
        }
    }

    let metaIdx = -1;
    if (needMetaQuery) {
        metaIdx = queries.length;
        queries.push({
            sql: `SELECT key, value FROM system_meta WHERE key IN (?, ?, ?)`,
            params: [INSTANCE_LICENSE_META_KEY, INSTANCE_WHITELABEL_META_KEY, INSTANCE_OEM_SEAL_KEY]
        });
    }

    try {
        const results = options?.directUnconstrainedRawDb
            ? await runDirectUnconstrainedBatch<any>(options.directUnconstrainedRawDb, queries)
            : await runReadOnlySessionBatch<any>(db, queries);
        let resolvedMeta = cachedMeta;
        if (metaIdx >= 0) {
            resolvedMeta = parseInstanceCommercialMetaRows(results[metaIdx]?.results);
            const state = existingMetaState || createSingleFlightState<InstanceCommercialMeta>();
            state.hasValue = true;
            state.value = resolvedMeta;
            state.expiresAt = Date.now() + 60_000;
            instanceCommercialMetaCacheByDb.set(rawKey, state);
        }

        const matchedSite = (results[0]?.results?.[0] as Site | undefined) || null;
        if (matchedSite) {
            matchedSite.settings = parseJson(matchedSite.settings, {});
            cacheEdgeLiteSite(db, norm, matchedSite, includeRobotsTxt);
            let metaAttached = false;
            if (includeInstanceMeta) {
                if (isCommunity) {
                    (matchedSite as any).__instance_meta_attached = true;
                    metaAttached = true;
                } else if (resolvedMeta) {
                    applyInstanceMetaToSite(matchedSite, resolvedMeta);
                    metaAttached = true;
                }
            }
            let paramSlugs: string[] | undefined = undefined;
            if (paramSlugsIdx >= 0) {
                const rawSlugRows = (results[paramSlugsIdx]?.results || []) as Array<{ slug?: string; site_id?: string }>;
                paramSlugs = rawSlugRows
                    .filter((r) => !r.site_id || r.site_id === matchedSite.id)
                    .map((r) => String(r.slug || '').trim())
                    .filter(Boolean);
                setCachedQueryResult(`routes:${matchedSite.id}:param_slugs`, paramSlugs, 30);
            }
            const rawRoute = routeIdx >= 0 ? (results[routeIdx]?.results?.[0] || null) : undefined;
            const validRoute = (rawRoute && rawRoute.site_id === matchedSite.id) ? rawRoute : null;
            let routeRow: any = routeIdx >= 0 ? null : undefined;
            let fallback404Row: any = null;
            let hasAltLocaleMatch = false;
            if (validRoute) {
                if (validRoute.path === lookupPath) {
                    routeRow = validRoute;
                } else if (altLocalePath && validRoute.path === altLocalePath) {
                    hasAltLocaleMatch = true;
                } else if (fallback404Paths.includes(validRoute.path)) {
                    fallback404Row = validRoute;
                }
            }
            return { site: matchedSite, routeRow, fallback404Row, hasAltLocaleMatch, paramSlugs, routeQueried: routeIdx >= 0, metaAttached };
        }

        const fallbackSite = await resolveSiteBasicWithMemoryCache(db, host);
        let metaAttached = false;
        if (fallbackSite && includeInstanceMeta) {
            if (isCommunity) {
                (fallbackSite as any).__instance_meta_attached = true;
                metaAttached = true;
            } else if (resolvedMeta) {
                applyInstanceMetaToSite(fallbackSite, resolvedMeta);
                metaAttached = true;
            }
        }
        return { site: fallbackSite, routeRow: undefined, fallback404Row: null, hasAltLocaleMatch: false, paramSlugs: undefined, routeQueried: false, metaAttached };
    } catch {
        const fallbackSite = await resolveSiteBasicWithMemoryCache(db, host);
        return { site: fallbackSite, routeRow: undefined, fallback404Row: null, hasAltLocaleMatch: false, paramSlugs: undefined, routeQueried: false, metaAttached: false };
    }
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
