import { Hono, type Context } from 'hono';
import type { AppHonoEnv, MediaAsset } from '../types';
import { checkQueryRateLimitWithRetry } from '../core/dal/runtime-cache.dal';
import { computeTokenSha256, findApiTokenByHash, touchApiTokenLastUsed } from '../core/dal/tokens.dal';
import { findSiteById, resolveSitePublicName, resolveMasterSiteId } from '../core/dal/sites.dal';
import { findSiteMemberRole, findUserById } from '../core/dal/auth.dal';
import { getRequestDb } from '../core/dal/d1-session';
import {
    ALLOWED_ECOSYSTEM_APPS,
    ECOSYSTEM_APP_HEADERS,
    ECOSYSTEM_PROTOCOL_VERSION_HEADERS,
    SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS,
    resolveEcosystemProtocolVersion
} from '../../shared/ecosystem-protocol';
import { resolveCurrentUser } from '../core/auth/session';
import { createHookContext, extractTrustedEventLoopMeta } from '../kernel';
import { DEFAULT_DEV_HOST } from '../core/url';
import { extractClientIp, isSiteAdminUser, verifySameOriginRequest, validateMediaUploadFile } from '../core/utils';

export const ecosystemRouter = new Hono<AppHonoEnv>();

const MAX_ECOSYSTEM_BODY_BYTES = 256 * 1024;
const MAX_ECOSYSTEM_COVER_BYTES = 5 * 1024 * 1024;

function readEcosystemProtocolVersionHeader(c: Context<AppHonoEnv>): string {
    for (const h of ECOSYSTEM_PROTOCOL_VERSION_HEADERS) {
        const v = (c.req.header(h) || '').trim();
        if (v) return v;
    }
    return '';
}

ecosystemRouter.post('/ecosystem/pair', async (c) => {
    const originCheck = verifySameOriginRequest(c, DEFAULT_DEV_HOST);
    if (!originCheck.valid) return c.json({ error: originCheck.error || 'Forbidden' }, 403);
    const db = getRequestDb(c, 'first-primary');
    if (!db) return c.json({ error: 'Database unavailable' }, 500);
    const user = c.get('user') || (await resolveCurrentUser(c));
    if (!isSiteAdminUser(user)) {
        return c.json({ error: 'Unauthorized: Admin access required' }, 403);
    }
    const body = await c.req.json().catch(() => ({})) as { app?: string; siteId?: string; deviceName?: string; device_name?: string; name?: string; protocol_version?: unknown; protocolVersion?: unknown; v?: unknown };
    const appName = (body.app || 'grain').trim();
    if (!ALLOWED_ECOSYSTEM_APPS.has(appName)) {
        return c.json({ error: 'Unsupported ecosystem app', code: 'UNSUPPORTED_ECOSYSTEM_APP' }, 403);
    }
    const protoCheck = resolveEcosystemProtocolVersion(
        readEcosystemProtocolVersionHeader(c),
        body.protocol_version ?? body.protocolVersion ?? body.v
    );
    if (!protoCheck.ok) {
        return c.json({
            error: `Unsupported protocol version: ${protoCheck.raw}`,
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            supported_versions: Array.from(SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS)
        }, 400);
    }
    const siteId = body.siteId || c.get('siteId') || await resolveMasterSiteId(db);
    const pluginEngine = c.get('pluginEngine');
    const txContext = createHookContext({
        action: 'ECOSYSTEM_ISSUE_CODE',
        data: { siteId, app: appName, deviceName: body.deviceName || body.device_name || body.name, protocolVersion: protoCheck.version },
        c,
        siteId,
        user
    });
    try {
        const result = await pluginEngine.runPipeline(txContext);
        c.header('X-Edge-Ecosystem-Version', String(protoCheck.version));
        return c.json(result);
    } catch (e: any) {
        return c.json({ error: e?.message || 'Pairing failed' }, 400);
    }
});

function readEcosystemAppHeader(c: Context<AppHonoEnv>): string {
    for (const h of ECOSYSTEM_APP_HEADERS) {
        const v = (c.req.header(h) || '').trim();
        if (v) return v;
    }
    return '';
}

