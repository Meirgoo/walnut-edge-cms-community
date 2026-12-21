import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { bytesToHex } from '../auth/crypto';

export type ApiTokenType = 'ecosystem' | 'commercial_pat';

export interface ApiTokenRow {
    id: string;
    site_id: string;
    name: string;
    token_hash: string;
    token_type: ApiTokenType | string;
    scopes: string;
    created_by?: string | null;
    expires_at?: string | null;
    last_used_at?: string | null;
    created_at: string;
}

export async function computeTokenSha256(rawToken: string): Promise<string> {
    const buf = new TextEncoder().encode(rawToken.trim());
    const hashBuf = await crypto.subtle.digest('SHA-256', buf);
    return bytesToHex(new Uint8Array(hashBuf));
}

export async function findApiTokenByHash(
    db: D1Database,
    tokenHash: string,
    siteId?: string
): Promise<ApiTokenRow | null> {
    const b: any[] = siteId ? [tokenHash, siteId] : [tokenHash];
    return (await db.prepare(`SELECT * FROM api_tokens WHERE token_hash = ?${siteId ? ' AND site_id = ?' : ''} LIMIT 1`).bind(...b).first<ApiTokenRow>()) || null;
}

export function buildRevokeApiTokensByCreatorStatement(
    db: D1Database,
    userId: string,
    siteId?: string
): D1PreparedStatement {
    const b: any[] = siteId ? [userId, siteId] : [userId];
    return db.prepare(`DELETE FROM api_tokens WHERE created_by = ?${siteId ? ' AND site_id = ?' : ''}`).bind(...b);
}

export async function listApiTokensBySite(
    db: D1Database,
    siteId: string,
    tokenType?: ApiTokenType
): Promise<Omit<ApiTokenRow, 'token_hash'>[]> {
    const sql = tokenType
        ? `SELECT id, site_id, name, token_type, scopes, created_by, expires_at, last_used_at, created_at FROM api_tokens WHERE site_id = ? AND token_type = ? ORDER BY created_at DESC`
        : `SELECT id, site_id, name, token_type, scopes, created_by, expires_at, last_used_at, created_at FROM api_tokens WHERE site_id = ? ORDER BY created_at DESC`;
    const res = tokenType
        ? await db.prepare(sql).bind(siteId, tokenType).all<Omit<ApiTokenRow, 'token_hash'>>()
        : await db.prepare(sql).bind(siteId).all<Omit<ApiTokenRow, 'token_hash'>>();
    return res.results || [];
}

export const MAX_ECOSYSTEM_TOKENS_PER_SITE = 5;

export async function listSiteEcosystemTokens(
    db: D1Database,
    siteId: string
): Promise<Omit<ApiTokenRow, 'token_hash'>[]> {
    const res = await db
        .prepare(
            `SELECT id, site_id, name, token_type, scopes, created_by, expires_at, last_used_at, created_at
             FROM api_tokens
             WHERE site_id = ? AND token_type = 'ecosystem'
             ORDER BY created_at DESC, rowid DESC`
        )
        .bind(siteId)
        .all<Omit<ApiTokenRow, 'token_hash'>>();
    return res.results || [];
}

export async function findExcessEcosystemTokenIds(
    db: D1Database,
    siteId: string,
    keepCount: number = MAX_ECOSYSTEM_TOKENS_PER_SITE - 1
): Promise<string[]> {
    const safeKeep = Math.max(0, Math.floor(keepCount));
    const res = await db
        .prepare(
            `SELECT id FROM api_tokens
             WHERE site_id = ? AND token_type = 'ecosystem'
             ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC, rowid DESC`
        )
        .bind(siteId)
        .all<{ id: string }>();
    const rows = res.results || [];
    return rows.slice(safeKeep).map(r => r.id).filter(Boolean);
}

// Keep up to MAX_ECOSYSTEM_TOKENS_PER_SITE (5) active Grain/ecosystem tokens per site, pruning oldest excess if needed.
export function buildRotateEcosystemTokenStatements(
    db: D1Database,
    params: { id: string; siteId: string; name: string; tokenHash: string; createdBy: string; pruneTokenIds?: string[] }
): D1PreparedStatement[] {
    const pruneStmts = (params.pruneTokenIds || []).map(tokenId =>
        db.prepare(`DELETE FROM api_tokens WHERE id = ? AND site_id = ? AND token_type = 'ecosystem'`)
            .bind(tokenId, params.siteId)
    );
    return [
        ...pruneStmts,
        db.prepare(
            `INSERT INTO api_tokens (id, site_id, name, token_hash, token_type, scopes, created_by, created_at)
             VALUES (?, ?, ?, ?, 'ecosystem', '["ecosystem:sync"]', ?, CURRENT_TIMESTAMP)`
        ).bind(params.id, params.siteId, params.name, params.tokenHash, params.createdBy)
    ];
}

export function buildDeleteEcosystemTokenStatement(
    db: D1Database,
    siteId: string,
    tokenId: string
): D1PreparedStatement {
    return db
        .prepare(`DELETE FROM api_tokens WHERE id = ? AND site_id = ? AND token_type = 'ecosystem'`)
        .bind(tokenId, siteId);
}

export async function findEcosystemContentBySourceId(
    db: D1Database,
    siteId: string,
    mode: 'micro' | 'article',
    sourceId: string
): Promise<{ id: string; slug: string; status?: string; visibility?: string } | null> {
    const table = mode === 'article' ? 'articles' : 'micros';
    const row = await db
        .prepare(
            `SELECT id, slug, status, visibility FROM ${table}
             WHERE site_id = ? AND deleted_at IS NULL
               AND json_extract(metadata, '$.eco_source_id') = ?
             ORDER BY created_at DESC LIMIT 1`
        )
        .bind(siteId, sourceId)
        .first<{ id: string; slug: string; status?: string; visibility?: string }>();
    return row || null;
}

export async function findEcosystemDatasetBySourceId(
    db: D1Database,
    siteId: string,
    schemaSlug: string,
    sourceId: string
): Promise<{ id: string; slug: string; title: string; metadata: string | null } | null> {
    const row = await db
        .prepare(
            `SELECT id, slug, title, metadata FROM datasets
             WHERE site_id = ? AND schema_slug = ? AND deleted_at IS NULL
               AND (json_extract(metadata, '$.fields.eco_source_id') = ? OR json_extract(metadata, '$.fields.hash') = ? OR slug = ?)
             ORDER BY created_at DESC LIMIT 1`
        )
        .bind(siteId, schemaSlug, sourceId, sourceId, sourceId)
        .first<{ id: string; slug: string; title: string; metadata: string | null }>();
    return row || null;
}

export const findRecentEcosystemContentBySourceId = findEcosystemContentBySourceId;

export async function touchApiTokenLastUsed(db: D1Database, tokenId: string): Promise<void> {
    await db.prepare(`UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(tokenId).run();
}

export function buildUpdateApiTokenScopesStatement(
    db: D1Database,
    tokenId: string,
    siteId: string,
    scopesJson: string
): D1PreparedStatement {
    return db.prepare(`UPDATE api_tokens SET scopes = ? WHERE id = ? AND site_id = ?`).bind(scopesJson, tokenId, siteId);
}
