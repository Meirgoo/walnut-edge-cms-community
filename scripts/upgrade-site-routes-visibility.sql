-- One-time upgrade script: add visibility column to site_routes and promote site_routes to full route source of truth.
-- Run once against existing D1 databases (fresh DBs receive this column from 0001_initial_schema.sql and installer.ts).
ALTER TABLE site_routes ADD COLUMN visibility TEXT DEFAULT 'public';
CREATE INDEX IF NOT EXISTS idx_site_routes_visibility ON site_routes(site_id, visibility);

-- Backfill visibility on existing entity routes from articles / pages (normalizing legacy access_permission values).
UPDATE site_routes
SET visibility = COALESCE(
    (
        SELECT CASE
            WHEN a.visibility = 'unlisted' THEN 'unlisted'
            WHEN a.visibility = 'password' OR json_extract(a.metadata, '$.access_permission') = 'password_protected' THEN 'password'
            WHEN a.visibility = 'private' OR json_extract(a.metadata, '$.access_permission') IN ('admin_only', 'members_only') THEN 'private'
            WHEN a.visibility = 'api_only' THEN 'api_only'
            ELSE 'public'
        END
        FROM articles a WHERE a.id = site_routes.entity_id AND a.site_id = site_routes.site_id LIMIT 1
    ),
    (
        SELECT CASE
            WHEN p.visibility = 'unlisted' THEN 'unlisted'
            WHEN p.visibility = 'password' OR json_extract(p.metadata, '$.access_permission') = 'password_protected' THEN 'password'
            WHEN p.visibility = 'private' OR json_extract(p.metadata, '$.access_permission') IN ('admin_only', 'members_only') THEN 'private'
            WHEN p.visibility = 'api_only' THEN 'api_only'
            ELSE 'public'
        END
        FROM pages p WHERE p.id = site_routes.entity_id AND p.site_id = site_routes.site_id LIMIT 1
    ),
    'public'
)
WHERE entity_type IN ('article', 'page', 'redirect') AND entity_id IS NOT NULL;

-- Ensure system/feed/error routes are never marked public for sitemap/feed inclusion.
UPDATE site_routes
SET visibility = 'unlisted'
WHERE entity_type IN ('sitemap', 'error')
   OR path IN ('/sitemap.xml', '/feed.xml', '/feed.json', '/rss.xml', '/llm.txt', '/llms.txt', '/404', '/500', '/503', '/maintenance')
   OR path LIKE '/%/feed.xml'
   OR path LIKE '/%/feed.json'
   OR path LIKE '/%/rss.xml';

-- Backfill missing published articles (including unlisted/password/private, excluding api_only) into site_routes.
INSERT OR IGNORE INTO site_routes (
    id, site_id, path, entity_type, entity_id, locale, translation_group_id, title,
    version, rendered_html, status_code, visibility, redirect_target, is_dirty, changefreq, priority
)
SELECT
    'sr_mig_art_' || a.id,
    a.site_id,
    CASE
        WHEN LOWER(REPLACE(COALESCE(a.locale, s.default_locale, 'zh-CN'), '_', '-')) = LOWER(REPLACE(COALESCE(s.default_locale, 'zh-CN'), '_', '-'))
            THEN '/' || TRIM(a.slug, '/')
        ELSE '/' || CASE LOWER(REPLACE(COALESCE(a.locale, 'zh-CN'), '_', '-'))
            WHEN 'zh-cn' THEN 'zh'
            WHEN 'en-us' THEN 'en'
            WHEN 'zh-tw' THEN 'zh-tw'
            WHEN 'ja-jp' THEN 'ja'
            WHEN 'ko-kr' THEN 'ko'
            WHEN 'de-de' THEN 'de'
            WHEN 'fr-fr' THEN 'fr'
            WHEN 'es-es' THEN 'es'
            WHEN 'pt-br' THEN 'pt'
            WHEN 'ru-ru' THEN 'ru'
            WHEN 'ar-sa' THEN 'ar'
            ELSE LOWER(REPLACE(COALESCE(a.locale, 'zh'), '_', '-'))
        END || '/' || TRIM(a.slug, '/')
    END AS route_path,
    'article',
    a.id,
    COALESCE(a.locale, s.default_locale, 'zh-CN'),
    a.translation_group_id,
    a.title,
    1,
    NULL,
    200,
    CASE
        WHEN a.visibility = 'unlisted' THEN 'unlisted'
        WHEN a.visibility = 'password' OR json_extract(a.metadata, '$.access_permission') = 'password_protected' THEN 'password'
        WHEN a.visibility = 'private' OR json_extract(a.metadata, '$.access_permission') IN ('admin_only', 'members_only') THEN 'private'
        ELSE 'public'
    END,
    NULL,
    1,
    'weekly',
    0.8
FROM articles a
JOIN sites s ON s.id = a.site_id
WHERE a.status = 'published'
  AND a.deleted_at IS NULL
  AND COALESCE(a.visibility, 'public') != 'api_only'
  AND TRIM(COALESCE(a.slug, ''), '/') != '';

