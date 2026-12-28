import type { WalnutPlugin, IPluginEngine } from '../types';
import {
    resolveValidAnalyticsId,
    resolveMostRestrictiveRobots,
    buildAnalyticsHeadHtml,
    type SeoTargetEntity,
    type HreflangLink,
    type SeoMetadataPayload,
    extractSmartTdkFromContent,
    sanitizeDirtySeoText,
    SeoPlugin
} from '../render/seo-head';

export {
    resolveValidAnalyticsId,
    resolveMostRestrictiveRobots,
    buildAnalyticsHeadHtml,
    type SeoTargetEntity,
    type HreflangLink,
    type SeoMetadataPayload,
    extractSmartTdkFromContent,
    sanitizeDirtySeoText,
    SeoPlugin
};

export const seoPlugin: WalnutPlugin = {
    name: 'seo:core',
    tier: 'community',
    setup(_engine: IPluginEngine): void {}
};
