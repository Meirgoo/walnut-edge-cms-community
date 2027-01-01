-- v1.1 Incremental Performance Indexes & Data Normalization (Append-Only, Idempotent)
-- Covers global cron scans (without site_id), zombie task recovery, translation-group route lookups,
-- and version-id scans without breaking 0001-0003 baseline migrations or Community-only table topology.

CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_status_last_run
    ON scheduled_tasks(status, last_run_at);

CREATE INDEX IF NOT EXISTS idx_articles_status_del_pub
    ON articles(status, deleted_at, published_at);

CREATE INDEX IF NOT EXISTS idx_pages_status_del_pub
    ON pages(status, deleted_at, published_at);

CREATE INDEX IF NOT EXISTS idx_micros_status_del_pub
    ON micros(status, deleted_at, published_at);

CREATE INDEX IF NOT EXISTS idx_site_routes_site_tg
    ON site_routes(site_id, translation_group_id);

CREATE INDEX IF NOT EXISTS idx_entity_versions_entity_id
    ON entity_versions(entity_id);

-- Normalize primary_domain casing so direct primary_domain = ? indexed lookups match cleanly.
UPDATE sites
SET primary_domain = LOWER(TRIM(primary_domain))
WHERE primary_domain IS NOT NULL
  AND primary_domain != LOWER(TRIM(primary_domain));

-- Normalize legacy space-separated timestamps into ISO-8601 UTC with .000Z milliseconds
-- so lexicographical <= ? comparisons against Date.prototype.toISOString() match accurately ('.' < 'Z').
UPDATE articles
SET published_at = REPLACE(published_at, ' ', 'T') || '.000Z'
WHERE published_at IS NOT NULL
  AND published_at LIKE '____-__-__ __:__:__';

UPDATE pages
SET published_at = REPLACE(published_at, ' ', 'T') || '.000Z'
WHERE published_at IS NOT NULL
  AND published_at LIKE '____-__-__ __:__:__';

UPDATE micros
SET published_at = REPLACE(published_at, ' ', 'T') || '.000Z'
WHERE published_at IS NOT NULL
  AND published_at LIKE '____-__-__ __:__:__';

UPDATE scheduled_tasks
SET next_run_at = REPLACE(next_run_at, ' ', 'T') || '.000Z'
WHERE next_run_at IS NOT NULL
  AND next_run_at LIKE '____-__-__ __:__:__';
