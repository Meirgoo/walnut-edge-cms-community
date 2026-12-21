import type { IPluginEngine, WalnutPlugin } from '../types';
import { createHookContext, nanoId } from '../kernel';
import {
    MAX_ECOSYSTEM_TOKENS_PER_SITE,
    buildRotateEcosystemTokenStatements,
    buildDeleteEcosystemTokenStatement,
    computeTokenSha256,
    findExcessEcosystemTokenIds,
    findEcosystemContentBySourceId,
    findEcosystemDatasetBySourceId,
    findSchemaBySlug,
    findDatasetCollectionBySlug,
    findSiteById,
    resolveSitePublicName,
    listSiteEcosystemTokens,
    setSystemRuntimeValue,
    deleteSystemRuntimeValue,
    consumeSystemRuntimeValue
} from '../core/dal';
import { parseJson } from '../core/utils';
import { assertSiteAdmin, resolveActiveSiteId } from './common.helper';

export const ALLOWED_ECOSYSTEM_APPS = new Set(['grain']);
export const ECOSYSTEM_APP_HEADERS = ['X-Edge-Ecosystem-App', 'X-Ecosystem-App'] as const;
export const ECOSYSTEM_PROTOCOL_VERSION = 1;
export const SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS = new Set<number>([1]);
export const ECOSYSTEM_PROTOCOL_VERSION_HEADERS = ['X-Edge-Ecosystem-Version', 'X-Ecosystem-Protocol-Version'] as const;

export function resolveEcosystemProtocolVersion(
    headerValue?: string | null,
    bodyValue?: unknown
): { ok: true; version: number } | { ok: false; raw: string } {
    const rawCandidate = (headerValue !== undefined && headerValue !== null && String(headerValue).trim() !== '')
        ? headerValue
        : bodyValue;
    if (rawCandidate === undefined || rawCandidate === null || String(rawCandidate).trim() === '') {
        return { ok: true, version: ECOSYSTEM_PROTOCOL_VERSION };
    }
    const cleaned = String(rawCandidate).trim().toLowerCase().replace(/^v/, '');
    const parsed = Number(cleaned);
    if (!Number.isInteger(parsed) || !SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS.has(parsed)) {
        return { ok: false, raw: String(rawCandidate).trim() };
    }
    return { ok: true, version: parsed };
}

interface OneTimeCodeEntry {
    siteId: string;
    app: string;
    userId: string;
    deviceName?: string;
    expiresAt: number;
}

function sanitizeEcosystemDeviceName(raw?: string): string {
    return String(raw || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 48);
}

const ONE_TIME_CODE_TTL_MS = 60 * 1000;
const oneTimeCodeStore = new Map<string, OneTimeCodeEntry>();

function pruneExpiredCodes(): void {
    const now = Date.now();
    for (const [code, entry] of oneTimeCodeStore.entries()) {
        if (now > entry.expiresAt) {
            oneTimeCodeStore.delete(code);
        }
    }
}

export async function issueEcosystemOneTimeCode(siteId: string, app: string, userId: string, db?: any, deviceName?: string): Promise<{ code: string; expiresInSeconds: number }> {
    pruneExpiredCodes();
    const code = nanoId('wn_code_', 24);
    const cleanDevice = sanitizeEcosystemDeviceName(deviceName);
    const entry: OneTimeCodeEntry = {
        siteId,
        app,
        userId,
        ...(cleanDevice ? { deviceName: cleanDevice } : {}),
        expiresAt: Date.now() + ONE_TIME_CODE_TTL_MS
    };
    oneTimeCodeStore.set(code, entry);
    if (db) {
        const codeHash = await computeTokenSha256(code);
        await setSystemRuntimeValue(db, `eco_code:${codeHash}`, JSON.stringify(entry)).catch(() => {});
    }
    return { code, expiresInSeconds: 60 };
}

