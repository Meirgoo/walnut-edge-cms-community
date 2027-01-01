import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { IPluginEngine } from '../types';
import { t } from '../core/i18n';
import { parseJson } from '../core/utils';
import { findPublishedTheme, buildUpdateThemeMetadataStatement } from '../core/dal/themes.dal';
import { findSiteById, buildUpdateSiteSettingsOnlyStatement, invalidateSiteMemoryCache } from '../core/dal/sites.dal';
import { extractSchemaFields, countActiveSchemaDependents } from '../core/dal/datasets.dal';
import { markRoutesDirtyByDependency, purgeEdgeAndZoneCache } from '../core/dal/cache-purge.dal';
import { invalidateQueryCache } from '../core/dal/runtime-cache.dal';
import { assertSiteAdmin, resolveActiveSiteId, denyCrossSite } from './auth-guard.helper';

async function loadSiteSchemaContext(db: D1Database, siteId: string) {
    const [site, theme] = await Promise.all([findSiteById(db, siteId), findPublishedTheme(db, siteId)]);
    const siteSettings = parseJson<Record<string, any>>(site?.settings, {});
    const customSchemas: any[] = Array.isArray(siteSettings.custom_schemas) ? [...siteSettings.custom_schemas] : [];
    const themeMeta = parseJson<any>(theme?.metadata, {});
    const themeSchemas: any[] = Array.isArray(themeMeta.schemas) ? themeMeta.schemas : [];
    return { site, theme, siteSettings, customSchemas, themeMeta, themeSchemas };
}

