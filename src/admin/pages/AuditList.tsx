import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, formatSiteDateTime, getUserTimezone } from '../../engine/core/i18n';
import { getCommercialSnippet, getCommercialModal } from '../../engine/core/crypto/vault';
import { isFeatureEnabled } from '../../engine/kernel';
import { escapeHtmlAttr } from '../../engine/core/utils';
import {
    BADGE_OK,
    BADGE_WARN,
    pillBadge,
    buildHourlyAggregatedLogsHtml,
    buildSchedulerHealthBadgeHtml,
    buildUserRowsHtml,
    buildTaskRowsHtml,
    buildLogRowsHtml,
    buildWebhookConfigRowsHtml,
    buildWebhookLogRowsHtml,
    buildBackupRowsHtml,
    type AuditListPageProps
} from './audit-rows';

export {
    buildUserRowsHtml,
    buildTaskRowsHtml,
    buildLogRowsHtml,
    buildWebhookConfigRowsHtml,
    buildWebhookLogRowsHtml,
    buildBackupRowsHtml,
    type UserRow,
    type AuditLogRow,
    type WebhookConfigItem,
    type WebhookLogItem,
    type D1SnapshotListItem,
    type AuditListPageProps
} from './audit-rows';

export type AuditTabId = 'tab-logs' | 'tab-tasks' | 'tab-webhooks' | 'tab-backups' | 'tab-blocklist' | 'tab-traffic' | 'tab-workers' | 'tab-users';

