import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { WalnutPlugin, HookContext } from '../types';
import { nanoId } from '../kernel';
import { t } from '../core/i18n';
import {
    findDatasetById,
    findSchemaBySlug,
    extractSchemaFields,
    findDatasetCollectionById,
    findDatasetCollectionBySlug,
    buildInsertDatasetCollectionStatement,
    buildUpdateDatasetCollectionStatement,
    buildSoftDeleteDatasetCollectionStatement,
    buildSoftDeleteDatasetsByCollectionStatement,
    buildSoftDeleteDatasetVersionsByCollectionStatement,
    buildUpdateDatasetStatement,
    buildInsertDatasetStatement,
    buildInsertDatasetVersionStatement,
    findDatasetSlugConflict,
    buildPurgeTrashedDatasetStatements,
    buildPurgeTrashedDatasetCollectionStatement
} from '../core/dal/datasets.dal';
import { buildInsertAuditLogStatement } from '../core/dal/audit.dal';
import { findMaxEntityVersionNumberByType, findLatestEntityVersionByType, buildUpdateEntityVersionSnapshotStatement } from '../core/dal/versions.dal';
import { buildSoftDeleteNodeStatements } from '../core/dal/trash.dal';
import { invalidateSiteCache } from '../core/dal/cache-purge.dal';
import { assertSiteAdmin, resolveActiveSiteId, denyCrossSite, assertPresent } from './auth-guard.helper';
import { assertExpectedVersionMatch, normalizeMetaForDiff, isJsonSemanticallyEqual } from './entity-utils.helper';

export interface DatasetFieldSchema {
    key: string;
    label: string;
    type: 'text' | 'number' | 'boolean' | 'select' | 'textarea' | 'json';
    required?: boolean;
    options?: Array<{ label: string; value: string }>;
    default?: any;
    placeholder?: string;
}

export interface SaveDatasetParams {
    id?: string;
    siteId: string;
    collectionId?: string;
    schemaSlug?: string;
    schemaId?: string;
    slug?: string;
    title: string;
    summary?: string;
    data: Record<string, any>;
    stripEnvelopeKeys?: boolean;
    status?: 'draft' | 'published';
    sortOrder?: number;
    commitMessage?: string;
    collectStmts?: D1PreparedStatement[];
    skipSlugConflictCheck?: boolean;
}

function normalizeDatasetItemSlug(rawSlug: unknown): string {
    return normalizeContentSlug(String(rawSlug || ''), 'dataset');
}

import { parseJson } from '../core/utils';
import { normalizeContentSlug } from '../../shared/content-rules';

