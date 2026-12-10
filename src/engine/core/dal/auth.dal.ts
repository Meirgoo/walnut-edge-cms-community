import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { User, SiteMember, SiteRole } from '../../types';
import { attachInstanceMetaToSites } from './sites.dal';

export function buildCreateUserStatement(
    db: D1Database,
    user: { id: string; username: string; email: string; passwordHash: string; globalRole: string }
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO users (id, username, email, password_hash, global_role)
        VALUES (?, ?, ?, ?, ?)
    `).bind(user.id, user.username, user.email, user.passwordHash, user.globalRole);
}

export function buildAddSiteMemberStatement(
    db: D1Database,
    member: { id: string; siteId: string; userId: string; role: SiteRole }
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO site_members (id, site_id, user_id, role)
        VALUES (?, ?, ?, ?)
    `).bind(member.id, member.siteId, member.userId, member.role);
}

export function buildUpdateUserStatement(
    db: D1Database,
    userId: string,
    username: string,
    email: string,
    globalRole: string,
    passwordHash?: string | null,
    updatedAtIso?: string
): D1PreparedStatement {
    const nowIso = updatedAtIso || new Date().toISOString();
    if (passwordHash) {
        return db.prepare(`
            UPDATE users
            SET username = ?, email = ?, global_role = ?, password_hash = ?, updated_at = ?
            WHERE id = ?
        `).bind(username, email, globalRole, passwordHash, nowIso, userId);
    }
    return db.prepare(`
        UPDATE users
        SET username = ?, email = ?, global_role = ?, updated_at = ?
        WHERE id = ?
    `).bind(username, email, globalRole, nowIso, userId);
}

export function buildUpsertSiteMemberRoleStatement(
    db: D1Database,
    memberId: string,
    siteId: string,
    userId: string,
    role: SiteRole
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO site_members (id, site_id, user_id, role)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(site_id, user_id) DO UPDATE SET role = excluded.role
    `).bind(memberId, siteId, userId, role);
}

export function buildUpdateUserPasswordStatement(
    db: D1Database,
    userId: string,
    passwordHash: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE users 
        SET password_hash = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(passwordHash, userId);
}

export async function findUserMetadataById(db: D1Database, userId: string): Promise<Record<string, any>> {
    try {
        const row = await db.prepare('SELECT token_version, preferences FROM users WHERE id = ? LIMIT 1')
            .bind(userId)
            .first<{ token_version?: number | null; preferences?: string | null }>();
        if (!row) return {};
        const prefs = row.preferences ? (JSON.parse(row.preferences) || {}) : {};
        return { ...prefs, token_version: Number(row.token_version) || 1 };
    } catch {
        return {};
    }
}

export function buildUpdateUserMetadataStatement(
    db: D1Database,
    userId: string,
    metadataJson: string
): D1PreparedStatement {
    let cleanPrefsJson = metadataJson || '{}';
    try {
        const parsed = JSON.parse(cleanPrefsJson);
        if (parsed && typeof parsed === 'object') {
            delete parsed.token_version;
            cleanPrefsJson = JSON.stringify(parsed);
        }
    } catch {}
    return db.prepare(`
        UPDATE users
        SET preferences = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(cleanPrefsJson, userId);
}

export function buildUpdateSiteMemberRoleStatement(
    db: D1Database,
    siteId: string,
    userId: string,
    role: SiteRole
): D1PreparedStatement {
    return db.prepare(`
        UPDATE site_members 
        SET role = ?
        WHERE site_id = ? AND user_id = ?
    `).bind(role, siteId, userId);
}