-- Backfill missing published pages (including unlisted/password/private/redirect/error, excluding template & api_only) into site_routes.
INSERT OR IGNORE INTO site_routes (
    id, site_id, path, entity_type, entity_id, locale, translation_group_id, title,
    version, rendered_html, status_code, visibility, redirect_target, is_dirty, changefreq, priority
)
SELECT
    'sr_mig_pg_' || p.id,
    p.site_id,
    CASE
        WHEN TRIM(COALESCE(p.slug, ''), '/') IN ('', 'index') THEN
            CASE
                WHEN LOWER(REPLACE(COALESCE(p.locale, s.default_locale, 'zh-CN'), '_', '-')) = LOWER(REPLACE(COALESCE(s.default_locale, 'zh-CN'), '_', '-')) THEN '/'
                ELSE '/' || CASE LOWER(REPLACE(COALESCE(p.locale, 'zh-CN'), '_', '-'))
                    WHEN 'zh-cn' THEN 'zh'
                    WHEN 'en-us' THEN 'en'
                    WHEN 'zh-tw' THEN 'zh-tw'
                    WHEN 'ja-jp' THEN 'ja'
                    WHEN 'ko-kr' THEN 'ko'
                    WHEN 'de-de' THEN 'de'
                    WHEN 'fr-fr' THEN 'fr'
                    WHEN 'es-es' THEN 'es'
                    WHEN 'pt-br' THEN 'pt'
                    WHEN 'ru-ru' THEN 'ru'
                    WHEN 'ar-sa' THEN 'ar'
                    ELSE LOWER(REPLACE(COALESCE(p.locale, 'zh'), '_', '-'))
                END
            END
        WHEN LOWER(REPLACE(COALESCE(p.locale, s.default_locale, 'zh-CN'), '_', '-')) = LOWER(REPLACE(COALESCE(s.default_locale, 'zh-CN'), '_', '-'))
            THEN '/' || TRIM(p.slug, '/')
        ELSE '/' || CASE LOWER(REPLACE(COALESCE(p.locale, 'zh-CN'), '_', '-'))
            WHEN 'zh-cn' THEN 'zh'
            WHEN 'en-us' THEN 'en'
            WHEN 'zh-tw' THEN 'zh-tw'
            WHEN 'ja-jp' THEN 'ja'
            WHEN 'ko-kr' THEN 'ko'
            WHEN 'de-de' THEN 'de'
            WHEN 'fr-fr' THEN 'fr'
            WHEN 'es-es' THEN 'es'
            WHEN 'pt-br' THEN 'pt'
            WHEN 'ru-ru' THEN 'ru'
            WHEN 'ar-sa' THEN 'ar'
            ELSE LOWER(REPLACE(COALESCE(p.locale, 'zh'), '_', '-'))
        END || '/' || TRIM(p.slug, '/')
    END AS route_path,
    CASE WHEN json_extract(p.metadata, '$.page_type') = 'redirect' THEN 'redirect' ELSE 'page' END,
    p.id,
    COALESCE(p.locale, s.default_locale, 'zh-CN'),
    COALESCE(NULLIF(p.translation_group_id, ''), json_extract(p.metadata, '$.translation_group_id')),
    p.title,
    1,
    NULL,
    CASE
        WHEN json_extract(p.metadata, '$.page_type') = 'redirect' THEN COALESCE(CAST(json_extract(p.metadata, '$.redirect_code') AS INTEGER), 302)
        WHEN TRIM(COALESCE(p.slug, ''), '/') = '404' THEN 404
        WHEN TRIM(COALESCE(p.slug, ''), '/') = '500' THEN 500
        WHEN TRIM(COALESCE(p.slug, ''), '/') IN ('503', 'maintenance') THEN 503
        ELSE 200
    END,
    CASE
        WHEN TRIM(COALESCE(p.slug, ''), '/') IN ('404', '500', '503', 'maintenance') THEN 'unlisted'
        WHEN p.visibility = 'unlisted' THEN 'unlisted'
        WHEN p.visibility = 'password' OR json_extract(p.metadata, '$.access_permission') = 'password_protected' THEN 'password'
        WHEN p.visibility = 'private' OR json_extract(p.metadata, '$.access_permission') IN ('admin_only', 'members_only') THEN 'private'
        ELSE 'public'
    END,
    CASE WHEN json_extract(p.metadata, '$.page_type') = 'redirect' THEN COALESCE(json_extract(p.metadata, '$.redirect_url'), '/') ELSE NULL END,
    CASE WHEN json_extract(p.metadata, '$.page_type') = 'redirect' THEN 0 ELSE 1 END,
    CASE WHEN TRIM(COALESCE(p.slug, ''), '/') IN ('', 'index') THEN 'daily' ELSE 'weekly' END,
    CASE WHEN TRIM(COALESCE(p.slug, ''), '/') IN ('', 'index') THEN 1.0 ELSE 0.6 END
FROM pages p
JOIN sites s ON s.id = p.site_id
WHERE p.status = 'published'
  AND p.deleted_at IS NULL
  AND COALESCE(json_extract(p.metadata, '$.page_type'), 'single') != 'template'
  AND COALESCE(p.visibility, 'public') != 'api_only';

-- Force password/private routes never to hold precompiled plaintext HTML.
UPDATE site_routes
SET rendered_html = NULL, is_dirty = 1
WHERE visibility IN ('password', 'private');

-- Dirty aggregate feed/sitemap caches so non-public routes are excluded immediately.
UPDATE site_routes
SET is_dirty = 1, rendered_html = NULL, version = version + 1
WHERE path IN ('/sitemap.xml', '/feed.xml', '/feed.json', '/rss.xml', '/llm.txt', '/llms.txt')
   OR path LIKE '/%/feed.xml'
   OR path LIKE '/%/feed.json'
   OR path LIKE '/%/rss.xml';

INSERT INTO system_meta (key, value) VALUES ('schema_version', '0.9.3')
ON CONFLICT(key) DO UPDATE SET value = '0.9.3', updated_at = CURRENT_TIMESTAMP;
