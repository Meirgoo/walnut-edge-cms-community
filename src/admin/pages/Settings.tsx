import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser } from '../../engine';
import { renderTemplate, fetchAsset, getAdminI18nSlice, t, SUPPORTED_TIMEZONES, SITE_LOCALE_CATALOG, getSiteSupportedLocales, getLocaleDisplayLabel, normalizeLocaleCode, normalizeSitemapChangefreq, normalizeTimezoneOptionValue, DEFAULT_DEV_HOST, buildAbsoluteUrl, resolveSiteBrandInfo, resolveSiteThemeConfig, parseJson, getCommercialSnippet, getCommercialManifest, getSharedPluginEngine, isFeatureEnabled, sanitizeHexColor, isCFAccessBuildEnabled, escapeHtmlAttr } from '../../engine';

export const SettingsPage = async (props: {
    site: Site;
    sites: Site[];
    currentSiteId: string;
    masterSiteId?: string;
    articleTemplatePages?: Array<{ id: string; title: string; slug: string; locale?: string; status?: string }>;
    routeStats?: { total: number; dirty: number };
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    hasRootAccess?: boolean;
    canUseFeature?: (feature?: string) => boolean;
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
    const currentBrandColor = themeCfg.brand_color || appearance.brand_color || '#10b981';
    const currentPrimaryColor = sanitizeHexColor(themeCfg.primary_color);
    const currentPrimaryColorDark = sanitizeHexColor(themeCfg.primary_color_dark);

    const currentSiteMode = (settings.site_mode === 'internal' || settings.site_mode === 'maintenance' || routing.maintenance_mode === 1)
        ? 'internal'
        : 'standard';
    const internalCfg = settings.internal || {};
    const currentInternalStatus = Number(internalCfg.status_code || 503);
    const currentCanonicalRedirectStatus = Number(routing.canonical_redirect_status) === 301 ? 301 : 302;
    const currentRouteSourceOfTruth = routing.route_source_of_truth !== false;
    const currentThemeMode = themeCfg.theme_mode || appearance.theme_mode || 'system';
    const currentRobots = seo.robots || settings.robots_control || 'index, follow';
    const currentSeoChangefreq = normalizeSitemapChangefreq(seo.changefreq, 'weekly');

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

    const [settingsTemplate, webColorPickerTemplate, commercialTabBtnTpl, commercialTabPanelTpl] = await Promise.all([
        fetchAsset('/admin/pages/settings.html'),
        fetchAsset('/admin/modals/web-color-picker-modal.html'),
        isCommunityEdition ? Promise.resolve('') : fetchAsset('/admin/snippets/settings-commercial-tab-btn.html'),
        isCommunityEdition ? Promise.resolve('') : fetchAsset('/admin/snippets/settings-commercial-tab-panel.html')
    ]);

    const brandInfo = resolveSiteBrandInfo(site);
    const whitelabel = brandInfo.effectiveWhitelabel || settings.whitelabel || {};
    const licenseKey = (site as any).license_key || settings.license_key || '';
    const hasLicense = Boolean(licenseKey) || isCommercial;
    const isOemEnforced = brandInfo.oemMode === 'enforced';
    const hideLicenseDetail = brandInfo.hideLicenseDetail;
    const showWhitelabelSection = canWhitelabel || brandInfo.hasStickyWhitelabel;

    const licenseBadgeClass = hasLicense
        ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] border border-[var(--admin-accent-border)]'
        : 'bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] border border-[var(--admin-border)]';
    const licenseStatusText = hideLicenseDetail
        ? (i18n.settings?.agency_notice || '✨ Managed by Agency')
        : (hasLicense ? i18n.license_status_active : i18n.license_status_community);

    const commercialTabBtnHtml = (!isCommunityEdition && commercialTabBtnTpl)
        ? renderTemplate(commercialTabBtnTpl, {}, i18n)
        : '';
    const commercialTabPanelHtml = (!isCommunityEdition && commercialTabPanelTpl)
        ? renderTemplate(commercialTabPanelTpl, {
            license_key: hideLicenseDetail ? '' : licenseKey,
            license_detail_editor_class: hideLicenseDetail ? 'hidden' : '',
            license_managed_notice_class: hideLicenseDetail ? '' : 'hidden',
            license_status_badge_class: licenseBadgeClass,
            license_status_text: licenseStatusText,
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
            wl_copyright: whitelabel.copyright_text || whitelabel.copyright || settings.copyright || ''
        }, i18n)
        : '';

    const webColorPickerModalHtml = renderTemplate(webColorPickerTemplate, {
        brand_color: currentBrandColor,
    }, i18n);

    const currentTimezone = normalizeTimezoneOptionValue(settings.timezone || '+08:00');
    const activeTz = SUPPORTED_TIMEZONES.find(t => t.value === currentTimezone) || SUPPORTED_TIMEZONES.find(t => t.value === '+08:00') || SUPPORTED_TIMEZONES[0];
    const tzDisplayLabel = locale === 'en-US' ? activeTz.labelEn : activeTz.labelZh;
    const timezoneOptionsHtml = SUPPORTED_TIMEZONES.map(tz => {
        const label = locale === 'en-US' ? tz.labelEn : tz.labelZh;
        return `<div data-value="${tz.value}" data-label="${label}" class="px-3 py-2 hover:bg-[var(--admin-surface-hover)] cursor-pointer text-[var(--admin-text)]">${label}</div>`;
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
        `<div data-value="" data-label="${escapeHtmlAttr(i18n.default_article_template_auto)}" class="px-3 py-2 hover:bg-[var(--admin-surface-hover)] cursor-pointer font-semibold text-[var(--admin-accent-text)]">${escapeHtmlAttr(i18n.default_article_template_auto)}</div>`,
        ...selectableArticleTemplates.map(tp => {
            const label = formatTplLabel(tp);
            return `<div data-value="${escapeHtmlAttr(tp.id)}" data-label="${escapeHtmlAttr(label)}" class="px-3 py-2 hover:bg-[var(--admin-surface-hover)] cursor-pointer text-[var(--admin-text)] truncate">${escapeHtmlAttr(label)}</div>`;
        })
    ].join('');

    let commercialEdgeServicesHtml = '';
    let commercialSnapshotCloneHtml = '';
    let commercialApiTokensHtml = '';

    if (isCommercial) {
        if (isFeatureEnabled('trafficAnalytics')) {
            const edgeServicesTpl = getCommercialSnippet('settings-edge-services.html');
            if (edgeServicesTpl) {
                commercialEdgeServicesHtml = renderTemplate(edgeServicesTpl, {
                    form_webhook_url: settings.form_webhook_url || '',
                    cf_zone_id: settings.cf_zone_id || '',
                    cf_api_token: settings.cf_api_token ? '••••••••' : ''
                }, i18n);
            }
        }

        if (props.isSuperAdmin) {
            const snapshotCloneTpl = getCommercialSnippet('settings-snapshot-clone-card.html');
            if (snapshotCloneTpl) {
                commercialSnapshotCloneHtml = renderTemplate(snapshotCloneTpl, {}, i18n);
            }

            const apiTokensTpl = getCommercialSnippet('settings-api-tokens-card.html');
            if (apiTokensTpl) {
                const patI18nMap = getCommercialManifest<Record<string, any>>('apiTokensProI18n') || {};
                const patLocaleDict = patI18nMap[locale] || patI18nMap['zh-CN'] || {};
                commercialApiTokensHtml = renderTemplate(apiTokensTpl, {
                    ...patLocaleDict,
                    pat_i18n_json: JSON.stringify(patLocaleDict).replace(/</g, '\\u003c')
                }, i18n);
            }
        }
    }

    const siteDefaultLocale = normalizeLocaleCode(site.default_locale || 'zh-CN') || 'zh-CN';
    const siteSupportedLocales = getSiteSupportedLocales(site);
    const defaultLocaleOptionsHtml = SITE_LOCALE_CATALOG.map(meta => {
        const label = getLocaleDisplayLabel(meta.code, locale);
        const hiddenCls = siteSupportedLocales.includes(meta.code) ? '' : ' hidden';
        return `<div data-value="${escapeHtmlAttr(meta.code)}" data-label="${escapeHtmlAttr(label)}" class="px-3 py-2 hover:bg-[var(--admin-chrome)] cursor-pointer text-[var(--admin-text)]${hiddenCls}">${escapeHtmlAttr(label)}</div>`;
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

    const pageHtml = renderTemplate(settingsTemplate, {
        slot_settings_commercial_tab_btn: commercialTabBtnHtml,
        slot_settings_commercial_tab_panel: commercialTabPanelHtml,
        slot_commercial_edge_services: commercialEdgeServicesHtml,
        slot_commercial_snapshot_clone_card: commercialSnapshotCloneHtml,
        slot_commercial_api_tokens_card: commercialApiTokensHtml,
        // Hide Ecosystem & API settings tab while the companion reader integration is pending.
        ecosystem_tab_class: 'hidden',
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
        supported_locales_csv: escapeHtmlAttr(siteSupportedLocales.join(',')),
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
        sitemap_domain: seo.sitemap_domain || settings.sitemap_domain || site.primary_domain || '',
        title_template: settings.title_template || '',
        current_robots: currentRobots,
        robots_label: robotsLabels[currentRobots] || currentRobots,
        current_seo_changefreq: currentSeoChangefreq,
        seo_changefreq_label: seoChangefreqLabels[currentSeoChangefreq] || seoChangefreqLabels.weekly,
        robots_txt: site.robots_txt
            ? String(site.robots_txt).replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
            : `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: ${buildAbsoluteUrl('/sitemap.xml', site.primary_domain || DEFAULT_DEV_HOST)}`,
        description: seo.description || settings.description || '',
        seo_keywords: Array.isArray(seo.keywords)
            ? seo.keywords.map((k: any) => String(k || '').trim()).filter(Boolean).join(', ')
            : (typeof seo.keywords === 'string' ? seo.keywords.trim() : ''),
        og_image: seo.og_image || '',
        og_use_first_image_checked: seo.og_use_first_image ? 'checked' : '',
        current_theme_mode: currentThemeMode,
        theme_mode_label: themeModeLabels[currentThemeMode] || themeModeLabels.system,
        current_default_template_id: escapeHtmlAttr(currentDefaultTemplateId),
        default_template_display_label: escapeHtmlAttr(defaultTemplateDisplayLabel),
        default_template_options_html: defaultTemplateOptionsHtml,
        current_brand_color: currentBrandColor,
        current_primary_color: currentPrimaryColor,
        current_primary_color_swatch: currentPrimaryColor || '#2563eb',
        current_primary_color_dark: currentPrimaryColorDark,
        current_primary_color_dark_swatch: currentPrimaryColorDark || currentPrimaryColor || '#2563eb',
        footer_links: appearance.footer_links || '',
        pro_script_badge_class: 'hidden',
        google_analytics_id: seo.ga_id || '',
        google_site_verification: seo.google_site_verification || '',
        footer_scripts_class: '',
        footer_scripts: seo.footer_scripts || '',
        form_webhook_url: settings.form_webhook_url || '',
        cf_zone_id: settings.cf_zone_id || '',
        cf_api_token: settings.cf_api_token ? '••••••••' : '',
        dirty_stats_label: escapeHtmlAttr(t(locale, 'settings.dirty_stats_label', { total: props.routeStats?.total ?? 0, dirty: props.routeStats?.dirty ?? 0 })),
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
