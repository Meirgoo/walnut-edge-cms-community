import type { MicroProgress, ArticleStatus } from '../types';
import { parseJson } from '../core/utils-core';
import { normalizeTaxonomySlug } from '../../shared/route-path-utils';
import { normalizeOptionalSortOrder } from '../../shared/content-rules';

export interface SaveEntityPayload {
    id?: string;
    siteId?: string;
    slug?: string;
    type?: string;
    locale?: string;
    translationGroupId?: string | null;
    progress?: MicroProgress;
    visibility?: string;
    status?: ArticleStatus;
    title?: string;
    summary?: string;
    coverImageUrl?: string | null;
    contentRaw?: string;
    publishedAt?: string | null;
    published_at?: string | null;
    timezone?: string;
    expectedVersionId?: string | null;
    expected_version_id?: string | null;
    expectedUpdatedAt?: string | null;
    expected_updated_at?: string | null;
    _rev?: string | null;
    metadata?: Record<string, any>;
    commitMessage?: string;
    isEdit?: boolean;
}

export interface SaveEntityResult {
    id: string;
    versionId: string;
    versionNumber: number;
    isEdit: boolean;
    unchanged: boolean;
    siteId: string;
    slug: string;
    title: string;
    type: string;
    locale: string;
    status: ArticleStatus;
    extraDirtyPaths?: string[];
    extraPurgePaths?: string[];
    oldTranslationGroupId?: string | null;
    translationGroupId?: string | null;
    isTemplate?: boolean;
    publishedAt?: string | null;
    visibility?: string;
    metadata?: Record<string, any>;
    updatedAt?: string;
    rev?: string;
    notices?: string[];
}

export function isExplicitPublishedAtNull(data: any): boolean {
    return data?.publishedAt === null || data?.published_at === null;
}

export function formatEntityRev(versionId?: string | null, updatedAt?: string | null): string {
    return `${String(versionId || '').trim()}:${String(updatedAt || '').trim()}`;
}

export function assertExpectedVersionMatch(
    existing: { current_version_id?: string | null; updated_at?: string | null } | null | undefined,
    expectedVersionId?: unknown,
    expectedUpdatedAtOrRev?: unknown
): void {
    const expVer = typeof expectedVersionId === 'string' ? expectedVersionId.trim() : '';
    if (expVer && existing?.current_version_id && existing.current_version_id !== expVer) {
        throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
    }
    const expRevRaw = typeof expectedUpdatedAtOrRev === 'string' ? expectedUpdatedAtOrRev.trim() : '';
    if (!expRevRaw || !existing) return;
    const colonIdx = expRevRaw.indexOf(':');
    const isCompositeRev = colonIdx > 0 && (expRevRaw.startsWith('ver_') || expRevRaw.startsWith('ds_ver_') || expRevRaw.includes('Z'));
    if (isCompositeRev && colonIdx > 0) {
        const revVer = expRevRaw.slice(0, colonIdx).trim();
        const revUpdated = expRevRaw.slice(colonIdx + 1).trim();
        if (revVer && existing.current_version_id && existing.current_version_id !== revVer) {
            throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
        }
        if (revUpdated && existing.updated_at && existing.updated_at !== revUpdated) {
            throw new Error('VERSION_CONFLICT: Content metadata has been modified in another session, please reload before saving');
        }
        return;
    }
    if (existing.updated_at && existing.updated_at !== expRevRaw) {
        throw new Error('VERSION_CONFLICT: Content has been modified in another session, please reload before saving');
    }
}

export function preserveUntouchedCategoryMeta(
    data: any,
    existingMetaObj: Record<string, any>,
    targetMetaObj: Record<string, any>
): void {
    if (
        data?.metadata?.category === undefined &&
        (data as any)?.category === undefined &&
        typeof existingMetaObj?.category === 'string' &&
        existingMetaObj.category.trim() &&
        existingMetaObj.category.trim() !== '/'
    ) {
        targetMetaObj.category = existingMetaObj.category.trim();
    }
}

export function extractExplicitTranslationGroupInput(data: any, metaObj: Record<string, any>): {
    hasExplicitTgField: boolean;
    rawExplicitTg: unknown;
} {
    const hasExplicitTgField = data?.translationGroupId !== undefined;
    const rawExplicitTg = data?.translationGroupId;
    delete metaObj.translation_group;
    delete metaObj.translation_group_id;
    return { hasExplicitTgField, rawExplicitTg };
}

