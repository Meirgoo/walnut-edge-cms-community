import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser } from '../../engine/types';
import { type SiteVaultSecuritySummary, resolveSiteBrandInfo, resolveSiteThemeConfig, resolveEffectiveSiteLicenseKey } from '../../engine/core/dal/sites.dal';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, t, SUPPORTED_TIMEZONES, SITE_LOCALE_CATALOG, getSiteSupportedLocales, getLocaleDisplayLabel, normalizeLocaleCode, normalizeTimezoneOptionValue } from '../../engine/core/i18n';
import { ENGINE_CORE_VERSION, getSharedPluginEngine, isFeatureEnabled } from '../../engine/kernel';
import { normalizeSitemapChangefreq, parseJson, sanitizeHexColor, escapeHtml, escapeHtmlAttr, safeJsonStringify } from '../../engine/core/utils';
import { DEFAULT_DEV_HOST, buildAbsoluteUrl } from '../../engine/core/url';
import { getCommercialSnippet, getCommercialManifest } from '../../engine/core/crypto/vault';
import { isCFAccessBuildEnabled } from '../../engine/core/auth/cf-access-flag';
import { MAX_ECOSYSTEM_TOKENS_PER_SITE, type ApiTokenRow } from '../../engine/core/dal/tokens.dal';

export function renderEcosystemTokensListHtml(
    tokens: Array<Omit<ApiTokenRow, 'token_hash'>>,
    locale: string,
    siteId: string
): string {
    const i18n = getAdminI18nSlice(locale, 'settings');
    if (!tokens || tokens.length === 0) {
        return `<div class="rounded-lg border border-dashed border-[var(--admin-border)] bg-[var(--admin-surface)]/50 px-4 py-5 text-center text-xs text-[var(--admin-text-muted)]">${escapeHtml(i18n.eco_tokens_empty || t(locale, 'settings.eco_tokens_empty'))}</div>`;
    }
    const createdPrefix = i18n.eco_token_created_prefix || t(locale, 'settings.eco_token_created_prefix');
    const lastUsedPrefix = i18n.eco_token_last_used_prefix || t(locale, 'settings.eco_token_last_used_prefix');
    const neverLabel = i18n.eco_token_last_used_never || t(locale, 'settings.eco_token_last_used_never');
    const revokeLabel = i18n.eco_token_revoke_btn || t(locale, 'settings.eco_token_revoke_btn');
    const revokeConfirm = i18n.eco_token_revoke_confirm || t(locale, 'settings.eco_token_revoke_confirm');

    return tokens.map((tok) => {
        const valsAttr = escapeHtmlAttr(JSON.stringify({ site_id: siteId, token_id: tok.id }));
        const lastUsedText = tok.last_used_at ? escapeHtml(String(tok.last_used_at)) : escapeHtml(neverLabel);
        return `<div class="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-surface)]">
            <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="material-symbols-outlined text-[15px] text-amber-600 dark:text-amber-400 shrink-0">vpn_key</span>
                    <span class="text-xs font-semibold text-[var(--admin-text)] truncate">${escapeHtml(tok.name || 'Grain')}</span>
                </div>
                <div class="text-[11px] font-mono text-[var(--admin-text-muted)] flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>${escapeHtml(createdPrefix)}: ${escapeHtml(String(tok.created_at || ''))}</span>
                    <span>${escapeHtml(lastUsedPrefix)}: ${lastUsedText}</span>
                </div>
            </div>
            <button
                type="button"
                hx-post="/admin/settings/api/ecosystem-tokens/revoke"
                hx-vals="${valsAttr}"
                hx-confirm="${escapeHtmlAttr(revokeConfirm)}"
                hx-target="#settings-ecosystem-tokens-list"
                hx-swap="innerHTML"
                class="h-7 px-2.5 rounded-lg text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/10 border border-red-500/30 inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
            >
                <span class="material-symbols-outlined text-[14px]">delete</span>
                <span>${escapeHtml(revokeLabel)}</span>
            </button>
        </div>`;
    }).join('');
}