export async function renderAuditTabPanelHtml(
    tabId: AuditTabId,
    props: AuditListPageProps
): Promise<string> {
    const locale = props.locale || 'zh-CN';
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const isCfAccess = props.isCfAccess ?? (props.currentUser?.auth_provider === 'cf_access');
    const i18n = getAdminI18nSlice(locale, ['audit', 'users', 'tasks', 'logs', 'webhooks', 'common']);
    const trafficEnabled = isFeatureEnabled('trafficAnalytics') && (props.canUseFeature ? props.canUseFeature('cms:traffic_analytics') : false);

    if (tabId === 'tab-users') {
        const [usersTabTemplate, userModalTemplate, editUserModalTemplate, userRowTemplate] = await Promise.all([
            fetchAsset('/admin/snippets/audit-users-tab.html'),
            fetchAsset('/admin/modals/user-modal.html'),
            fetchAsset('/admin/modals/edit-user-modal.html'),
            fetchAsset('/admin/snippets/user-row.html')
        ]);
        return renderTemplate(usersTabTemplate, {
            new_user_btn_class: '',
            total_records_text: i18n.format(i18n.total_records, { count: (props.users || []).length }),
            selected_count_zero: i18n.format(i18n.selected_count, { count: 0 }),
            users_table_body: buildUserRowsHtml(props.users || [], i18n, locale, props.currentUser, userRowTemplate, timezone),
            user_modal_html: renderTemplate(userModalTemplate, {}, i18n),
            edit_user_modal_html: renderTemplate(editUserModalTemplate, {}, i18n)
        }, i18n);
    }

    if (tabId === 'tab-tasks') {
        const [tasksTabTemplate, taskModalTemplate, taskRowTemplate] = await Promise.all([
            fetchAsset('/admin/snippets/audit-tasks-tab.html'),
            fetchAsset('/admin/modals/task-modal.html'),
            fetchAsset('/admin/snippets/task-row.html')
        ]);
        let filteredCommercialTaskTypes = '';
        if (isCommercial) {
            const commercialTaskTypesSnippet = getCommercialSnippet('task-types.html', props.commercialVfs);
            const taskTypeI18n = getAdminI18nSlice(locale, ['tasks', 'common']);
            filteredCommercialTaskTypes = commercialTaskTypesSnippet
                ? renderTemplate(commercialTaskTypesSnippet, {}, taskTypeI18n).trim()
                : '';
            if (!trafficEnabled) {
                filteredCommercialTaskTypes = filteredCommercialTaskTypes.replace(/<div\b[^>]*data-task-type="traffic_metrics_sync"[^>]*>[\s\S]*?<\/div>/gi, '');
            }
        }
        const tasksList = props.tasks || [];
        return renderTemplate(tasksTabTemplate, {
            scheduler_health_badge_html: buildSchedulerHealthBadgeHtml(props.schedulerHealth, locale, timezone),
            total_records_text: i18n.format(i18n.total_records, { count: tasksList.length }),
            tasks_table_body: buildTaskRowsHtml(tasksList, i18n, locale, timezone, taskRowTemplate),
            task_modal: renderTemplate(taskModalTemplate, {
                site_id: props.currentSiteId,
                slot_commercial_task_types: filteredCommercialTaskTypes.trim()
            }, i18n)
        }, i18n);
    }

    if (!isCommercial) return '';

    if (tabId === 'tab-logs') {
        const logsTabTpl = getCommercialSnippet('audit-logs-tab.html', props.commercialVfs);
        if (!logsTabTpl) return '';
        const logDetailModalTpl = getCommercialModal('log-detail-modal.html', props.commercialVfs);
        const logRowTpl = getCommercialSnippet('log-row.html', props.commercialVfs);
        const logsList = props.logs || [];
        return renderTemplate(logsTabTpl, {
            total_records_text: i18n.format(i18n.total_records, { count: logsList.length }),
            logs_table_body: buildLogRowsHtml(logsList, i18n, locale, timezone, logRowTpl),
            log_detail_modal: renderTemplate(logDetailModalTpl, {}, i18n),
            logs_aggregated_html: buildHourlyAggregatedLogsHtml(logsList, locale, timezone)
        }, i18n);
    }

    if (tabId === 'tab-webhooks') {
        const webhooksTabTpl = getCommercialSnippet('audit-webhooks-tab.html', props.commercialVfs);
        if (!webhooksTabTpl) return '';
        const [webhookModalTpl, webhookRowTpl] = await Promise.all([
            fetchAsset('/admin/modals/webhook-modal.html'),
            fetchAsset('/admin/snippets/webhook-row.html')
        ]);
        const webhookLogRowTpl = getCommercialSnippet('webhook-log-row.html', props.commercialVfs);
        const webhookLogModalTpl = getCommercialModal('webhook-log-modal.html', props.commercialVfs);
        const webhookConfigs = props.webhookConfigs || [];
        const webhookLogs = props.webhookLogs || [];
        return renderTemplate(webhooksTabTpl, {
            rules_count: webhookConfigs.length,
            logs_count: webhookLogs.length,
            rules_table_body: buildWebhookConfigRowsHtml(webhookConfigs, i18n, webhookRowTpl),
            logs_table_body: buildWebhookLogRowsHtml(webhookLogs, locale, timezone, webhookLogRowTpl, i18n),
            webhook_modal: renderTemplate(webhookModalTpl, {}, i18n),
            webhook_log_detail_modal: renderTemplate(webhookLogModalTpl, {}, i18n)
        }, i18n);
    }

    if (tabId === 'tab-backups') {
        const backupsTabTpl = getCommercialSnippet('audit-backups-tab.html', props.commercialVfs);
        if (!backupsTabTpl) return '';
        const snapshotsList = props.backups || [];
        const cfIdentityBadgeHtml = isCfAccess
            ? pillBadge(BADGE_OK, `<span class="w-1.5 h-1.5 rounded-full bg-amber-500 mr-1.5"></span>${i18n.audit.cf_verified_badge}`)
            : pillBadge(BADGE_WARN, `<span class="w-1.5 h-1.5 rounded-full bg-amber-500 mr-1.5"></span>${i18n.audit.cf_locked_badge}`, i18n.audit.cf_access_required);
        const btnBase = 'h-8 px-3 rounded-lg text-[13px] font-semibold flex items-center space-x-1.5 ';
        const btnCreateBackupHtml = isCfAccess
            ? `<button type="button" hx-post="/admin/root/backups/create" hx-target="#status-message" class="${btnBase}bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] shadow-sm transition cursor-pointer"><span class="material-symbols-outlined text-[16px]">backup</span><span>${i18n.audit.btn_create_backup}</span></button>`
            : `<button type="button" disabled class="${btnBase}bg-[var(--admin-chrome)] text-[var(--admin-text-muted)] border border-[var(--admin-border)] opacity-60 cursor-not-allowed" title="${i18n.audit.cf_access_required}"><span class="material-symbols-outlined text-[16px]">lock</span><span>${i18n.audit.btn_create_backup}</span></button>`;
        return renderTemplate(backupsTabTpl, {
            backups_title: i18n.audit.backups_title,
            backups_subtitle: i18n.audit.backups_subtitle,
            cf_identity_badge_html: cfIdentityBadgeHtml,
            btn_create_backup_html: btnCreateBackupHtml,
            total_records_text: i18n.format(i18n.total_records, { count: snapshotsList.length }),
            backups_table_body: buildBackupRowsHtml(snapshotsList, i18n, locale, timezone, isCfAccess)
        }, i18n);
    }

    if (tabId === 'tab-blocklist') {
        const blocklistTabTpl = getCommercialSnippet('audit-blocklist-tab.html', props.commercialVfs);
        if (!blocklistTabTpl) return '';
        const blocklist = props.blocklist || [];
        const blocklistRowsHtml = blocklist.length === 0
            ? `<tr><td colspan="4" class="py-8 text-center text-xs text-[var(--admin-text-muted)]">${i18n.logs.empty_blocklist}</td></tr>`
            : blocklist.map((item: any) => `
                <tr id="block-row-${escapeHtmlAttr(item.id)}" class="hover:bg-stone-50/60 dark:hover:bg-stone-800/40 transition">
                    <td class="py-3 px-4 font-mono font-bold text-red-600 dark:text-red-400">${escapeHtmlAttr(item.ip_address)}</td>
                    <td class="py-3 px-4 text-stone-600 dark:text-stone-300">${escapeHtmlAttr(item.reason || 'Manual block')}</td>
                    <td class="py-3 px-4 text-stone-400 font-mono text-[11px]">${escapeHtmlAttr(item.created_at || '-')}</td>
                    <td class="py-3 px-4 text-right">
                        <button type="button" hx-post="/admin/audit/api/blocklist/remove/${encodeURIComponent(item.id)}" hx-target="#status-message" class="text-xs font-bold text-red-600 hover:underline cursor-pointer">Unblock</button>
                    </td>
                </tr>
            `).join('');
        return renderTemplate(blocklistTabTpl, {
            blocklist_title: i18n.audit.blocklist_title,
            blocklist_subtitle: i18n.audit.blocklist_subtitle,
            blocklist_table_body: blocklistRowsHtml
        }, i18n);
    }

    if (tabId === 'tab-traffic' && trafficEnabled) {
        const trafficTabTpl = getCommercialSnippet('audit-traffic-tab.html', props.commercialVfs);
        if (!trafficTabTpl) return '';
        const trafficData = props.traffic?.latest || null;
        return renderTemplate(trafficTabTpl, {
            traffic_title: i18n.audit.traffic_title,
            traffic_subtitle: i18n.audit.traffic_subtitle,
            total_requests_text: (trafficData?.totalRequests ?? 0).toLocaleString(),
            page_views_text: (trafficData?.pageViews ?? 0).toLocaleString(),
            cached_requests_text: (trafficData?.cachedRequests ?? 0).toLocaleString(),
            cache_hit_rate_text: String(trafficData?.cacheHitRate ?? 0),
            threats_blocked_text: (trafficData?.threatsBlocked ?? 0).toLocaleString(),
            zone_plan_text: String(trafficData?.zonePlan || '-'),
            worker_cpu_text: String(trafficData?.workerCpuTimeMsEstimate ?? 0),
            d1_rows_text: `${trafficData?.storageQuota?.d1RowsCount ?? 0} ${i18n.audit.traffic_rows_unit}`,
            bandwidth_text: `${((trafficData?.bytesServed ?? 0) / 1048576).toFixed(2)} MB`
        }, i18n);
    }

    if (tabId === 'tab-workers') {
        const workersEnabled = props.canUseFeature ? props.canUseFeature('cms:worker_bridge') : false;
        const workersTabTpl = workersEnabled ? getCommercialSnippet('audit-workers-tab.html', props.commercialVfs) : null;
        return workersTabTpl ? renderTemplate(workersTabTpl, {}, i18n) : '';
    }

    return '';
}

