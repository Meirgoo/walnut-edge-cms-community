import type { WalnutPlugin } from '../types';
import { articlePlugin } from './article.plugin';
import { registerArticleBatchAndTrashServices } from './article-batch-trash';
import { registerArticleVcsAndChunkServices } from './article-vcs-chunks';
import { pagePlugin } from './page.plugin';
import { microPlugin } from './micro-content.plugin';
import { datasetPlugin } from './dataset.plugin';
import { registerDatasetSchemaServices } from './dataset-schemas';
import { themePlugin } from './theme.plugin';
import { registerThemeStudioServices } from './theme-studio.plugin';
import { SystemServicePlugin } from './system.plugin';
import { registerMediaServices } from './media.plugin';
import { registerUsersAuthServices } from './users-auth.plugin';
import { taskPlugin } from './task.plugin';
import { ContentPorterPlugin } from './content-porter.plugin';
import { webhookCorePlugin } from './webhook.plugin';
import { ecosystemBridgePlugin } from './ecosystem-bridge.plugin';

export * from './common.helper';
export * from './article.plugin';
export * from './page.plugin';
export * from './micro-content.plugin';
export * from './dataset.plugin';
export * from './theme.plugin';
export * from './system.plugin';
export * from './task.plugin';
export * from './content-porter.plugin';
export * from './webhook.plugin';
export * from './ecosystem-bridge.plugin';

export const coreServicePlugins: WalnutPlugin[] = [
    articlePlugin,
    { name: 'edge:article-batch-trash', setup: registerArticleBatchAndTrashServices },
    { name: 'edge:article-vcs-chunks', setup: registerArticleVcsAndChunkServices },
    pagePlugin,
    microPlugin,
    datasetPlugin,
    { name: 'edge:dataset-schemas', setup: registerDatasetSchemaServices },
    themePlugin,
    { name: 'edge:theme-studio', setup: registerThemeStudioServices },
    SystemServicePlugin,
    { name: 'edge:media-service', setup: registerMediaServices },
    { name: 'edge:users-auth-service', setup: registerUsersAuthServices },
    taskPlugin,
    ContentPorterPlugin,
    webhookCorePlugin,
    ecosystemBridgePlugin
];
