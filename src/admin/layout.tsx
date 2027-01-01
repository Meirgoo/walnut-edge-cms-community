import { html, raw } from 'hono/html';
import type { AuthenticatedUser, Site } from '../engine/types';
import { type CommercialVfsBundle, getCommercialSnippet } from '../engine/core/crypto/vault';
import { fetchAsset } from '../engine/core/assets';
import { renderTemplate } from '../engine/render/template';
import { getAdminI18nSlice, getClientJsI18nSlice, SUPPORTED_LOCALES, t, getInlineI18nScript, getUserTimezone, formatTimezoneOffsetLabel } from '../engine/core/i18n';
import { resolveSiteBrandInfo } from '../engine/core/dal/sites.dal';
import { parseJson, escapeHtml, escapeHtmlAttr, sanitizeUrlAttr } from '../engine/core/utils';
import { buildAbsoluteUrl, normalizeHostKey, isLocalHost } from '../engine/core/url';
import { ENGINE_CORE_VERSION, isFeatureEnabled } from '../engine/kernel';
import { STATIC_ASSET_VERSIONS } from '../shared/asset-versions';

const CACHED_STATIC_ASSET_VERSIONS_JSON = JSON.stringify(STATIC_ASSET_VERSIONS);

export interface AdminLayoutProps {
    title: string;
    children: any;
    sites?: Site[];
    currentSiteId?: string;
    requestHost?: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    licenseResult?: any;
    commercialVfs?: CommercialVfsBundle | null;
    locale?: string;
    autoClaimedDomain?: string;
    clientI18nSections?: string[];
    hideMobileTopbar?: boolean;
    csrfToken?: string;
}