export async function consumeEcosystemOneTimeCode(code: string, app?: string, db?: any): Promise<OneTimeCodeEntry | null> {
    pruneExpiredCodes();
    let entry = oneTimeCodeStore.get(code) || null;
    if (entry) {
        oneTimeCodeStore.delete(code);
    }
    const codeHash = db ? await computeTokenSha256(code) : '';
    const runtimeKey = codeHash ? `eco_code:${codeHash}` : '';
    if (!entry && db && runtimeKey) {
        const raw = await consumeSystemRuntimeValue(db, runtimeKey).catch(() => null);
        if (raw) {
            try { entry = JSON.parse(raw) as OneTimeCodeEntry; } catch {}
        }
    } else if (db && runtimeKey) {
        await deleteSystemRuntimeValue(db, runtimeKey).catch(() => {});
    }
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        return null;
    }
    if (app && entry.app !== app) {
        return null;
    }
    return entry;
}

export interface LooseEcosystemSyncInput {
    siteId?: string;
    app: string;
    protocolVersion?: number;
    payload: Record<string, any>;
}

export interface GrainBookMeta {
    hash?: string;
    title?: string;
    author?: string;
    cover?: string;
}

export interface GrainReadingMeta {
    status?: 'reading' | 'finished' | 'paused' | 'abandoned';
    progress?: number;
    durationSeconds?: number;
    chapter?: string;
    startedAt?: string | null;
    lastReadAt?: string | null;
    finishedAt?: string | null;
    rating?: number | null;
}

export interface GrainContextMeta {
    book?: GrainBookMeta;
    reading?: GrainReadingMeta;
    recordedAt?: string;
}

const GRAIN_BOOKS_SCHEMA_SLUG = 'grain_books';
const GRAIN_BOOKS_COLLECTION_SLUG = 'grain-books';
const GRAIN_BOOKS_SCHEMA_FIELDS = [
    { key: 'hash', label: 'Book Hash', type: 'text', required: true },
    { key: 'author', label: 'Author', type: 'text' },
    { key: 'cover', label: 'Cover Image', type: 'text' },
    {
        key: 'reading_status',
        label: 'Reading Status',
        type: 'select',
        options: [
            { label: 'reading', value: 'reading' },
            { label: 'finished', value: 'finished' },
            { label: 'paused', value: 'paused' },
            { label: 'abandoned', value: 'abandoned' }
        ]
    },
    { key: 'progress', label: 'Progress (0-1)', type: 'number' },
    { key: 'durationSeconds', label: 'Duration (s)', type: 'number' },
    { key: 'chapter', label: 'Current Chapter', type: 'text' },
    { key: 'startedAt', label: 'Started At', type: 'text' },
    { key: 'lastReadAt', label: 'Last Read At', type: 'text' },
    { key: 'finishedAt', label: 'Finished At', type: 'text' },
    { key: 'rating', label: 'Rating (0.5-5)', type: 'number' }
];

function isPlainRecord(v: unknown): v is Record<string, any> {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function sanitizeGrainCoverUrl(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 500 || /[\x00-\x1f\x7f\s<>'"]/.test(trimmed)) return '';
    if (trimmed.startsWith('/content/')) return trimmed;
    if (/^https:\/\//i.test(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
                return parsed.toString();
            }
        } catch {
            return '';
        }
    }
    return '';
}

