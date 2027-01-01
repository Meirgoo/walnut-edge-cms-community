import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';

export interface AuditLogRowWithUser {
    id: string;
    site_id?: string;
    user_id?: string;
    username?: string;
    action: string;
    details?: string;
    ip_address?: string;
    status: string;
    created_at: string;
}

export interface InsertAuditLogParams {
    id: string;
    siteId?: string | null;
    userId: string;
    action: string;
    details?: string;
    ipAddress?: string;
    status: string;
}

export function buildInsertAuditLogStatement(
    db: D1Database,
    params: InsertAuditLogParams
): D1PreparedStatement {
    return db.prepare(`
        INSERT INTO audit_logs (id, site_id, user_id, action, details, ip_address, status)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
        params.id,
        params.siteId || null,
        params.userId,
        params.action,
        params.details || null,
        params.ipAddress || '127.0.0.1',
        params.status
    );
}

export async function queryAuditLogsWithUsers(
    db: D1Database,
    siteId: string,
    limit = 100,
    includeGlobal = false
): Promise<AuditLogRowWithUser[]> {
    const whereClause = includeGlobal ? '(a.site_id = ? OR a.site_id IS NULL)' : 'a.site_id = ?';
    const { results } = await db.prepare(`
        SELECT a.*, u.username
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE ${whereClause}
        ORDER BY a.created_at DESC
        LIMIT ?
    `).bind(siteId, limit).all<AuditLogRowWithUser>();
    return results || [];
}

export async function findWebhookDispatchLogs(
    db: D1Database,
    siteId: string,
    limit = 100
): Promise<Array<{
    id: string;
    site_id: string;
    form_id?: string | null;
    target_url: string;
    platform?: string | null;
    status_code: number;
    status?: string | null;
    payload?: string | null;
    response_body?: string | null;
    error_message?: string | null;
    client_ip?: string | null;
    created_at: string;
}>> {
    try {
        const { results } = await db.prepare(`
            SELECT id, site_id, form_id, target_url, platform, status_code, payload, response_body, error_message, client_ip, created_at
            FROM webhook_logs
            WHERE site_id = ?
            ORDER BY created_at DESC
            LIMIT ?
        `).bind(siteId, limit).all<{
            id: string;
            site_id: string;
            form_id?: string | null;
            target_url: string;
            platform?: string | null;
            status_code: number;
            status?: string | null;
            payload?: string | null;
            response_body?: string | null;
            error_message?: string | null;
            client_ip?: string | null;
            created_at: string;
        }>();
        return results || [];
    } catch {
        return [];
    }
}

export interface FormSubmissionRow {
    id: string;
    site_id: string;
    form_id: string;
    form_name?: string | null;
    payload: string;
    status: string;
    delivery_state: string;
    last_error?: string | null;
    client_ip?: string | null;
    created_at: string;
}

const FORM_SUBMISSIONS_DDL = `CREATE TABLE IF NOT EXISTS form_submissions (
    id TEXT PRIMARY KEY, site_id TEXT NOT NULL, form_id TEXT NOT NULL DEFAULT 'default',
    form_name TEXT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread',
    delivery_state TEXT NOT NULL DEFAULT 'stored_no_webhook', last_error TEXT, client_ip TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`;

export async function insertFormSubmission(
    db: D1Database,
    entry: {
        id: string;
        siteId: string;
        formId: string;
        formName?: string | null;
        payloadJson: string;
        deliveryState: 'stored_no_webhook' | 'stored_forwarded' | 'fallback_failed';
        lastError?: string | null;
        clientIp?: string | null;
    }
): Promise<boolean> {
    const runInsert = () => db.prepare(`
        INSERT INTO form_submissions (id, site_id, form_id, form_name, payload, status, delivery_state, last_error, client_ip, created_at)
        VALUES (?, ?, ?, ?, ?, 'unread', ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
            delivery_state = excluded.delivery_state,
            last_error = excluded.last_error
    `).bind(
        entry.id,
        entry.siteId,
        entry.formId || 'default',
        entry.formName || null,
        entry.payloadJson,
        entry.deliveryState,
        entry.lastError || null,
        entry.clientIp || '127.0.0.1'
    ).run();

    try {
        await runInsert();
        return true;
    } catch {
        try {
            await db.prepare(FORM_SUBMISSIONS_DDL).run();
            await runInsert();
            return true;
        } catch {
            return false;
        }
    }
}

export async function findFormSubmissionsBySite(
    db: D1Database,
    siteId: string,
    limit = 100
): Promise<FormSubmissionRow[]> {
    try {
        const { results } = await db.prepare(`
            SELECT id, site_id, form_id, form_name, payload, status, delivery_state, last_error, client_ip, created_at
            FROM form_submissions
            WHERE site_id = ?
            ORDER BY created_at DESC
            LIMIT ?
        `).bind(siteId, Math.max(1, Math.min(200, limit))).all<FormSubmissionRow>();
        return results || [];
    } catch {
        return [];
    }
}

export async function updateFormSubmissionStatus(
    db: D1Database,
    siteId: string,
    id: string,
    status: 'unread' | 'read' | 'archived'
): Promise<boolean> {
    try {
        const res = await db.prepare(
            `UPDATE form_submissions SET status = ? WHERE id = ? AND site_id = ?`
        ).bind(status, id, siteId).run();
        return Number((res as any)?.meta?.changes || 0) > 0;
    } catch {
        return false;
    }
}

export async function deleteFormSubmission(
    db: D1Database,
    siteId: string,
    id: string
): Promise<boolean> {
    try {
        const res = await db.prepare(
            `DELETE FROM form_submissions WHERE id = ? AND site_id = ?`
        ).bind(id, siteId).run();
        return Number((res as any)?.meta?.changes || 0) > 0;
    } catch {
        return false;
    }
}

export async function findRecentUserAuditLogs(
    db: D1Database,
    siteId: string,
    userId: string,
    limit = 5
): Promise<Array<{ id: string; action: string; status: string; ip_address?: string; created_at: string }>> {
    const { results } = await db.prepare(`
        SELECT id, action, status, ip_address, created_at
        FROM audit_logs
        WHERE (site_id = ? OR site_id IS NULL) AND user_id = ?
        ORDER BY created_at DESC
        LIMIT ?
    `).bind(siteId, userId, limit).all<{ id: string; action: string; status: string; ip_address?: string; created_at: string }>();
    return results || [];
}

export async function findRecentAbnormalAuditLogs(
    db: D1Database,
    siteId: string,
    sinceIso: string,
    limit = 5
): Promise<Array<{ id: string; action: string; status: string; details?: string; created_at: string }>> {
    try {
        // Reuses idx_audit_site(site_id, created_at DESC); silently returns [] in Community Edition where audit_logs is absent.
        const { results } = await db.prepare(`
            SELECT id, action, status, details, created_at
            FROM audit_logs
            WHERE site_id = ? AND created_at >= ? AND status != 'success'
            ORDER BY created_at DESC
            LIMIT ?
        `).bind(siteId, sinceIso, limit).all<{ id: string; action: string; status: string; details?: string; created_at: string }>();
        return results || [];
    } catch {
        return [];
    }
}

export async function exportAuditLogsBySite(
    db: D1Database,
    siteId: string,
    limit = 5000,
    includeGlobal = false
): Promise<AuditLogRowWithUser[]> {
    try {
        return await queryAuditLogsWithUsers(db, siteId, limit, includeGlobal);
    } catch {
        return [];
    }
}

export async function purgeAuditLogsBySite(db: D1Database, siteId: string, cutoffIso: string): Promise<number> {
    try {
        const res = await db.prepare(
            `DELETE FROM audit_logs WHERE site_id = ? AND created_at < ?`
        ).bind(siteId, cutoffIso).run();
        return Number((res as any)?.meta?.changes || 0);
    } catch {
        return 0;
    }
}
