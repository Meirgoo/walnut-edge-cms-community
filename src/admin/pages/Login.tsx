import { html, raw } from 'hono/html';
import { renderTemplate, fetchAsset, getAdminI18nSlice, getInlineI18nScript, SUPPORTED_LOCALES, renderLocaleOptions, escapeHtmlAttr, sanitizeUrlAttr } from '../../engine';

export const LoginPage = async (props: { error?: string; cfEmail?: string; cfEnabled?: boolean; locale?: string; systemTitle?: string; providerName?: string; logoUrl?: string; faviconUrl?: string; isCustomWhitelabel?: boolean }) => {
    const locale = props.locale || 'zh-CN';
    const i18n = getAdminI18nSlice(locale, ['login', 'common']);
    const systemTitle = props.systemTitle || i18n.system_title || i18n.powered_by_brand || 'Walnut Edge CMS';
    const providerName = props.providerName || i18n.provider_name || i18n.powered_by_brand || 'Walnut Edge CMS';
    const faviconUrl = sanitizeUrlAttr(props.faviconUrl || '/favicon.ico');
    const rawLogoUrl = props.logoUrl || (props.isCustomWhitelabel ? '' : '/shared/logo.png');
    const effectiveLogoUrl = rawLogoUrl ? sanitizeUrlAttr(rawLogoUrl) : '';
    const loginLogoHtml = effectiveLogoUrl && effectiveLogoUrl !== '#blocked'
        ? `<img src="${effectiveLogoUrl}" class="w-8 h-8 object-contain rounded-lg shrink-0" alt="Logo" />`
        : '';

    const loginTemplate = await fetchAsset('/auth/pages/login.html');

    const brandReplacement = props.systemTitle && props.systemTitle !== 'Walnut Edge CMS' && props.systemTitle !== 'Walnut CMS'
        ? props.systemTitle
        : (providerName && providerName !== 'Walnut Edge CMS' && providerName !== 'Walnut CMS' ? providerName : undefined);
    const inlineI18nScript = getInlineI18nScript(locale, { login: i18n.login || {}, common: i18n.common || {} }, brandReplacement);

    let pageHtml = renderTemplate(loginTemplate, {
        locale,
        login_locale_options_html: renderLocaleOptions(locale),
        system_title: escapeHtmlAttr(systemTitle),
        provider_name: escapeHtmlAttr(providerName),
        favicon_url: escapeHtmlAttr(faviconUrl),
        login_logo_html: loginLogoHtml,
        cf_block_class: (props.cfEnabled || props.cfEmail) ? '' : 'hidden',
        cf_email: escapeHtmlAttr(props.cfEmail || ''),
        cf_email_class: props.cfEmail ? '' : 'hidden',
        error: escapeHtmlAttr(props.error || ''),
        locale_zh_selected: locale === 'zh-CN' ? 'selected' : '',
        locale_en_selected: locale === 'en-US' ? 'selected' : '',
        locale_zh_label: SUPPORTED_LOCALES['zh-CN'] || '',
        locale_en_label: SUPPORTED_LOCALES['en-US'] || 'English',
        inline_i18n_script: 'WALNUT_INLINE_I18N_PLACEHOLDER'
    }, i18n);

    pageHtml = pageHtml.replace('WALNUT_INLINE_I18N_PLACEHOLDER', () => inlineI18nScript);

    return html`${raw(pageHtml)}`;
};