export const AuditListPage = async (props: AuditListPageProps) => {
    const locale = props.locale || 'zh-CN';
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const timezone = getUserTimezone(props.currentUser, activeSite);
    const i18n = getAdminI18nSlice(locale, ['audit', 'users', 'tasks', 'logs', 'webhooks', 'common']);
    const trafficEnabled = isFeatureEnabled('trafficAnalytics') && (props.canUseFeature ? props.canUseFeature('cms:traffic_analytics') : false);
    const workersEnabled = isCommercial && Boolean(props.canUseFeature?.('cms:worker_bridge'));

    const canShowCommercialTabs = isCommercial && Boolean(getCommercialSnippet('audit-logs-tab.html', props.commercialVfs));
    const requestedTab = (!trafficEnabled && props.activeTab === 'tab-traffic') ? 'tab-logs' : props.activeTab;
    const communityAllowedTab: AuditTabId = (requestedTab === 'tab-tasks' || requestedTab === 'tab-users') ? requestedTab : 'tab-tasks';
    const activeTabId: AuditTabId = canShowCommercialTabs ? ((requestedTab as AuditTabId) || 'tab-logs') : communityAllowedTab;

    const [auditPageTemplate, activeTabHtml] = await Promise.all([
        fetchAsset('/admin/pages/audit-page.html'),
        renderAuditTabPanelHtml(activeTabId, props)
    ]);

    const isTabActive = (id: AuditTabId) => activeTabId === id;
    const baseBtnClass = 'px-4 py-2.5 border-b-2 transition-colors duration-75 ease-out flex items-center space-x-1.5 cursor-pointer whitespace-nowrap ';
    const tabBtnClass = (id: AuditTabId) => baseBtnClass + (isTabActive(id)
        ? 'border-[var(--admin-accent)] text-[var(--admin-text)]'
        : 'border-transparent text-[var(--admin-text-muted)] hover:text-[var(--admin-text)]');
    const tabVis = (id: AuditTabId) => isTabActive(id) ? 'display: block;' : 'display: none;';
    const tabLazyAttr = (id: AuditTabId, allowed = true) => (!isTabActive(id) && allowed) ? `data-lazy-tab="${id}"` : '';

    let slotCommercialAuditTabButtons = '';
    let slotTrafficSyncControls = '';
    if (isCommercial) {
        if (trafficEnabled) {
            const lastSyncText = props.traffic?.latest?.recordedAt
                ? formatSiteDateTime(props.traffic.latest.recordedAt, locale, timezone)
                : i18n.audit.traffic_never_synced;
            slotTrafficSyncControls = `<div id="audit-traffic-sync-bar" style="${isTabActive('tab-traffic') ? 'display: flex;' : 'display: none;'}" class="items-center gap-2.5 pb-1 shrink-0"><span class="text-[11px] text-[var(--admin-text-muted)] font-mono">${lastSyncText}</span><button type="button" hx-post="/admin/audit/api/traffic/sync" hx-target="#status-message" class="h-8 px-3 rounded-lg text-[13px] font-semibold bg-[var(--admin-accent)] hover:bg-[var(--admin-accent-hover)] text-[var(--admin-accent-on)] transition-colors duration-75 ease-out flex items-center gap-1 cursor-pointer shrink-0"><span class="material-symbols-outlined text-[15px]">sync</span><span>${i18n.audit.traffic_sync_metrics}</span></button></div>`;
        }

        slotCommercialAuditTabButtons = renderTemplate(getCommercialSnippet('audit-tab-buttons.html', props.commercialVfs), {
            tab_logs_label: i18n.audit.tab_logs,
            tab_logs_btn_class: tabBtnClass('tab-logs'),
            tab_webhooks_label: i18n.audit.tab_webhooks,
            tab_webhooks_btn_class: tabBtnClass('tab-webhooks'),
            tab_backups_label: i18n.audit.tab_backups,
            tab_backups_btn_class: tabBtnClass('tab-backups'),
            tab_blocklist_label: i18n.audit.tab_blocklist,
            tab_blocklist_btn_class: tabBtnClass('tab-blocklist'),
            tab_traffic_label: i18n.audit.tab_traffic,
            tab_traffic_btn_class: trafficEnabled ? tabBtnClass('tab-traffic') : 'hidden',
            tab_workers_label: i18n.audit.tab_workers,
            tab_workers_btn_class: workersEnabled ? tabBtnClass('tab-workers') : 'hidden',
        });
        if (!trafficEnabled) {
            slotCommercialAuditTabButtons = slotCommercialAuditTabButtons.replace(/<button\b[^>]*id="btn-tab-traffic"[^>]*>[\s\S]*?<\/button>/gi, '');
        }
        if (!workersEnabled) {
            slotCommercialAuditTabButtons = slotCommercialAuditTabButtons.replace(/<button\b[^>]*id="btn-tab-workers"[^>]*>[\s\S]*?<\/button>/gi, '');
        }
    }

    const pageHtml = renderTemplate(auditPageTemplate, {
        audit_title: i18n.audit.title,
        audit_subtitle: i18n.audit.subtitle,
        slot_commercial_audit_tab_buttons: slotCommercialAuditTabButtons,
        slot_traffic_sync_controls: slotTrafficSyncControls,
        tab_tasks_label: i18n.audit.tab_tasks,
        tab_tasks_btn_class: tabBtnClass('tab-tasks'),
        tab_users_label: i18n.audit.tab_users,
        tab_users_btn_class: tabBtnClass('tab-users'),
        tab_logs_style: tabVis('tab-logs'),
        tab_tasks_style: tabVis('tab-tasks'),
        tab_webhooks_style: tabVis('tab-webhooks'),
        tab_backups_style: tabVis('tab-backups'),
        tab_blocklist_style: tabVis('tab-blocklist'),
        tab_traffic_style: tabVis('tab-traffic'),
        tab_workers_style: tabVis('tab-workers'),
        tab_users_style: tabVis('tab-users'),
        tab_logs_lazy_attr: tabLazyAttr('tab-logs', canShowCommercialTabs),
        tab_tasks_lazy_attr: tabLazyAttr('tab-tasks', true),
        tab_webhooks_lazy_attr: tabLazyAttr('tab-webhooks', canShowCommercialTabs),
        tab_backups_lazy_attr: tabLazyAttr('tab-backups', canShowCommercialTabs),
        tab_blocklist_lazy_attr: tabLazyAttr('tab-blocklist', canShowCommercialTabs),
        tab_traffic_lazy_attr: tabLazyAttr('tab-traffic', canShowCommercialTabs && trafficEnabled),
        tab_workers_lazy_attr: tabLazyAttr('tab-workers', canShowCommercialTabs && workersEnabled),
        tab_users_lazy_attr: tabLazyAttr('tab-users', true),
        slot_audit_logs_content: activeTabId === 'tab-logs' ? activeTabHtml : '',
        tasks_tab_content: activeTabId === 'tab-tasks' ? activeTabHtml : '',
        slot_audit_webhooks_content: activeTabId === 'tab-webhooks' ? activeTabHtml : '',
        slot_audit_backups_content: activeTabId === 'tab-backups' ? activeTabHtml : '',
        slot_audit_blocklist_content: activeTabId === 'tab-blocklist' ? activeTabHtml : '',
        slot_audit_traffic_content: activeTabId === 'tab-traffic' ? activeTabHtml : '',
        slot_audit_workers_content: activeTabId === 'tab-workers' ? activeTabHtml : '',
        users_tab_content: activeTabId === 'tab-users' ? activeTabHtml : ''
    }, i18n);

    return (
        <AdminLayout
            title={i18n.audit.title}
            {...props}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