function normalizeGrainBookMeta(rawBook: unknown): GrainBookMeta | undefined {
    if (!isPlainRecord(rawBook)) return undefined;
    const out: GrainBookMeta = {};
    if (typeof rawBook.hash === 'string' && rawBook.hash.trim()) {
        out.hash = rawBook.hash.trim().slice(0, 128);
    }
    if (typeof rawBook.title === 'string' && rawBook.title.trim()) {
        out.title = rawBook.title.trim().slice(0, 200);
    }
    if (typeof rawBook.author === 'string' && rawBook.author.trim()) {
        out.author = rawBook.author.trim().slice(0, 120);
    }
    const cleanCover = sanitizeGrainCoverUrl(rawBook.cover ?? rawBook.cover_url ?? rawBook.coverUrl);
    if (cleanCover) {
        out.cover = cleanCover;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeOptionalIsoTimestamp(raw: unknown): string | null | undefined {
    if (raw === null) return null;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim().slice(0, 64);
    if (!trimmed) return undefined;
    return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function normalizeGrainReadingMeta(rawReading: unknown): GrainReadingMeta | undefined {
    if (!isPlainRecord(rawReading)) return undefined;
    const out: GrainReadingMeta = {};
    if (typeof rawReading.status === 'string') {
        const cleanStatus = rawReading.status.trim().toLowerCase();
        if (cleanStatus === 'reading' || cleanStatus === 'finished' || cleanStatus === 'paused' || cleanStatus === 'abandoned') {
            out.status = cleanStatus;
        }
    }
    if (rawReading.progress !== undefined && rawReading.progress !== null && rawReading.progress !== '' && typeof rawReading.progress !== 'boolean') {
        const p = Number(rawReading.progress);
        if (Number.isFinite(p)) {
            out.progress = Math.round(Math.min(1, Math.max(0, p)) * 10000) / 10000;
        }
    }
    const rawDuration = rawReading.durationSeconds ?? rawReading.duration_seconds;
    if (rawDuration !== undefined && rawDuration !== null && rawDuration !== '' && typeof rawDuration !== 'boolean') {
        const d = Number(rawDuration);
        if (Number.isFinite(d) && d >= 0) {
            out.durationSeconds = Math.round(d);
        }
    }
    if (typeof rawReading.chapter === 'string' && rawReading.chapter.trim()) {
        out.chapter = rawReading.chapter.trim().slice(0, 200);
    }
    if ('startedAt' in rawReading || 'started_at' in rawReading) {
        const rawVal = 'startedAt' in rawReading ? rawReading.startedAt : rawReading.started_at;
        const startedAt = normalizeOptionalIsoTimestamp(rawVal);
        if (startedAt !== undefined) out.startedAt = startedAt;
    }
    if ('lastReadAt' in rawReading || 'last_read_at' in rawReading) {
        const rawVal = 'lastReadAt' in rawReading ? rawReading.lastReadAt : rawReading.last_read_at;
        const lastReadAt = normalizeOptionalIsoTimestamp(rawVal);
        if (lastReadAt !== undefined) out.lastReadAt = lastReadAt;
    }
    if ('finishedAt' in rawReading || 'finished_at' in rawReading) {
        const rawVal = 'finishedAt' in rawReading ? rawReading.finishedAt : rawReading.finished_at;
        const finishedAt = normalizeOptionalIsoTimestamp(rawVal);
        if (finishedAt !== undefined) out.finishedAt = finishedAt;
    }
    if ('rating' in rawReading) {
        if (rawReading.rating === null) {
            out.rating = null;
        } else if (rawReading.rating !== undefined && rawReading.rating !== '' && typeof rawReading.rating !== 'boolean') {
            const r = Number(rawReading.rating);
            if (Number.isFinite(r) && r > 0 && r <= 5) {
                out.rating = Math.min(5, Math.max(0.5, Math.round(r * 2) / 2));
            }
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeGrainContextMeta(raw: Record<string, any>): GrainContextMeta | undefined {
    const book = normalizeGrainBookMeta(raw.book);
    const reading = normalizeGrainReadingMeta(raw.reading);
    const recordedAtRaw = normalizeOptionalIsoTimestamp(raw.createdAt ?? raw.created_at);
    const recordedAt = typeof recordedAtRaw === 'string' ? recordedAtRaw : undefined;
    if (!book && !reading && !recordedAt) return undefined;
    return {
        ...(book ? { book } : {}),
        ...(reading ? { reading } : {}),
        ...(recordedAt ? { recordedAt } : {})
    };
}

function normalizeLoosePayload(app: string, raw: Record<string, any>) {
    const rawTarget = String(raw.target || raw.mode || '').trim().toLowerCase();
    const target: 'micro' | 'article' | 'book_state' = rawTarget === 'article'
        ? 'article'
        : (rawTarget === 'book_state' ? 'book_state' : 'micro');
    const grain = normalizeGrainContextMeta(raw);

    const rawTitle = typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim()
        : (grain?.book?.title
            ? grain.book.title
            : (typeof raw.bookTitle === 'string' && raw.bookTitle.trim() ? raw.bookTitle.trim() : `Ecosystem Note (${app})`));
    const title = rawTitle.slice(0, 200);

    const sourceId = typeof raw.source_id === 'string' && raw.source_id.trim()
        ? raw.source_id.trim().slice(0, 128)
        : undefined;

    const rawTags: string[] = Array.isArray(raw.tags)
        ? raw.tags.filter((t: any) => typeof t === 'string' && t.trim()).map((t: string) => t.trim().slice(0, 40))
        : [];
    if (!rawTags.includes('ecosystem')) {
        rawTags.push('ecosystem');
    }

    const textCandidate = [raw.markdown, raw.content, raw.text, raw.note]
        .find((v) => typeof v === 'string' && v.trim().length > 0);

    let markdown = '';
    if (target !== 'book_state') {
        if (textCandidate) {
            markdown = String(textCandidate).trim().slice(0, 120000);
            if (Array.isArray(raw.highlights) && raw.highlights.length > 0) {
                const hlLines = raw.highlights
                    .slice(0, 100)
                    .filter((h: any) => h && typeof h.text === 'string' && h.text.trim())
                    .map((h: any) => `> ${h.chapter ? `**[${h.chapter}]** ` : ''}${String(h.text).trim()}`);
                if (hlLines.length > 0) {
                    markdown += '\n\n' + hlLines.join('\n\n');
                }
            }
        } else {
            markdown = '```json\n' + JSON.stringify(raw, null, 2).slice(0, 120000) + '\n```';
        }

        if (target === 'micro' && !markdown.includes('#ecosystem')) {
            markdown = `${markdown}\n\n#ecosystem`;
        }
    }

    const rawCategory = String(raw.category ?? raw.folder ?? '').trim();
    const category = (rawCategory && rawCategory !== '/') ? rawCategory : 'ecosystem';
    return { target, title, sourceId, category, tags: rawTags, markdown, grain };
}

async function ensureGrainBooksCollection(
    engine: IPluginEngine,
    ctx: any,
    siteId: string,
    actorUser: any
): Promise<{ id: string; slug: string; schema_key: string }> {
    const existingCol = await findDatasetCollectionBySlug(ctx.dal.db, siteId, GRAIN_BOOKS_COLLECTION_SLUG);
    if (existingCol) return existingCol;

    const existingSchema = await findSchemaBySlug(ctx.dal.db, siteId, GRAIN_BOOKS_SCHEMA_SLUG);
    if (!existingSchema) {
        try {
            await engine.runPipeline(createHookContext({
                action: 'SCHEMA_CREATE',
                siteId,
                env: ctx.env,
                executionCtx: ctx.executionCtx,
                dal: ctx.dal,
                user: actorUser,
                data: {
                    siteId,
                    slug: GRAIN_BOOKS_SCHEMA_SLUG,
                    title: 'Grain Books',
                    summary: 'Reading status and progress synced from Grain',
                    fields: GRAIN_BOOKS_SCHEMA_FIELDS
                }
            }));
        } catch (err) {
            const raceSchema = await findSchemaBySlug(ctx.dal.db, siteId, GRAIN_BOOKS_SCHEMA_SLUG);
            if (!raceSchema) throw err;
        }
    }

    try {
        const created: any = await engine.runPipeline(createHookContext({
            action: 'DATASET_COLLECTION_CREATE',
            siteId,
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            dal: ctx.dal,
            user: actorUser,
            data: {
                siteId,
                slug: GRAIN_BOOKS_COLLECTION_SLUG,
                name: 'Grain Books',
                schemaKey: GRAIN_BOOKS_SCHEMA_SLUG,
                description: 'Bookshelf & reading state synced from Grain'
            }
        }));
        return { id: created.id, slug: created.slug || GRAIN_BOOKS_COLLECTION_SLUG, schema_key: created.schemaKey || GRAIN_BOOKS_SCHEMA_SLUG };
    } catch (err) {
        const raceCol = await findDatasetCollectionBySlug(ctx.dal.db, siteId, GRAIN_BOOKS_COLLECTION_SLUG);
        if (raceCol) return raceCol;
        throw err;
    }
}

export const ecosystemBridgePlugin: WalnutPlugin = {
    name: 'ecosystem:bridge',
    tier: 'community',

    setup(engine: IPluginEngine): void {
        engine.registerService<{ siteId?: string; app: string; deviceName?: string; protocolVersion?: number }, { success: boolean; protocol_version: number; code: string; expiresInSeconds: number; app: string }>(
            'ECOSYSTEM_ISSUE_CODE',
            async (ctx) => {
                if (!ctx.user) throw new Error('UNAUTHORIZED');
                const app = String(ctx.data?.app || 'grain').trim();
                if (!ALLOWED_ECOSYSTEM_APPS.has(app)) {
                    throw new Error('UNSUPPORTED_ECOSYSTEM_APP');
                }
                const protoCheck = resolveEcosystemProtocolVersion(undefined, ctx.data?.protocolVersion);
                if (!protoCheck.ok) {
                    throw new Error(`UNSUPPORTED_PROTOCOL_VERSION: ${protoCheck.raw}`);
                }
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const issued = await issueEcosystemOneTimeCode(siteId, app, ctx.user.id, ctx.dal.db, ctx.data?.deviceName);
                return { success: true, protocol_version: protoCheck.version, app, ...issued };
            }
        );

        engine.registerService<{ code: string; app?: string; deviceName?: string; protocolVersion?: number }, { success: boolean; protocol_version: number; token: string; token_type: 'ecosystem'; siteId: string; siteName: string; app: string; maxTokens: number }>(
            'ECOSYSTEM_EXCHANGE_TOKEN',
            async (ctx) => {
                const protoCheck = resolveEcosystemProtocolVersion(undefined, ctx.data?.protocolVersion);
                if (!protoCheck.ok) {
                    throw new Error(`UNSUPPORTED_PROTOCOL_VERSION: ${protoCheck.raw}`);
                }
                const code = String(ctx.data?.code || '').trim();
                const entry = await consumeEcosystemOneTimeCode(code, ctx.data?.app, ctx.dal.db);
                if (!entry) {
                    throw new Error('INVALID_OR_EXPIRED_CODE');
                }
                const tokenId = nanoId('eco', 16);
                const rawToken = nanoId('wn_eco_', 40);
                const tokenHash = await computeTokenSha256(rawToken);
                const cleanDevice = sanitizeEcosystemDeviceName(ctx.data?.deviceName) || entry.deviceName || '';
                const tokenLabel = cleanDevice ? `Grain · ${cleanDevice}` : `Grain (${entry.app})`;
                const [pruneTokenIds, siteRow] = await Promise.all([
                    findExcessEcosystemTokenIds(ctx.dal.db, entry.siteId, MAX_ECOSYSTEM_TOKENS_PER_SITE - 1),
                    findSiteById(ctx.dal.db, entry.siteId).catch(() => null)
                ]);
                await ctx.dal.batch(
                    buildRotateEcosystemTokenStatements(ctx.dal.db, {
                        id: tokenId,
                        siteId: entry.siteId,
                        name: tokenLabel,
                        tokenHash,
                        createdBy: entry.userId,
                        pruneTokenIds
                    })
                );
                const siteName = resolveSitePublicName(siteRow) || siteRow?.name || entry.siteId;
                return {
                    success: true,
                    protocol_version: protoCheck.version,
                    token: rawToken,
                    token_type: 'ecosystem',
                    siteId: entry.siteId,
                    siteName,
                    app: entry.app,
                    maxTokens: MAX_ECOSYSTEM_TOKENS_PER_SITE
                };
            }
        );

        engine.registerService<{ siteId?: string; tokenId: string }, { success: boolean; tokenId: string }>(
            'ECOSYSTEM_REVOKE_TOKEN',
            async (ctx) => {
                if (!ctx.user) throw new Error('UNAUTHORIZED');
                const tokenId = String(ctx.data?.tokenId || '').trim();
                if (!tokenId) throw new Error('TOKEN_ID_REQUIRED');
                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const existingTokens = await listSiteEcosystemTokens(ctx.dal.db, siteId);
                if (!existingTokens.some(t => t.id === tokenId)) {
                    throw new Error('TOKEN_NOT_FOUND');
                }
                await ctx.dal.batch([buildDeleteEcosystemTokenStatement(ctx.dal.db, siteId, tokenId)]);
                return { success: true, tokenId };
            }
        );

        engine.registerService<LooseEcosystemSyncInput, { success: boolean; protocol_version: number; target: 'micro' | 'article' | 'book_state'; status: 'published' | 'draft'; entityId: string; slug?: string; overwritten: boolean }>(
            'ECOSYSTEM_LOOSE_SYNC',
            async (ctx) => {
                const { app, payload } = ctx.data;
                if (!ALLOWED_ECOSYSTEM_APPS.has(app)) {
                    throw new Error('FORBIDDEN_ECOSYSTEM_APP');
                }
                if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                    throw new Error('INVALID_JSON_OBJECT');
                }
                const protoCheck = resolveEcosystemProtocolVersion(
                    undefined,
                    ctx.data.protocolVersion ?? payload.protocol_version ?? payload.protocolVersion ?? payload.v
                );
                if (!protoCheck.ok) {
                    throw new Error(`UNSUPPORTED_PROTOCOL_VERSION: ${protoCheck.raw}`);
                }
                const protocolVersion = protoCheck.version;

                const siteId = await resolveActiveSiteId(ctx.dal, ctx.data.siteId || ctx.siteId);
                const parsed = normalizeLoosePayload(app, payload);

                if (!ctx.user) {
                    throw new Error('SECURITY_UNAUTHORIZED: Ecosystem actor authentication required.');
                }
                await assertSiteAdmin(ctx.dal, siteId, ctx.user);
                const actorUser = ctx.user;

                const loopMeta = (ctx.meta?.eventOrigin || typeof ctx.meta?.eventDepth === 'number')
                    ? { eventOrigin: ctx.meta?.eventOrigin, eventDepth: ctx.meta?.eventDepth }
                    : undefined;

                if (parsed.target === 'book_state') {
                    const bookHash = String(parsed.grain?.book?.hash || parsed.sourceId || '').trim();
                    if (!bookHash) {
                        throw new Error('GRAIN_BOOK_HASH_REQUIRED');
                    }
                    const col = await ensureGrainBooksCollection(engine, ctx, siteId, actorUser);
                    const schemaSlug = col.schema_key || GRAIN_BOOKS_SCHEMA_SLUG;
                    const existingBook = await findEcosystemDatasetBySourceId(ctx.dal.db, siteId, schemaSlug, bookHash);
                    const existingMeta = existingBook ? parseJson<Record<string, any>>(existingBook.metadata, {}) : {};
                    const existingFields = isPlainRecord(existingMeta.fields) ? existingMeta.fields : {};
                    const prevBook = isPlainRecord(existingFields.book) ? existingFields.book : {};
                    const prevReading = isPlainRecord(existingFields.reading) ? existingFields.reading : {};

                    const mergedBook: GrainBookMeta = {
                        ...prevBook,
                        ...(parsed.grain?.book || {}),
                        hash: bookHash
                    };
                    const mergedReading: GrainReadingMeta = {
                        ...prevReading,
                        ...(parsed.grain?.reading || {})
                    };
                    const cleanHashSlug = bookHash.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
                    const targetSlug = existingBook?.slug || `eco-book-${cleanHashSlug || nanoId('', 8).toLowerCase()}`;
                    const bookTitle = mergedBook.title || existingBook?.title || (typeof payload.title === 'string' && payload.title.trim()) || `Book ${bookHash.slice(0, 8)}`;
                    const progressText = mergedReading.status === 'finished'
                        ? '100%'
                        : (typeof mergedReading.progress === 'number' ? `${Math.round(mergedReading.progress * 100)}%` : '');
                    const bookSummary = [mergedBook.author, progressText].filter(Boolean).join(' · ');

                    const bookDatasetData: Record<string, any> = {
                        eco_app: app,
                        eco_protocol_version: protocolVersion,
                        eco_source_id: bookHash,
                        hash: bookHash,
                        ...(mergedBook.author ? { author: mergedBook.author } : {}),
                        ...(mergedBook.cover ? { cover: mergedBook.cover, cover_image_url: mergedBook.cover } : {}),
                        ...(mergedReading.status ? { reading_status: mergedReading.status } : {}),
                        ...(typeof mergedReading.progress === 'number' ? { progress: mergedReading.progress } : {}),
                        ...(typeof mergedReading.durationSeconds === 'number' ? { durationSeconds: mergedReading.durationSeconds } : {}),
                        ...(mergedReading.chapter ? { chapter: mergedReading.chapter } : {}),
                        ...('startedAt' in mergedReading ? { startedAt: mergedReading.startedAt } : {}),
                        ...('lastReadAt' in mergedReading ? { lastReadAt: mergedReading.lastReadAt } : {}),
                        ...('finishedAt' in mergedReading ? { finishedAt: mergedReading.finishedAt } : {}),
                        ...('rating' in mergedReading ? { rating: mergedReading.rating } : {}),
                        book: mergedBook,
                        ...(Object.keys(mergedReading).length > 0 ? { reading: mergedReading } : {})
                    };
                    const recencyTs = mergedReading.lastReadAt || mergedReading.finishedAt || mergedReading.startedAt || '';
                    const recencyMs = recencyTs ? Date.parse(recencyTs) : NaN;
                    const sortOrder = Number.isFinite(recencyMs) ? Math.floor(recencyMs / 1000) : undefined;

                    const dsCtx = createHookContext({
                        action: 'DATASET_SAVE',
                        siteId,
                        env: ctx.env,
                        executionCtx: ctx.executionCtx,
                        dal: ctx.dal,
                        user: actorUser,
                        meta: loopMeta,
                        data: {
                            id: existingBook?.id,
                            siteId,
                            collectionId: col.id,
                            schemaSlug,
                            slug: targetSlug,
                            title: bookTitle,
                            summary: bookSummary,
                            status: 'published',
                            ...(sortOrder !== undefined ? { sortOrder } : {}),
                            data: bookDatasetData,
                            commitMessage: `[Grain Book State] ${existingBook ? 'Update' : 'Create'} ${bookTitle}`
                        }
                    });
                    const res: any = await engine.runPipeline(dsCtx);
                    return {
                        success: true,
                        protocol_version: protocolVersion,
                        target: 'book_state',
                        status: 'published',
                        entityId: res?.id || existingBook?.id || '',
                        slug: res?.slug || targetSlug,
                        overwritten: !!existingBook
                    };
                }

                let existing: { id: string; slug: string; status?: string; visibility?: string } | null = null;
                if (parsed.sourceId) {
                    existing = await findEcosystemContentBySourceId(ctx.dal.db, siteId, parsed.target, parsed.sourceId);
                }

                const ecoMeta = {
                    eco_app: app,
                    eco_protocol_version: protocolVersion,
                    ...(parsed.sourceId ? { eco_source_id: parsed.sourceId } : {}),
                    tags: parsed.tags,
                    ...(parsed.grain ? { grain: parsed.grain } : {})
                };

                if (parsed.target === 'micro') {
                    const microCtx = createHookContext({
                        action: 'MICRO_SAVE',
                        siteId,
                        env: ctx.env,
                        executionCtx: ctx.executionCtx,
                        dal: ctx.dal,
                        user: actorUser,
                        meta: loopMeta,
                        data: {
                            id: existing?.id,
                            isEdit: !!existing,
                            siteId,
                            title: parsed.title,
                            contentRaw: parsed.markdown,
                            status: 'published',
                            progress: 'seedling',
                            metadata: { ...ecoMeta, category: parsed.category }
                        }
                    });
                    const res: any = await engine.runPipeline(microCtx);
                    return {
                        success: true,
                        protocol_version: protocolVersion,
                        target: 'micro',
                        status: 'published',
                        entityId: res?.id || existing?.id || '',
                        overwritten: !!existing
                    };
                }

                // Default new synced articles to unpublished private drafts; preserve admin-promoted status/visibility on re-sync.
                const autoSlug = existing?.slug || `eco-${app}-${Date.now().toString(36)}-${nanoId('', 6).toLowerCase()}`;
                const nextStatus: 'published' | 'draft' = existing?.status === 'published' ? 'published' : 'draft';
                const nextVisibility = existing?.visibility || 'private';
                const artCtx = createHookContext({
                    action: 'ARTICLE_SAVE',
                    siteId,
                    env: ctx.env,
                    executionCtx: ctx.executionCtx,
                    dal: ctx.dal,
                    user: actorUser,
                    meta: loopMeta,
                    data: {
                        id: existing?.id,
                        isEdit: !!existing,
                        siteId,
                        title: parsed.title,
                        slug: autoSlug,
                        contentRaw: parsed.markdown,
                        status: nextStatus,
                        visibility: nextVisibility,
                        metadata: { ...ecoMeta, category: parsed.category }
                    }
                });
                const res: any = await engine.runPipeline(artCtx);
                return {
                    success: true,
                    protocol_version: protocolVersion,
                    target: 'article',
                    status: nextStatus,
                    entityId: res?.id || existing?.id || '',
                    overwritten: !!existing
                };
            }
        );
    }
};