ecosystemRouter.post('/ecosystem/exchange', async (c) => {
    const db = getRequestDb(c, 'first-primary');
    if (!db) return c.json({ error: 'Database unavailable' }, 500);
    const appHeader = readEcosystemAppHeader(c);
    if (appHeader && !ALLOWED_ECOSYSTEM_APPS.has(appHeader)) {
        return c.json({ error: 'Forbidden ecosystem app header', code: 'FORBIDDEN_ECOSYSTEM_APP' }, 403);
    }
    const body = await c.req.json().catch(() => ({})) as { code?: string; deviceName?: string; device_name?: string; name?: string; protocol_version?: unknown; protocolVersion?: unknown; v?: unknown };
    const protoCheck = resolveEcosystemProtocolVersion(
        readEcosystemProtocolVersionHeader(c),
        body.protocol_version ?? body.protocolVersion ?? body.v
    );
    if (!protoCheck.ok) {
        return c.json({
            error: `Unsupported protocol version: ${protoCheck.raw}`,
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            supported_versions: Array.from(SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS)
        }, 400);
    }
    const code = (body.code || '').trim();
    if (!code) {
        return c.json({ error: 'Missing one-time code', code: 'CODE_REQUIRED' }, 400);
    }
    const siteId = c.get('siteId') || await resolveMasterSiteId(db);
    const rateCheck = checkQueryRateLimitWithRetry(`eco_exchange:${extractClientIp(c)}:${siteId}`, 20);
    if (!rateCheck.allowed) {
        c.header('Retry-After', String(rateCheck.retryAfterSeconds));
        return c.json({ error: 'Rate limit exceeded', code: 'RATE_LIMITED', retry_after: rateCheck.retryAfterSeconds }, 429);
    }
    const pluginEngine = c.get('pluginEngine');
    try {
        const txContext = createHookContext({
            action: 'ECOSYSTEM_EXCHANGE_TOKEN',
            data: { code, app: appHeader || undefined, deviceName: body.deviceName || body.device_name || body.name, protocolVersion: protoCheck.version },
            c,
            siteId
        });
        const result = await pluginEngine.runPipeline(txContext);
        c.header('X-Edge-Ecosystem-Version', String(protoCheck.version));
        return c.json(result);
    } catch (err: any) {
        return c.json({ error: err?.message || 'Invalid or expired code', code: 'INVALID_OR_EXPIRED_CODE' }, 403);
    }
});

async function authenticateEcosystemTokenRequest(
    c: Context<AppHonoEnv>,
    rateKeyPrefix: string,
    rateLimitPerMin: number
): Promise<
    | { ok: false; res: Response }
    | {
        ok: true;
        db: NonNullable<ReturnType<typeof getRequestDb>>;
        appHeader: string;
        targetSiteId: string;
        tokenRow: { id: string; site_id?: string | null; name?: string; expires_at?: string | null };
        actorUser: {
            id: string;
            username: string;
            email: string;
            global_role: 'superadmin' | 'user';
            site_role: 'admin';
            auth_provider: 'api_token';
            token_site_id: string;
        };
    }
> {
    const db = getRequestDb(c, 'first-primary');
    if (!db) return { ok: false, res: c.json({ error: 'Database unavailable' }, 500) };

    const appHeader = readEcosystemAppHeader(c);
    if (!appHeader || !ALLOWED_ECOSYSTEM_APPS.has(appHeader)) {
        return { ok: false, res: c.json({ error: 'Forbidden: Missing or invalid ecosystem app header', code: 'FORBIDDEN_ECOSYSTEM_APP' }, 403) };
    }

    const authHeader = c.req.header('Authorization') || '';
    const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!rawToken) {
        return { ok: false, res: c.json({ error: 'Missing Bearer token', code: 'TOKEN_REQUIRED' }, 401) };
    }
    const tokenHash = await computeTokenSha256(rawToken);
    const fallbackSiteId = c.get('siteId') || await resolveMasterSiteId(db);
    // Look up by token hash globally so sub-site tokens remain valid even when routed via a shared host.
    const tokenRow = await findApiTokenByHash(db, tokenHash);
    if (!tokenRow) {
        return { ok: false, res: c.json({ error: 'Invalid ecosystem token', code: 'UNAUTHORIZED_TOKEN' }, 401) };
    }
    if (tokenRow.token_type !== 'ecosystem') {
        return { ok: false, res: c.json({ error: 'Token type mismatch: ecosystem token required', code: 'TOKEN_TYPE_MISMATCH' }, 403) };
    }
    if (tokenRow.expires_at && Date.now() > new Date(tokenRow.expires_at).getTime()) {
        return { ok: false, res: c.json({ error: 'Token expired', code: 'TOKEN_EXPIRED' }, 401) };
    }

    const targetSiteId = tokenRow.site_id || fallbackSiteId;
    const rateCheck = checkQueryRateLimitWithRetry(`${rateKeyPrefix}:${targetSiteId}`, rateLimitPerMin);
    if (!rateCheck.allowed) {
        c.header('Retry-After', String(rateCheck.retryAfterSeconds));
        return {
            ok: false,
            res: c.json({
                error: `Too Many Requests: Ecosystem rate limit exceeded (${rateLimitPerMin}/min)`,
                code: 'RATE_LIMITED',
                retry_after: rateCheck.retryAfterSeconds
            }, 429)
        };
    }

    const creatorId = String(tokenRow.created_by || '').trim();
    const creatorUser = creatorId ? await findUserById(db, creatorId) : null;
    if (!creatorUser) {
        return { ok: false, res: c.json({ error: 'Forbidden: Token creator no longer exists', code: 'TOKEN_CREATOR_REVOKED' }, 403) };
    }
    const isCreatorSuper = creatorUser.global_role === 'superadmin';
    if (!isCreatorSuper) {
        const memberRole = await findSiteMemberRole(db, targetSiteId, creatorUser.id);
        if (memberRole !== 'admin') {
            return { ok: false, res: c.json({ error: 'Forbidden: Token creator no longer administers target site', code: 'TOKEN_CREATOR_REVOKED' }, 403) };
        }
    }

    return {
        ok: true,
        db,
        appHeader,
        targetSiteId,
        tokenRow,
        actorUser: {
            id: creatorUser.id,
            username: creatorUser.username || `eco-${appHeader}`,
            email: creatorUser.email || `${appHeader}@ecosystem.local`,
            global_role: isCreatorSuper ? 'superadmin' : 'user',
            site_role: 'admin',
            auth_provider: 'api_token',
            token_site_id: targetSiteId
        }
    };
}

