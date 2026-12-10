-- Consolidated incremental migration for existing pre-release D1 instances:
--   1. Create form_submissions table (already included in 0001 for fresh installs)
--   2. Drop redundant named indexes superseded by UNIQUE constraints / composite indexes (already dropped in 0001)
--   3. Create composite indexes (already included in 0001)
--   4. Idempotently backfill visibility and translation_group_id from legacy JSON metadata
--   5. Update schema_version to 0.9.4

CREATE TABLE IF NOT EXISTS form_submissions (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    form_id TEXT NOT NULL DEFAULT 'default',
    form_name TEXT,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unread',
    delivery_state TEXT NOT NULL DEFAULT 'stored_no_webhook',
    last_error TEXT,
    client_ip TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

DROP INDEX IF EXISTS idx_articles_slug;
DROP INDEX IF EXISTS idx_micros_slug;
DROP INDEX IF EXISTS idx_pages_slug;
DROP INDEX IF EXISTS idx_datasets_slug;
DROP INDEX IF EXISTS idx_site_routes_lookup;
DROP INDEX IF EXISTS idx_site_routes_dirty;
DROP INDEX IF EXISTS idx_api_tokens_lookup;
DROP INDEX IF EXISTS idx_media_site;

CREATE INDEX IF NOT EXISTS idx_site_members_user ON site_members(user_id, site_id);
CREATE INDEX IF NOT EXISTS idx_articles_pub_sched ON articles(site_id, status, deleted_at, published_at);
CREATE INDEX IF NOT EXISTS idx_articles_trans_group ON articles(site_id, translation_group_id);
CREATE INDEX IF NOT EXISTS idx_micros_pub_sched ON micros(site_id, status, deleted_at, published_at);
CREATE INDEX IF NOT EXISTS idx_pages_pub_sched ON pages(site_id, status, deleted_at, published_at);
CREATE INDEX IF NOT EXISTS idx_relations_target_id ON content_relations(site_id, target_id);
CREATE INDEX IF NOT EXISTS idx_media_site_created ON media_assets(site_id, deleted_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_routes_dirty_type ON site_routes(site_id, is_dirty, entity_type);
CREATE INDEX IF NOT EXISTS idx_form_submissions_site ON form_submissions(site_id, created_at DESC);

UPDATE articles
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(visibility, ''))) IN ('unlisted', 'password', 'private', 'api_only') THEN LOWER(TRIM(visibility))
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE 'public'
END
WHERE visibility IS NULL
   OR TRIM(visibility) = ''
   OR (
       LOWER(TRIM(visibility)) = 'public'
       AND metadata IS NOT NULL
       AND json_valid(metadata) = 1
       AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only')
   );

UPDATE pages
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(visibility, ''))) IN ('unlisted', 'password', 'private', 'api_only') THEN LOWER(TRIM(visibility))
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE 'public'
END
WHERE visibility IS NULL
   OR TRIM(visibility) = ''
   OR (
       LOWER(TRIM(visibility)) = 'public'
       AND metadata IS NOT NULL
       AND json_valid(metadata) = 1
       AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only')
   );

UPDATE micros
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(visibility, ''))) IN ('unlisted', 'password', 'private', 'api_only') THEN LOWER(TRIM(visibility))
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE 'public'
END
WHERE visibility IS NULL
   OR TRIM(visibility) = ''
   OR (
       LOWER(TRIM(visibility)) = 'public'
       AND metadata IS NOT NULL
       AND json_valid(metadata) = 1
       AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only')
   );

UPDATE articles
SET translation_group_id = LOWER(TRIM(json_extract(metadata, '$.translation_group_id')))
WHERE (translation_group_id IS NULL OR TRIM(translation_group_id) = '')
  AND metadata IS NOT NULL
  AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.translation_group_id'), '')) != '';

UPDATE pages
SET translation_group_id = LOWER(TRIM(json_extract(metadata, '$.translation_group_id')))
WHERE (translation_group_id IS NULL OR TRIM(translation_group_id) = '')
  AND metadata IS NOT NULL
  AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.translation_group_id'), '')) != '';

INSERT INTO system_meta (key, value) VALUES ('schema_version', '0.9.4')
ON CONFLICT(key) DO UPDATE SET value = '0.9.4', updated_at = CURRENT_TIMESTAMP;
