import { raw } from 'hono/html';
import { AdminLayout } from '../layout';
import type { Site, AuthenticatedUser, ScheduledTask } from '../../engine/types';
import type { SchedulerHealthSummary } from '../../engine/core/dal/cron-probe.dal';
import { renderTemplate } from '../../engine/render/template';
import { fetchAsset } from '../../engine/core/assets';
import { getAdminI18nSlice, getSiteTimezone } from '../../engine/core/i18n';
import { getCommercialSnippet } from '../../engine/core/crypto/vault';
import { buildTaskRowsHtml, buildSchedulerHealthBadgeHtml } from './audit-rows';

export const TasksListPage = async (props: {
    tasks: ScheduledTask[];
    schedulerHealth?: SchedulerHealthSummary;
    sites: Site[];
    currentSiteId: string;
    currentUser?: AuthenticatedUser;
    isSuperAdmin?: boolean;
    canUseFeature?: (feature?: string) => boolean;
    commercialVfs?: any;
    locale?: string;
}) => {
    const locale = props.locale || 'zh-CN';
    const isCommercial = props.canUseFeature ? props.canUseFeature('cms:*') : false;
    const i18n = getAdminI18nSlice(locale, ['tasks', 'common']);
    const activeSite = props.sites.find(s => s.id === props.currentSiteId) || props.sites[0];
    const timezone = getSiteTimezone(activeSite);

    const [
        tasksListTemplate,
        tasksTabTemplate,
        taskModalTemplate,
        taskRowTemplate
    ] = await Promise.all([
        fetchAsset('/admin/pages/tasks-list.html'),
        fetchAsset('/admin/snippets/audit-tasks-tab.html'),
        fetchAsset('/admin/modals/task-modal.html'),
        fetchAsset('/admin/snippets/task-row.html')
    ]);

    const tasksTableBodyHtml = buildTaskRowsHtml(props.tasks, i18n, locale, timezone, taskRowTemplate);

    let commercialTaskTypesHtml = '';
    if (isCommercial) {
        const typesTpl = getCommercialSnippet('task-types.html', props.commercialVfs);
        if (typesTpl) {
            commercialTaskTypesHtml = renderTemplate(typesTpl, {}, i18n);
        }
    }

    const taskModalHtml = renderTemplate(taskModalTemplate, {
        site_id: props.currentSiteId,
        slot_commercial_task_types: commercialTaskTypesHtml.trim(),
    }, i18n);

    const tasksTabContentHtml = renderTemplate(tasksTabTemplate, {
        scheduler_health_badge_html: buildSchedulerHealthBadgeHtml(props.schedulerHealth, locale, timezone),
        total_records_text: i18n.format(i18n.total_records, { count: props.tasks.length }),
        tasks_table_body: tasksTableBodyHtml,
        task_modal: taskModalHtml
    }, i18n);

    const pageHtml = renderTemplate(tasksListTemplate, {
        tasks_tab_content: tasksTabContentHtml
    }, i18n);

    return (
        <AdminLayout
            title={i18n.title}
            {...props}
            locale={locale}
        >
            {raw(pageHtml)}
        </AdminLayout>
    );
};