async function handleEcosystemStatus(c: Context<AppHonoEnv>) {
    const auth = await authenticateEcosystemTokenRequest(c, 'eco_status', 60);
    if (!auth.ok) return auth.res;

    const protoCheck = resolveEcosystemProtocolVersion(
        readEcosystemProtocolVersionHeader(c),
        c.req.query('protocol_version') ?? c.req.query('protocolVersion') ?? c.req.query('v')
    );
    if (!protoCheck.ok) {
        return c.json({
            error: `Unsupported protocol version: ${protoCheck.raw}`,
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            supported_versions: Array.from(SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS)
        }, 400);
    }

    const siteRow = await findSiteById(auth.db, auth.targetSiteId).catch(() => null);
    const siteName = resolveSitePublicName(siteRow) || siteRow?.name || auth.targetSiteId;

    try {
        c.executionCtx?.waitUntil?.(touchApiTokenLastUsed(auth.db, auth.tokenRow.id));
    } catch {
        touchApiTokenLastUsed(auth.db, auth.tokenRow.id).catch(() => {});
    }

    c.header('X-Edge-Ecosystem-Version', String(protoCheck.version));
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.json({
        success: true,
        protocol_version: protoCheck.version,
        siteId: auth.targetSiteId,
        siteName,
        app: auth.appHeader,
        token: {
            id: auth.tokenRow.id,
            name: auth.tokenRow.name || '',
            expiresAt: auth.tokenRow.expires_at ?? null
        }
    });
}

ecosystemRouter.get('/ecosystem/status', handleEcosystemStatus);
ecosystemRouter.get('/ecosystem/me', handleEcosystemStatus);

