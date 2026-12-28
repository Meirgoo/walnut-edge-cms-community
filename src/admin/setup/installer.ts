import type { D1Database } from '@cloudflare/workers-types';
import { hashPassword } from '../../engine/core/auth/crypto';
import { DEFAULT_DEV_HOST } from '../../engine/core/url';
import { nanoId, WALNUT_SCHEMA_VERSION } from '../../engine/kernel';

export const CURRENT_SCHEMA_VERSION = WALNUT_SCHEMA_VERSION;

export interface SetupInitialParams {
    superadminEmail: string;
    superadminUsername: string;
    superadminPassword?: string;
    cfAccessSub?: string;
    initialSiteName?: string;
    primaryDomain?: string;
}

const PK = 'id TEXT PRIMARY KEY';
const TS = 'created_at DATETIME DEFAULT CURRENT_TIMESTAMP';
const TM = `${TS}, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`;
const DL = ', deleted_at DATETIME';
const S = ', site_id TEXT NOT NULL';

const TABLE_DEFS: [string, string][] = [
    ['system_meta', `key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`],
    ['system_runtime', `key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`],
    ['sites', `${PK}, name TEXT NOT NULL, primary_domain TEXT NOT NULL UNIQUE, default_locale TEXT DEFAULT 'zh-CN', theme_id TEXT, theme_config TEXT DEFAULT '{}', license_key TEXT, settings TEXT DEFAULT '{}', robots_txt TEXT, status TEXT DEFAULT 'active', ${TM}`],
    ['users', `${PK}, email TEXT UNIQUE NOT NULL, username TEXT UNIQUE NOT NULL, password_hash TEXT, cf_access_sub TEXT UNIQUE, global_role TEXT DEFAULT 'user', avatar_url TEXT, token_version INTEGER NOT NULL DEFAULT 1, preferences TEXT DEFAULT '{}', ${TM}`],
    ['site_members', `${PK}${S}, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', ${TS}, UNIQUE(site_id, user_id)`],
    ['articles', `${PK}${S}, slug TEXT NOT NULL, locale TEXT DEFAULT 'zh-CN', translation_group_id TEXT, status TEXT DEFAULT 'draft', visibility TEXT DEFAULT 'public', progress TEXT DEFAULT 'none', password TEXT, title TEXT NOT NULL, summary TEXT, cover_image_url TEXT, metadata TEXT, current_version_id TEXT, curator_id TEXT, published_at DATETIME, ${TM}${DL}, UNIQUE(site_id, slug, locale)`],
    ['micros', `${PK}${S}, slug TEXT NOT NULL, locale TEXT DEFAULT 'zh-CN', status TEXT DEFAULT 'draft', visibility TEXT DEFAULT 'public', progress TEXT DEFAULT '', title TEXT NOT NULL, content_raw TEXT NOT NULL DEFAULT '', content_html TEXT DEFAULT '', metadata TEXT, current_version_id TEXT, curator_id TEXT, published_at DATETIME, ${TM}${DL}, UNIQUE(site_id, slug, locale)`],
    ['pages', `${PK}${S}, slug TEXT NOT NULL, locale TEXT DEFAULT 'zh-CN', translation_group_id TEXT, status TEXT DEFAULT 'draft', visibility TEXT DEFAULT 'public', password TEXT, title TEXT NOT NULL, summary TEXT, cover_image_url TEXT, metadata TEXT, current_version_id TEXT, curator_id TEXT, published_at DATETIME, ${TM}${DL}, UNIQUE(site_id, slug, locale)`],
    ['themes', `${PK}${S}, slug TEXT NOT NULL, name TEXT NOT NULL, author TEXT, version TEXT DEFAULT '1.0.0', description TEXT, preview_image TEXT, status TEXT DEFAULT 'published', metadata TEXT, current_version_id TEXT, ${TM}${DL}, UNIQUE(site_id, slug)`],
    ['entity_versions', `${PK}${S}, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, version_number INTEGER NOT NULL, version_tag TEXT, title TEXT NOT NULL DEFAULT '', summary TEXT, content_raw TEXT NOT NULL DEFAULT '', content_rendered TEXT DEFAULT '', metadata_snapshot TEXT, commit_message TEXT, author_id TEXT, ${TS}${DL}, UNIQUE(entity_type, entity_id, version_number)`],
    ['content_relations', `${PK}${S}, source_id TEXT NOT NULL, source_type TEXT NOT NULL DEFAULT 'article', target_id TEXT, target_type TEXT NOT NULL DEFAULT 'article', target_slug TEXT NOT NULL, relation_type TEXT NOT NULL DEFAULT 'wiki_link', ${TS}`],
    ['dataset_collections', `${PK}${S}, slug TEXT NOT NULL, name TEXT NOT NULL, schema_key TEXT NOT NULL, description TEXT, ${TM}${DL}, UNIQUE(site_id, slug)`],
    ['datasets', `${PK}${S}, collection_id TEXT NOT NULL DEFAULT '', schema_slug TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, summary TEXT, metadata TEXT, status TEXT NOT NULL DEFAULT 'draft', sort_order INTEGER DEFAULT 0, curator_id TEXT, current_version_id TEXT, ${TM}${DL}, UNIQUE(site_id, collection_id, slug)`],
    ['media_assets', `${PK}${S}, file_name TEXT NOT NULL, file_size INTEGER NOT NULL, mime_type TEXT NOT NULL, r2_key TEXT NOT NULL UNIQUE, public_url TEXT NOT NULL, metadata TEXT, is_public INTEGER DEFAULT 1, uploader_id TEXT, ${TS}${DL}`],
    ['scheduled_tasks', `${PK}, site_id TEXT, task_type TEXT NOT NULL, schedule_type TEXT DEFAULT 'recurring', interval_preset TEXT DEFAULT 'custom', payload TEXT, cron_interval_minutes INTEGER DEFAULT 5, next_run_at DATETIME NOT NULL, last_run_at DATETIME, last_result TEXT, status TEXT DEFAULT 'pending', ${TS}`],
    ['site_routes', `${PK}${S}, path TEXT NOT NULL, entity_type TEXT NOT NULL DEFAULT 'page', entity_id TEXT, locale TEXT DEFAULT 'zh-CN', translation_group_id TEXT, title TEXT, version INTEGER DEFAULT 1, rendered_html TEXT, status_code INTEGER DEFAULT 200, visibility TEXT DEFAULT 'public', redirect_target TEXT, is_dirty INTEGER DEFAULT 1, changefreq TEXT DEFAULT 'weekly', priority REAL DEFAULT 0.8, images_json TEXT, dependencies_json TEXT, ${TM}, UNIQUE(site_id, path)`],
    ['webhooks', `${PK}${S}, form_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL, url TEXT NOT NULL, events TEXT NOT NULL DEFAULT '["*"]', secret TEXT, is_active INTEGER NOT NULL DEFAULT 1, ${TS}`],
    ['form_submissions', `${PK}${S}, form_id TEXT NOT NULL DEFAULT 'default', form_name TEXT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', delivery_state TEXT NOT NULL DEFAULT 'stored_no_webhook', last_error TEXT, client_ip TEXT, ${TS}`],
    ['api_tokens', `${PK}${S}, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_type TEXT NOT NULL DEFAULT 'commercial_pat', scopes TEXT NOT NULL DEFAULT '["*"]', created_by TEXT, expires_at TEXT, last_used_at TEXT, ${TS}`]
];

