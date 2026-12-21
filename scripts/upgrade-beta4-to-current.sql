-- Fallback database upgrade script: Walnut Edge CMS 0.9.0-beta.4 (2026-12-09) -> current schema (0.9.4 consolidated baseline).
-- Usage (manual fallback when not using scripts/deploy.mjs):
--   npx wrangler d1 execute <DB_NAME> --remote --file=scripts/upgrade-beta4-to-current.sql
-- Note: SQLite does not support IF EXISTS on RENAME COLUMN. If `articles.progress` already exists on the target DB,
-- skip statement #1 and run the remaining idempotent statements (sections 2-6).

-- ============================================================================
-- 1. Schema column alignment: articles.maturity -> articles.progress
-- ============================================================================
ALTER TABLE articles RENAME COLUMN maturity TO progress;

-- ============================================================================
-- 2. Missing composite indexes (reconciled with 0001_initial_schema.sql)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_articles_lookup ON articles(site_id, status, visibility, deleted_at);
CREATE INDEX IF NOT EXISTS idx_micros_lookup ON micros(site_id, status, visibility, deleted_at);
CREATE INDEX IF NOT EXISTS idx_pages_lookup ON pages(site_id, status, visibility, deleted_at);
CREATE INDEX IF NOT EXISTS idx_pages_trans_group ON pages(site_id, translation_group_id);
CREATE INDEX IF NOT EXISTS idx_datasets_sort_order ON datasets(site_id, collection_id, sort_order DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_site ON scheduled_tasks(site_id, status);
CREATE INDEX IF NOT EXISTS idx_site_routes_visibility ON site_routes(site_id, visibility);

-- ============================================================================
-- 3. Articles: backfill columns, migrate folder -> category & template_id -> template_page_id
-- ============================================================================
UPDATE articles
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE visibility
END
WHERE (visibility IS NULL OR TRIM(visibility) IN ('', 'public'))
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only');

UPDATE articles
SET translation_group_id = LOWER(TRIM(json_extract(metadata, '$.translation_group_id')))
WHERE (translation_group_id IS NULL OR TRIM(translation_group_id) = '')
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.translation_group_id'), '')) != '';

UPDATE articles
SET published_at = TRIM(json_extract(metadata, '$.scheduled_at'))
WHERE (published_at IS NULL OR TRIM(published_at) = '')
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.scheduled_at'), '')) != '';

UPDATE articles
SET metadata = json_set(metadata, '$.category', TRIM(json_extract(metadata, '$.folder')))
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.category'), '')) = ''
  AND TRIM(COALESCE(json_extract(metadata, '$.folder'), '')) NOT IN ('', '/');

UPDATE articles
SET metadata = json_set(metadata, '$.template_page_id', TRIM(json_extract(metadata, '$.template_id')))
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.template_page_id'), '')) = ''
  AND TRIM(COALESCE(json_extract(metadata, '$.template_id'), '')) != '';

UPDATE articles
SET metadata = json_remove(metadata, '$.folder', '$.template_id', '$.translation_group_id', '$.access_permission', '$.scheduled_at')
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND (
      json_extract(metadata, '$.folder') IS NOT NULL
      OR json_extract(metadata, '$.template_id') IS NOT NULL
      OR json_extract(metadata, '$.translation_group_id') IS NOT NULL
      OR json_extract(metadata, '$.access_permission') IS NOT NULL
      OR json_extract(metadata, '$.scheduled_at') IS NOT NULL
  );

-- ============================================================================
-- 4. Micros: backfill columns, migrate folder -> category & maturity -> progress
-- ============================================================================
UPDATE micros
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE visibility
END
WHERE (visibility IS NULL OR TRIM(visibility) IN ('', 'public'))
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only');

UPDATE micros
SET published_at = TRIM(json_extract(metadata, '$.scheduled_at'))
WHERE (published_at IS NULL OR TRIM(published_at) = '')
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.scheduled_at'), '')) != '';

UPDATE micros
SET progress = TRIM(json_extract(metadata, '$.maturity'))
WHERE (progress IS NULL OR TRIM(progress) IN ('', 'none'))
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.maturity'), '')) NOT IN ('', 'none');

UPDATE micros
SET metadata = json_set(metadata, '$.category', TRIM(json_extract(metadata, '$.folder')))
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.category'), '')) = ''
  AND TRIM(COALESCE(json_extract(metadata, '$.folder'), '')) NOT IN ('', '/');

UPDATE micros
SET metadata = json_remove(metadata, '$.folder', '$.maturity', '$.access_permission', '$.scheduled_at')
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND (
      json_extract(metadata, '$.folder') IS NOT NULL
      OR json_extract(metadata, '$.maturity') IS NOT NULL
      OR json_extract(metadata, '$.access_permission') IS NOT NULL
      OR json_extract(metadata, '$.scheduled_at') IS NOT NULL
  );

-- ============================================================================
-- 5. Pages: backfill columns, migrate template_id -> template_page_id, remove folder
-- ============================================================================
UPDATE pages
SET visibility = CASE
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only') THEN 'private'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('password', 'password_protected') THEN 'password'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'unlisted' THEN 'unlisted'
    WHEN LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) = 'api_only' THEN 'api_only'
    ELSE visibility
END
WHERE (visibility IS NULL OR TRIM(visibility) IN ('', 'public'))
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND LOWER(TRIM(COALESCE(json_extract(metadata, '$.access_permission'), ''))) IN ('private', 'admin_only', 'members_only', 'password', 'password_protected', 'unlisted', 'api_only');