ecosystemRouter.post('/ecosystem/media/upload', async (c) => {
    const auth = await authenticateEcosystemTokenRequest(c, 'eco_media', 20);
    if (!auth.ok) return auth.res;

    let body: Record<string, any>;
    try {
        body = await c.req.parseBody();
    } catch {
        return c.json({ error: 'Invalid multipart upload body', code: 'INVALID_BODY' }, 400);
    }

    const protoCheck = resolveEcosystemProtocolVersion(
        readEcosystemProtocolVersionHeader(c),
        body.protocol_version ?? body.protocolVersion ?? body.v
    );
    if (!protoCheck.ok) {
        return c.json({
            error: `Unsupported protocol version: ${protoCheck.raw}`,
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            supported_versions: Array.from(SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS)
        }, 400);
    }

    const file = (body['file'] || body['image'] || body['cover']) as File | undefined;
    const validation = await validateMediaUploadFile(file);
    if (!validation.ok) {
        return c.json({ error: validation.error, code: validation.code }, validation.status);
    }
    if (!file || file.size <= 0) {
        return c.json({ error: 'Cover image file is empty', code: 'FILE_MISSING' }, 400);
    }
    if (file.size > MAX_ECOSYSTEM_COVER_BYTES) {
        return c.json({ error: 'Payload Too Large: Cover image exceeds 5MB limit', code: 'FILE_TOO_LARGE' }, 413);
    }
    const mime = String(file.type || '').toLowerCase();
    if (!mime.startsWith('image/') || mime.includes('svg')) {
        return c.json({ error: 'Unsupported media type: Only raster image files (JPEG/PNG/WebP/GIF/AVIF) are allowed', code: 'UNSUPPORTED_MEDIA_TYPE' }, 400);
    }

    const folder = typeof body['folder'] === 'string' && body['folder'].trim()
        ? body['folder'].trim()
        : 'ecosystem/books';
    const smVar = body['variant_sm'];
    const mdVar = body['variant_md'];
    const variants = (smVar instanceof File || mdVar instanceof File)
        ? {
            sm: smVar instanceof File && smVar.size > 0 ? smVar : undefined,
            md: mdVar instanceof File && mdVar.size > 0 ? mdVar : undefined
        }
        : undefined;

    const pluginEngine = c.get('pluginEngine');
    const txContext = createHookContext<
        { file: File; siteId: string; uploaderId?: string; folder?: string; variants?: { sm?: File; md?: File } },
        MediaAsset
    >({
        action: 'MEDIA_UPLOAD',
        data: {
            file,
            siteId: auth.targetSiteId,
            uploaderId: auth.actorUser.id,
            folder,
            variants
        },
        c,
        user: auth.actorUser,
        siteId: auth.targetSiteId
    });

    try {
        const asset = await pluginEngine.runPipeline(txContext);

        // If book_hash is provided, bind the uploaded cover directly to the book_state dataset item in one call.
        const rawBookHash = String(body['book_hash'] || body['bookHash'] || body['hash'] || '').trim();
        let boundBookEntityId: string | undefined;
        if (rawBookHash) {
            try {
                const bindCtx = createHookContext({
                    action: 'ECOSYSTEM_LOOSE_SYNC',
                    data: {
                        siteId: auth.targetSiteId,
                        app: auth.appHeader,
                        protocolVersion: protoCheck.version,
                        payload: {
                            target: 'book_state',
                            book: {
                                hash: rawBookHash,
                                ...(typeof body['book_title'] === 'string' && body['book_title'].trim() ? { title: body['book_title'].trim() } : {}),
                                ...(typeof body['book_author'] === 'string' && body['book_author'].trim() ? { author: body['book_author'].trim() } : {}),
                                cover: asset.public_url
                            }
                        }
                    },
                    c,
                    siteId: auth.targetSiteId,
                    meta: extractTrustedEventLoopMeta(c),
                    user: auth.actorUser
                });
                const bindRes: any = await pluginEngine.runPipeline(bindCtx);
                boundBookEntityId = bindRes?.entityId || undefined;
            } catch (bindErr) {
                // Roll back newly uploaded media if book_state binding fails to prevent orphaned R2 objects.
                if (asset?.id) {
                    await pluginEngine.runPipeline(createHookContext({
                        action: 'MEDIA_DELETE',
                        data: { id: asset.id, siteId: auth.targetSiteId },
                        c,
                        user: auth.actorUser,
                        siteId: auth.targetSiteId
                    })).catch(() => {});
                    await pluginEngine.runPipeline(createHookContext({
                        action: 'MEDIA_PURGE',
                        data: { id: asset.id, siteId: auth.targetSiteId },
                        c,
                        user: auth.actorUser,
                        siteId: auth.targetSiteId
                    })).catch(() => {});
                }
                throw bindErr;
            }
        }

        try {
            c.executionCtx?.waitUntil?.(touchApiTokenLastUsed(auth.db, auth.tokenRow.id));
        } catch {
            touchApiTokenLastUsed(auth.db, auth.tokenRow.id).catch(() => {});
        }
        c.header('X-Edge-Ecosystem-Version', String(protoCheck.version));
        return c.json({
            success: true,
            protocol_version: protoCheck.version,
            id: asset.id,
            file_name: asset.file_name,
            url: asset.public_url,
            thumbnail_url: asset.thumbnail_url,
            variants: asset.variants,
            r2_key: asset.r2_key,
            ...(boundBookEntityId ? { book_entity_id: boundBookEntityId } : {})
        });
    } catch (e: any) {
        return c.json({ error: e?.message || 'Cover upload failed', code: 'UPLOAD_FAILED' }, 500);
    }
});

