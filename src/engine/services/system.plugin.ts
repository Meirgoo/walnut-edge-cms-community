import { normalizeLocaleCode, isCatalogLocaleCode, normalizeSupportedLocalesInput } from '../core/i18n';
import { vaultEncrypt } from '../core/crypto';
import { sanitizeHexColor, isValidRedirectTarget, sanitizeRedirectTarget, normalizeSitemapChangefreq } from '../core/utils';
import { isCFAccessBuildEnabled } from '../core/auth';
import { isLocalHost } from '../core/url';
import { nanoId } from '../kernel';
import {
    type IPluginEngine,
    type WalnutPlugin,
    type SiteSettings
} from '../types';
import {
    markSiteRoutesDirty,
    findSiteRoutePathsBySite,
    getSiteRouteCompileStats,
    rebuildFullSiteCacheIndex,
    rebuildSiteSitemapRoute,
    purgeEdgeAndZoneCache,
    invalidateSiteMemoryCache,
    invalidateQueryCache,
    buildCreateSiteStatement,
    buildAddSiteMemberStatement,
    buildUpdateSiteSettingsStatement,
    countAllSites,
    buildCascadeDeleteSiteStatements,
    deleteOptionalSiteScopedRows,
    buildSetMasterSiteIdStatement,
    resolveMasterSiteId,
    resolveSiteThemeConfig
} from '../core/dal';
import { registerMediaServices, type UploadMediaActionParams, type BatchRenameItem } from './media.plugin';
import { requireScopedSiteAdmin } from './common.helper';
import {
    registerUsersAuthServices,
    type CreateUserActionParams,
    type EditUserActionParams,
    type LoginContextResult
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
    sitemapDomain?: string;
    titleTemplate?: string;
    description?: string;
    seoKeywords?: string | string[];
    seoChangefreq?: string;
    ogImage?: string;
    robotsControl?: string;
    robotsTxt?: string;
    themeMode?: 'system' | 'dark' | 'light';
    brandColor?: string;
    primaryColor?: string;
    primaryColorDark?: string;
    footerLinks?: string;
    googleAnalyticsId?: string;
    googleSiteVerification?: string;
    footerScripts?: string;
    maintenanceMode?: number;
    themeName?: string;
    licenseKey?: string;
    whitelabel?: Record<string, any>;
    quickActionShortcut?: string;
    defaultTemplatePageId?: string;
    formWebhookUrl?: string;
    cfZoneId?: string;
    cfApiToken?: string;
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
                    site_name: params.name,
                    description: params.description || '',
                    default_locale: initDefaultLocale,
                    supported_locales: initSupportedLocales,
                    site_mode: params.siteMode === 'internal' ? 'internal' : 'standard',
                    sitemap_domain: params.sitemapDomain || params.primaryDomain,
                    brand_color: '#10b981',
                    theme_mode: 'system',
                    routing: {
                        route_source_of_truth: true
                    },
                    seo: {
                        sitemap_domain: params.sitemapDomain || params.primaryDomain
                    }
                };

                const batchList: D1PreparedStatement[] = [
                    buildCreateSiteStatement(ctx.dal.db, {
                        id: newSiteId,
                        name: params.name,
                        primaryDomain: params.primaryDomain,
                        defaultLocale: initDefaultLocale,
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

            const siteContentPrefix = `content/sites/${targetSiteId}/`;
            await Promise.all([
                purgeR2Prefix(ctx.dal.bucket, siteContentPrefix),
                purgeR2Prefix(ctx.dal.backupBucket, siteContentPrefix),
                purgeR2Prefix(ctx.dal.backupBucket, `backups/sites/${targetSiteId}/`)
            ]);

            await ctx.dal.batch(buildCascadeDeleteSiteStatements(ctx.dal.db, targetSiteId));
            await deleteOptionalSiteScopedRows(ctx.dal.db, targetSiteId);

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

        engine.tapBefore<UpdateSiteSettingsParams>('SITE_UPDATE', (ctx) => {
            if (!ctx.user) {
                throw new Error('UNAUTHENTICATED');
            }
            const isSuperAdmin = ctx.user.global_role === 'superadmin';
            const isSiteAdmin = ctx.user.site_role === 'admin' && ctx.siteId === ctx.data.siteId;
            if (!isSuperAdmin && !isSiteAdmin) {
                throw new Error('FORBIDDEN_SETTINGS_WRITE');
            }

            // Restrict global credentials (license key, Cloudflare API token) to superadmins.
            if (!isSuperAdmin) {
                if (ctx.data.licenseKey !== undefined && ctx.data.licenseKey !== '') {
                    throw new Error('FORBIDDEN_GLOBAL_CREDENTIAL');
                }
                if (ctx.data.cfApiToken !== undefined && ctx.data.cfApiToken !== '' && ctx.data.cfApiToken !== '******' && ctx.data.cfApiToken !== '••••••••') {
                    throw new Error('FORBIDDEN_GLOBAL_CREDENTIAL');
                }
            }
        });

        engine.registerService<UpdateSiteSettingsParams, UpdateSiteSettingsResult>(
            'SITE_UPDATE',
            async (ctx) => {
                const params = ctx.data;
                const resolvedMode: 'standard' | 'internal' = (params.siteMode === 'internal' || params.siteMode === 'maintenance' || params.maintenanceMode === 1)
                    ? 'internal'
                    : 'standard';

                const existingSite = await ctx.dal.findSiteById(params.siteId);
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

                const hasWhitelabelValues = (wl?: Record<string, any> | null) =>
                    Boolean(wl && typeof wl === 'object' && Object.values(wl).some(v => (typeof v === 'string' && v.trim().length > 0) || typeof v === 'boolean'));

                const effectiveWhitelabel = hasWhitelabelValues(params.whitelabel)
                    ? params.whitelabel
                    : undefined;

                // Preserve existing encrypted secrets when masked placeholders are submitted; encrypt new plaintext via vaultEncrypt.
                let finalCfApiToken = existingSettings.cf_api_token || '';
                if (params.cfApiToken !== undefined && params.cfApiToken !== '******' && params.cfApiToken !== '••••••••') {
                    finalCfApiToken = params.cfApiToken
                        ? await vaultEncrypt(params.cfApiToken, params.siteId, 'cf_api_token', ctx.env, ctx.dal.db)
                        : '';
                }

                let finalWebhookUrl = existingSettings.form_webhook_url || '';
                if (params.formWebhookUrl !== undefined && params.formWebhookUrl !== '******' && params.formWebhookUrl !== '••••••••') {
                    finalWebhookUrl = params.formWebhookUrl
                        ? await vaultEncrypt(params.formWebhookUrl, params.siteId, 'form_webhook_url', ctx.env, ctx.dal.db)
                        : '';
                }

                const preservedSettings: Record<string, any> = { ...existingSettings };
                for (const dupKey of [
                    'whitelabel', 'site_name', 'brand_name', 'default_locale', 'license_key',
                    'primary_color', 'primary_color_dark', 'theme_mode', 'brand_color',
                    'sitemap_domain', 'robots_control', 'google_analytics_id', 'description',
                    'webhooks', 'default_template_page_id', 'title_template'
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
                const nextBrandColor = validPrimaryColor || sanitizeHexColor(params.brandColor) || prevThemeCfg.brand_color || '#10b981';
                const nextThemeMode = params.themeMode || prevThemeCfg.theme_mode || 'system';
                existingThemeConfigMap[activeThemeKey] = {
                    ...(existingThemeConfigMap[activeThemeKey] || {}),
                    theme_mode: nextThemeMode,
                    brand_color: nextBrandColor,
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
                    description: params.description ?? existingSettings.seo?.description ?? existingSettings.description ?? '',
                    og_image: params.ogImage ?? existingSettings.seo?.og_image ?? '',
                    og_use_first_image: (params as any).ogUseFirstImage !== undefined
                        ? Boolean((params as any).ogUseFirstImage)
                        : Boolean(existingSettings.seo?.og_use_first_image),
                    google_site_verification: params.googleSiteVerification ?? existingSettings.seo?.google_site_verification ?? '',
                    ga_id: params.googleAnalyticsId ?? existingSettings.seo?.ga_id ?? '',
                    robots: params.robotsControl || existingSettings.seo?.robots || existingSettings.robots_control || 'index, follow',
                    footer_scripts: params.footerScripts ?? existingSettings.seo?.footer_scripts ?? '',
                    sitemap_domain: params.sitemapDomain ?? existingSettings.seo?.sitemap_domain ?? existingSettings.sitemap_domain ?? '',
                    changefreq: nextSeoChangefreq
                };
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
                    timezone: params.timezone || existingSettings.timezone || '+08:00',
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
                        route_source_of_truth: routeSourceOfTruth
                    },
                    ...(effectiveWhitelabel ? { whitelabel: effectiveWhitelabel } : {}),
                    quick_action_shortcut: params.quickActionShortcut !== undefined
                        ? params.quickActionShortcut
                        : (existingSettings.quick_action_shortcut || 'alt+k,cmd+k'),
                    form_webhook_url: finalWebhookUrl,
                    cf_zone_id: params.cfZoneId !== undefined
                        ? params.cfZoneId
                        : (existingSettings.cf_zone_id || ''),
                    cf_api_token: finalCfApiToken
                };

                const settingsJson = JSON.stringify(settingsObj);
                const robotsTxtValue = params.robotsTxt !== undefined ? params.robotsTxt : existingSite?.robots_txt || null;

                const updateStmt = buildUpdateSiteSettingsStatement(ctx.dal.db, {
                    siteId: params.siteId,
                    name: params.name || existingSite?.name || 'Default Site',
                    primaryDomain: params.primaryDomain || existingSite?.primary_domain || 'localhost',
                    defaultLocale: nextDefaultLocale,
                    licenseKey: params.licenseKey ? params.licenseKey : undefined,
                    themeConfigJson,
                    settingsJson,
                    robotsTxt: robotsTxtValue
                });
                await ctx.dal.batch([updateStmt]);

                if (isDefaultLocaleChanged || (!prevRouteSourceOfTruth && routeSourceOfTruth)) {
                    // Recompute localized routes and invalidate precompiled HTML when default locale shifts or Route SSoT is re-enabled.
                    const prevRoutePaths = await findSiteRoutePathsBySite(ctx.dal.db, params.siteId);
                    const rebuiltIndex = await rebuildFullSiteCacheIndex(ctx.dal.db, undefined, params.siteId);
                    await markSiteRoutesDirty(ctx.dal.db, params.siteId);
                    const updatedSite = await ctx.dal.findSiteById(params.siteId);
                    if (updatedSite) {
                        await rebuildSiteSitemapRoute(ctx.dal.db, updatedSite, ctx.host);
                    }
                    const purgePaths = Array.from(new Set([
                        ...prevRoutePaths,
                        ...Object.keys(rebuiltIndex),
                        '/',
                        '/sitemap.xml',
                        '/feed.xml',
                        '/rss.xml',
                        '/feed.json'
                    ]));
                    const reqHostClean = ctx.host && ctx.host !== '*' ? ctx.host : '';
                    const requestOrigin = reqHostClean ? `${isLocalHost(reqHostClean) ? 'http' : 'https'}://${reqHostClean}` : undefined;
                    await purgeEdgeAndZoneCache(ctx.dal.db, params.siteId, purgePaths, { purgeEverything: true, requestOrigin });
                } else {
                    const reqHostClean = ctx.host && ctx.host !== '*' ? ctx.host : '';
                    const requestOrigin = reqHostClean ? `${isLocalHost(reqHostClean) ? 'http' : 'https'}://${reqHostClean}` : undefined;
                    await markSiteRoutesDirty(ctx.dal.db, params.siteId, undefined, { purgeEverything: true, requestOrigin });
                    if (isSeoChangefreqChanged) {
                        const updatedSite = await ctx.dal.findSiteById(params.siteId);
                        if (updatedSite) {
                            await rebuildSiteSitemapRoute(ctx.dal.db, updatedSite, ctx.host);
                            await purgeEdgeAndZoneCache(ctx.dal.db, params.siteId, ['/sitemap.xml'], { purgeEverything: false, requestOrigin });
                        }
                    }
                }
                invalidateSiteMemoryCache(params.siteId);

                return {
                    success: true,
                    siteId: params.siteId,
                    settings: settingsObj,
                    themeConfig: existingThemeConfigMap[activeThemeKey]
                };
            }
        );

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
                await markSiteRoutesDirty(
                    ctx.dal.db,
                    targetSiteId,
                    parsedPaths.length > 0 ? parsedPaths : undefined,
                    { purgeEverything: parsedPaths.length === 0, requestOrigin }
                );
                invalidateSiteMemoryCache(targetSiteId);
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

        registerMediaServices(engine);
        registerUsersAuthServices(engine);
    }
};