UPDATE pages
SET translation_group_id = LOWER(TRIM(json_extract(metadata, '$.translation_group_id')))
WHERE (translation_group_id IS NULL OR TRIM(translation_group_id) = '')
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.translation_group_id'), '')) != '';

UPDATE pages
SET published_at = TRIM(json_extract(metadata, '$.scheduled_at'))
WHERE (published_at IS NULL OR TRIM(published_at) = '')
  AND metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.scheduled_at'), '')) != '';

UPDATE pages
SET metadata = json_set(metadata, '$.template_page_id', TRIM(json_extract(metadata, '$.template_id')))
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND TRIM(COALESCE(json_extract(metadata, '$.template_page_id'), '')) = ''
  AND TRIM(COALESCE(json_extract(metadata, '$.template_id'), '')) != '';

UPDATE pages
SET metadata = json_remove(metadata, '$.folder', '$.template_id', '$.translation_group_id', '$.access_permission', '$.scheduled_at')
WHERE metadata IS NOT NULL AND json_valid(metadata) = 1
  AND (
      json_extract(metadata, '$.folder') IS NOT NULL
      OR json_extract(metadata, '$.template_id') IS NOT NULL
      OR json_extract(metadata, '$.translation_group_id') IS NOT NULL
      OR json_extract(metadata, '$.access_permission') IS NOT NULL
      OR json_extract(metadata, '$.scheduled_at') IS NOT NULL
  );

-- ============================================================================
-- 6. Sites settings flat legacy keys -> nested seo / default_template_page_id cleanup
-- ============================================================================
UPDATE sites
SET settings = json_set(settings, '$.seo', json('{}'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND json_type(settings, '$.seo') IS NOT 'object'
  AND (
      json_extract(settings, '$.description') IS NOT NULL
      OR json_extract(settings, '$.sitemap_domain') IS NOT NULL
      OR json_extract(settings, '$.robots_control') IS NOT NULL
      OR json_extract(settings, '$.google_analytics_id') IS NOT NULL
  );

UPDATE sites
SET settings = json_set(settings, '$.seo.description', json_extract(settings, '$.description'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND TRIM(COALESCE(json_extract(settings, '$.seo.description'), '')) = ''
  AND TRIM(COALESCE(json_extract(settings, '$.description'), '')) != '';

UPDATE sites
SET settings = json_set(settings, '$.seo.sitemap_domain', json_extract(settings, '$.sitemap_domain'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND TRIM(COALESCE(json_extract(settings, '$.seo.sitemap_domain'), '')) = ''
  AND TRIM(COALESCE(json_extract(settings, '$.sitemap_domain'), '')) != '';

UPDATE sites
SET settings = json_set(settings, '$.seo.robots', json_extract(settings, '$.robots_control'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND TRIM(COALESCE(json_extract(settings, '$.seo.robots'), '')) = ''
  AND TRIM(COALESCE(json_extract(settings, '$.robots_control'), '')) != '';

UPDATE sites
SET settings = json_set(settings, '$.seo.ga_id', json_extract(settings, '$.google_analytics_id'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND TRIM(COALESCE(json_extract(settings, '$.seo.ga_id'), '')) = ''
  AND TRIM(COALESCE(json_extract(settings, '$.google_analytics_id'), '')) != '';

UPDATE sites
SET settings = json_set(settings, '$.default_template_page_id', json_extract(settings, '$.default_template_id'))
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND TRIM(COALESCE(json_extract(settings, '$.default_template_page_id'), '')) = ''
  AND TRIM(COALESCE(json_extract(settings, '$.default_template_id'), '')) != '';

UPDATE sites
SET settings = json_remove(
    settings,
    '$.description',
    '$.sitemap_domain',
    '$.robots_control',
    '$.google_analytics_id',
    '$.default_template_id',
    '$.site_name',
    '$.default_locale',
    '$.license_key',
    '$.primary_color',
    '$.primary_color_dark',
    '$.theme_mode',
    '$.brand_color'
)
WHERE settings IS NOT NULL AND json_valid(settings) = 1
  AND (
      json_extract(settings, '$.description') IS NOT NULL
      OR json_extract(settings, '$.sitemap_domain') IS NOT NULL
      OR json_extract(settings, '$.robots_control') IS NOT NULL
      OR json_extract(settings, '$.google_analytics_id') IS NOT NULL
      OR json_extract(settings, '$.default_template_id') IS NOT NULL
      OR json_extract(settings, '$.site_name') IS NOT NULL
      OR json_extract(settings, '$.default_locale') IS NOT NULL
      OR json_extract(settings, '$.license_key') IS NOT NULL
      OR json_extract(settings, '$.primary_color') IS NOT NULL
      OR json_extract(settings, '$.primary_color_dark') IS NOT NULL
      OR json_extract(settings, '$.theme_mode') IS NOT NULL
      OR json_extract(settings, '$.brand_color') IS NOT NULL
  );

-- ============================================================================
-- 7. Clean virtual archive / parameterized routes & invalidate stale precompiled HTML
-- ============================================================================
DELETE FROM site_routes
WHERE entity_type = 'archive'
   OR entity_type NOT IN ('home', 'page', 'article', 'redirect', 'sitemap', 'error')
   OR path LIKE '%:%'
   OR path LIKE '%/page/%';

UPDATE site_routes
SET is_dirty = 1,
    rendered_html = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE entity_type IN ('home', 'page', 'article', 'sitemap', 'error');

INSERT INTO system_meta (key, value) VALUES ('schema_version', '0.9.4')
ON CONFLICT(key) DO UPDATE SET value = '0.9.4', updated_at = CURRENT_TIMESTAMP;