ecosystemRouter.post('/ecosystem/sync', async (c) => {
    const contentLength = Number(c.req.header('Content-Length') || 0);
    if (contentLength > MAX_ECOSYSTEM_BODY_BYTES) {
        return c.json({ error: 'Payload Too Large: Max 256KB allowed', code: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    const auth = await authenticateEcosystemTokenRequest(c, 'eco_sync', 10);
    if (!auth.ok) return auth.res;

    const rawText = await c.req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_ECOSYSTEM_BODY_BYTES) {
        return c.json({ error: 'Payload Too Large: Max 256KB allowed', code: 'PAYLOAD_TOO_LARGE' }, 413);
    }

    let parsedPayload: any = null;
    try {
        parsedPayload = JSON.parse(rawText);
    } catch {
        return c.json({ error: 'Invalid JSON payload', code: 'INVALID_JSON' }, 400);
    }
    if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
        return c.json({ error: 'Payload must be a JSON object', code: 'INVALID_JSON_OBJECT' }, 400);
    }
    const protoCheck = resolveEcosystemProtocolVersion(
        readEcosystemProtocolVersionHeader(c),
        parsedPayload.protocol_version ?? parsedPayload.protocolVersion ?? parsedPayload.v
    );
    if (!protoCheck.ok) {
        return c.json({
            error: `Unsupported protocol version: ${protoCheck.raw}`,
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            supported_versions: Array.from(SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS)
        }, 400);
    }

    const pluginEngine = c.get('pluginEngine');
    const txContext = createHookContext({
        action: 'ECOSYSTEM_LOOSE_SYNC',
        data: { siteId: auth.targetSiteId, app: auth.appHeader, protocolVersion: protoCheck.version, payload: parsedPayload },
        c,
        siteId: auth.targetSiteId,
        meta: extractTrustedEventLoopMeta(c),
        user: auth.actorUser
    });
    try {
        const result = await pluginEngine.runPipeline(txContext);
        try {
            c.executionCtx?.waitUntil?.(touchApiTokenLastUsed(auth.db, auth.tokenRow.id));
        } catch {
            touchApiTokenLastUsed(auth.db, auth.tokenRow.id).catch(() => {});
        }
        c.header('X-Edge-Ecosystem-Version', String(protoCheck.version));
        return c.json(result);
    } catch (e: any) {
        return c.json({ error: e?.message || 'Ecosystem sync failed' }, 400);
    }
});

async function handleCommercialV1Gateway(c: Context<AppHonoEnv>, resource: 'content' | 'datasets', schema?: string) {
    const authHeader = c.req.header('Authorization') || '';
    const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const pluginEngine = c.get('pluginEngine');
    if (!pluginEngine) {
        return c.json({ error: 'Commercial license required for Open REST API (/api/v1/*)', code: 'COMMERCIAL_REQUIRED' }, 403);
    }
    const reqDb = getRequestDb(c);
    const siteId = c.get('siteId') || (reqDb ? await resolveMasterSiteId(reqDb) : 'site_default');
    const method = c.req.method.toUpperCase();
    const body = (method === 'POST' || method === 'PUT' || method === 'PATCH')
        ? await c.req.json().catch(() => ({}))
        : undefined;

    try {
        const txContext = createHookContext({
            action: 'API_V1_GATEWAY',
            data: {
                rawToken,
                method,
                resource,
                schema,
                query: c.req.query(),
                body,
                siteId
            },
            c,
            siteId
        });
        const result = await pluginEngine.runPipeline(txContext);
        return c.json(result);
    } catch (err: any) {
        const msg = String(err?.message || 'Forbidden');
        if (msg.includes('METHOD_NOT_ALLOWED')) {
            return c.json({ error: msg, code: 'METHOD_NOT_ALLOWED' }, 405);
        }
        if (msg.includes('TOKEN_EMPTY') || msg.includes('TOKEN_NOT_FOUND') || msg.includes('TOKEN_EXPIRED') || msg.includes('TOKEN_TYPE_MISMATCH') || msg.includes('UNAUTHORIZED_TOKEN')) {
            return c.json({ error: msg, code: 'UNAUTHORIZED_TOKEN' }, 401);
        }
        if (msg.includes('SCOPE') || msg.includes('CREATOR_REVOKED')) {
            return c.json({ error: msg, code: 'FORBIDDEN_SCOPE' }, 403);
        }
        if (msg.includes('LICENSE_') || msg.includes('COMMERCIAL')) {
            return c.json({ error: msg, code: 'COMMERCIAL_REQUIRED' }, 403);
        }
        return c.json({ error: msg, code: 'BAD_REQUEST' }, 400);
    }
}

ecosystemRouter.all('/v1/content', (c) => handleCommercialV1Gateway(c, 'content'));
ecosystemRouter.all('/v1/datasets', (c) => handleCommercialV1Gateway(c, 'datasets'));
ecosystemRouter.all('/v1/datasets/:schema', (c) => handleCommercialV1Gateway(c, 'datasets', c.req.param('schema')));