const OPTIONAL_EMPTY_META_KEYS = [
    'source_url', 'og_image', 'canonical_url',
    'robots', 'template_page_id',
    'seo_title', 'seo_description', 'redirect_url', 'tags', 'keywords'
] as const;

export function pruneEmptyOptionalMetaFields(meta: Record<string, any>): void {
    if (!meta || typeof meta !== 'object') return;
    delete meta.folder;
    delete meta.access_permission;
    delete meta.scheduled_at;
    delete meta.template_id;
    delete meta.template_slug;
    // cover_image_url lives solely in physical articles/pages columns; strip metadata duplicates on write.
    delete meta.cover_image_url;
    if (meta.category !== undefined) {
        const cleanCat = String(meta.category || '').trim();
        if (!cleanCat || cleanCat === '/') delete meta.category;
        else meta.category = cleanCat;
    }
    if (meta.sort_order !== undefined) {
        const cleanSortOrder = normalizeOptionalSortOrder(meta.sort_order);
        if (cleanSortOrder === undefined) delete meta.sort_order;
        else meta.sort_order = cleanSortOrder;
    }
    for (const optKey of OPTIONAL_EMPTY_META_KEYS) {
        const val = meta[optKey];
        if ((typeof val === 'string' && !val.trim()) || (Array.isArray(val) && val.length === 0)) {
            delete meta[optKey];
        }
    }
}

export function extractEntityTaxonomyTerms(metaRaw: unknown): { tags: string[]; category: string } {
    const meta = parseJson<Record<string, any>>(metaRaw, {});
    const rawTags = Array.isArray(meta.tags)
        ? meta.tags
        : (typeof meta.tags === 'string' ? meta.tags.split(',') : []);
    const tags = Array.from(new Set(rawTags.map((t: any) => normalizeTaxonomySlug(String(t ?? ''))).filter(Boolean)));
    const category = meta.category ? normalizeTaxonomySlug(String(meta.category)) : '';
    return { tags, category };
}

export function sortJsonValue(val: unknown): unknown {
    if (Array.isArray(val)) return val.map(sortJsonValue);
    if (val && typeof val === 'object') {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(val as Record<string, unknown>).sort()) {
            const v = (val as Record<string, unknown>)[k];
            if (v !== undefined) sorted[k] = sortJsonValue(v);
        }
        return sorted;
    }
    return val;
}

export function normalizeMetaForDiff(
    meta: Record<string, any>,
    shouldOmit?: (key: string, val: unknown) => boolean
): string {
    const out: Record<string, unknown> = {};
    for (const [k, rawV] of Object.entries(meta || {})) {
        if (rawV === undefined || rawV === null || rawV === '') continue;
        if (k === 'robots' && rawV === 'index, follow') continue;
        if (Array.isArray(rawV) && rawV.length === 0 && (k === 'aliases' || k === 'tags' || k === 'keywords')) continue;
        if (shouldOmit && shouldOmit(k, rawV)) continue;
        out[k] = sortJsonValue(rawV);
    }
    return JSON.stringify(sortJsonValue(out));
}

export function resolveAndStripEntityCoverInput(
    data: SaveEntityPayload & Record<string, any>,
    metaObj: Record<string, any>
): { hasExplicitCoverInput: boolean; explicitCoverImageUrl: string | null } {
    const meta = data.metadata && typeof data.metadata === 'object' ? data.metadata : undefined;
    const hasExplicitCoverInput = data.coverImageUrl !== undefined
        || data.cover_image_url !== undefined
        || Boolean(meta && meta.cover_image_url !== undefined);
    const rawCover = data.coverImageUrl ?? data.cover_image_url ?? meta?.cover_image_url ?? '';
    if (metaObj && typeof metaObj === 'object' && 'cover_image_url' in metaObj) {
        delete metaObj.cover_image_url;
    }
    return {
        hasExplicitCoverInput,
        explicitCoverImageUrl: String(rawCover || '').trim() || null
    };
}

export function isJsonSemanticallyEqual(rawA: string, rawB: string): boolean {
    if (rawA === rawB) return true;
    const parsedA = parseJson<unknown>(rawA, null);
    const parsedB = parseJson<unknown>(rawB, null);
    if (parsedA === null || parsedB === null) return false;
    return JSON.stringify(sortJsonValue(parsedA)) === JSON.stringify(sortJsonValue(parsedB));
}
