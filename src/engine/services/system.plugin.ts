import { normalizeLocaleCode, isCatalogLocaleCode, normalizeSupportedLocalesInput, buildLocalizedRoutePath } from '../core/i18n';
import { vaultEncrypt } from '../core/crypto/vault';
import { issueSignedPreviewToken, type PreviewEntityType } from '../core/crypto/preview-token';
import { normalizeRoutePath } from '../../shared/content-rules';
import { sanitizeHexColor, isValidRedirectTarget, sanitizeRedirectTarget, normalizeSitemapChangefreq } from '../core/utils';
import { isCFAccessBuildEnabled } from '../core/auth/cf-access';
import { isLocalHost } from '../core/url';
import { nanoId } from '../kernel';
import {
    type IPluginEngine,
    type WalnutPlugin,
    type SiteSettings
} from '../types';
import { findSiteRoutePathsBySite, getSiteRouteCompileStats, rebuildFullSiteCacheIndex, recompileDirtySiteRoutes } from '../core/dal/cache-index.dal';
import { rebuildSiteSitemapRoute } from '../core/dal/sitemap.dal';
import { purgeEdgeAndZoneCache, invalidateSiteCache } from '../core/dal/cache-purge.dal';
import { invalidateQueryCache } from '../core/dal/runtime-cache.dal';
import { buildAddSiteMemberStatement } from '../core/dal/auth.dal';
import { findContentEntityById } from '../core/dal/content.dal';
import {
    reencryptSiteVaultSecrets,
    type VaultReencryptSummary,
    invalidateSiteMemoryCache,
    buildCreateSiteStatement,
    buildUpdateSiteSettingsStatement,
    countAllSites,
    buildCascadeDeleteSiteStatements,
    deleteOptionalSiteScopedRows,
    buildSetMasterSiteIdStatement,
    buildUpsertSystemMetaStatement,
    INSTANCE_LICENSE_META_KEY,
    INSTANCE_WHITELABEL_META_KEY,
    findSiteDomainConflict,
    resolveMasterSiteId,
    resolveSiteThemeConfig,
    findSiteById
} from '../core/dal/sites.dal';
import type { UploadMediaActionParams, BatchRenameItem } from './media.plugin';
import { requireScopedSiteAdmin, assertSiteAdmin } from './auth-guard.helper';
import { INDEXNOW_KEY_RE, normalizeIndexNowKey } from './indexnow.helper';
import type {
    CreateUserActionParams,
    EditUserActionParams,
    LoginContextResult
} from './users-auth.plugin';

export type {
    UploadMediaActionParams,
    BatchRenameItem,
    CreateUserActionParams,
    EditUserActionParams,
    LoginContextResult
};

export interface CreateSiteParams {
    name: string;
    primaryDomain: string;
    description?: string;
    defaultLocale?: string;
    supportedLocales?: string[] | string;
    siteMode?: 'standard' | 'internal';
    sitemapDomain?: string;
}

export interface UpdateSiteSettingsParams {
    siteId: string;
    name: string;
    brandName?: string;
    subtitle?: string;
    primaryDomain: string;
    logoUrl?: string;
    faviconUrl?: string;
    defaultLocale?: string;
    supportedLocales?: string[] | string;
    timezone?: string;
    copyright?: string;
    siteMode?: 'standard' | 'internal' | 'maintenance';
    internalStatus?: 503 | 404 | 301 | 302;
    internalRedirectUrl?: string;
    internalPageTitle?: string;
    internalPageMessage?: string;
    canonicalRedirectStatus?: 302 | 301;
    routeSourceOfTruth?: boolean;
    forceHttps?: boolean;
    edgeSwrTtlSeconds?: 0 | 300 | 900 | 1800 | 3600 | 21600;
    edgeZeroD1TtlSeconds?: 0 | 60 | 300 | 900 | 1800 | 3600;
    cdnSMaxAgeSeconds?: 0 | 60 | 300 | 900 | 1800 | 3600;
    sitemapDomain?: string;
    titleTemplate?: string;
    description?: string;
    seoKeywords?: string | string[];
    seoChangefreq?: string;
    seoFeedMode?: 'full' | 'summary';
    seoFeedLimit?: 10 | 20 | 50;
    seoIndexNowKey?: string;
    ogImage?: string;
    robotsControl?: string;
    robotsTxt?: string;
    themeMode?: 'system' | 'dark' | 'light';
    primaryColor?: string;
    primaryColorDark?: string;
    footerLinks?: string;
    googleAnalyticsId?: string;
    googleSiteVerification?: string;
    maintenanceMode?: number;
    themeName?: string;
    licenseKey?: string;
    clearLicense?: boolean;
    whitelabel?: Record<string, any>;
    quickActionShortcut?: string;
    defaultTemplatePageId?: string;
    formInboxMode?: 'fallback' | 'always' | 'off';
    formWebhookUrl?: string;
    cfZoneId?: string;
    cfApiToken?: string;
    clearCfApiToken?: boolean;
}

export interface UpdateSiteSettingsResult {
    success: boolean;
    siteId: string;
    settings: SiteSettings;
    themeConfig?: Record<string, any>;
}

export { type DatasetFieldSchema, type SaveDatasetParams, validateDatasetPayload } from './dataset.plugin';