export function buildIncrementUserTokenVersionStatement(
    db: D1Database,
    userId: string
): D1PreparedStatement {
    return db.prepare(`
        UPDATE users
        SET token_version = COALESCE(token_version, 1) + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).bind(userId);
}

export function buildDeleteUserMetadataStatement(
    db: D1Database,
    userId: string
): D1PreparedStatement {
    return db.prepare(`UPDATE users SET preferences = '{}', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(userId);
}

export async function hasOtherSiteMemberships(
    db: D1Database,
    userId: string,
    excludeSiteId: string
): Promise<boolean> {
    const row = await db.prepare(
        `SELECT 1 FROM site_members WHERE user_id = ? AND site_id != ? LIMIT 1`
    ).bind(userId, excludeSiteId).first<any>();
    return Boolean(row);
}

export function buildDeleteSiteMemberStatement(
    db: D1Database,
    userId: string,
    siteId?: string
): D1PreparedStatement {
    if (siteId) {
        return db.prepare(`DELETE FROM site_members WHERE user_id = ? AND site_id = ?`).bind(userId, siteId);
    }
    return db.prepare(`DELETE FROM site_members WHERE user_id = ?`).bind(userId);
}

export function buildDeleteUserStatement(
    db: D1Database,
    userId: string
): D1PreparedStatement {
    return db.prepare(`DELETE FROM users WHERE id = ? AND global_role != 'superadmin'`).bind(userId);
}

export async function findUserByEmail(db: D1Database, email: string): Promise<User | null> {
    return await db.prepare(
        `SELECT id, email, username, global_role, avatar_url FROM users WHERE email = ? LIMIT 1`
    ).bind(email).first<User>();
}

export async function findUsersByEmailOrUsername(db: D1Database, email: string, username: string): Promise<User[]> {
    const { results } = await db.prepare(
        `SELECT id, email, username, global_role, avatar_url FROM users WHERE email = ? OR username = ? LIMIT 2`
    ).bind(email, username).all<User>();
    return results || [];
}

export async function findUserAdminSites(db: D1Database, userId: string): Promise<Array<{ id: string; name: string; primary_domain: string; default_locale?: string; theme_id?: string | null; license_key?: string | null; settings?: string | null; robots_txt?: string | null; status: string }>> {
    const { results } = await db.prepare(
        `SELECT s.*
         FROM sites s
         INNER JOIN site_members sm ON sm.site_id = s.id
         WHERE sm.user_id = ? AND sm.role = 'admin' AND s.status = 'active'
         ORDER BY s.created_at ASC`
    ).bind(userId).all<any>();
    return await attachInstanceMetaToSites(db, results || []);
}

export async function findUserById(db: D1Database, id: string): Promise<User | null> {
    return await db.prepare(
        `SELECT id, email, username, global_role, avatar_url FROM users WHERE id = ? LIMIT 1`
    ).bind(id).first<User>();
}

export async function findUserForAuth(db: D1Database, identifier: string): Promise<User | null> {
    return await db.prepare(
        `SELECT id, email, username, password_hash, global_role FROM users WHERE (email = ? OR username = ?) LIMIT 1`
    ).bind(identifier, identifier).first<User>();
}

export interface SessionUserRow extends User {
    cf_access_sub?: string | null;
    site_role?: SiteRole | null;
    user_pref_json?: string | null;
}

export async function findSessionUserWithRole(
    db: D1Database,
    by: { id?: string; email?: string; identifier?: string; cfAccessSub?: string },
    siteId?: string | null
): Promise<SessionUserRow | null> {
    let where = '';
    const params: unknown[] = [siteId || ''];
    if (by.id) {
        where = 'u.id = ?';
        params.push(by.id);
    } else if (by.cfAccessSub) {
        where = 'u.cf_access_sub = ?';
        params.push(by.cfAccessSub);
    } else if (by.email) {
        where = 'LOWER(u.email) = LOWER(?)';
        params.push(by.email);
    } else if (by.identifier) {
        where = '(LOWER(u.email) = LOWER(?) OR u.username = ?)';
        params.push(by.identifier, by.identifier);
    } else {
        return null;
    }
    return await db.prepare(
        `SELECT u.id, u.email, u.username, u.global_role, u.avatar_url, u.cf_access_sub, u.token_version, u.preferences AS user_pref_json, sm.role AS site_role
         FROM users u
         LEFT JOIN site_members sm ON sm.user_id = u.id AND sm.site_id = ?
         WHERE ${where}
         LIMIT 1`
    ).bind(...params).first<SessionUserRow>();
}

// Match bound cf_access_sub first regardless of CMS email; fallback to email-claiming only when cf_access_sub is unbound.
export async function findAndBindCFAccessUser(
    db: D1Database,
    identity: { sub?: string | null; email?: string | null },
    siteId?: string | null
): Promise<SessionUserRow | null> {
    const sub = String(identity?.sub || '').trim();
    const email = String(identity?.email || '').trim();
    if (!sub) return null;

    const bySub = await findSessionUserWithRole(db, { cfAccessSub: sub }, siteId);
    if (bySub) return bySub;

    if (!email) return null;
    const unbound = await db.prepare(
        `SELECT id FROM users
         WHERE LOWER(email) = LOWER(?) AND (cf_access_sub IS NULL OR cf_access_sub = '')
         LIMIT 1`
    ).bind(email).first<{ id: string }>();
    if (!unbound?.id) return null;

    await db.prepare(
        `UPDATE users
         SET cf_access_sub = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND (cf_access_sub IS NULL OR cf_access_sub = '')`
    ).bind(sub, unbound.id).run();

    return await findSessionUserWithRole(db, { cfAccessSub: sub }, siteId);
}

export function buildClearUserCfAccessSubStatement(
    db: D1Database,
    userId: string
): D1PreparedStatement {
    return db.prepare(`UPDATE users SET cf_access_sub = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(userId);
}

export async function findSiteMemberRole(
    db: D1Database,
    siteId: string,
    userId: string
): Promise<SiteRole | null> {
    const member = await db.prepare(
        `SELECT role FROM site_members WHERE site_id = ? AND user_id = ? LIMIT 1`
    ).bind(siteId, userId).first<SiteMember>();
    return member?.role || null;
}

export async function querySiteUsers(
    db: D1Database,
    siteId: string
): Promise<Array<User & { site_role: SiteRole; cf_access_sub?: string | null }>> {
    const { results } = await db.prepare(`
        SELECT u.id, u.username, u.email, u.global_role, u.cf_access_sub, u.created_at, sm.role as site_role
        FROM users u
        INNER JOIN site_members sm ON sm.user_id = u.id AND sm.site_id = ?
        ORDER BY u.created_at DESC
    `).bind(siteId).all<User & { site_role: SiteRole; cf_access_sub?: string | null }>();
    return results || [];
}

export async function getUserPasswordHash(
    db: D1Database,
    userId: string
): Promise<string | null> {
    const row = await db.prepare(
        `SELECT password_hash FROM users WHERE id = ? LIMIT 1`
    ).bind(userId).first<{ password_hash: string }>();
    return row?.password_hash || null;
}
