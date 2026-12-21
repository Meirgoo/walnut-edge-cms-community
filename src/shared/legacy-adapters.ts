/**
 * Centralized Legacy Compatibility & Migration Adapters
 *
 * Isolates all transitional read/import adapters during 0.9.x -> 1.0.0 so every
 * backward-compatibility shim has a single traceable owner and sunset path.
 * Active write paths MUST NOT rely on these adapters to emit legacy fields.
 */

export interface LegacyCoverSource {
    coverImageUrl?: unknown;
    cover_image_url?: unknown;
    cover_image?: unknown;
    metadata?: Record<string, any> | null;
    legacyMetadata?: Record<string, any> | null;
}

/**
 * [Sunset > v1.0.0 after 0.9.4 backfill verification]
 * Prefer physical articles/pages.cover_image_url; fall back to legacy metadata.cover_image_url on untouched DB rows.
 */
export function resolveLegacyCoverImageUrl(
    physicalCover: unknown,
    legacyMetaCover?: unknown
): string {
    const primary = String(physicalCover ?? '').trim();
    if (primary) return primary;
    return String(legacyMetaCover ?? '').trim();
}

/**
 * [AI Contract & Legacy Porter Boundary]
 * Extract cover_image_url from outer JSON payloads (camelCase, snake_case, meta.cover_image_url, or legacy cover_image)
 * into a normalized value ready for the physical column, never for dual-writing metadata.cover_image_url.
 */
export function extractLegacyCoverImageInput(src: LegacyCoverSource): {
    hasExplicitInput: boolean;
    value: string;
} {
    const meta = src.metadata && typeof src.metadata === 'object' ? src.metadata : undefined;
    const legacyMeta = src.legacyMetadata && typeof src.legacyMetadata === 'object' ? src.legacyMetadata : undefined;
    const hasExplicitInput = src.coverImageUrl !== undefined
        || src.cover_image_url !== undefined
        || src.cover_image !== undefined
        || Boolean(meta && meta.cover_image_url !== undefined)
        || Boolean(legacyMeta && legacyMeta.cover_image_url !== undefined);
    const raw = src.coverImageUrl
        ?? src.cover_image_url
        ?? meta?.cover_image_url
        ?? legacyMeta?.cover_image_url
        ?? src.cover_image
        ?? '';
    return {
        hasExplicitInput,
        value: String(raw || '').trim()
    };
}

/**
 * Strip legacy metadata.cover_image_url before persisting metadata JSON.
 */
export function stripLegacyCoverImageField(meta: Record<string, any> | null | undefined): void {
    if (meta && typeof meta === 'object' && 'cover_image_url' in meta) {
        delete meta.cover_image_url;
    }
}

/**
 * [Sunset > v1.0.0 once pre-1.0 D1 snapshots/exports retire]
 * Translate legacy `maturity` values into canonical `progress` for articles (default 'none') and micros (default '').
 */
export function resolveLegacyMaturityToProgress(
    progressVal: unknown,
    legacyMaturityVal: unknown,
    kind: 'article' | 'micro'
): string {
    const raw = progressVal !== undefined && progressVal !== null && String(progressVal).trim() !== ''
        ? String(progressVal).trim()
        : String(legacyMaturityVal ?? '').trim();
    if (kind === 'micro') {
        return raw === 'none' ? '' : raw;
    }
    return raw || 'none';
}

/**
 * Normalize a single article row from v0.9.x backups (`maturity` -> `progress`, legacy `metadata.cover_image_url`).
 */
export function adaptLegacyArticleSnapshotRow<T extends Record<string, any>>(row: T): {
    row: T;
    adapted: boolean;
} {
    let adapted = false;
    const copy: Record<string, any> = { ...row };
    if ('maturity' in copy) {
        adapted = true;
        if (copy.progress === undefined) {
            copy.progress = resolveLegacyMaturityToProgress(undefined, copy.maturity, 'article');
        }
        delete copy.maturity;
    }
    if (!String(copy.cover_image_url || '').trim() && copy.metadata) {
        try {
            const parsed = typeof copy.metadata === 'string' ? JSON.parse(copy.metadata) : copy.metadata;
            if (parsed && typeof parsed === 'object' && parsed.cover_image_url) {
                copy.cover_image_url = String(parsed.cover_image_url).trim();
                delete parsed.cover_image_url;
                copy.metadata = typeof copy.metadata === 'string' ? JSON.stringify(parsed) : parsed;
                adapted = true;
            }
        } catch {}
    }
    return { row: copy as T, adapted };
}