export const AdminLayout = async (props: AdminLayoutProps) => {
    const locale = props.locale || 'zh-CN';
    const sites = props.sites || [];
    const currentSite = sites.find(s => s.id === props.currentSiteId) || sites[0];
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const i18n = getAdminI18nSlice(locale, 'nav');

    const [
        adminLayoutTemplate,
        adminSidebarTemplate,
        siteSwitcherTemplate,
        siteOptionTemplate
    ] = await Promise.all([
        fetchAsset('/admin/layouts/admin-layout.html'),
        fetchAsset('/admin/navigation/admin-sidebar.html'),
        fetchAsset('/admin/navigation/site-switcher.html'),
        fetchAsset('/admin/snippets/site-option-item.html')
    ]);

    const siteOptionsHtml = sites.map(s => {
        const isActive = s.id === currentSite?.id;
        return renderTemplate(siteOptionTemplate, {
            site_id: s.id,
            site_name: s.name || '',
            primary_domain: s.primary_domain || '',
            dot_class: isActive ? 'bg-[var(--admin-accent)]' : 'bg-[var(--admin-border)]',
            active_class: isActive ? 'bg-[var(--admin-accent-soft)] text-[var(--admin-accent-text)] font-semibold' : '',
        });
    }).join('');

    const activeSiteBlock = renderTemplate(siteSwitcherTemplate, {
        active_site_label: t(locale, 'dashboard.focus_site'),
        current_site_id: currentSite?.id || '',
        current_site_name: currentSite?.name || i18n.default_site,
        dropdown_arrow_class: (props.isSuperAdmin || sites.length > 1) ? '' : 'hidden',
        site_options_html: siteOptionsHtml,
        new_site_wizard_class: props.isSuperAdmin ? '' : 'hidden',
    }, i18n);

    let commercialSidebarMenuHtml = '';
    if (isCommercial) {
        const commercialSidebarTpl = getCommercialSnippet('sidebar-menu-item.html', props.commercialVfs);
        if (commercialSidebarTpl) {
            commercialSidebarMenuHtml = renderTemplate(commercialSidebarTpl, {
                wiki_nav_class: '',
                logs_nav_class: '',
                webhooks_nav_class: '',
            }, i18n);
        }
    }

    const brandInfo = resolveSiteBrandInfo(currentSite, undefined, undefined, props.licenseResult);
    const systemTitle = brandInfo.hasStickyWhitelabel
        ? brandInfo.systemTitle
        : (currentSite?.name ? `${currentSite.name} Admin` : (i18n.nav_title || 'Content Management System'));
    const providerName = brandInfo.providerName;
    const customFavicon = sanitizeUrlAttr(brandInfo.faviconUrl || '/favicon.ico');
    const rawLogoUrl = brandInfo.logoUrl || (brandInfo.isCustomWhitelabel ? '' : '/shared/logo.png');
    const effectiveAdminLogoUrl = rawLogoUrl ? sanitizeUrlAttr(rawLogoUrl) : '';
    const brandLogoHtml = effectiveAdminLogoUrl && effectiveAdminLogoUrl !== '#blocked'
        ? `<img src="${effectiveAdminLogoUrl}" class="h-6 w-6 object-contain rounded shrink-0 mr-1.5" alt="Logo" />`
        : '';
    const collapsedBrandHtml = effectiveAdminLogoUrl && effectiveAdminLogoUrl !== '#blocked'
        ? `<img src="${effectiveAdminLogoUrl}" class="w-5 h-5 object-contain" alt="Logo" />`
        : escapeHtml((brandInfo.hasStickyWhitelabel ? (brandInfo.effectiveWhitelabel?.brand_name || brandInfo.effectiveWhitelabel?.system_title || 'CMS') : 'Walnut Edge').slice(0, 1).toUpperCase());
    const supportLabel = t(locale, 'common.contact_support') || 'Contact Support';
    const safeSupportUrl = brandInfo.supportUrl ? sanitizeUrlAttr(brandInfo.supportUrl) : '';
    const supportLinkHtml = safeSupportUrl && safeSupportUrl !== '#blocked'
        ? `<a href="${safeSupportUrl}" target="_blank" rel="noopener noreferrer" class="sidebar-item flex items-center px-2.5 py-1.5 rounded-lg text-[13px] font-medium text-[var(--admin-accent-text)] hover:bg-[var(--admin-hover)] transition group whitespace-nowrap" title="${escapeHtmlAttr(supportLabel)}"><span class="icon material-symbols-outlined text-[18px] mr-2.5 text-[var(--admin-accent-text)] shrink-0">support_agent</span><span class="sidebar-text truncate">${escapeHtml(supportLabel)}</span></a>`
        : '';

    const sidebarBrandTitle = brandInfo.hasStickyWhitelabel
        ? (brandInfo.effectiveWhitelabel?.brand_name || brandInfo.effectiveWhitelabel?.system_title || 'CMS')
        : 'Walnut Edge';
    const SIDEBAR_SHORT_LOCALE_LABELS: Record<string, string> = {
        'zh-CN': t(locale, 'nav.locale_short_zh'),
        'en-US': t(locale, 'nav.locale_short_en')
    };
    const sidebarLocaleOptionsHtml = Object.entries(SUPPORTED_LOCALES).map(([val, label]) =>
        `<option value="${val}" ${val === locale ? 'selected' : ''}>${SIDEBAR_SHORT_LOCALE_LABELS[val] || label}</option>`
    ).join('');

    const userMetaObj = parseJson<Record<string, any>>((props.currentUser as any)?.metadata, {});
    const userHasExplicitTz = Boolean(userMetaObj && userMetaObj.timezone);
    const userTimezone = getUserTimezone(props.currentUser, currentSite);
    const userTzOffset = formatTimezoneOffsetLabel(userTimezone);

    const currentDomain = currentSite?.primary_domain || '';
    const hasCustomDomain = Boolean(currentDomain && currentDomain !== '*' && !isLocalHost(currentDomain));
    // Sidebar preview always opens on the current admin origin so edge_session & edge_active_site cookies apply directly.
    const previewSiteUrl = '/?preview=1';
    const liveSiteUrl = sanitizeUrlAttr(hasCustomDomain ? buildAbsoluteUrl('/', currentDomain) : '/');
    const normTargetHost = normalizeHostKey(currentDomain);
    const normReqHost = normalizeHostKey(props.requestHost || '');
    const isCrossSiteManaging = Boolean(hasCustomDomain && normReqHost && normTargetHost && normTargetHost !== normReqHost);
    const crossSiteBannerHtml = isCrossSiteManaging
        ? `<div id="cross-site-admin-banner" class="px-4 py-2 bg-amber-500/15 border-b border-amber-500/30 text-amber-800 dark:text-amber-300 text-xs font-semibold flex items-center justify-between gap-3 shrink-0"><div class="flex items-center space-x-2 min-w-0"><span class="material-symbols-outlined text-[16px] shrink-0">swap_horiz</span><span class="truncate">${escapeHtml(t(locale, 'nav.cross_site_managing', { name: currentSite?.name || '', domain: currentDomain }))}</span></div><a href="${liveSiteUrl}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-bold underline shrink-0 hover:opacity-80">${escapeHtml(t(locale, 'nav.visit_live_site'))} ↗</a></div>`
        : '';
    const mobileTopbarHtml = props.hideMobileTopbar
        ? ''
        : `<header id="mobile-admin-topbar" class="md:hidden h-[52px] bg-[var(--admin-chrome)] border-b border-[var(--admin-border)] px-3 flex items-center justify-between gap-2 shrink-0 z-20"><div class="flex items-center gap-2 min-w-0 flex-1"><button type="button" id="mobile-admin-menu-btn" onclick="window.toggleMobileSidebarDrawer && window.toggleMobileSidebarDrawer()" class="w-btn-icon !w-9 !h-9" title="${escapeHtmlAttr(i18n.toggle_collapse || '')}"><span class="material-symbols-outlined text-[20px]">menu</span></button><div class="min-w-0 flex items-center gap-1.5"><span class="text-sm font-semibold text-[var(--admin-text)] truncate">${escapeHtml(props.title || systemTitle)}</span><span class="text-[var(--admin-border)] text-xs shrink-0">·</span><span class="text-xs font-medium text-[var(--admin-text-muted)] truncate max-w-[110px] shrink-0">${escapeHtml(currentSite?.name || '')}</span></div></div><div class="flex items-center gap-1 shrink-0"><button type="button" id="mobile-quick-action-btn" class="w-btn-icon !w-9 !h-9" title="${escapeHtmlAttr(t(locale, 'quick_actions.fab_title') || '')}"><span class="material-symbols-outlined text-[18px]">bolt</span></button><a href="${previewSiteUrl}" target="_blank" rel="noopener noreferrer" class="w-btn-icon !w-9 !h-9" title="${escapeHtmlAttr(i18n.preview_site || '')}"><span class="material-symbols-outlined text-[18px]">open_in_new</span></a></div></header>`;

    const sidebarHtml = renderTemplate(adminSidebarTemplate, {
        system_title: systemTitle,
        nav_title: systemTitle,
        preview_site_url: previewSiteUrl,
        sidebar_brand_title: sidebarBrandTitle,
        sidebar_brand_initial: sidebarBrandTitle.slice(0, 1).toUpperCase(),
        collapsed_brand_html: collapsedBrandHtml,
        active_site_initial: (currentSite?.name || 'S').slice(0, 1).toUpperCase(),
        active_site_name: currentSite?.name || '',
        topology_nav_class: isFeatureEnabled('topology') ? '' : 'hidden',
        brand_logo_html: brandLogoHtml,
        support_link_html: supportLinkHtml,
        superadmin_badge_class: props.isSuperAdmin ? '' : 'hidden',
        active_site_block: activeSiteBlock,
        slot_commercial_sidebar_menu: commercialSidebarMenuHtml,
        audit_nav_class: '',
        tasks_nav_class: '',
        engine_version: ENGINE_CORE_VERSION,
        user_timezone: userTimezone,
        user_tz_offset: userTzOffset,
        user_has_explicit_tz: userHasExplicitTz ? 'true' : 'false',
        sidebar_locale_options_html: sidebarLocaleOptionsHtml,
        user_email: props.currentUser?.email || props.currentUser?.username || '',
        username: props.currentUser?.username || 'Admin',
        user_initial: (props.currentUser?.username || props.currentUser?.email || 'A').slice(0, 1).toUpperCase(),
    }, i18n);

    const brandReplacement = brandInfo.hasStickyWhitelabel
        ? (brandInfo.systemTitle || brandInfo.effectiveWhitelabel?.brand_name || 'CMS')
        : undefined;
    const clientSections = props.clientI18nSections || [];
    const clientSlice = getClientJsI18nSlice(locale, clientSections);
    if (!isCommercial && clientSlice.pages && typeof clientSlice.pages === 'object') {
        // Keep commercial bulk-landing strings out of Community client i18n JSON.
        clientSlice.pages = Object.fromEntries(
            Object.entries(clientSlice.pages).filter(([k]) => !k.startsWith('bl_') && !k.startsWith('bulk_landing_'))
        );
    }
    const inlineI18nScript = getInlineI18nScript(locale, clientSlice, brandReplacement);

    let layoutHtml = renderTemplate(adminLayoutTemplate, {
        locale,
        title: props.title,
        system_title: systemTitle,
        provider_name: providerName,
        favicon_url: customFavicon,
        csrf_token: props.csrfToken || '',
        nav_title: systemTitle,
        current_site_id: currentSite?.id || props.currentSiteId || '',
        auto_claimed_domain: props.autoClaimedDomain || '',
        user_timezone: userTimezone,
        asset_versions_json: CACHED_STATIC_ASSET_VERSIONS_JSON,
        cross_site_banner_html: crossSiteBannerHtml,
        mobile_topbar_html: mobileTopbarHtml,
        sidebar: 'WALNUT_SIDEBAR_PLACEHOLDER',
        children: 'WALNUT_CHILDREN_PLACEHOLDER',
        engine_version: ENGINE_CORE_VERSION,
        inline_i18n_script: 'WALNUT_INLINE_I18N_PLACEHOLDER',
        slot_commercial_scripts: isCommercial ? `<script src="/admin/commercial-assets/commercial-admin.js?v=${ENGINE_CORE_VERSION}" defer></script>` : '',
    }, i18n);

    layoutHtml = layoutHtml
        .replace('WALNUT_INLINE_I18N_PLACEHOLDER', () => inlineI18nScript)
        .replace('WALNUT_SIDEBAR_PLACEHOLDER', () => sidebarHtml)
        .replace('WALNUT_CHILDREN_PLACEHOLDER', () => String(props.children));

    return html`${raw(layoutHtml)}`;
};
