-- Idempotent ad-hoc index maintenance tool for existing Walnut CMS D1 databases.
-- Run manually via: npx wrangler d1 execute <db_name> --remote --file scripts/upgrades/optimize-indexes.sql

DROP INDEX IF EXISTS idx_articles_slug;
DROP INDEX IF EXISTS idx_micros_slug;
DROP INDEX IF EXISTS idx_pages_slug;
DROP INDEX IF EXISTS idx_datasets_slug;
DROP INDEX IF EXISTS idx_site_routes_lookup;
DROP INDEX IF EXISTS idx_site_routes_dirty;
DROP INDEX IF EXISTS idx_api_tokens_lookup;
DROP INDEX IF EXISTS idx_media_site;

-- Installer-generated shadowed/superseded indexes (when bootstrapped via setup wizard).
DROP INDEX IF EXISTS idx_g_1;
DROP INDEX IF EXISTS idx_g_5;
DROP INDEX IF EXISTS idx_g_8;
DROP INDEX IF EXISTS idx_g_17;
DROP INDEX IF EXISTS idx_g_22;
DROP INDEX IF EXISTS idx_g_25;
DROP INDEX IF EXISTS idx_g_27;
DROP INDEX IF EXISTS idx_g_32;

CREATE INDEX IF NOT EXISTS idx_site_members_user ON site_members(user_id, site_id);
CREATE INDEX IF NOT EXISTS idx_media_site_created ON media_assets(site_id, deleted_at, created_at DESC);