const INDEX_DEFS = [
    'idx_site_members_user ON site_members(user_id, site_id)',
    'idx_articles_lookup ON articles(site_id, status, visibility, deleted_at)',
    'idx_articles_pub_sched ON articles(site_id, status, deleted_at, published_at)',
    'idx_articles_trans_group ON articles(site_id, translation_group_id)',
    'idx_micros_lookup ON micros(site_id, status, visibility, deleted_at)',
    'idx_micros_pub_sched ON micros(site_id, status, deleted_at, published_at)',
    'idx_pages_lookup ON pages(site_id, status, visibility, deleted_at)',
    'idx_pages_trans_group ON pages(site_id, translation_group_id)',
    'idx_pages_pub_sched ON pages(site_id, status, deleted_at, published_at)',
    'idx_themes_site ON themes(site_id, deleted_at)',
    'idx_entity_versions_lookup ON entity_versions(entity_type, entity_id, version_number DESC)',
    'idx_entity_versions_site ON entity_versions(site_id, entity_type, deleted_at)',
    'idx_relations_source ON content_relations(site_id, source_id)',
    'idx_relations_target_id ON content_relations(site_id, target_id)',
    'idx_relations_target ON content_relations(site_id, target_slug)',
    'idx_media_site_created ON media_assets(site_id, deleted_at, created_at DESC)',
    'idx_dataset_collections_site ON dataset_collections(site_id, deleted_at)',
    'idx_datasets_site_collection ON datasets(site_id, collection_id, status, deleted_at)',
    'idx_datasets_sort_order ON datasets(site_id, collection_id, sort_order DESC, updated_at DESC)',
    'idx_datasets_site_schema ON datasets(site_id, schema_slug, status, deleted_at)',
    'idx_tasks_run ON scheduled_tasks(status, next_run_at)',
    'idx_tasks_site ON scheduled_tasks(site_id, status)',
    'idx_site_routes_entity ON site_routes(site_id, entity_id)',
    'idx_site_routes_visibility ON site_routes(site_id, visibility)',
    'idx_site_routes_dirty_type ON site_routes(site_id, is_dirty, entity_type)',
    'idx_webhooks_site ON webhooks(site_id, is_active)',
    'idx_form_submissions_site ON form_submissions(site_id, created_at DESC)'
];

