import { t } from '../i18n';
import { inspectSpecialRouteRule } from '../../../shared/content-rules';

export interface SpecialRouteCheckResult {
    normPath: string;
    level: 'none' | 'warning' | 'forbidden';
    code?: 'HOME_INDEX' | 'CUSTOM_404' | 'CUSTOM_500' | 'CUSTOM_503' | 'RESERVED_SYSTEM';
    message?: string;
}

export function inspectSpecialRoute(
    rawSlugOrPath?: string | null,
    parentSlugOrPath?: string | null,
    locale: string = 'zh-CN',
    extraLocaleCodes?: readonly string[]
): SpecialRouteCheckResult {
    const res = inspectSpecialRouteRule(rawSlugOrPath, parentSlugOrPath, extraLocaleCodes);
    return {
        normPath: res.normPath,
        level: res.level,
        ...(res.code ? { code: res.code } : {}),
        ...(res.i18nKey ? { message: t(locale, res.i18nKey, res.i18nParams) } : {})
    };
}