/** Registers schema creation, incremental field extension, and guarded deletion handlers. */
export function registerDatasetSchemaServices(engine: IPluginEngine): void {
    engine.registerService<
        { siteId: string; title: string; slug: string; summary: string; fields: any[]; api_only?: boolean },
        { id: string; slug: string; success: boolean }
    >('SCHEMA_CREATE', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);
        const locale = ctx.locale || 'zh-CN';
        const slug = (ctx.data.slug || '').trim().replace(/^\/+/, '').toLowerCase();
        if (!slug || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
            throw new Error(t(locale, 'schemas.name_slug_required'));
        }
        const validFields = Array.isArray(ctx.data.fields)
            ? ctx.data.fields.filter((f: any) => f && String(f.key || f.name || '').trim().length > 0)
            : [];
        if (validFields.length === 0) {
            throw new Error(t(locale, 'schemas.fields_required'));
        }
        if (slug === 'default') {
            throw new Error(t(locale, 'schemas.duplicate_slug', { slug }));
        }

        const schemaId = `schema_${slug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
        const { site, siteSettings, customSchemas, themeSchemas } = await loadSiteSchemaContext(ctx.dal.db, siteId);
        if (!site) throw new Error('Site not found');

        if (customSchemas.some((s: any) => s.slug === slug) || themeSchemas.some((s: any) => s.slug === slug)) {
            throw new Error(t(locale, 'schemas.duplicate_slug', { slug }));
        }

        customSchemas.push({
            id: schemaId,
            slug,
            name: ctx.data.title,
            description: ctx.data.summary,
            api_only: Boolean(ctx.data.api_only),
            is_custom: true,
            schema: { fields: validFields }
        });
        siteSettings.custom_schemas = customSchemas;
        await commitSchemaMutation(ctx, siteId, [
            buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(siteSettings))
        ]);

        return { id: schemaId, slug, success: true };
    });

    engine.registerService<
        { siteId?: string; slug: string; fields: any[] },
        { slug: string; addedCount: number; fields: any[]; success: boolean }
    >('SCHEMA_APPEND_FIELDS', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);
        const locale = ctx.locale || 'zh-CN';
        const slug = String(ctx.data.slug || '').trim().replace(/^\/+/, '');
        if (!slug) {
            throw new Error(t(locale, 'schemas.name_slug_required'));
        }
        const incomingFields = Array.isArray(ctx.data.fields)
            ? ctx.data.fields.filter((f: any) => f && String(f.key || f.name || '').trim().length > 0)
            : [];

        const { site, siteSettings, customSchemas, themeSchemas } = await loadSiteSchemaContext(ctx.dal.db, siteId);
        if (!site) throw new Error('Site not found');

        const customIdx = customSchemas.findIndex((s: any) => s && (s.slug === slug || s.type === slug));
        const themeMatch = themeSchemas.find((s: any) => s && (s.slug === slug || s.type === slug));
        const target = customIdx >= 0 ? customSchemas[customIdx] : themeMatch;
        if (!target) {
            throw new Error(`SCHEMA_NOT_FOUND: ${slug}`);
        }

        const existingFields = extractSchemaFields(target);
        const existingKeys = new Set(
            existingFields.map((f: any) => String(f?.key || f?.name || '').trim()).filter(Boolean)
        );
        const toAppend: any[] = [];
        for (const f of incomingFields) {
            const fKey = String(f.key || f.name || '').trim();
            if (!fKey || existingKeys.has(fKey)) continue;
            existingKeys.add(fKey);
            toAppend.push({
                ...f,
                key: fKey,
                label: String(f.label || fKey),
                type: String(f.type || 'text')
            });
        }
        if (toAppend.length === 0) {
            return { slug, addedCount: 0, fields: existingFields, success: true };
        }

        const mergedFields = [...existingFields, ...toAppend];
        if (customIdx >= 0) {
            const prev = customSchemas[customIdx];
            customSchemas[customIdx] = {
                ...prev,
                schema: { ...(prev.schema || {}), fields: mergedFields }
            };
        } else {
            // Promote incremental override while preserving non-custom theme protection in SCHEMA_DELETE.
            customSchemas.push({
                id: target.id || `schema_${slug.replace(/[^a-zA-Z0-9_]/g, '_')}`,
                slug,
                name: target.name || target.title || slug,
                description: target.description || target.summary || '',
                api_only: Boolean(target.api_only),
                is_custom: false,
                schema: { fields: mergedFields }
            });
        }
        siteSettings.custom_schemas = customSchemas;
        await commitSchemaMutation(ctx, siteId, [
            buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(siteSettings))
        ]);

        return { slug, addedCount: toAppend.length, fields: mergedFields, success: true };
    });

    engine.registerService<{ siteId: string; schemaId?: string; id?: string }, { success: boolean }>(
        'SCHEMA_DELETE',
        async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);
            const locale = ctx.locale || 'zh-CN';
            const targetId = String(ctx.data.schemaId || ctx.data.id || '').trim();
            if (!targetId) {
                throw new Error('Schema ID is required');
            }
            const { site, theme, siteSettings, customSchemas, themeMeta, themeSchemas } = await loadSiteSchemaContext(ctx.dal.db, siteId);

            const matchTarget = (s: any) =>
                (s.id && s.id === targetId) || `schema_${s.slug || s.type}` === targetId || s.slug === targetId;

            const themeTarget = themeSchemas.find(matchTarget);
            if (themeTarget && !themeTarget.is_custom && themeTarget.source !== 'custom') {
                throw new Error(t(locale, 'schemas.cannot_delete_theme_schema'));
            }

            const customTarget = customSchemas.find(matchTarget);
            const resolvedSchema = customTarget || themeTarget;
            const resolvedSlug = String(resolvedSchema?.slug || resolvedSchema?.type || targetId).trim();
            if (resolvedSlug) {
                const activeCount = await countActiveSchemaDependents(ctx.dal.db, siteId, resolvedSlug);
                if (activeCount > 0) {
                    throw new Error(`SCHEMA_HAS_ACTIVE_DATASETS: ${t(locale, 'schemas.cannot_delete_schema_has_collections')}`);
                }
            }

            const batchStmts: D1PreparedStatement[] = [];
            if (site) {
                const filteredCustom = customSchemas.filter((s: any) => !matchTarget(s));
                if (filteredCustom.length !== customSchemas.length) {
                    siteSettings.custom_schemas = filteredCustom;
                    batchStmts.push(buildUpdateSiteSettingsOnlyStatement(ctx.dal.db, siteId, JSON.stringify(siteSettings)));
                }
            }

            // Clean up any legacy custom schemas previously stored inside theme metadata only if caller owns the theme.
            if (theme && themeTarget && (themeTarget.is_custom || themeTarget.source === 'custom')) {
                if (ctx.user?.global_role === 'superadmin' || (theme.site_id && theme.site_id === siteId)) {
                    themeMeta.schemas = themeSchemas.filter((s: any) => !matchTarget(s));
                    batchStmts.push(buildUpdateThemeMetadataStatement(ctx.dal.db, theme.id, JSON.stringify(themeMeta)));
                } else {
                    denyCrossSite();
                }
            }

            if (batchStmts.length > 0) {
                await commitSchemaMutation(ctx, siteId, batchStmts);
            }

            return { success: true };
        }
    );

    async function commitSchemaMutation(ctx: any, siteId: string, stmts: D1PreparedStatement[]): Promise<void> {
        await ctx.dal.batch(stmts);
        invalidateSiteMemoryCache(siteId);
        invalidateQueryCache(siteId);
        const dirtyPaths = await markRoutesDirtyByDependency(ctx.dal.db, siteId, ['dataset:*'], [], { skipPurge: true });
        ctx.meta._schemaPurgeSiteId = siteId;
        ctx.meta._schemaPurgePaths = dirtyPaths;
    }

    for (const schemaAct of ['SCHEMA_CREATE', 'SCHEMA_APPEND_FIELDS', 'SCHEMA_DELETE'] as const) {
        engine.tapAfter(schemaAct, async (ctx) => {
            const sId = ctx.meta?._schemaPurgeSiteId as string | undefined;
            if (!sId) return;
            const paths = Array.isArray(ctx.meta?._schemaPurgePaths) && ctx.meta._schemaPurgePaths.length > 0
                ? ctx.meta._schemaPurgePaths
                : ['/'];
            await purgeEdgeAndZoneCache(ctx.dal.db, sId, paths, { env: ctx.env });
        });
    }
}