export const GENESIS_SCHEMA_STATEMENTS = [
    ...TABLE_DEFS.map(([name, schema]) => `CREATE TABLE IF NOT EXISTS ${name} (${schema})`),
    ...INDEX_DEFS.map((clause) => `CREATE INDEX IF NOT EXISTS ${clause}`)
];

export async function ensureSchema(db: D1Database): Promise<void> {
    await db.batch(GENESIS_SCHEMA_STATEMENTS.map(sql => db.prepare(sql)));
}

export async function installSystem(db: D1Database, params: SetupInitialParams): Promise<{
    siteId: string;
    superadminId: string;
}> {
    await ensureSchema(db);
    const alreadyRow = await db.prepare("SELECT value FROM system_meta WHERE key = 'installed' LIMIT 1").first<{ value: string }>().catch(() => null);
    if (alreadyRow?.value === 'true') {
        throw new Error('SYSTEM_ALREADY_INSTALLED');
    }
    const existingUser = await db.prepare('SELECT id FROM users WHERE email = ? LIMIT 1').bind(params.superadminEmail).first<{ id: string }>().catch(() => null);
    const superadminId = existingUser?.id || nanoId('u');
    const siteId = 'site_default';
    const passwordHash = params.superadminPassword ? await hashPassword(params.superadminPassword) : null;

    const batchList = [
        db.prepare('INSERT INTO sites (id, name, primary_domain, default_locale, theme_id, theme_config, settings, status) VALUES (?, ?, ?, \'zh-CN\', \'theme_univers\', \'{"theme_univers":{"primary_color":"#342E7A","primary_color_dark":"#8B7CF6","theme_mode":"system"}}\', \'{}\', \'active\') ON CONFLICT(id) DO NOTHING').bind(siteId, params.initialSiteName || 'Walnut Starter', params.primaryDomain || DEFAULT_DEV_HOST),
        db.prepare("INSERT INTO users (id, email, username, password_hash, cf_access_sub, global_role) VALUES (?, ?, ?, ?, ?, 'superadmin') ON CONFLICT(email) DO UPDATE SET global_role = 'superadmin', username = excluded.username, password_hash = COALESCE(excluded.password_hash, password_hash), cf_access_sub = COALESCE(excluded.cf_access_sub, cf_access_sub)").bind(superadminId, params.superadminEmail, params.superadminUsername, passwordHash, params.cfAccessSub || null),
        db.prepare("INSERT INTO site_members (id, site_id, user_id, role) VALUES (?, ?, ?, 'admin') ON CONFLICT(site_id, user_id) DO UPDATE SET role = 'admin'").bind(nanoId('sm'), siteId, superadminId),
        db.prepare("INSERT INTO system_meta (key, value) VALUES ('installed', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = CURRENT_TIMESTAMP"),
        db.prepare("INSERT INTO system_meta (key, value) VALUES ('master_site_id', ?) ON CONFLICT(key) DO NOTHING").bind(siteId),
        db.prepare("INSERT INTO system_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = CURRENT_TIMESTAMP").bind(CURRENT_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION),
        db.prepare("INSERT INTO system_meta (key, value) VALUES ('system_salt', ?) ON CONFLICT(key) DO NOTHING").bind(nanoId('salt_', 32))
    ];

    if (params.initialSiteName || params.primaryDomain) {
        batchList.push(db.prepare("UPDATE sites SET name = COALESCE(NULLIF(?, ''), name), primary_domain = COALESCE(NULLIF(?, ''), primary_domain), updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(params.initialSiteName || null, params.primaryDomain || null, siteId));
    }
    batchList.push(
        db.prepare("UPDATE articles SET curator_id = ? WHERE site_id = ? AND curator_id = 'system'").bind(superadminId, siteId),
        db.prepare("UPDATE pages SET curator_id = ? WHERE site_id = ? AND curator_id = 'system'").bind(superadminId, siteId)
    );

    await db.batch(batchList);
    return { siteId, superadminId };
}