export function validateDatasetPayload(
    fieldsSchema: DatasetFieldSchema[],
    data: Record<string, any>
): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    for (const field of fieldsSchema) {
        const val = data[field.key];

        if (field.required && (val === undefined || val === null || val === '')) {
            errors.push(`Required field [${field.label || field.key}] cannot be empty`);
            continue;
        }

        if (val !== undefined && val !== null && val !== '') {
            if (field.type === 'number') {
                const num = Number(val);
                if (isNaN(num)) {
                    errors.push(`Field [${field.label || field.key}] must be a valid number`);
                }
            } else if (field.type === 'boolean') {
                if (typeof val !== 'boolean' && val !== 'true' && val !== 'false' && val !== 1 && val !== 0) {
                    errors.push(`Field [${field.label || field.key}] must be a boolean`);
                }
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

async function persistSingleDatasetItem(
    ctx: HookContext,
    params: SaveDatasetParams
): Promise<{ id: string; success: boolean; versionNumber: number; versionId?: string; unchanged?: boolean; slug?: string; collectionSlug?: string; schemaSlug?: string }> {
    const siteId = await resolveActiveSiteId(ctx.dal, params.siteId || ctx.siteId);
    await assertSiteAdmin(ctx.dal, siteId, ctx.user);

    const authorId = ctx.user?.id || 'admin';
    const isEdit = !!params.id;
    const datasetId = params.id || nanoId('ds');
    const existingItem = isEdit ? await findDatasetById(ctx.dal.db, datasetId, undefined, true) : null;
    if (existingItem && existingItem.site_id !== siteId) {
        denyCrossSite();
    }
    if (existingItem?.deleted_at) {
        throw new Error('CANNOT_EDIT_TRASHED_ENTITY');
    }
    const status = params.status || existingItem?.status || 'draft';
    const rawSlug = normalizeDatasetItemSlug(params.slug);
    const slug = rawSlug || existingItem?.slug || `dataset-${datasetId.replace('ds_', '')}`;

    let resolvedCollectionId: string = params.collectionId || '';
    let resolvedSchemaSlug = (params.schemaSlug || '').trim();
    let resolvedCollectionSlug = resolvedSchemaSlug;

    if (resolvedCollectionId) {
        const col = await findDatasetCollectionById(ctx.dal.db, resolvedCollectionId, siteId);
        if (!col) throw new Error('DATASET_COLLECTION_NOT_FOUND');
        resolvedSchemaSlug = col.schema_key;
        resolvedCollectionSlug = col.slug;
    } else if (resolvedSchemaSlug) {
        const col = await findDatasetCollectionBySlug(ctx.dal.db, siteId, resolvedSchemaSlug);
        if (col) {
            resolvedCollectionId = col.id;
            resolvedSchemaSlug = col.schema_key;
            resolvedCollectionSlug = col.slug;
        }
    }

    if (!resolvedSchemaSlug) {
        throw new Error('SCHEMA_REQUIRED');
    }

    const schemaItem = await findSchemaBySlug(ctx.dal.db, siteId, resolvedSchemaSlug);
    const schemaId = schemaItem?.id || `schema_${resolvedSchemaSlug}`;
    const fieldsSchema: DatasetFieldSchema[] = schemaItem ? extractSchemaFields(schemaItem) : [];
    const checkRes = validateDatasetPayload(fieldsSchema, params.data);
    if (!checkRes.valid) {
        throw new Error(`CONTRACT_VIOLATION: ${checkRes.errors.join('; ')}`);
    }

    let cleanFields = params.data && typeof params.data === 'object' ? { ...params.data } : params.data;
    if (cleanFields && typeof cleanFields === 'object') {
        if (params.stripEnvelopeKeys) {
            // Strip top-level table and envelope columns so metadata.fields stays strictly custom data.
            const envelopeKeys = new Set([
                'id', 'slug', 'status', 'sort_order', 'schema_slug', 'schema_id', 'collection_id', 'site_id',
                'summary', 'title', 'name', 'created_at', 'updated_at', 'deleted_at',
                'current_version_id', 'curator_id'
            ]);
            cleanFields = Object.fromEntries(
                Object.entries(cleanFields).filter(([k]) => !envelopeKeys.has(k))
            );
        } else {
            delete cleanFields.sort_order;
        }
    }

    const metadataPayload = {
        collection_id: resolvedCollectionId,
        schema_slug: resolvedSchemaSlug,
        schema_id: schemaId,
        fields: cleanFields
    };
    const metadataStr = JSON.stringify(metadataPayload);
    const contentRaw = JSON.stringify(cleanFields, null, 2);

    if (!params.skipSlugConflictCheck) {
        const hasSlugConflict = await findDatasetSlugConflict(ctx.dal.db, siteId, resolvedCollectionId, slug, existingItem ? datasetId : undefined);
        if (hasSlugConflict) {
            throw new Error('DATASET_SLUG_CONFLICT');
        }
    }

    const maxVer = existingItem ? await findMaxEntityVersionNumberByType(ctx.dal.db, 'dataset', datasetId) : 0;
    const latestVer = existingItem ? await findLatestEntityVersionByType(ctx.dal.db, 'dataset', datasetId) : null;
    const sortOrder = params.sortOrder !== undefined && params.sortOrder !== null && Number.isFinite(Number(params.sortOrder))
        ? Math.trunc(Number(params.sortOrder))
        : undefined;

    if (existingItem) {
        assertExpectedVersionMatch(existingItem, (params as any).expectedVersionId ?? (params as any).expected_version_id);
        const existingMetaObj = parseJson<Record<string, any>>(existingItem.metadata, {});
        const isContentUnchanged = Boolean(latestVer && isJsonSemanticallyEqual(latestVer.content_raw || '', contentRaw));
        const isMetaUnchanged = existingItem.title === params.title
            && (existingItem.summary || '') === (params.summary || '')
            && existingItem.slug === slug
            && (existingItem.status || 'draft') === status
            && (sortOrder === undefined || Number(existingItem.sort_order ?? 0) === sortOrder)
            && (existingMetaObj.collection_id || '') === resolvedCollectionId
            && (existingMetaObj.schema_slug || '') === resolvedSchemaSlug
            && normalizeMetaForDiff(existingMetaObj) === normalizeMetaForDiff(metadataPayload);
        if (latestVer && isContentUnchanged && isMetaUnchanged) {
            return {
                id: datasetId,
                success: true,
                versionNumber: latestVer.version_number,
                versionId: latestVer.id,
                unchanged: true,
                slug,
                collectionSlug: resolvedCollectionSlug,
                schemaSlug: resolvedSchemaSlug
            } as any;
        }
        const reuseVerId = (latestVer && isContentUnchanged) ? latestVer.id : nanoId('ver');
        const nextVer = (latestVer && isContentUnchanged) ? latestVer.version_number : ((maxVer || 1) + 1);
        const stmts: D1PreparedStatement[] = [
            buildUpdateDatasetStatement(ctx.dal.db, {
                id: datasetId,
                siteId,
                slug,
                title: params.title,
                summary: params.summary || '',
                metadataStr,
                currentVersionId: reuseVerId,
                status,
                sortOrder
            })
        ];
        if (!latestVer || !isContentUnchanged) {
            stmts.push(
                buildInsertDatasetVersionStatement(ctx.dal.db, {
                    id: reuseVerId,
                    siteId,
                    datasetId,
                    versionNumber: nextVer,
                    title: params.title,
                    summary: params.summary || '',
                    contentRaw,
                    metadataStr,
                    commitMessage: params.commitMessage || 'Update dataset version',
                    authorId
                })
            );
        } else {
            stmts.push(
                buildUpdateEntityVersionSnapshotStatement(ctx.dal.db, {
                    versionId: latestVer.id,
                    title: params.title,
                    summary: params.summary || '',
                    metadataSnapshot: metadataStr
                })
            );
        }
        if (params.collectStmts) {
            params.collectStmts.push(...stmts);
        } else {
            await ctx.dal.batch(stmts);
        }
        return {
            id: datasetId,
            success: true,
            versionNumber: nextVer,
            versionId: reuseVerId,
            unchanged: false,
            slug,
            collectionSlug: resolvedCollectionSlug,
            schemaSlug: resolvedSchemaSlug
        } as any;
    }

    const verId = nanoId('ver');
    const verStmt = buildInsertDatasetVersionStatement(ctx.dal.db, {
        id: verId,
        siteId,
        datasetId,
        versionNumber: 1,
        title: params.title,
        summary: params.summary || '',
        contentRaw,
        metadataStr,
        commitMessage: params.commitMessage || 'Initial item creation',
        authorId
    });

    const insertStmts = [
        ...buildPurgeTrashedDatasetStatements(ctx.dal.db, siteId, resolvedCollectionId, slug),
        buildInsertDatasetStatement(ctx.dal.db, {
            id: datasetId,
            siteId,
            collectionId: resolvedCollectionId,
            schemaSlug: resolvedSchemaSlug,
            schemaId,
            slug,
            title: params.title,
            summary: params.summary || '',
            metadataStr,
            currentVersionId: verId,
            status,
            sortOrder
        }),
        verStmt
    ];
    if (params.collectStmts) {
        params.collectStmts.push(...insertStmts);
    } else {
        await ctx.dal.batch(insertStmts);
    }

    return {
        id: datasetId,
        success: true,
        versionNumber: 1,
        versionId: verId,
        unchanged: false,
        slug,
        collectionSlug: resolvedCollectionSlug,
        schemaSlug: resolvedSchemaSlug
    };
}

async function resolveCollectionTarget(
    db: any,
    siteId: string,
    collectionId?: string,
    initialSchemaSlug = '',
    initialCollectionSlug = ''
): Promise<{ collectionId?: string; schemaSlug: string; collectionSlug: string }> {
    const schemaSlug = initialSchemaSlug;
    const explicitColSlug = initialCollectionSlug.trim();
    if (collectionId) {
        const col = await findDatasetCollectionById(db, collectionId, siteId);
        if (!col) throw new Error('DATASET_COLLECTION_NOT_FOUND');
        return { collectionId, schemaSlug: col.schema_key, collectionSlug: col.slug };
    }
    if (explicitColSlug) {
        const col = await findDatasetCollectionBySlug(db, siteId, explicitColSlug);
        if (col) return { collectionId: col.id, schemaSlug: col.schema_key || schemaSlug, collectionSlug: col.slug };
    }
    if (schemaSlug) {
        const col = await findDatasetCollectionBySlug(db, siteId, schemaSlug);
        if (col) return { collectionId: col.id, schemaSlug: col.schema_key, collectionSlug: col.slug };
    }
    return { collectionId, schemaSlug, collectionSlug: explicitColSlug || schemaSlug };
}

export const datasetPlugin: WalnutPlugin = {
    name: 'dataset',
    setup(engine) {
        engine.registerService<SaveDatasetParams, { id: string; success: boolean; versionNumber: number }>(
            'DATASET_SAVE',
            async (ctx) => {
                return await persistSingleDatasetItem(ctx, ctx.data);
            }
        );

        engine.tapAfter<SaveDatasetParams, { id: string; success: boolean; unchanged?: boolean; versionNumber: number; collectionSlug?: string; schemaSlug?: string }>(
            'DATASET_SAVE',
            async (ctx) => {
                if (ctx.result?.unchanged) return;
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                const depCandidates = Array.from(new Set([
                    ctx.data?.schemaSlug,
                    ctx.result?.schemaSlug,
                    ctx.result?.collectionSlug
                ].filter((v): v is string => Boolean(v))));
                const keys = depCandidates.length > 0
                    ? depCandidates.map(s => `dataset:${s}`)
                    : ['dataset:*'];
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: keys,
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
            }
        );

        engine.registerService<
            { siteId: string; name: string; slug: string; schemaKey: string; description?: string },
            { id: string; slug: string; name: string; schemaKey: string; success: boolean }
        >('DATASET_COLLECTION_CREATE', async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);

            const name = String(ctx.data.name || '').trim();
            const slug = normalizeContentSlug(ctx.data.slug || '', 'dataset');
            const schemaKey = String(ctx.data.schemaKey || '').trim();
            if (!name || !slug || !schemaKey) {
                throw new Error('DATASET_COLLECTION_FIELDS_REQUIRED');
            }
            if (!/^[a-z0-9\p{L}][a-z0-9\p{L}_-]*$/u.test(slug)) {
                throw new Error('DATASET_COLLECTION_INVALID_SLUG');
            }

            const schemaExists = await findSchemaBySlug(ctx.dal.db, siteId, schemaKey);
            if (!schemaExists) {
                throw new Error(`SCHEMA_NOT_FOUND: ${schemaKey}`);
            }

            const existing = await findDatasetCollectionBySlug(ctx.dal.db, siteId, slug);
            if (existing) {
                throw new Error(`DATASET_COLLECTION_SLUG_EXISTS: ${slug}`);
            }

            const id = nanoId('col');
            await ctx.dal.batch([
                buildPurgeTrashedDatasetCollectionStatement(ctx.dal.db, siteId, slug),
                buildInsertDatasetCollectionStatement(ctx.dal.db, {
                    id,
                    siteId,
                    slug,
                    name,
                    schemaKey,
                    description: String(ctx.data.description || '').trim()
                })
            ]);
            return { id, slug, name, schemaKey, success: true };
        });

        engine.registerService<
            { siteId: string; id: string; name: string; slug?: string; description?: string },
            { id: string; slug: string; oldSlug: string; schemaKey: string; success: boolean }
        >('DATASET_COLLECTION_META_SAVE', async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);

            const existing = await findDatasetCollectionById(ctx.dal.db, ctx.data.id, siteId);
            if (!existing) throw new Error('DATASET_COLLECTION_NOT_FOUND');

            const name = String(ctx.data.name || '').trim();
            if (!name) throw new Error('DATASET_COLLECTION_FIELDS_REQUIRED');

            let nextSlug: string | undefined;
            if (ctx.data.slug && ctx.data.slug.trim() !== existing.slug) {
                const candidate = normalizeContentSlug(ctx.data.slug, 'dataset');
                if (!candidate || !/^[a-z0-9\p{L}][a-z0-9\p{L}_-]*$/u.test(candidate)) {
                    throw new Error('DATASET_COLLECTION_INVALID_SLUG');
                }
                const conflict = await findDatasetCollectionBySlug(ctx.dal.db, siteId, candidate);
                if (conflict && conflict.id !== existing.id) {
                    throw new Error(`DATASET_COLLECTION_SLUG_EXISTS: ${candidate}`);
                }
                nextSlug = candidate;
            }

            await ctx.dal.batch([
                ...(nextSlug ? [buildPurgeTrashedDatasetCollectionStatement(ctx.dal.db, siteId, nextSlug)] : []),
                buildUpdateDatasetCollectionStatement(ctx.dal.db, {
                    id: existing.id,
                    siteId,
                    name,
                    slug: nextSlug,
                    description: ctx.data.description
                })
            ]);
            return {
                id: existing.id,
                slug: nextSlug || existing.slug,
                oldSlug: existing.slug,
                schemaKey: existing.schema_key,
                success: true
            };
        });

        engine.registerService<
            { siteId: string; ids: string[] },
            { deletedIds: string[]; slugs: string[]; success: boolean }
        >('DATASET_COLLECTION_DELETE', async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);

            const ids = Array.isArray(ctx.data.ids) ? ctx.data.ids.filter(Boolean) : [];
            if (ids.length === 0) return { deletedIds: [], slugs: [], success: true };
            if (ids.length > 50) throw new Error('BATCH_LIMIT_EXCEEDED');

            const stmts: D1PreparedStatement[] = [];
            const deletedIds: string[] = [];
            const slugs: string[] = [];

            for (const colId of ids) {
                const col = await findDatasetCollectionById(ctx.dal.db, colId, siteId);
                if (!col) continue;
                deletedIds.push(col.id);
                slugs.push(col.slug);
                stmts.push(
                    buildSoftDeleteDatasetCollectionStatement(ctx.dal.db, siteId, col.id),
                    buildSoftDeleteDatasetsByCollectionStatement(ctx.dal.db, siteId, col.id),
                    buildSoftDeleteDatasetVersionsByCollectionStatement(ctx.dal.db, siteId, col.id)
                );
            }

            if (stmts.length > 0) {
                await ctx.dal.batch(stmts);
            }
            return { deletedIds, slugs, success: true };
        });

        engine.tapAfter<{ siteId: string; ids: string[] }, { deletedIds: string[]; slugs: string[]; success: boolean }>(
            'DATASET_COLLECTION_DELETE',
            async (ctx) => {
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                const slugs = ctx.result?.slugs || [];
                const keys = slugs.length > 0
                    ? Array.from(new Set(slugs.map((s) => `dataset:${s}`)))
                    : ['dataset:*'];
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: keys,
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
            }
        );

        engine.registerService<
            {
                siteId: string;
                collectionId?: string;
                schemaSlug?: string;
                rows: Array<{ id?: string; title: string; summary?: string; fields: Record<string, any> }>;
                deletedIds?: string[];
            },
            { savedCount: number; deletedCount: number; collectionSlug?: string; success: boolean }
        >('DATASET_COLLECTION_SAVE', async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);

            const { collectionId, schemaSlug, collectionSlug } = await resolveCollectionTarget(
                ctx.dal.db,
                siteId,
                ctx.data.collectionId,
                ctx.data.schemaSlug || ''
            );

            const deletedIds = Array.isArray(ctx.data.deletedIds) ? ctx.data.deletedIds.filter(Boolean) : [];
            const rows = Array.isArray(ctx.data.rows) ? ctx.data.rows : [];
            if (rows.length > 15 || deletedIds.length > 15) {
                throw new Error('BATCH_LIMIT_EXCEEDED');
            }
            const schemaItem = schemaSlug ? await findSchemaBySlug(ctx.dal.db, siteId, schemaSlug) : null;
            const fieldsSchema: DatasetFieldSchema[] = schemaItem ? extractSchemaFields(schemaItem) : [];
            for (const row of rows) {
                const checkRes = validateDatasetPayload(fieldsSchema, row.fields || {});
                if (!checkRes.valid) {
                    throw new Error(`CONTRACT_VIOLATION: ${checkRes.errors.join('; ')}`);
                }
            }
            const batchStmts: D1PreparedStatement[] = [];
            let savedCount = 0;
            for (const row of rows) {
                const rowTitle = String(row.title || row.fields?.title || row.fields?.name || `Item #${savedCount + 1}`).trim();
                if (!rowTitle) continue;
                const rawSort = (row as any).sort_order ?? row.fields?.sort_order;
                await persistSingleDatasetItem(ctx, {
                    id: row.id || undefined,
                    siteId,
                    collectionId,
                    schemaSlug,
                    status: (row as any).status || (row.id ? undefined : 'draft'),
                    title: rowTitle,
                    summary: String(row.summary || row.fields?.summary || ''),
                    data: row.fields || {},
                    sortOrder: rawSort !== undefined && rawSort !== '' ? Number(rawSort) : undefined,
                    commitMessage: 'Batch collection save',
                    collectStmts: batchStmts
                });
                savedCount++;
            }

            if (deletedIds.length > 0) {
                for (const id of deletedIds) {
                    const existing = await findDatasetById(ctx.dal.db, id);
                    if (existing && existing.site_id === siteId && (!collectionId || existing.collection_id === collectionId)) {
                        batchStmts.push(...buildSoftDeleteNodeStatements(ctx.dal.db, id, 'dataset', siteId));
                    }
                }
            }
            for (let i = 0; i < batchStmts.length; i += 45) {
                await ctx.dal.batch(batchStmts.slice(i, i + 45));
            }

            const colRow = collectionId ? await findDatasetCollectionById(ctx.dal.db, collectionId, siteId).catch(() => null) : null;
            return { savedCount, deletedCount: deletedIds.length, collectionId, collectionSlug, schemaSlug: colRow?.schema_key, success: true };
        });

        engine.registerService<
            { siteId: string; collectionId?: string; collectionSlug?: string; schemaSlug?: string; onConflict?: 'error' | 'skip'; clearExisting?: boolean; statusMode?: 'preserve' | 'draft'; items: any[] },
            { count: number; skippedCount: number; collectionSlug?: string; success: boolean }
        >('DATASET_BATCH_IMPORT', async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);

            const { collectionId, schemaSlug, collectionSlug } = await resolveCollectionTarget(
                ctx.dal.db,
                siteId,
                ctx.data.collectionId,
                ctx.data.schemaSlug || '',
                ctx.data.collectionSlug || ''
            );

            const items = Array.isArray(ctx.data.items) ? ctx.data.items : [];
            if (items.length > 15) {
                throw new Error('BATCH_LIMIT_EXCEEDED');
            }
            const schemaItem = schemaSlug ? await findSchemaBySlug(ctx.dal.db, siteId, schemaSlug) : null;
            const fieldsSchema: DatasetFieldSchema[] = schemaItem ? extractSchemaFields(schemaItem) : [];
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                const nestedFields = (item.fields && typeof item.fields === 'object')
                    ? item.fields
                    : ((item.data && typeof item.data === 'object') ? item.data : null);
                const itemTitle = item.title || item.name || nestedFields?.title || nestedFields?.name || `Imported Item #${i + 1}`;
                const itemSummary = item.summary ?? nestedFields?.summary ?? '';
                const baseFields = nestedFields || item;
                const checkRes = validateDatasetPayload(fieldsSchema, {
                    ...baseFields,
                    ...(baseFields?.title === undefined ? { title: itemTitle } : {}),
                    ...(baseFields?.summary === undefined ? { summary: itemSummary } : {})
                });
                if (!checkRes.valid) {
                    throw new Error(`CONTRACT_VIOLATION: ${checkRes.errors.join('; ')}`);
                }
            }
            const skipConflicts = ctx.data.onConflict === 'skip';
            const seenBatchSlugs = new Set<string>();
            const activeItems: Array<{ item: any; normSlug: string }> = [];
            for (const item of items) {
                const normSlug = normalizeDatasetItemSlug(item.slug);
                if (normSlug) {
                    if (seenBatchSlugs.has(normSlug)) {
                        if (!skipConflicts) {
                            throw new Error(`DATASET_SLUG_CONFLICT: Duplicate slug [${normSlug}] in batch`);
                        }
                        continue;
                    }
                    if (!ctx.data.clearExisting) {
                        const conflict = await findDatasetSlugConflict(ctx.dal.db, siteId, collectionId || '', normSlug);
                        if (conflict) {
                            if (!skipConflicts) {
                                throw new Error(`DATASET_SLUG_CONFLICT: Slug [${normSlug}] already exists`);
                            }
                            continue;
                        }
                    }
                    seenBatchSlugs.add(normSlug);
                }
                activeItems.push({ item, normSlug });
            }

            const batchStmts: D1PreparedStatement[] = [];
            if (ctx.data.clearExisting && collectionId) {
                batchStmts.push(buildSoftDeleteDatasetsByCollectionStatement(ctx.dal.db, siteId, collectionId));
            }
            let successCount = 0;
            const skippedCount = items.length - activeItems.length;
            for (const { item } of activeItems) {
                const nestedFields = (item.fields && typeof item.fields === 'object')
                    ? item.fields
                    : ((item.data && typeof item.data === 'object') ? item.data : null);
                const itemTitle = item.title || item.name || nestedFields?.title || nestedFields?.name || `Imported Item #${successCount + 1}`;
                const itemSummary = item.summary ?? nestedFields?.summary ?? '';
                const baseFields = nestedFields || item;
                const validationData = {
                    ...baseFields,
                    ...(baseFields?.title === undefined ? { title: itemTitle } : {}),
                    ...(baseFields?.summary === undefined ? { summary: itemSummary } : {})
                };
                const rawSort = item.sort_order ?? nestedFields?.sort_order;
                const forceDraft = (ctx.data as any).statusMode === 'draft' || (ctx.data as any).status_mode === 'draft';
                const importedStatus = forceDraft
                    ? 'draft'
                    : (item.status === 'draft' || item.status === 'published' ? item.status : 'draft');
                await persistSingleDatasetItem(ctx, {
                    siteId,
                    collectionId,
                    schemaSlug,
                    slug: item.slug ? String(item.slug) : undefined,
                    status: importedStatus,
                    title: itemTitle,
                    summary: itemSummary,
                    data: validationData,
                    sortOrder: rawSort !== undefined && rawSort !== '' ? Number(rawSort) : undefined,
                    stripEnvelopeKeys: true,
                    commitMessage: 'Bulk imported initial version',
                    collectStmts: batchStmts,
                    skipSlugConflictCheck: Boolean(ctx.data.clearExisting && collectionId)
                });
                successCount++;
            }
            for (let i = 0; i < batchStmts.length; i += 45) {
                await ctx.dal.batch(batchStmts.slice(i, i + 45));
            }
            return { count: successCount, skippedCount, collectionSlug, success: true };
        });

        engine.registerService<{ id: string; siteId?: string }, { success: boolean; schemaSlug?: string; collectionSlug?: string }>(
            'DATASET_DELETE',
            async (ctx) => {
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const existing = assertPresent(await findDatasetById(ctx.dal.db, ctx.data.id, siteId));
                const colRow = existing.collection_id ? await findDatasetCollectionById(ctx.dal.db, existing.collection_id, siteId).catch(() => null) : null;
                await ctx.dal.batch(
                    buildSoftDeleteNodeStatements(ctx.dal.db, ctx.data.id, 'dataset', siteId)
                );
                return { success: true, schemaSlug: existing?.schema_slug, collectionSlug: colRow?.slug };
            }
        );

        for (const dsAction of [
            'DATASET_COLLECTION_CREATE',
            'DATASET_COLLECTION_META_SAVE',
            'DATASET_COLLECTION_SAVE',
            'DATASET_BATCH_IMPORT',
            'DATASET_DELETE'
        ] as const) {
            engine.tapAfter<any, any>(dsAction, async (ctx) => {
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                const candidates = [
                    ctx.data?.schemaSlug,
                    ctx.result?.schemaSlug,
                    ctx.data?.schemaKey,
                    ctx.result?.schemaKey,
                    ctx.result?.collectionSlug,
                    ctx.data?.slug,
                    ctx.result?.slug,
                    ctx.result?.oldSlug
                ].filter(Boolean);
                const keys = Array.from(new Set([
                    ...candidates.map(s => `dataset:${s}`),
                    'dataset:*'
                ]));
                await invalidateSiteCache(ctx.dal.db, {
                    siteId,
                    invalidateSiteMemory: false,
                    invalidateQuery: true,
                    dependencies: keys,
                    includeSystemFeeds: true,
                    env: ctx.env,
                    host: ctx.host
                });
            });
        }
    }
};
