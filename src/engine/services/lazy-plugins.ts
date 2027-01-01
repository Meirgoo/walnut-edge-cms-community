import type { LazyPluginDescriptor, WalnutPlugin } from '../types';

function createLazyPlugin(desc: LazyPluginDescriptor): WalnutPlugin {
    return {
        name: desc.name,
        tier: desc.tier,
        lazy: desc,
        setup() {}
    };
}

/**
 * Action-scoped lazy core service descriptors.
 * Keeps write paths from eagerly parsing all 16 core service modules on unrelated actions.
 */
export const coreLazyServicePlugins: WalnutPlugin[] = [
    createLazyPlugin({
        name: 'edge:article-service',
        services: ['ARTICLE_SAVE', 'ARTICLE_CREATE_FROM_JSON', 'CONTENT_DELETE'],
        actions: ['ARTICLE_SAVE', 'ARTICLE_CREATE_FROM_JSON', 'CONTENT_DELETE'],
        load: async () => (await import('./bundle-article')).articlePlugin
    }),
    createLazyPlugin({
        name: 'edge:article-batch-trash',
        services: [
            'CONTENT_BATCH_SOFT_DELETE',
            'NODE_BATCH_SET_CATEGORY',
            'NODE_BATCH_REPLACE_PREFIX',
            'CONTENT_RESTORE',
            'CONTENT_BATCH_RESTORE',
            'CONTENT_PURGE',
            'CONTENT_BATCH_HARD_DELETE',
            'TRASH_EMPTY'
        ],
        actions: [
            'CONTENT_BATCH_SOFT_DELETE',
            'NODE_BATCH_SET_CATEGORY',
            'NODE_BATCH_REPLACE_PREFIX',
            'CONTENT_RESTORE',
            'CONTENT_BATCH_RESTORE',
            'CONTENT_PURGE',
            'CONTENT_BATCH_HARD_DELETE',
            'TRASH_EMPTY'
        ],
        load: async () => {
            const { registerArticleBatchAndTrashServices } = await import('./bundle-article');
            return { name: 'edge:article-batch-trash', setup: registerArticleBatchAndTrashServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:article-vcs-chunks',
        services: [
            'VERSION_DELETE',
            'VERSION_RESTORE',
            'VERSION_HARD_DELETE',
            'TRANSLATION_GROUP_CREATE',
            'TRANSLATION_GROUP_DELETE',
            'TRANSLATION_GROUP_JOIN',
            'TRANSLATION_GROUP_LEAVE',
            'ARTICLE_CHUNK_SAVE'
        ],
        actions: [
            'VERSION_DELETE',
            'VERSION_RESTORE',
            'VERSION_HARD_DELETE',
            'TRANSLATION_GROUP_CREATE',
            'TRANSLATION_GROUP_DELETE',
            'TRANSLATION_GROUP_JOIN',
            'TRANSLATION_GROUP_LEAVE',
            'ARTICLE_CHUNK_SAVE'
        ],
        load: async () => {
            const { registerArticleVcsAndChunkServices } = await import('./bundle-article');
            return { name: 'edge:article-vcs-chunks', setup: registerArticleVcsAndChunkServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:page-service',
        services: ['PAGE_SAVE', 'PAGE_CREATE_FROM_JSON', 'PAGE_SET_DEFAULT_TEMPLATE'],
        actions: ['PAGE_SAVE', 'PAGE_CREATE_FROM_JSON', 'PAGE_SET_DEFAULT_TEMPLATE'],
        load: async () => (await import('./bundle-page-micro')).pagePlugin
    }),
    createLazyPlugin({
        name: 'edge:micro-service',
        services: ['MICRO_SAVE'],
        actions: ['MICRO_SAVE'],
        load: async () => (await import('./bundle-page-micro')).microPlugin
    }),
    createLazyPlugin({
        name: 'edge:dataset-service',
        services: [
            'DATASET_SAVE',
            'DATASET_COLLECTION_CREATE',
            'DATASET_COLLECTION_META_SAVE',
            'DATASET_COLLECTION_DELETE',
            'DATASET_COLLECTION_SAVE',
            'DATASET_BATCH_IMPORT',
            'DATASET_DELETE'
        ],
        actions: [
            'DATASET_SAVE',
            'DATASET_COLLECTION_CREATE',
            'DATASET_COLLECTION_META_SAVE',
            'DATASET_COLLECTION_DELETE',
            'DATASET_COLLECTION_SAVE',
            'DATASET_BATCH_IMPORT',
            'DATASET_DELETE'
        ],
        load: async () => (await import('./bundle-dataset')).datasetPlugin
    }),
    createLazyPlugin({
        name: 'edge:dataset-schemas',
        services: ['SCHEMA_CREATE', 'SCHEMA_APPEND_FIELDS', 'SCHEMA_DELETE'],
        actions: ['SCHEMA_CREATE', 'SCHEMA_APPEND_FIELDS', 'SCHEMA_DELETE'],
        load: async () => {
            const { registerDatasetSchemaServices } = await import('./bundle-dataset');
            return { name: 'edge:dataset-schemas', setup: registerDatasetSchemaServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:theme-service',
        services: [
            'THEME_IMPORT',
            'THEME_CHUNK_INIT',
            'THEME_CHUNK_ASSET',
            'THEME_CHUNK_BLOCKS',
            'THEME_CHUNK_FINISH',
            'THEME_REPO_IMPORT',
            'THEME_UPDATE',
            'THEME_ROLLBACK',
            'THEME_ACTIVATE',
            'THEME_DELETE',
            'THEME_RESTORE',
            'THEME_PURGE',
            'TEMPLATE_DELETE',
            'COMPONENT_DELETE'
        ],
        actions: [
            'THEME_IMPORT',
            'THEME_CHUNK_INIT',
            'THEME_CHUNK_ASSET',
            'THEME_CHUNK_BLOCKS',
            'THEME_CHUNK_FINISH',
            'THEME_REPO_IMPORT',
            'THEME_UPDATE',
            'THEME_ROLLBACK',
            'THEME_ACTIVATE',
            'THEME_DELETE',
            'THEME_RESTORE',
            'THEME_PURGE',
            'TEMPLATE_DELETE',
            'COMPONENT_DELETE'
        ],
        load: async () => (await import('./bundle-theme')).themePlugin
    }),
    createLazyPlugin({
        name: 'edge:theme-studio',
        services: [
            'THEME_CREATE',
            'THEME_FORK',
            'THEME_UPDATE_METADATA',
            'THEME_COMPONENT_CREATE',
            'THEME_COMPONENT_UPDATE',
            'THEME_COMPONENT_ACCEPT_UPSTREAM',
            'THEME_COMPONENT_DISMISS_CONFLICT'
        ],
        actions: [
            'THEME_CREATE',
            'THEME_FORK',
            'THEME_UPDATE_METADATA',
            'THEME_COMPONENT_CREATE',
            'THEME_COMPONENT_UPDATE',
            'THEME_COMPONENT_ACCEPT_UPSTREAM',
            'THEME_COMPONENT_DISMISS_CONFLICT'
        ],
        load: async () => {
            const { registerThemeStudioServices } = await import('./bundle-theme');
            return { name: 'edge:theme-studio', setup: registerThemeStudioServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:system-service',
        services: [
            'SITE_CREATE',
            'SITE_DELETE',
            'MASTER_SITE_SWITCH',
            'SITE_UPDATE',
            'SITE_ROUTES_MARK_DIRTY',
            'SITE_ROUTES_RECOMPILE',
            'VAULT_REENCRYPT_SECRETS',
            'PREVIEW_TOKEN_ISSUE'
        ],
        actions: [
            'SITE_CREATE',
            'SITE_DELETE',
            'MASTER_SITE_SWITCH',
            'SITE_UPDATE',
            'SITE_ROUTES_MARK_DIRTY',
            'SITE_ROUTES_RECOMPILE',
            'VAULT_REENCRYPT_SECRETS',
            'PREVIEW_TOKEN_ISSUE'
        ],
        load: async () => (await import('./system.plugin')).SystemServicePlugin
    }),
    createLazyPlugin({
        name: 'edge:media-service',
        services: [
            'MEDIA_UPLOAD',
            'MEDIA_DELETE',
            'MEDIA_RESTORE',
            'MEDIA_PURGE',
            'MEDIA_BATCH_RENAME',
            'MEDIA_UPDATE',
            'MEDIA_BATCH_MOVE_FOLDER',
            'MEDIA_FOLDER_CREATE',
            'MEDIA_FOLDER_RENAME',
            'MEDIA_FOLDER_DELETE'
        ],
        actions: [
            'MEDIA_UPLOAD',
            'MEDIA_DELETE',
            'MEDIA_RESTORE',
            'MEDIA_PURGE',
            'MEDIA_BATCH_RENAME',
            'MEDIA_UPDATE',
            'MEDIA_BATCH_MOVE_FOLDER',
            'MEDIA_FOLDER_CREATE',
            'MEDIA_FOLDER_RENAME',
            'MEDIA_FOLDER_DELETE'
        ],
        load: async () => {
            const { registerMediaServices } = await import('./media.plugin');
            return { name: 'edge:media-service', setup: registerMediaServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:users-auth-service',
        services: [
            'USER_CREATE',
            'USER_UPDATE',
            'USER_DELETE',
            'USER_BATCH_DELETE',
            'USER_PASSWORD_CHANGE',
            'USER_PREFERENCES_SAVE',
            'AUTH_LOGIN',
            'AUTH_LOGOUT',
            'USER_UNBIND_CF_ACCESS'
        ],
        actions: [
            'USER_CREATE',
            'USER_UPDATE',
            'USER_DELETE',
            'USER_BATCH_DELETE',
            'USER_PASSWORD_CHANGE',
            'USER_PREFERENCES_SAVE',
            'AUTH_LOGIN',
            'AUTH_LOGOUT',
            'USER_UNBIND_CF_ACCESS'
        ],
        load: async () => {
            const { registerUsersAuthServices } = await import('./users-auth.plugin');
            return { name: 'edge:users-auth-service', setup: registerUsersAuthServices };
        }
    }),
    createLazyPlugin({
        name: 'edge:task-service',
        services: ['TASK_CREATE', 'TASK_EXECUTE', 'TASK_RUN_NOW', 'TASK_DELETE', 'TASK_EXECUTED'],
        actions: ['TASK_CREATE', 'TASK_EXECUTE', 'TASK_RUN_NOW', 'TASK_DELETE', 'TASK_EXECUTED'],
        load: async () => (await import('./task.plugin')).taskPlugin
    }),
    createLazyPlugin({
        name: 'edge:content-porter',
        services: ['CONTENT_BATCH_EXPORT', 'CONTENT_BATCH_IMPORT'],
        actions: ['CONTENT_BATCH_EXPORT', 'CONTENT_BATCH_IMPORT'],
        load: async () => (await import('./bundle-page-micro')).ContentPorterPlugin
    }),
    createLazyPlugin({
        name: 'edge:webhook-core',
        services: [
            'WEBHOOK_CONFIG_SAVE',
            'WEBHOOK_CONFIG_DELETE',
            'WEBHOOK_SUBMIT',
            'FORM_INBOX_UPDATE_STATUS',
            'FORM_INBOX_DELETE'
        ],
        actions: [
            'WEBHOOK_CONFIG_SAVE',
            'WEBHOOK_CONFIG_DELETE',
            'WEBHOOK_SUBMIT',
            'FORM_INBOX_UPDATE_STATUS',
            'FORM_INBOX_DELETE',
            'ARTICLE_SAVE',
            'PAGE_SAVE',
            'MICRO_SAVE',
            'PAGE_DELETE',
            'MICRO_DELETE',
            'CONTENT_DELETE',
            'CONTENT_BATCH_SOFT_DELETE',
            'CONTENT_RESTORE',
            'CONTENT_PURGE',
            'DATASET_SAVE',
            'DATASET_DELETE'
        ],
        load: async () => (await import('./webhook.plugin')).webhookCorePlugin
    }),
    createLazyPlugin({
        name: 'edge:ecosystem-bridge',
        services: [
            'ECOSYSTEM_ISSUE_CODE',
            'ECOSYSTEM_EXCHANGE_TOKEN',
            'ECOSYSTEM_REVOKE_TOKEN',
            'ECOSYSTEM_LOOSE_SYNC'
        ],
        actions: [
            'ECOSYSTEM_ISSUE_CODE',
            'ECOSYSTEM_EXCHANGE_TOKEN',
            'ECOSYSTEM_REVOKE_TOKEN',
            'ECOSYSTEM_LOOSE_SYNC'
        ],
        load: async () => (await import('./ecosystem-bridge.plugin')).ecosystemBridgePlugin
    })
];
