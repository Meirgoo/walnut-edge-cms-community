import type { DAL } from '../dal';
import { findPublishedTheme } from '../core/dal/themes.dal';
import { resolveWikiLinkTargetsMap } from '../core/dal/relations.dal';
import { extractWikiSlugs } from '../render/md-core';
import { processThemeMarkdownComponents } from '../render/markdown-parser';

/** Compile micro markdown consistently with active theme components and resolved wiki targets. */
export async function compileMicroMarkdownHtml(
    dal: DAL,
    siteId: string,
    contentRaw: string,
    locale?: string | null,
    defaultLocale?: string | null,
    themeMetadata?: any
): Promise<string> {
    const resolvedThemeMeta = themeMetadata !== undefined
        ? themeMetadata
        : (await findPublishedTheme(dal.db, siteId).catch(() => null))?.metadata;
    const wikiSlugs = contentRaw.includes('[[') ? extractWikiSlugs(contentRaw) : [];
    const targetPathMap = wikiSlugs.length > 0
        ? await resolveWikiLinkTargetsMap(dal.db, siteId, wikiSlugs, locale || defaultLocale || 'zh-CN', defaultLocale || 'zh-CN')
        : undefined;
    return processThemeMarkdownComponents(contentRaw, resolvedThemeMeta, {
        currentLocale: locale || defaultLocale || 'zh-CN',
        defaultLocale: defaultLocale || 'zh-CN',
        targetPathMap
    });
}
