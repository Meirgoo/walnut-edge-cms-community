import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import { safeJsonStringify } from '../../engine/core/utils';
import type { Site, AuthenticatedUser } from '../../engine/types';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice } from '../../engine/core/i18n';
import { getCommercialSnippet, getCommercialManifest } from '../../engine/core/crypto/vault';
import { ENGINE_CORE_VERSION } from '../../engine/kernel';

export interface WikiRelationItem {
    source_id?: string;
    source_title: string;
    source_slug: string;
    source_type?: string;
    target_id?: string;
    target_slug: string;
    target_title?: string;
    target_type?: string;
    relation_type: string;
}

export interface WikiNodeItem {
    id: string;
    slug: string;
    title: string;
    type: string;
    layer?: string;
    level?: number;
    path?: string;
    status?: string;
    progress?: string | null;
    summary?: string | null;
    heat?: number;
    is_dirty?: boolean;
    locales?: string[];
    entity_type?: string | null;
    entity_id?: string | null;
    created_at?: string | null;
}

export const AdminWikiGraphPage = async (props: {
    nodes?: WikiNodeItem[];
    relations: WikiRelationItem[];
    sites: Site[];
    currentSiteId: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    commercialVfs?: any;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const canTopologyPro = props.canUseFeature ? props.canUseFeature('cms:topology') : false;
    const allNodes = props.nodes || [];
    const relations = props.relations || [];
    const payloadJson = safeJsonStringify({ nodes: allNodes, relations });
    const i18n = getAdminI18nSlice(locale, 'wiki');

    const graphTemplate = await fetchAsset('/admin/pages/admin-wiki-graph.html');
    const proI18nMap = canTopologyPro ? (getCommercialManifest<Record<string, any>>('topologyProI18n', props.commercialVfs) || {}) : {};
    const proLocaleDict = proI18nMap[locale] || proI18nMap['zh-CN'] || {};
    const proVars = {
        ...proLocaleDict,
        pro_i18n_json: safeJsonStringify(proLocaleDict)
    };
    const proToolbarTpl = canTopologyPro ? getCommercialSnippet('graph-pro-toolbar.html', props.commercialVfs) : '';
    const proInspectorTpl = canTopologyPro ? getCommercialSnippet('graph-pro-inspector.html', props.commercialVfs) : '';
    const proToolbarHtml = proToolbarTpl ? renderTemplate(proToolbarTpl, proVars, i18n) : '';
    const proInspectorHtml = proInspectorTpl ? renderTemplate(proInspectorTpl, proVars, i18n) : '';
    const pageHtml = renderTemplate(graphTemplate, {
        payload_json: payloadJson,
        wiki_title: i18n.wiki_title,
        wiki_subtitle: i18n.wiki_subtitle,
        title: i18n.wiki_title,
        subtitle: i18n.wiki_subtitle,
        type_micro: i18n.type_micro,
        slot_graph_pro_toolbar: proToolbarHtml,
        slot_graph_pro_inspector: proInspectorHtml,
        engine_version: ENGINE_CORE_VERSION,
    }, i18n);

    return (
        <AdminLayout
            title={i18n.wiki_title}
            {...props}
            locale={locale}
            clientI18nSections={['wiki']}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