export const SettingsPage = async (props: {
    site: Site;
    sites: Site[];
    currentSiteId: string;
    masterSiteId?: string;
    articleTemplatePages?: Array<{ id: string; title: string; slug: string; locale?: string; status?: string }>;
    routeStats?: { total: number; dirty: number };
    ecosystemTokens?: Array<Omit<ApiTokenRow, 'token_hash'>>;
    vaultSecurity?: SiteVaultSecuritySummary;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    hasRootAccess?: boolean;
    cfAccessEmail?: string;
    cfAccessTeam?: string;
    canUseFeature?: (feature?: string) => boolean;
    licenseResult?: any;
    commercialVfs?: any;
    isCommunityEdition?: boolean;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const site = props.site;
    const i18n = getAdminI18nSlice(locale, ['settings', 'common']);

    const settings = parseJson<Record<string, any>>(site.settings, {});

    const seo = settings.seo || {};
    const appearance = settings.appearance || {};
    const themeCfg = resolveSiteThemeConfig(site);
    const routing = settings.routing || {};
    const isCommunityEdition = props.isCommunityEdition ?? (
        (typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community')
        || !getSharedPluginEngine().hasCommercialPlugins()
    );
    const isCommercial = !isCommunityEdition && (props.canUseFeature ? props.canUseFeature('cms:*') : false);
    const canWhitelabel = !isCommunityEdition && (props.canUseFeature ? props.canUseFeature('cms:whitelabel') : isCommercial);
    const currentPrimaryColor = sanitizeHexColor(themeCfg.primary_color);
    const currentPrimaryColorDark = sanitizeHexColor(themeCfg.primary_color_dark);

    const currentSiteMode = (settings.site_mode === 'internal' || settings.site_mode === 'maintenance' || routing.maintenance_mode === 1)
        ? 'internal'
        : 'standard';
    const internalCfg = settings.internal || {};
    const currentInternalStatus = Number(internalCfg.status_code || 503);
    const currentCanonicalRedirectStatus = Number(routing.canonical_redirect_status) === 301 ? 301 : 302;
    const currentRouteSourceOfTruth = routing.route_source_of_truth !== false;
    const currentForceHttps = routing.force_https !== false;
    const allowedSwrTtls = new Set(['0', '300', '900', '1800', '3600', '21600']);
    const rawEdgeSwrTtl = String(routing.edge_swr_ttl_seconds ?? 0);
    const currentEdgeSwrTtl = allowedSwrTtls.has(rawEdgeSwrTtl) ? rawEdgeSwrTtl : '0';
    const edgeSwrTtlLabels: Record<string, string> = {
        '0': i18n.edge_swr_auto,
        '300': i18n.edge_swr_5m,
        '900': i18n.edge_swr_15m,
        '1800': i18n.edge_swr_30m,
        '3600': i18n.edge_swr_1h,
        '21600': i18n.edge_swr_6h
    };
    const allowedZeroD1Ttls = new Set(['0', '60', '300', '900', '1800', '3600']);
    const rawEdgeZeroD1Ttl = String(routing.edge_zero_d1_ttl_seconds ?? 60);
    const currentEdgeZeroD1Ttl = allowedZeroD1Ttls.has(rawEdgeZeroD1Ttl) ? rawEdgeZeroD1Ttl : '60';
    const edgeZeroD1TtlLabels: Record<string, string> = {
        '0': i18n.edge_zero_d1_off,
        '60': i18n.edge_zero_d1_1m,
        '300': i18n.edge_zero_d1_5m,
        '900': i18n.edge_zero_d1_15m,
        '1800': i18n.edge_zero_d1_30m,
        '3600': i18n.edge_zero_d1_60m
    };
    const rawCdnSMaxAge = String(routing.cdn_s_maxage_seconds ?? 60);
    const currentCdnSMaxAge = allowedZeroD1Ttls.has(rawCdnSMaxAge) ? rawCdnSMaxAge : '60';
    const cdnSMaxAgeLabels: Record<string, string> = {
        '0': i18n.cdn_s_maxage_off,
        '60': i18n.cdn_s_maxage_1m,
        '300': i18n.cdn_s_maxage_5m,
        '900': i18n.cdn_s_maxage_15m,
        '1800': i18n.cdn_s_maxage_30m,
        '3600': i18n.cdn_s_maxage_60m
    };
    const currentThemeMode = themeCfg.theme_mode || appearance.theme_mode || 'system';
    const currentRobots = seo.robots || 'index, follow';
    const currentSeoChangefreq = normalizeSitemapChangefreq(seo.changefreq, 'weekly');
    const currentSeoFeedMode = seo.feed_mode === 'summary' ? 'summary' : 'full';
    const seoFeedModeLabels: Record<string, string> = {
        full: i18n.feed_mode_full,
        summary: i18n.feed_mode_summary
    };
    const allowedFeedLimits = new Set(['10', '20', '50']);
    const rawSeoFeedLimit = String(seo.feed_limit ?? 20);
    const currentSeoFeedLimit = allowedFeedLimits.has(rawSeoFeedLimit) ? rawSeoFeedLimit : '20';
    const seoFeedLimitLabels: Record<string, string> = {
        '10': i18n.feed_limit_10,
        '20': i18n.feed_limit_20,
        '50': i18n.feed_limit_50
    };

    const siteModeLabels: Record<string, string> = {
        standard: i18n.mode_standard,
        internal: i18n.mode_internal
    };
    const internalStatusLabels: Record<string, string> = {
        '503': i18n.internal_status_503,
        '404': i18n.internal_status_404,
        '301': i18n.internal_status_301,
        '302': i18n.internal_status_302
    };

    const robotsLabels: Record<string, string> = {
        'index, follow': i18n.robots_index_follow,
        'noindex, follow': i18n.robots_noindex_follow,
        'noindex, nofollow': i18n.robots_noindex_nofollow
    };
    const seoChangefreqLabels: Record<string, string> = {
        always: i18n.changefreq_always,
        hourly: i18n.changefreq_hourly,
        daily: i18n.changefreq_daily,
        weekly: i18n.changefreq_weekly,
        monthly: i18n.changefreq_monthly,
        yearly: i18n.changefreq_yearly,
        never: i18n.changefreq_never
    };

    const themeModeLabels: Record<string, string> = {
        system: i18n.theme_system,
        dark: i18n.theme_dark,
        light: i18n.theme_light
    };
    const currentFormInboxMode = (settings.form_inbox_mode === 'off' || settings.form_inbox_mode === 'always')
        ? settings.form_inbox_mode
        : 'fallback';
    const formInboxLabels: Record<string, string> = {
        fallback: i18n.form_inbox_fallback,
        always: i18n.form_inbox_always,
        off: i18n.form_inbox_off
    };

    const [settingsTemplate, webColorPickerTemplate, commercialTabBtnTpl, commercialTabPanelTpl] = await Promise.all([
        fetchAsset('/admin/pages/settings.html'),
        fetchAsset('/admin/modals/web-color-picker-modal.html'),
        isCommunityEdition ? Promise.resolve('') : fetchAsset('/admin/snippets/settings-commercial-tab-btn.html'),
        isCommunityEdition ? Promise.resolve('') : fetchAsset('/admin/snippets/settings-commercial-tab-panel.html')
    ]);

    const brandInfo = resolveSiteBrandInfo(site, undefined, undefined, props.licenseResult);
    const isGlobalAdmin = Boolean(props.isSuperAdmin || props.currentUser?.global_role === 'superadmin');
    const whitelabel = brandInfo.effectiveWhitelabel || (site as any).__instance_whitelabel || settings.whitelabel || {};
    const licenseKey = resolveEffectiveSiteLicenseKey(site);
    const hasLicense = isCommercial;
    const isOemEnforced = brandInfo.oemMode === 'enforced';
    const hideLicenseDetail = brandInfo.hideLicenseDetail || !isGlobalAdmin;
    const showWhitelabelSection = isGlobalAdmin && (canWhitelabel || brandInfo.hasStickyWhitelabel);
    const hasVerifiedCfa = Boolean(props.cfAccessEmail);
    const cfaOperatorText = hasVerifiedCfa
        ? `${i18n.cfa_operator_verified}: ${props.cfAccessEmail}${props.cfAccessTeam ? ` (${props.cfAccessTeam})` : ''}`
        : i18n.cfa_operator_unverified;
    const cfaOperatorBadgeClass = hasVerifiedCfa
        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
        : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30';
    const cfaOperatorIcon = hasVerifiedCfa ? 'verified_user' : 'shield';

    const licenseBadgeClass = hasLicense ? 'w-badge-accent' : 'w-badge-chrome';
    const licenseStatusText = !isGlobalAdmin
        ? i18n.superadmin_only_commercial_notice
        : (hideLicenseDetail
            ? (i18n.settings?.agency_notice || '✨ Managed by Agency')
            : (hasLicense ? i18n.license_status_active : i18n.license_status_community));

    const commercialTabBtnHtml = (!isCommunityEdition && commercialTabBtnTpl)
        ? renderTemplate(commercialTabBtnTpl, {}, i18n)
        : '';
    const commercialTabPanelHtml = (!isCommunityEdition && commercialTabPanelTpl)
        ? renderTemplate(commercialTabPanelTpl, {
            license_key: hideLicenseDetail ? '' : licenseKey,
            license_detail_editor_class: hideLicenseDetail ? 'hidden' : '',
            license_managed_notice_class: hideLicenseDetail ? '' : 'hidden',
            license_managed_notice_text: !isGlobalAdmin ? i18n.superadmin_only_commercial_notice : (i18n.settings?.agency_notice || 'Managed by Agency'),
            license_status_badge_class: licenseBadgeClass,
            license_status_text: licenseStatusText,
            cfa_operator_badge_class: isGlobalAdmin ? cfaOperatorBadgeClass : 'hidden',
            cfa_operator_icon: cfaOperatorIcon,
            cfa_operator_text: cfaOperatorText,
            whitelabel_section_class: showWhitelabelSection ? '' : 'hidden',
            wl_readonly_attr: isOemEnforced ? 'readonly' : '',
            wl_enforced_badge_class: isOemEnforced ? '' : 'hidden',
            wl_brand_name: whitelabel.brand_name || whitelabel.system_title || '',
            wl_system_title: whitelabel.system_title || whitelabel.brand_name || '',
            wl_provider_name: whitelabel.provider_name || whitelabel.brand_name || site.name || '',
            wl_logo_url: whitelabel.logo_url || '',
            wl_favicon_url: whitelabel.favicon_url || '',
            wl_login_banner_url: whitelabel.login_banner_url || '',
            wl_support_url: whitelabel.support_url || '',
            wl_copyright: whitelabel.copyright_text || whitelabel.copyright || settings.copyright || '',
            wl_whitelabel_present: showWhitelabelSection ? '1' : '0',
            wl_hide_powered_by_checked: (whitelabel.hide_powered_by || whitelabel.remove_powered_by) ? 'checked' : '',
            wl_disabled_attr: isOemEnforced ? 'disabled' : ''
        }, i18n)
        : '';

    const webColorPickerModalHtml = renderTemplate(webColorPickerTemplate, {
        default_color: currentPrimaryColor || '#10b981',
    }, i18n);

    const currentTimezone = normalizeTimezoneOptionValue(settings.timezone || 'UTC');
    const activeTz = SUPPORTED_TIMEZONES.find(t => t.value === currentTimezone) || SUPPORTED_TIMEZONES.find(t => t.value === 'UTC') || SUPPORTED_TIMEZONES[0];
    const tzDisplayLabel = locale === 'en-US' ? activeTz.labelEn : activeTz.labelZh;
    const timezoneOptionsHtml = SUPPORTED_TIMEZONES.map(tz => {
        const label = locale === 'en-US' ? tz.labelEn : tz.labelZh;
        return `<div data-value="${tz.value}" data-label="${label}" class="w-opt">${label}</div>`;
    }).join('');

    const currentDefaultTemplateId = String(settings.default_template_page_id || '').trim();
    const selectableArticleTemplates = (props.articleTemplatePages || []).filter(
        tp => !tp.status || tp.status === 'published' || tp.id === currentDefaultTemplateId || tp.slug === currentDefaultTemplateId
    );
    const formatTplLabel = (tp: { title: string; slug: string; locale?: string }) =>
        `${tp.title} (/${tp.slug}${tp.locale ? ` · ${tp.locale}` : ''})`;
    const matchedDefaultTemplate = currentDefaultTemplateId
        ? selectableArticleTemplates.find(tp => tp.id === currentDefaultTemplateId || tp.slug === currentDefaultTemplateId)
        : undefined;
    const defaultTemplateDisplayLabel = currentDefaultTemplateId
        ? (matchedDefaultTemplate ? formatTplLabel(matchedDefaultTemplate) : currentDefaultTemplateId)
        : i18n.default_article_template_auto;
    const defaultTemplateOptionsHtml = [
        `<div data-value="" data-label="${escapeHtmlAttr(i18n.default_article_template_auto)}" class="w-opt font-semibold text-[var(--admin-accent-text)]">${escapeHtmlAttr(i18n.default_article_template_auto)}</div>`,
        ...selectableArticleTemplates.map(tp => {
            const label = formatTplLabel(tp);
            return `<div data-value="${escapeHtmlAttr(tp.id)}" data-label="${escapeHtmlAttr(label)}" class="w-opt truncate">${escapeHtmlAttr(label)}</div>`;
        })
    ].join('');

    let commercialEdgeServicesHtml = '';
    let commercialSnapshotCloneHtml = '';
    let commercialApiTokensHtml = '';

    if (!isCommunityEdition) {
        if (props.isSuperAdmin && props.canUseFeature?.('cms:traffic_analytics') && isFeatureEnabled('trafficAnalytics')) {
            const edgeServicesTpl = getCommercialSnippet('settings-edge-services.html', props.commercialVfs);
            if (edgeServicesTpl) {
                commercialEdgeServicesHtml = renderTemplate(edgeServicesTpl, {
                    cf_zone_id: String(settings.cf_zone_id || ''),
                    cf_api_token: '',
                    cf_api_token_placeholder: settings.cf_api_token ? t(locale, 'common.secret_keep_placeholder') : 'CF_Analytics_Read_Token',
                    cf_api_token_clear_class: settings.cf_api_token ? 'flex' : 'hidden'
                }, i18n);
            }
        }

        if (props.isSuperAdmin && props.canUseFeature?.('cms:site_cloner')) {
            const snapshotCloneTpl = getCommercialSnippet('settings-snapshot-clone-card.html', props.commercialVfs);
            if (snapshotCloneTpl) {
                commercialSnapshotCloneHtml = renderTemplate(snapshotCloneTpl, {}, i18n);
            }
        }

        if (props.isSuperAdmin && props.canUseFeature?.('cms:api_token_bridge')) {
            const apiTokensTpl = getCommercialSnippet('settings-api-tokens-card.html', props.commercialVfs);
            if (apiTokensTpl) {
                const patI18nAll = getCommercialManifest<Record<string, Record<string, string>>>('apiTokensProI18n', props.commercialVfs) || {};
                const patDict = patI18nAll[locale] || patI18nAll['en-US'] || patI18nAll['zh-CN'] || {};
                commercialApiTokensHtml = renderTemplate(apiTokensTpl, {
                    ...patDict,
                    pat_i18n_json: safeJsonStringify(patDict),
                    engine_version: ENGINE_CORE_VERSION
                }, i18n);
            }
        }
    }

    const siteDefaultLocale = normalizeLocaleCode(site.default_locale || 'zh-CN') || 'zh-CN';
    const siteSupportedLocales = getSiteSupportedLocales(site);
    const defaultLocaleOptionsHtml = SITE_LOCALE_CATALOG.map(meta => {
        const label = getLocaleDisplayLabel(meta.code, locale);
        const hiddenCls = siteSupportedLocales.includes(meta.code) ? '' : ' hidden';
        return `<div data-value="${escapeHtmlAttr(meta.code)}" data-label="${escapeHtmlAttr(label)}" class="w-opt${hiddenCls}">${escapeHtmlAttr(label)}</div>`;
    }).join('');
    const supportedLocalesCheckboxesHtml = SITE_LOCALE_CATALOG.map(meta => {
        const isChecked = siteSupportedLocales.includes(meta.code);
        const isDefault = meta.code === siteDefaultLocale;
        const label = getLocaleDisplayLabel(meta.code, locale);
        return `<label class="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-surface)] hover:bg-[var(--admin-surface-hover)] text-xs cursor-pointer select-none${isDefault ? ' border-[var(--admin-accent-border)] bg-[var(--admin-accent-soft)]' : ''}">
            <input type="checkbox" data-supported-locale-cb="${escapeHtmlAttr(meta.code)}" value="${escapeHtmlAttr(meta.code)}" ${isChecked ? 'checked' : ''} ${isDefault ? 'disabled' : ''} onchange="window.syncSiteSupportedLocales && window.syncSiteSupportedLocales()" class="rounded accent-[var(--admin-accent)] focus:ring-0" />
            <span class="text-[var(--admin-text)] font-medium">${escapeHtmlAttr(label)}</span>
        </label>`;
    }).join('');

    const vs = props.vaultSecurity;
    let vaultGuardrailHtml = '';
    if (vs && vs.mode === 'db_system_salt') {
        vaultGuardrailHtml = `<div id="settings-vault-guardrail" class="rounded-xl border border-amber-400/60 dark:border-amber-700/70 bg-amber-50/80 dark:bg-amber-950/30 px-4 py-3 flex items-start gap-3">
            <span class="material-symbols-outlined text-[20px] text-amber-600 dark:text-amber-400 shrink-0 mt-0.5">warning</span>
            <div class="min-w-0 flex-1 space-y-0.5">
                <div class="text-xs font-bold text-amber-900 dark:text-amber-200">${escapeHtmlAttr(i18n.vault_fallback_title || t(locale, 'settings.vault_fallback_title'))}</div>
                <div class="text-[11px] text-amber-800/90 dark:text-amber-300/90 leading-relaxed">${escapeHtmlAttr(i18n.vault_fallback_desc || t(locale, 'settings.vault_fallback_desc'))}</div>
            </div>
        </div>`;
    } else if (vs && vs.mode === 'env_session_secret' && vs.legacySaltCount > 0) {
        vaultGuardrailHtml = `<div id="settings-vault-guardrail" class="rounded-xl border border-amber-400/60 dark:border-amber-700/70 bg-amber-50/80 dark:bg-amber-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-start gap-3 min-w-0 flex-1">
                <span class="material-symbols-outlined text-[20px] text-amber-600 dark:text-amber-400 shrink-0 mt-0.5">vpn_key</span>
                <div class="min-w-0 space-y-0.5">
                    <div class="text-xs font-bold text-amber-900 dark:text-amber-200">${escapeHtmlAttr(t(locale, 'settings.vault_legacy_title', { count: vs.legacySaltCount }))}</div>
                    <div class="text-[11px] text-amber-800/90 dark:text-amber-300/90 leading-relaxed">${escapeHtmlAttr(i18n.vault_legacy_desc || t(locale, 'settings.vault_legacy_desc'))}</div>
                </div>
            </div>
            <button type="button" data-site-id="${escapeHtmlAttr(site.id || '')}" onclick="window.reencryptVaultSecrets && window.reencryptVaultSecrets(this)" class="h-8 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors">
                <span class="material-symbols-outlined text-[15px]">vpn_key</span>
                <span>${escapeHtmlAttr(i18n.vault_reencrypt_btn || t(locale, 'settings.vault_reencrypt_btn'))}</span>
            </button>
        </div>`;
    }

    const pageHtml = renderTemplate(settingsTemplate, {
        vault_guardrail_html: vaultGuardrailHtml,
        slot_settings_commercial_tab_btn: commercialTabBtnHtml,
        slot_settings_commercial_tab_panel: commercialTabPanelHtml,
        slot_commercial_edge_services: commercialEdgeServicesHtml,
        slot_commercial_snapshot_clone_card: commercialSnapshotCloneHtml,
        slot_commercial_api_tokens_card: commercialApiTokensHtml,
        ecosystem_tab_class: '',
        ecosystem_token_quota_label: t(locale, 'settings.eco_tokens_quota', {
            count: (props.ecosystemTokens || []).length,
            max: MAX_ECOSYSTEM_TOKENS_PER_SITE
        }),
        ecosystem_tokens_html: renderEcosystemTokensListHtml(props.ecosystemTokens || [], locale, site.id || ''),
        backup_tab_class: commercialSnapshotCloneHtml ? '' : 'hidden',
        master_badge_class: (props.masterSiteId && props.masterSiteId === site.id) ? '' : 'hidden',
        switch_master_btn_class: (props.isSuperAdmin && props.masterSiteId && props.masterSiteId !== site.id && (!isCFAccessBuildEnabled() || (site.primary_domain && site.primary_domain !== '*'))) ? '' : 'hidden',
        is_cfa_enabled: isCFAccessBuildEnabled() ? 'true' : 'false',
        primary_domain: site.primary_domain || DEFAULT_DEV_HOST,
        site_id: site.id || '',
        site_name: site.name || '',
        brand_name: settings.brand_name || '',
        site_subtitle: settings.subtitle || '',
        default_locale: siteDefaultLocale,
        locale_display_label: getLocaleDisplayLabel(siteDefaultLocale, locale),
        default_locale_options_html: defaultLocaleOptionsHtml,
        supported_locales_csv: siteSupportedLocales.join(','),
        supported_locales_checkboxes_html: supportedLocalesCheckboxesHtml,
        current_timezone: currentTimezone,
        timezone_display_label: tzDisplayLabel,
        timezone_options_html: timezoneOptionsHtml,
        logo_url: settings.logo_url || '',
        favicon_url: settings.favicon_url || '',
        copyright: settings.copyright || '',
        site_mode: currentSiteMode,
        site_mode_label: siteModeLabels[currentSiteMode] || siteModeLabels.standard,
        internal_panel_class: currentSiteMode === 'internal' ? '' : 'hidden',
        internal_status: String(currentInternalStatus),
        internal_status_label: internalStatusLabels[String(currentInternalStatus)] || internalStatusLabels['503'],
        internal_redirect_class: (currentInternalStatus === 301 || currentInternalStatus === 302) ? '' : 'hidden',
        internal_301_warning_class: currentInternalStatus === 301 ? '' : 'hidden',
        internal_page_class: (currentInternalStatus === 503 || currentInternalStatus === 404) ? '' : 'hidden',
        internal_redirect_url: internalCfg.redirect_url || '',
        internal_page_title: internalCfg.title || '',
        internal_page_message: internalCfg.message || '',
        canonical_redirect_status: String(currentCanonicalRedirectStatus),
        canonical_redirect_status_label: currentCanonicalRedirectStatus === 301 ? i18n.canonical_redirect_301 : i18n.canonical_redirect_302,
        canonical_301_warning_class: currentCanonicalRedirectStatus === 301 ? '' : 'hidden',
        route_source_of_truth_checked: currentRouteSourceOfTruth ? 'checked' : '',
        force_https_checked: currentForceHttps ? 'checked' : '',
        edge_swr_ttl_seconds: currentEdgeSwrTtl,
        edge_swr_ttl_label: edgeSwrTtlLabels[currentEdgeSwrTtl] || edgeSwrTtlLabels['0'],
        edge_zero_d1_ttl_seconds: currentEdgeZeroD1Ttl,
        edge_zero_d1_ttl_label: edgeZeroD1TtlLabels[currentEdgeZeroD1Ttl] || edgeZeroD1TtlLabels['60'],
        cdn_s_maxage_seconds: currentCdnSMaxAge,
        cdn_s_maxage_label: cdnSMaxAgeLabels[currentCdnSMaxAge] || cdnSMaxAgeLabels['60'],
        current_seo_feed_mode: currentSeoFeedMode,
        seo_feed_mode_label: seoFeedModeLabels[currentSeoFeedMode] || seoFeedModeLabels.full,
        current_seo_feed_limit: currentSeoFeedLimit,
        seo_feed_limit_label: seoFeedLimitLabels[currentSeoFeedLimit] || seoFeedLimitLabels['20'],
        sitemap_domain: seo.sitemap_domain || site.primary_domain || '',
        title_template: settings.title_template || '',
        current_robots: currentRobots,
        robots_label: robotsLabels[currentRobots] || currentRobots,
        current_seo_changefreq: currentSeoChangefreq,
        seo_changefreq_label: seoChangefreqLabels[currentSeoChangefreq] || seoChangefreqLabels.weekly,
        robots_txt: site.robots_txt
            ? String(site.robots_txt).replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
            : '',
        robots_txt_placeholder: `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: ${buildAbsoluteUrl('/sitemap.xml', site.primary_domain || DEFAULT_DEV_HOST)}`,
        description: seo.description || '',
        seo_keywords: Array.isArray(seo.keywords)
            ? seo.keywords.map((k: any) => String(k || '').trim()).filter(Boolean).join(', ')
            : (typeof seo.keywords === 'string' ? seo.keywords.trim() : ''),
        og_image: seo.og_image || '',
        og_use_first_image_checked: seo.og_use_first_image ? 'checked' : '',
        current_theme_mode: currentThemeMode,
        theme_mode_label: themeModeLabels[currentThemeMode] || themeModeLabels.system,
        default_template_page_id: currentDefaultTemplateId,
        default_template_display_label: defaultTemplateDisplayLabel,
        default_template_options_html: defaultTemplateOptionsHtml,
        current_primary_color: currentPrimaryColor,
        current_primary_color_swatch: currentPrimaryColor || '#2563eb',
        current_primary_color_dark: currentPrimaryColorDark,
        current_primary_color_dark_swatch: currentPrimaryColorDark || currentPrimaryColor || '#2563eb',
        footer_links: appearance.footer_links || '',
        google_analytics_id: seo.ga_id || '',
        google_site_verification: seo.google_site_verification || '',
        seo_indexnow_key: seo.indexnow_key || '',
        current_form_inbox_mode: currentFormInboxMode,
        form_inbox_mode_label: formInboxLabels[currentFormInboxMode] || formInboxLabels.fallback,
        cf_zone_id: String(settings.cf_zone_id || ''),
        cf_api_token: '',
        cf_api_token_placeholder: settings.cf_api_token ? t(locale, 'common.secret_keep_placeholder') : 'CF_Analytics_Read_Token',
        cf_api_token_clear_class: settings.cf_api_token ? 'flex' : 'hidden',
        dirty_stats_label: t(locale, 'settings.dirty_stats_label', { total: props.routeStats?.total ?? 0, dirty: props.routeStats?.dirty ?? 0 }),
        web_color_picker_modal: webColorPickerModalHtml
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            clientI18nSections={['settings']}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