export const SystemServicePlugin: WalnutPlugin = {
    name: 'walnut:service-system',
    tier: 'community',

    setup(engine: IPluginEngine): void {
        engine.tapBefore<CreateSiteParams>('SITE_CREATE', (ctx) => {
            if (!ctx.user || ctx.user.global_role !== 'superadmin') {
                throw new Error('UNAUTHORIZED');
            }
        });

        engine.registerService<CreateSiteParams, { siteId: string; success: boolean }>(
            'SITE_CREATE',
            async (ctx) => {
                const params = ctx.data;
                const newSiteId = nanoId('site', 10);
                const nowIso = new Date().toISOString();

                const initDefaultLocale = normalizeLocaleCode(params.defaultLocale || 'zh-CN') || 'zh-CN';
                if (!isCatalogLocaleCode(initDefaultLocale)) {
                    throw new Error(`UNSUPPORTED_LOCALE: "${params.defaultLocale}" is not a supported locale`);
                }
                const initSupportedLocales = normalizeSupportedLocalesInput(
                    params.supportedLocales ?? [initDefaultLocale, 'zh-CN', 'en-US'],
                    initDefaultLocale
                );
                const siteSettings = {
                    supported_locales: initSupportedLocales,
                    site_mode: params.siteMode === 'internal' ? 'internal' : 'standard',
                    routing: {
                        route_source_of_truth: true,
                        force_https: true
                    },
                    seo: {
                        ...(params.description ? { description: params.description } : {}),
                        sitemap_domain: params.sitemapDomain || params.primaryDomain
                    }
                };
                const themeConfig = {
                    theme_univers: {
                        theme_mode: 'system'
                    }
                };

                const batchList: D1PreparedStatement[] = [
                    buildCreateSiteStatement(ctx.dal.db, {
                        id: newSiteId,
                        name: params.name,
                        primaryDomain: params.primaryDomain,
                        defaultLocale: initDefaultLocale,
                        themeConfigJson: JSON.stringify(themeConfig),
                        settingsJson: JSON.stringify(siteSettings),
                        createdAt: nowIso
                    })
                ];

                if (ctx.user?.id) {
                    batchList.push(
                        buildAddSiteMemberStatement(ctx.dal.db, {
                            id: nanoId('sm', 8),
                            siteId: newSiteId,
                            userId: ctx.user.id,
                            role: 'admin'
                        })
                    );
                }

                await ctx.dal.batch(batchList);

                return { siteId: newSiteId, success: true };
            }
        );

        const purgeR2Prefix = async (bucket: any, prefix: string) => {
            if (!bucket || typeof bucket.list !== 'function') return;
            try {
                let cursor: string | undefined;
                do {
                    const listed = await bucket.list(cursor ? { prefix, cursor, limit: 500 } : { prefix, limit: 500 });
                    const keys = (listed?.objects || []).map((o: any) => o.key).filter(Boolean);
                    if (keys.length > 0 && typeof bucket.delete === 'function') {
                        await bucket.delete(keys);
                    }
                    cursor = listed?.truncated ? listed.cursor : undefined;
                } while (cursor);
            } catch {}
        };

        engine.registerService<
            { siteId?: string; id?: string },
            { success: boolean; siteId: string; siteSnapshot?: any }
        >('SITE_DELETE', async (ctx) => {
            if (!ctx.user || ctx.user.global_role !== 'superadmin') {
                throw new Error('FORBIDDEN_SUPERADMIN_REQUIRED');
            }
            const targetSiteId = String(ctx.data?.siteId || ctx.data?.id || ctx.siteId || '').trim();
            if (!targetSiteId) {
                throw new Error('SITE_NOT_FOUND');
            }
            const site = await ctx.dal.findSiteById(targetSiteId);
            if (!site) {
                throw new Error('SITE_NOT_FOUND');
            }
            const totalSites = await countAllSites(ctx.dal.db);
            if (totalSites <= 1) {
                throw new Error('CANNOT_DELETE_LAST_SITE');
            }
            const masterSiteId = await resolveMasterSiteId(ctx.dal.db);
            if (targetSiteId === masterSiteId) {
                throw new Error('CANNOT_DELETE_MASTER_SITE');
            }

            await ctx.dal.batch(buildCascadeDeleteSiteStatements(ctx.dal.db, targetSiteId));
            await deleteOptionalSiteScopedRows(ctx.dal.db, targetSiteId);

            const siteContentPrefix = `content/sites/${targetSiteId}/`;
            await Promise.allSettled([
                purgeR2Prefix(ctx.dal.bucket, siteContentPrefix),
                purgeR2Prefix(ctx.dal.backupBucket, siteContentPrefix),
                purgeR2Prefix(ctx.dal.backupBucket, `backups/sites/${targetSiteId}/`)
            ]);

            return { success: true, siteId: targetSiteId, siteSnapshot: site };
        });

        engine.tapAfter<
            { siteId?: string; id?: string },
            { success: boolean; siteId: string; siteSnapshot?: any }
        >('SITE_DELETE', async (ctx) => {
            if (!ctx.result?.success) return;
            const deletedSiteId = ctx.result.siteId;
            const snapshot = ctx.result.siteSnapshot;
            invalidateSiteMemoryCache(deletedSiteId);
            if (snapshot?.primary_domain) {
                invalidateSiteMemoryCache(snapshot.primary_domain);
            }
            invalidateQueryCache(deletedSiteId);
            await purgeEdgeAndZoneCache(ctx.dal.db, deletedSiteId, ['/'], {
                purgeEverything: true,
                siteOverride: snapshot ?? null,
                requestOrigin: snapshot?.primary_domain ? `https://${snapshot.primary_domain}` : undefined
            });
        });

        engine.registerService<{ targetSiteId?: string; siteId?: string }, { success: boolean; masterSiteId: string }>(
            'MASTER_SITE_SWITCH',
            async (ctx) => {
                if (!ctx.user || ctx.user.global_role !== 'superadmin') {
                    throw new Error('FORBIDDEN_SUPERADMIN_REQUIRED');
                }
                const targetSiteId = String(ctx.data?.targetSiteId || ctx.data?.siteId || '').trim();
                if (!targetSiteId) {
                    throw new Error('SITE_NOT_FOUND');
                }
                const targetSite = await ctx.dal.findSiteById(targetSiteId);
                if (!targetSite || targetSite.status !== 'active') {
                    throw new Error('SITE_NOT_FOUND');
                }
                const domain = String(targetSite.primary_domain || '').trim();
                if (isCFAccessBuildEnabled() && (!domain || domain === '*' || isLocalHost(domain))) {
                    throw new Error('MASTER_SITE_DOMAIN_REQUIRED_FOR_CFA');
                }
                await ctx.dal.batch([buildSetMasterSiteIdStatement(ctx.dal.db, targetSiteId)]);
                invalidateSiteMemoryCache();
                return { success: true, masterSiteId: targetSiteId };
            }
        );

        engine.tapBefore<UpdateSiteSettingsParams>('SITE_UPDATE', async (ctx) => {
            if (!ctx.user) {
                throw new Error('UNAUTHENTICATED');
            }
            const targetSiteId = String(ctx.data?.siteId || ctx.siteId || '').trim();
            if (!targetSiteId) {
                throw new Error('FORBIDDEN_SETTINGS_WRITE');
            }
            const isSuperAdmin = ctx.user.global_role === 'superadmin';
            const isSameSiteAdmin =
                ctx.siteId === targetSiteId &&
                ctx.user.site_role === 'admin' &&
                ctx.user.auth_provider !== 'api_token';
            if (!isSuperAdmin && !isSameSiteAdmin) {
                try {
                    await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);
                } catch {
                    throw new Error('FORBIDDEN_SETTINGS_WRITE');
                }
            }

            // Restrict global credentials (license key, Cloudflare API token) and wildcard domain assignment to superadmins.
            if (!isSuperAdmin) {
                if (ctx.data.licenseKey !== undefined || ctx.data.clearLicense === true) {
                    throw new Error('FORBIDDEN_GLOBAL_CREDENTIAL');
                }
                if (
                    ctx.data.clearCfApiToken === true
                    || (ctx.data.cfApiToken !== undefined && ctx.data.cfApiToken !== '' && ctx.data.cfApiToken !== '******' && ctx.data.cfApiToken !== '••••••••')
                ) {
                    throw new Error('FORBIDDEN_GLOBAL_CREDENTIAL');
                }
                if (ctx.data.primaryDomain !== undefined && String(ctx.data.primaryDomain).trim() === '*') {
                    throw new Error('FORBIDDEN_WILDCARD_DOMAIN');
                }
            }
            if (ctx.data.primaryDomain !== undefined) {
                const candidateDomain = String(ctx.data.primaryDomain).trim();
                const conflict = await findSiteDomainConflict(ctx.dal.db, targetSiteId, candidateDomain);
                if (conflict) {
                    throw new Error('DOMAIN_ALREADY_CLAIMED');
                }
            }
        });

        engine.registerService<UpdateSiteSettingsParams, UpdateSiteSettingsResult>(
            'SITE_UPDATE',
            async (ctx) => {
                const params = ctx.data;
                const siteId = String(params.siteId || ctx.siteId || '').trim();
                if (!siteId) throw new Error('FORBIDDEN_SETTINGS_WRITE');
                const resolvedMode: 'standard' | 'internal' = (params.siteMode === 'internal' || params.siteMode === 'maintenance' || params.maintenanceMode === 1)
                    ? 'internal'
                    : 'standard';

                const existingSite = await ctx.dal.findSiteById(siteId);
                let existingSettings: Record<string, any> = {};
                if (existingSite && existingSite.settings) {
                    try {
                        existingSettings = typeof existingSite.settings === 'string' ? JSON.parse(existingSite.settings) : existingSite.settings;
                    } catch {}
                }

                const rawInternalStatus = Number(params.internalStatus ?? existingSettings.internal?.status_code ?? 503);
                const internalStatus: 503 | 404 | 301 | 302 = ([503, 404, 301, 302].includes(rawInternalStatus) ? rawInternalStatus : 503) as 503 | 404 | 301 | 302;
                const rawRedirectUrl = params.internalRedirectUrl !== undefined
                    ? String(params.internalRedirectUrl).trim()
                    : String(existingSettings.internal?.redirect_url || '').trim();
                if ((internalStatus === 301 || internalStatus === 302) && rawRedirectUrl && !isValidRedirectTarget(rawRedirectUrl)) {
                    throw new Error('INVALID_REDIRECT_TARGET');
                }
                const internalRedirectUrl = rawRedirectUrl ? sanitizeRedirectTarget(rawRedirectUrl, '') : '';
                const internalPageTitle = params.internalPageTitle !== undefined
                    ? String(params.internalPageTitle).trim()
                    : String(existingSettings.internal?.title || '').trim();
                const internalPageMessage = params.internalPageMessage !== undefined
                    ? String(params.internalPageMessage).trim()
                    : String(existingSettings.internal?.message || '').trim();
                const isMaintenance = resolvedMode === 'internal' && internalStatus === 503 ? 1 : 0;
                const rawCanonicalRedirectStatus = Number(params.canonicalRedirectStatus ?? existingSettings.routing?.canonical_redirect_status ?? 302);
                const canonicalRedirectStatus: 302 | 301 = rawCanonicalRedirectStatus === 301 ? 301 : 302;
                const prevRouteSourceOfTruth = existingSettings.routing?.route_source_of_truth !== false;
                const routeSourceOfTruth = params.routeSourceOfTruth !== undefined
                    ? Boolean(params.routeSourceOfTruth)
                    : prevRouteSourceOfTruth;
                const prevForceHttps = existingSettings.routing?.force_https !== false;
                const forceHttps = params.forceHttps !== undefined
                    ? Boolean(params.forceHttps)
                    : prevForceHttps;
                const allowedSwrTtls = [0, 300, 900, 1800, 3600, 21600] as const;
                const rawEdgeSwrTtl = params.edgeSwrTtlSeconds !== undefined
                    ? Number(params.edgeSwrTtlSeconds)
                    : Number(existingSettings.routing?.edge_swr_ttl_seconds ?? 0);
                const edgeSwrTtlSeconds = (allowedSwrTtls as readonly number[]).includes(rawEdgeSwrTtl)
                    ? (rawEdgeSwrTtl as 0 | 300 | 900 | 1800 | 3600 | 21600)
                    : 0;
                const allowedZeroD1Ttls = [0, 60, 300, 900, 1800, 3600] as const;
                const rawEdgeZeroD1Ttl = params.edgeZeroD1TtlSeconds !== undefined
                    ? Number(params.edgeZeroD1TtlSeconds)
                    : Number(existingSettings.routing?.edge_zero_d1_ttl_seconds ?? 60);
                const edgeZeroD1TtlSeconds = (allowedZeroD1Ttls as readonly number[]).includes(rawEdgeZeroD1Ttl)
                    ? (rawEdgeZeroD1Ttl as 0 | 60 | 300 | 900 | 1800 | 3600)
                    : 60;
                const rawCdnSMaxAge = params.cdnSMaxAgeSeconds !== undefined
                    ? Number(params.cdnSMaxAgeSeconds)
                    : Number(existingSettings.routing?.cdn_s_maxage_seconds ?? 60);
                const cdnSMaxAgeSeconds = (allowedZeroD1Ttls as readonly number[]).includes(rawCdnSMaxAge)
                    ? (rawCdnSMaxAge as 0 | 60 | 300 | 900 | 1800 | 3600)
                    : 60;
                const nextSeoFeedMode: 'full' | 'summary' = (params.seoFeedMode !== undefined
                    ? params.seoFeedMode
                    : existingSettings.seo?.feed_mode) === 'summary' ? 'summary' : 'full';
                const rawSeoFeedLimit = params.seoFeedLimit !== undefined
                    ? Number(params.seoFeedLimit)
                    : Number(existingSettings.seo?.feed_limit ?? 20);
                const nextSeoFeedLimit = ([10, 20, 50] as const).includes(rawSeoFeedLimit as any)
                    ? (rawSeoFeedLimit as 10 | 20 | 50)
                    : 20;
                const prevIndexNowKey = normalizeIndexNowKey(existingSettings.seo?.indexnow_key);
                let nextIndexNowKey = prevIndexNowKey;
                if (params.seoIndexNowKey !== undefined) {
                    const rawIdxKey = String(params.seoIndexNowKey || '').trim();
                    if (rawIdxKey && !INDEXNOW_KEY_RE.test(rawIdxKey)) {
                        throw new Error('INVALID_INDEXNOW_KEY');
                    }
                    nextIndexNowKey = rawIdxKey;
                }

                // Only persist incoming whitelabel fields globally when WhitelabelPlugin explicitly approved them (never in Community edition or unauthorized tiers).
                const wlSaveApproved = Boolean(ctx.meta?._whitelabelSaveApproved);
                const instanceWhitelabelToSave = wlSaveApproved && ctx.meta?._instanceWhitelabelSave !== undefined
                    ? ctx.meta._instanceWhitelabelSave
                    : undefined;

                // Preserve existing encrypted secrets unless an explicit clear flag or new non-empty value is supplied.
                let finalCfApiToken = existingSettings.cf_api_token || '';
                if (params.clearCfApiToken === true) {
                    finalCfApiToken = '';
                } else if (params.cfApiToken !== undefined && params.cfApiToken !== '' && params.cfApiToken !== '******' && params.cfApiToken !== '••••••••') {
                    finalCfApiToken = await vaultEncrypt(params.cfApiToken, siteId, 'cf_api_token', ctx.env, ctx.dal.db);
                }

                let finalWebhookUrl = existingSettings.form_webhook_url || '';
                if (params.formWebhookUrl !== undefined && params.formWebhookUrl !== '******' && params.formWebhookUrl !== '••••••••') {
                    finalWebhookUrl = params.formWebhookUrl
                        ? await vaultEncrypt(params.formWebhookUrl, siteId, 'form_webhook_url', ctx.env, ctx.dal.db)
                        : '';
                }

                const preservedSettings: Record<string, any> = { ...existingSettings };
                for (const dupKey of [
                    'whitelabel', 'site_name', 'brand_name', 'default_locale', 'license_key',
                    'primary_color', 'primary_color_dark', 'theme_mode', 'brand_color',
                    'sitemap_domain', 'robots_control', 'google_analytics_id', 'description',
                    'webhooks', 'form_webhook_url', 'default_template_page_id', 'title_template'
                ]) {
                    delete preservedSettings[dupKey];
                }

                const prevThemeCfg = resolveSiteThemeConfig(existingSite);
                const existingThemeConfigMap: Record<string, any> = (() => {
                    try {
                        const rawTc = existingSite?.theme_config;
                        return typeof rawTc === 'string' ? (JSON.parse(rawTc) || {}) : (rawTc && typeof rawTc === 'object' ? { ...rawTc } : {});
                    } catch {
                        return {};
                    }
                })();
                const activeThemeKey = String(existingSite?.theme_id || 'theme_univers').trim() || 'theme_univers';
                const validPrimaryColor = params.primaryColor !== undefined
                    ? sanitizeHexColor(params.primaryColor)
                    : sanitizeHexColor(prevThemeCfg.primary_color);
                const validPrimaryColorDark = params.primaryColorDark !== undefined
                    ? sanitizeHexColor(params.primaryColorDark)
                    : sanitizeHexColor(prevThemeCfg.primary_color_dark);
                const nextThemeMode = params.themeMode || prevThemeCfg.theme_mode || 'system';
                const { brand_color: _legacyBrandColor, ...cleanPrevThemeEntry } = (existingThemeConfigMap[activeThemeKey] || {}) as Record<string, any>;
                existingThemeConfigMap[activeThemeKey] = {
                    ...cleanPrevThemeEntry,
                    theme_mode: nextThemeMode,
                    primary_color: validPrimaryColor,
                    primary_color_dark: validPrimaryColorDark
                };
                const themeConfigJson = JSON.stringify(existingThemeConfigMap);

                const prevAppearance = (existingSettings.appearance && typeof existingSettings.appearance === 'object')
                    ? { ...existingSettings.appearance }
                    : {};
                delete prevAppearance.theme_mode;
                delete prevAppearance.brand_color;
                delete prevAppearance.primary_color;
                delete prevAppearance.primary_color_dark;
                const nextFooterLinks = params.footerLinks ?? prevAppearance.footer_links ?? '';

                const prevDefaultTemplatePageId = String(existingSettings.default_template_page_id || '').trim();
                const nextDefaultTemplatePageId = params.defaultTemplatePageId !== undefined
                    ? String(params.defaultTemplatePageId).trim()
                    : prevDefaultTemplatePageId;
                const isDefaultTemplateChanged = nextDefaultTemplatePageId !== prevDefaultTemplatePageId;

                const prevDefaultLocale = normalizeLocaleCode(existingSite?.default_locale || 'zh-CN') || 'zh-CN';
                const requestedDefaultLocale = params.defaultLocale !== undefined ? normalizeLocaleCode(params.defaultLocale) : prevDefaultLocale;
                if (params.defaultLocale !== undefined && !isCatalogLocaleCode(requestedDefaultLocale)) {
                    throw new Error(`UNSUPPORTED_LOCALE: "${params.defaultLocale}" is not a supported locale`);
                }
                const nextDefaultLocale = requestedDefaultLocale || prevDefaultLocale;
                const isDefaultLocaleChanged = prevDefaultLocale !== nextDefaultLocale;

                let nextSupportedLocales: string[] | undefined;
                if (params.supportedLocales !== undefined) {
                    nextSupportedLocales = normalizeSupportedLocalesInput(params.supportedLocales, nextDefaultLocale);
                } else if (Array.isArray(existingSettings.supported_locales) && existingSettings.supported_locales.length > 0) {
                    const existingCleaned = existingSettings.supported_locales
                        .map((item: any) => normalizeLocaleCode(String(item || '')))
                        .filter((code: string) => isCatalogLocaleCode(code));
                    if (!existingCleaned.includes(nextDefaultLocale)) {
                        existingCleaned.unshift(nextDefaultLocale);
                    }
                    nextSupportedLocales = Array.from(new Set(existingCleaned));
                }

                const nextBrandName = params.brandName !== undefined
                    ? String(params.brandName || '').trim()
                    : String(existingSettings.brand_name || '').trim();
                const nextTitleTemplate = params.titleTemplate !== undefined
                    ? String(params.titleTemplate || '').trim()
                    : String(existingSettings.title_template || '').trim();

                const prevSeoChangefreq = normalizeSitemapChangefreq(existingSettings.seo?.changefreq, 'weekly');
                const nextSeoChangefreq = params.seoChangefreq !== undefined
                    ? normalizeSitemapChangefreq(params.seoChangefreq, 'weekly')
                    : prevSeoChangefreq;
                const isSeoChangefreqChanged = params.seoChangefreq !== undefined && prevSeoChangefreq !== nextSeoChangefreq;

                const nextSeoConfig: Record<string, any> = {
                    ...(existingSettings.seo || {}),
                    description: params.description ?? existingSettings.seo?.description ?? '',
                    og_image: params.ogImage ?? existingSettings.seo?.og_image ?? '',
                    og_use_first_image: (params as any).ogUseFirstImage !== undefined
                        ? Boolean((params as any).ogUseFirstImage)
                        : Boolean(existingSettings.seo?.og_use_first_image),
                    google_site_verification: params.googleSiteVerification ?? existingSettings.seo?.google_site_verification ?? '',
                    ga_id: params.googleAnalyticsId ?? existingSettings.seo?.ga_id ?? '',
                    robots: params.robotsControl || existingSettings.seo?.robots || 'index, follow',
                    sitemap_domain: params.sitemapDomain ?? existingSettings.seo?.sitemap_domain ?? '',
                    changefreq: nextSeoChangefreq,
                    feed_mode: nextSeoFeedMode,
                    feed_limit: nextSeoFeedLimit,
                    ...(nextIndexNowKey ? { indexnow_key: nextIndexNowKey } : {})
                };
                if (!nextIndexNowKey) {
                    delete nextSeoConfig.indexnow_key;
                }
                delete nextSeoConfig.footer_scripts;
                delete nextSeoConfig.custom_header_html;
                if (params.seoKeywords !== undefined) {
                    const parsedKeywords = Array.isArray(params.seoKeywords)
                        ? params.seoKeywords.map(v => String(v || '').trim()).filter(Boolean)
                        : String(params.seoKeywords || '').split(/[,，]+/).map(v => v.trim()).filter(Boolean);
                    if (parsedKeywords.length > 0) {
                        nextSeoConfig.keywords = Array.from(new Set(parsedKeywords));
                    } else {
                        delete nextSeoConfig.keywords;
                    }
                }

                const settingsObj: SiteSettings = {
                    ...preservedSettings,
                    ...(nextSupportedLocales ? { supported_locales: nextSupportedLocales } : {}),
                    ...(nextBrandName ? { brand_name: nextBrandName } : {}),
                    subtitle: params.subtitle ?? existingSettings.subtitle ?? '',
                    copyright: params.copyright ?? existingSettings.copyright ?? '',
                    timezone: params.timezone || existingSettings.timezone || 'UTC',
                    logo_url: params.logoUrl ?? existingSettings.logo_url ?? '',
                    favicon_url: params.faviconUrl ?? existingSettings.favicon_url ?? '',
                    ...(nextTitleTemplate ? { title_template: nextTitleTemplate } : {}),
                    ...(params.themeName ? { theme_name: params.themeName } : {}),
                    ...(nextDefaultTemplatePageId ? { default_template_page_id: nextDefaultTemplatePageId } : {}),
                    site_mode: resolvedMode,
                    internal: {
                        status_code: internalStatus,
                        redirect_url: internalRedirectUrl,
                        title: internalPageTitle,
                        message: internalPageMessage
                    },
                    seo: nextSeoConfig,
                    appearance: {
                        ...prevAppearance,
                        footer_links: nextFooterLinks
                    },
                    routing: {
                        maintenance_mode: isMaintenance,
                        canonical_redirect_status: canonicalRedirectStatus,
                        route_source_of_truth: routeSourceOfTruth,
                        force_https: forceHttps,
                        edge_swr_ttl_seconds: edgeSwrTtlSeconds,
                        edge_zero_d1_ttl_seconds: edgeZeroD1TtlSeconds,
                        cdn_s_maxage_seconds: cdnSMaxAgeSeconds
                    },
                    quick_action_shortcut: params.quickActionShortcut !== undefined
                        ? params.quickActionShortcut
                        : (existingSettings.quick_action_shortcut || 'alt+k,cmd+k'),
                    form_inbox_mode: ((): 'fallback' | 'always' | 'off' => {
                        const rawInbox = String(params.formInboxMode ?? existingSettings.form_inbox_mode ?? 'fallback').trim().toLowerCase();
                        return rawInbox === 'off' ? 'off' : (rawInbox === 'always' ? 'always' : 'fallback');
                    })(),
                    cf_zone_id: params.cfZoneId !== undefined
                        ? params.cfZoneId
                        : (existingSettings.cf_zone_id || ''),
                    cf_api_token: finalCfApiToken
                };

                const settingsJson = JSON.stringify(settingsObj);
                const robotsTxtValue = params.robotsTxt !== undefined ? params.robotsTxt : existingSite?.robots_txt || null;

                const rawIncomingLicense = params.licenseKey !== undefined ? String(params.licenseKey).trim() : undefined;
                const nextLicenseKey = (params as any).clearLicense === true
                    ? ''
                    : rawIncomingLicense;
                const hasGlobalInstanceMutation = nextLicenseKey !== undefined || instanceWhitelabelToSave !== undefined;

                const updateStmt = buildUpdateSiteSettingsStatement(ctx.dal.db, {
                    siteId,
                    name: params.name || existingSite?.name || 'Default Site',
                    primaryDomain: params.primaryDomain || existingSite?.primary_domain || 'localhost',
                    defaultLocale: nextDefaultLocale,
                    themeConfigJson,
                    settingsJson,
                    robotsTxt: robotsTxtValue
                });
                const stmts = [updateStmt];
                if (nextLicenseKey !== undefined) {
                    stmts.push(buildUpsertSystemMetaStatement(ctx.dal.db, INSTANCE_LICENSE_META_KEY, nextLicenseKey));
                }
                if (instanceWhitelabelToSave !== undefined) {
                    stmts.push(buildUpsertSystemMetaStatement(ctx.dal.db, INSTANCE_WHITELABEL_META_KEY, JSON.stringify(instanceWhitelabelToSave)));
                }
                await ctx.dal.batch(stmts);

                const canonicalizeHtmlAffectingSiteSettings = (s: Record<string, any> | undefined | null) => {
                    const base = (s && typeof s === 'object') ? { ...s } : {};
                    delete base.cf_zone_id;
                    delete base.cf_api_token;
                    delete base.form_inbox_mode;
                    delete base.quick_action_shortcut;
                    const mode = (base.site_mode === 'internal' || base.site_mode === 'maintenance' || Number(base.routing?.maintenance_mode) === 1)
                        ? 'internal'
                        : 'standard';
                    delete base.routing;
                    const internal = base.internal && typeof base.internal === 'object' ? base.internal : {};
                    const seoObj = base.seo && typeof base.seo === 'object' ? { ...base.seo } : {};
                    delete seoObj.feed_mode;
                    delete seoObj.feed_limit;
                    delete seoObj.indexnow_key;
                    const appearanceObj = base.appearance && typeof base.appearance === 'object' ? base.appearance : {};
                    const norm: Record<string, any> = {
                        ...base,
                        subtitle: base.subtitle ?? '',
                        copyright: base.copyright ?? '',
                        timezone: base.timezone || 'UTC',
                        logo_url: base.logo_url ?? '',
                        favicon_url: base.favicon_url ?? '',
                        site_mode: mode,
                        internal: {
                            status_code: Number(internal.status_code || 503),
                            redirect_url: internal.redirect_url || '',
                            title: internal.title || '',
                            message: internal.message || ''
                        },
                        seo: {
                            ...seoObj,
                            description: seoObj.description ?? '',
                            og_image: seoObj.og_image ?? '',
                            og_use_first_image: Boolean(seoObj.og_use_first_image),
                            google_site_verification: seoObj.google_site_verification ?? '',
                            ga_id: seoObj.ga_id ?? '',
                            robots: seoObj.robots || 'index, follow',
                            sitemap_domain: seoObj.sitemap_domain ?? '',
                            changefreq: normalizeSitemapChangefreq(seoObj.changefreq, 'weekly')
                        },
                        appearance: {
                            ...appearanceObj,
                            footer_links: appearanceObj.footer_links ?? ''
                        }
                    };
                    return norm;
                };
                const prevHtmlSig = JSON.stringify({
                    name: existingSite?.name || 'Default Site',
                    primaryDomain: existingSite?.primary_domain || 'localhost',
                    defaultLocale: prevDefaultLocale,
                    themeMode: prevThemeCfg.theme_mode || 'system',
                    primaryColor: sanitizeHexColor(prevThemeCfg.primary_color),
                    primaryColorDark: sanitizeHexColor(prevThemeCfg.primary_color_dark),
                    settings: canonicalizeHtmlAffectingSiteSettings(existingSettings)
                });
                const nextHtmlSig = JSON.stringify({
                    name: params.name || existingSite?.name || 'Default Site',
                    primaryDomain: params.primaryDomain || existingSite?.primary_domain || 'localhost',
                    defaultLocale: nextDefaultLocale,
                    themeMode: nextThemeMode,
                    primaryColor: validPrimaryColor,
                    primaryColorDark: validPrimaryColorDark,
                    settings: canonicalizeHtmlAffectingSiteSettings(settingsObj)
                });
                const htmlAffectingChanged = hasGlobalInstanceMutation || prevHtmlSig !== nextHtmlSig;
                const feedSettingsChanged = (existingSettings.seo?.feed_mode || 'full') !== nextSeoFeedMode
                    || Number(existingSettings.seo?.feed_limit ?? 20) !== nextSeoFeedLimit;

                if (isDefaultLocaleChanged || (!prevRouteSourceOfTruth && routeSourceOfTruth)) {
                    // Recompute localized routes and invalidate precompiled HTML when default locale shifts or Route SSoT is re-enabled.
                    const prevRoutePaths = await findSiteRoutePathsBySite(ctx.dal.db, siteId);
                    const rebuiltIndex = await rebuildFullSiteCacheIndex(ctx.dal.db, undefined, siteId);
                    const updatedSite = await ctx.dal.findSiteById(siteId);
                    const reqHostClean = ctx.host && ctx.host !== '*' ? ctx.host : '';
                    const requestOrigin = reqHostClean ? `${isLocalHost(reqHostClean) ? 'http' : 'https'}://${reqHostClean}` : undefined;
                    const finalPurgePaths = await invalidateSiteCache(ctx.dal.db, {
                        siteId,
                        invalidateSiteMemory: false,
                        invalidateQuery: true,
                        markAllNonRedirectDirty: true,
                        purgePaths: Array.from(new Set([...prevRoutePaths, ...Object.keys(rebuiltIndex), '/robots.txt'])),
                        includeSystemFeeds: true,
                        purgeEverything: true,
                        siteOverride: updatedSite,
                        requestOrigin,
                        env: ctx.env,
                        skipPurge: true
                    });
                    ctx.meta._siteUpdatePurge = {
                        siteId,
                        purgePaths: finalPurgePaths,
                        updatedSite,
                        rebuildSitemap: Boolean(updatedSite),
                        requestOrigin
                    };
                } else {
                    const reqHostClean = ctx.host && ctx.host !== '*' ? ctx.host : '';
                    const requestOrigin = reqHostClean ? `${isLocalHost(reqHostClean) ? 'http' : 'https'}://${reqHostClean}` : undefined;
                    const updatedSite = isSeoChangefreqChanged ? await ctx.dal.findSiteById(siteId) : undefined;
                    const extraKeyPurge = (prevIndexNowKey && prevIndexNowKey !== nextIndexNowKey) ? [`/${prevIndexNowKey}.txt`] : [];
                    // Only mark precompiled HTML dirty when an HTML-affecting setting actually changed; pure cache/routing/policy updates only purge edge/CDN cache.
                    const finalPurgePaths = await invalidateSiteCache(ctx.dal.db, {
                        siteId,
                        invalidateSiteMemory: false,
                        invalidateQuery: true,
                        markAllNonRedirectDirty: htmlAffectingChanged,
                        purgePaths: ['/robots.txt', ...(isSeoChangefreqChanged ? ['/sitemap.xml'] : []), ...extraKeyPurge],
                        includeSystemFeeds: htmlAffectingChanged || feedSettingsChanged,
                        purgeEverything: true,
                        siteOverride: updatedSite,
                        requestOrigin,
                        env: ctx.env,
                        skipPurge: true
                    });
                    ctx.meta._siteUpdatePurge = {
                        siteId,
                        purgePaths: finalPurgePaths,
                        updatedSite,
                        rebuildSitemap: Boolean(updatedSite && isSeoChangefreqChanged),
                        requestOrigin
                    };
                }
                invalidateSiteMemoryCache(hasGlobalInstanceMutation ? undefined : siteId);

                return {
                    success: true,
                    siteId,
                    settings: settingsObj,
                    themeConfig: existingThemeConfigMap[activeThemeKey]
                };
            }
        );

        engine.tapAfter('SITE_UPDATE', async (ctx) => {
            const p = ctx.meta?._siteUpdatePurge as {
                siteId: string;
                purgePaths: string[];
                updatedSite?: any;
                rebuildSitemap: boolean;
                requestOrigin?: string;
            } | undefined;
            if (!p?.siteId) return;
            await purgeEdgeAndZoneCache(ctx.dal.db, p.siteId, p.purgePaths, {
                purgeEverything: true,
                siteOverride: p.updatedSite,
                requestOrigin: p.requestOrigin,
                env: ctx.env
            });
            if (p.rebuildSitemap && p.updatedSite) {
                await rebuildSiteSitemapRoute(ctx.dal.db, p.updatedSite, ctx.host);
            }
        });

        engine.registerService<{ siteId?: string; paths?: string[] | string }, { success: boolean; siteId: string; scope: 'all' | 'selected'; paths: string[]; total: number; dirty: number }>(
            'SITE_ROUTES_MARK_DIRTY',
            async (ctx) => {
                const targetSiteId = await requireScopedSiteAdmin(ctx, ctx.data?.siteId);
                const rawPaths = ctx.data?.paths;
                const parsedPaths = Array.isArray(rawPaths)
                    ? rawPaths.map(p => String(p || '').trim()).filter(Boolean)
                    : (typeof rawPaths === 'string'
                        ? rawPaths.split(/[\r\n,]+/).map(p => p.trim()).filter(Boolean)
                        : []);
                const reqHostClean = ctx.host && ctx.host !== '*' ? ctx.host : '';
                const requestOrigin = reqHostClean ? `${isLocalHost(reqHostClean) ? 'http' : 'https'}://${reqHostClean}` : undefined;
                await invalidateSiteCache(ctx.dal.db, {
                    siteId: targetSiteId,
                    invalidateQuery: true,
                    dirtyPaths: parsedPaths.length > 0 ? parsedPaths : undefined,
                    markAllNonRedirectDirty: parsedPaths.length === 0,
                    purgeEverything: parsedPaths.length === 0,
                    requestOrigin,
                    env: ctx.env
                });
                const stats = await getSiteRouteCompileStats(ctx.dal.db, targetSiteId);
                return {
                    success: true,
                    siteId: targetSiteId,
                    scope: parsedPaths.length > 0 ? 'selected' : 'all',
                    paths: parsedPaths,
                    total: stats.total,
                    dirty: stats.dirty
                };
            }
        );

        engine.registerService<{ siteId?: string; limit?: number }, { success: boolean; compiledCount: number; syncedCount: number }>(
            'SITE_ROUTES_RECOMPILE',
            async (ctx) => {
                const targetSiteId = await requireScopedSiteAdmin(ctx, ctx.data?.siteId);
                const limit = Math.min(200, Math.max(1, Number(ctx.data?.limit ?? 50)));
                const res = await recompileDirtySiteRoutes(ctx.dal.db, targetSiteId, limit, ctx.env);
                return {
                    success: true,
                    compiledCount: res.compiledCount || 0,
                    syncedCount: res.syncedCount || 0
                };
            }
        );

        engine.registerService<{ siteId?: string; oldSessionSecret?: string }, { success: boolean } & VaultReencryptSummary>(
            'VAULT_REENCRYPT_SECRETS',
            async (ctx) => {
                const rawSiteId = String(ctx.data?.siteId || ctx.siteId || '').trim();
                const targetSiteId = rawSiteId === 'all'
                    ? (ctx.user?.global_role === 'superadmin' ? 'all' : await requireScopedSiteAdmin(ctx, ctx.siteId))
                    : await requireScopedSiteAdmin(ctx, rawSiteId || undefined);
                const summary = await reencryptSiteVaultSecrets(ctx.dal.db, ctx.env, {
                    siteId: targetSiteId,
                    oldSessionSecret: typeof ctx.data?.oldSessionSecret === 'string' ? ctx.data.oldSessionSecret : undefined
                });
                return { success: true, ...summary };
            }
        );

        engine.registerService<{ siteId?: string; entityType: PreviewEntityType; entityId: string; ttlSeconds?: number }, { token: string; previewPath: string; localizedPath: string; expiresAt: string; ttlSeconds: number }>(
            'PREVIEW_TOKEN_ISSUE',
            async (ctx) => {
                const entityType = ctx.data?.entityType;
                const entityId = String(ctx.data?.entityId || '').trim();
                if ((entityType !== 'article' && entityType !== 'page') || !entityId) {
                    throw new Error('PREVIEW_TOKEN_INVALID_TARGET');
                }
                const targetSiteId = await requireScopedSiteAdmin(ctx, ctx.data?.siteId);
                const [entity, site] = await Promise.all([
                    findContentEntityById(ctx.dal.db, entityId, entityType, targetSiteId),
                    findSiteById(ctx.dal.db, targetSiteId)
                ]);
                if (!entity || entity.deleted_at) {
                    throw new Error('ENTITY_NOT_FOUND');
                }
                const pageType = String((entity as any).page_type || (entity.metadata as any)?.page_type || '').toLowerCase();
                if (entityType === 'page' && pageType === 'template') {
                    throw new Error('PREVIEW_TEMPLATE_NOT_SUPPORTED');
                }
                const defaultLocale = site?.default_locale || 'zh-CN';
                const bareNorm = normalizeRoutePath(entity.slug);
                const localizedPath = buildLocalizedRoutePath(bareNorm, entity.locale || defaultLocale, defaultLocale);
                const issued = await issueSignedPreviewToken(ctx.env, ctx.dal.db, {
                    siteId: targetSiteId,
                    entityType,
                    entityId,
                    ttlSeconds: ctx.data?.ttlSeconds
                });
                return {
                    ...issued,
                    localizedPath,
                    previewPath: `${localizedPath}?preview_token=${encodeURIComponent(issued.token)}`
                };
            }
        );
    }
};
