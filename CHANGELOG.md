# Changelog

All notable changes to **Walnut Edge CMS** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Current Stable Release: **`1.0.1`** (`1.0.1` core / `1.0.0` database schema + `0004` performance indexes / `1.0.1` official `Univers` & `Folio` themes).

## [1.0.1] - 2027-01-01

> **Performance, Hardening & Editorial UX Release (`v1.0.1`)**: Significantly lowers cold-start and hot-path edge CPU toward the Cloudflare Workers free-tier budget, hardens multi-tenant security and runtime resilience, refreshes the Admin and Visitor (`Univers` & `Folio` `v1.0.1`) experience, and bundles standalone `univers.zip` and `folio.zip` inside release archives for one-click theme upgrades. Existing `v1.0.0` instances can upgrade in place via `node deploy.mjs` (**Upgrade** mode), which automatically applies the idempotent `0004_v1_1_indexes.sql` migration.

### Performance
- **Cold-Start & Edge Cache Architecture**:
  - Split visitor routing from admin/write paths with lazy-loaded ESM chunks and action-level service loading to minimize cold-start overhead.
  - Extended POP SWR caching to `/robots.txt`, `/sitemap.xml`, `/feed.*`, `/rss.xml`, `/llm*.txt`, and `/search-index.json`, decoupling internal POP retention (`24h` grace) from client `Cache-Control` headers.
  - Added a configurable **POP 0-D1 Trust Window** (`routing.edge_zero_d1_ttl_seconds`, default `60s`) paired with lightweight read-replica verification on expiry, single-batch cold-miss D1 lookups, inline `301`/`302`/confirmed `404` responses, and zero-DB short-circuiting for common scanner probes.
  - Safely cached public translation fallbacks in `site_routes`, skipped full-site dirtying when only cache/routing/feed/IndexNow settings change, and capped background Cron route recompilation to `8` pages per tick with adaptive idle backoff up to `240m`.
- **Database Indexes (`0004_v1_1_indexes.sql`)**: Added 6 composite indexes across scheduled tasks, content tables, route cache, and version history, plus idempotent domain lowercase and UTC timestamp normalization.
- **Zero-DB R2 Media Gating**: Mirrored visibility and deletion state onto R2 object metadata for `/content/*` assets so soft-delete (`404`) and privacy checks execute without D1 round-trips.

### Added
- **Markdown Endpoints (`/:slug.md`) & AI Discovery**: Added cacheable `/:slug.md` responses (`text/markdown; charset=utf-8`) for public published articles, safe `302` (`private, no-store`, `Vary: Accept`) negotiation when HTML URLs receive `Accept: text/markdown` to prevent CDN cache poisoning, `<link rel="alternate" type="text/markdown" />` tags, and a one-click "Copy Markdown" action on article pages.
- **Native IndexNow Integration**: Added `seo.indexnow_key` configuration with one-click key generation, cached `/{key}.txt` verification serving, and asynchronous IndexNow submission on public content updates.
- **Cache & Feed Controls in Site Settings**: Added explicit controls for POP 0-D1 trust window (`routing.edge_zero_d1_ttl_seconds`), edge SWR policy (`routing.edge_swr_ttl_seconds`, defaulting to smart site-watermark mode), HTML CDN `s-maxage` (`routing.cdn_s_maxage_seconds`), and RSS/Feed output mode (`full` / `summary`) and item limit (`10` / `20` / `50`).
- **Digital Garden & Wiki-Link Enhancements**:
  - Automatically styled resolved wiki-links (`class="internal"`) vs. missing/unpublished targets (`class="internal broken"`), with automatic reverse cache invalidation so publishing a missing target heals referencing pages.
  - Enriched `/search-index.json` with public outbound `links[]` and optional H2 heading indexing (`seo.search_index_headings`).
  - Added wiki-link hover preview popovers (with shared client-side prefetch cache) and a session-only Reader Mode toggle in `Univers`.
- **Theme System & `Univers` / `Folio` `v1.0.1`**:
  - Added `ui_schema[].visible_when` conditional fields in Page Editor, CSS `@layer walnut.base, walnut.theme, walnut.utils;` cascade ordering, non-blocking `global_assets.print_styles` (`media="print"`), automatic dual-mode YIQ primary-color contrast (`--edge-on-primary`), and RTL `dir` / BiDi code isolation.
  - Added 3-track breakout layouts with `feature_image_width` (`default` | `wide` | `full` | `hidden`), dark-mode `logo_url_dark`, responsive desktop navbar overflow menus (`···`), mobile sticky TOC bar with SVG reading progress ring, Stretched Link cards, and default-on navbar search for fresh installs.
  - Shipped standalone `univers.zip` and `folio.zip` (`v1.0.1`) inside release archives.
- **Admin Minimalist UI Refresh & Ergonomics**: Removed nested list-card borders, softened typography and radii (`rounded-xl`), consolidated Dashboard metrics, centered Settings/Profile forms (`max-w-4xl`), grouped row actions into portal `⋯` menus, streamlined editor topbars (`48px`) with Quiet Inputs and undo-delete toasts, improved mobile drawers, added quick-create missing-locale pills, unified modal scroll locking, preserved sidebar scroll across navigations without breaking bfcache, and added `Cmd/Ctrl+B` sidebar collapse, `j`/`k`/`Enter` list navigation, and IME composition guards.

### Changed
- **Visitor/Admin CSS Decoupling**: Built a dedicated lightweight stylesheet for `Univers` (`~3.5 KB` gzipped) and self-contained inline styles for fallback error pages, removing `/shared/app.css` from visitor routes.
- **Site-First Cloudflare Zone Purge**: Prioritized per-site Cloudflare Zone ID / API Token settings over Worker-level environment fallbacks to better support multi-root-domain deployments.

### Security & Stability
- **Runtime & Cache Hardening**: Hardened in-memory Single-Flight locks against cancelled-request deadlocks in Workers, stripped shared-cache headers on `private`/`no-store`/`Set-Cookie` responses, enforced trusted host checks before writing to POP cache, and hardened `/content/*` media responses with safe inline MIME allowlists, sandboxed CSP, multi-pass URL decoding, and proper response body cancellation.
- **Auth, Upload & Multi-Tenant Hardening**: Tightened preview and internal-mode boundaries across discovery routes, hardened SVG/XML upload and SSR HTML sanitization, strengthened outbound webhook SSRF checks, enabled Workers observability by default in deployment templates, and improved multi-tenant isolation across site settings and admin actions.

### Fixed
- Fixed theme asset path resolution mistakenly prefixing non-URL style keys (such as `feature_image_width`) with `/theme/{slug}/`.
- Fixed theme ZIP overwrite uploads, false positives in theme JS security scanning (IIFEs and clipboard API), UTF-8 decoding during theme asset uploads, and version synchronization on theme updates.
- Fixed route cache primary-key collisions on short CJK slugs, anonymous `/admin/login` bookmark cookies bypassing POP cache, write amplification on parameterized page route checks, idle Cron wakeups, orphan R2 theme asset cleanup on theme purge, and sibling translation cache invalidation on permanent deletion.

---

## [1.0.0] - 2026-12-22

> **First Stable Release (`v1.0.0`)**: Recommended baseline for all new deployments (`0001~0003` clean schema, `schema_version = '1.0.0'`). Existing `0.9.0-beta.4` instances can upgrade via `node deploy.mjs` (**Upgrade** mode), with `scripts/upgrade-beta4-to-v1.sql` provided as a manual SQL fallback. Instances on `beta.2` or earlier require a fresh install (export data, fresh install, re-import).

### Added
- **Extended Template Syntax**: Added 2-level nested `{{#each}}` (`@index`, `@first`, `@last` with iteration guardrails), `==` / `!=` comparisons, `{{else if}}`, and `{{#unless}}`.
- **Extended Markdown Syntax**: Added footnotes (`[^1]`), GitHub/Obsidian callouts (`> [!NOTE]`), `==highlight==`, reference links, autolinks, fenced code titles (`title="..."`), captioned `<figure>` support, and `<details>` / `<summary>` / `<kbd>` / `<sub>` / `<sup>`.
- **Parameterized Single Pages (`:tag` / `:category`) & `/page/:n` Pagination**: Enabled single pages to bind `:tag`, `:category`, and `/page/:n` with `pagination` context, `<link rel="prev/next">`, canonical `302` redirects, and real `404` on empty/out-of-range pages.
- **Inline Scalar `{@api:...&pick=...}` Interpolation**: Supported single-brace inline scalar data interpolation inside page block props with request caching and automatic route dependency dirtying.
- **`Univers` Theme (`v1.0.0`)**: Added native `<dialog>` image lightbox, inline subscribe form layout, collapsible sidebar category groups, multi-column grouped footer, dropdown navbar menus, scrolling notice bar, optional `Cmd+K` site search, and client-side dataset filters.
- **Admin Content & Dataset Workflows**: Added unified batch/single-row dataset transfer with auto-detect paste, progressive `@api` autocomplete in Page Editor, scoped stateless draft preview links (`?preview_token=...`), word-level `Intl.Segmenter` VCS diff viewer, `sort_order` metadata with `@api` sort modes, BroadcastChannel multi-tab session sync, and `draft` template cloning.
- **Theme Hub & Asset Tooling**: Added theme preview covers with repository/demo links, a 3-tab read-only component contract viewer, per-file SHA-256 asset versioning, and Material Symbols font subsetting.
- **Grain Ecosystem v1 Protocol**: Added permanent `source_id` upsert, up to 5 concurrent device tokens per site with revocation, structured `book`/`reading` metadata (`book_state` dataset), R2 cover upload, status endpoint, dual-channel `/connect/grain` handoff page, and client-side QR decoding.
- **HTTPS Redirect & Packaging**: Added default-on HTTP→HTTPS `301` redirect (`routing.force_https`) and bundled `folio.zip` with bilingual READMEs in release archives.

### Changed
- **Sync/Async Cache Invalidation Split**: Kept atomic D1 `is_dirty = 1` marking inside write transactions for Read-Your-Own-Writes, while moving POP cache, Cloudflare Zone purge, and sitemap rebuilds into non-blocking background hooks.
- **Template Engine Default HTML Escaping**: Aligned `renderTemplate` with Mustache/Handlebars conventions (`{{key}}` HTML-escapes scalars; `{{{key}}}` renders trusted HTML).
- **Streamlined `Univers` Baseline (`19` Components)**: Consolidated timeline and feed components, pruned redundant presets, and preserved structural control defaults without leaking sample prose into SSR.
- **Taxonomy & Route Convergence**: Kept `folder` exclusively on media assets, standardized articles/micros on `metadata.category`, `metadata.tags`, and `progress`, decoupled `tags` from SEO `keywords`, isolated article and page translation groups, and unified reserved route and locale slug rules.
- **Editor & i18n Cleanup**: Added custom editor undo/redo and multi-line block formatting, consolidated shared admin utilities, pruned unused i18n keys, and standardized branding to **Walnut Edge CMS**.

### Security
- **Theme Asset & Scanner Hardening**: Enforced extension-based MIME derivation on theme uploads, hardened HTML/CSS/JS security scanning across theme manifests, layouts, and custom scripts, and restricted Git API credentials strictly to matching GitHub hosts.
- **Session-Bound CSRF & Same-Origin Enforcement**: Upgraded to per-session HMAC-SHA256 CSRF tokens, enforced fail-closed same-origin checks on cookie-authenticated writes, and converted locale switching to CSRF-protected `POST`.
- **Input, Webhook & SSR Protections**: Recursively scrubbed secrets in outbound webhook payloads, sanitized persisted redirect targets, tightened input validation, and enforced HTML sanitization across micro-content ingest and SSR injection paths.

### Fixed
- Fixed `Univers` dark-mode contrast, TOC active state specificity, archive cover visibility, navbar dropdown hover gap, sidebar category truncation, and lead-form alignment.
- Fixed masked token round-trip issues in webhook and Cloudflare settings forms, theme version pointer updates on conflict, and canonical path checks before POP cache lookups.

### Removed
- Removed legacy `NODE_*` aliases, dual-read schema fallbacks, redundant endpoints/jobs, hardcoded virtual archive handlers, and the 60s admin theme polling timer.

---

## [0.9.0-beta.4] - 2026-12-09

> **In-Place Upgrade (`beta.3` → `beta.4` / Schema `0.9.4`)**: Instances on `0.9.0-beta.3` can upgrade via `node deploy.mjs` (**Upgrade** mode). Upgrading from `beta.2` or earlier requires a fresh install.

### Added
- **Unified Dual-Runtime Markdown Kernel & Content Rules**: Shared zero-dependency Markdown parser/sanitizer and validation rules across Worker and browser preview.
- **Stateless Editor Preview**: Replaced save-before-preview with an authenticated stateless in-memory preview endpoint (`POST /admin/preview/render`).
- **Search, Navigation & Form Inbox**: Added `/search-index.json`, rate-limited `/api/search`, `@api:prev`/`next`/`related`, paginated archive routes, client-generated WebP thumbnails, and a protected form submissions inbox.
- **Mobile Admin & Draft Recovery**: Added mobile topbar and drawers, timezone-aligned datetime pickers, `localStorage` draft recovery across editors, unified multi-filtering, and server-side pagination.

### Changed
- **Schema & SEO Hardening**: Consolidated `0.9.4` schema indexes and backfills, added `noindex, follow` and canonical slug normalization on taxonomy archives, defaulted omitted `status` on create to `'draft'`, improved sitemap `lastmod` accuracy, and auto-corrected future `published_at` to `'scheduled'`.
- **Security & Storage Hardening**: Hardened local secret vault encryption, proxy-signal HTTPS detection, and chunked D1 transactions.

### Fixed
- Fixed wildcard host cache poisoning, SWR persistence races, chunk-save cache dirtying, empty metadata clearing, sandbox preview CORS, and taxonomy archive leakage in `/sitemap.xml`.

---

## [0.9.0-beta.3] - 2026-12-01

> **Breaking Change (`beta.2` → `beta.3`)**: Schema updated to `0.9.3`. Fresh install and data re-import required from `beta.2`.

### Added
- **Route Single Source of Truth**: Added visibility tracking in `site_routes`, cached `/404` and `unlisted` pages, excluded non-public entries from feeds/sitemaps, and added manual cache dirtying and purge controls in Settings.
- **Multi-Level Media Folders & Editor UX**: Added nested virtual media folders, Grid/List toggle, drag-to-folder, automatic local draft recovery, unified Image/Link modal, and multi-tag input.
- **Unified Content Transfer & AI Workflows**: Consolidated batch Import, Export, and AI Context Export across Articles, Micros, Pages, and Datasets.
- **D1 Sessions API Read/Write Splitting**: Routed anonymous reads to regional read replicas (`first-unconstrained`) and writes/auth/active Cron to primary (`first-primary`), with automatic best-effort D1 Read Replication setup during deployment.

### Changed
- **`Univers` `0.9.3` & Schema Cleanup**: Upgraded responsive multi-column layout and container queries, unified content visibility (`public`/`unlisted`/`password`/`private`), decoupled translation groups from slug edits, precompiled Micro HTML on save, and introduced 3 light/dark admin palettes (`walnut`, `monochrome`, `cosmic`).

### Fixed & Removed
- Separated core and theme asset versioning, fixed internal-mode cache bypass and translation-fallback SEO consistency, fixed Cloudflare Access unbind flow, and permanently removed `pages.parent_id`.

---

## [0.9.0-beta.2] - 2026-11-25

### Added
- Added AI assembly & contract workflows, standalone Markdown page blocks, theme-switch missing-component diagnostics, dataset `sort_order` weight sorting, precompiled micro-content HTML, and legacy URL `aliases` (`301` redirects).

### Changed & Fixed
- Decoupled Cloudflare Access identity (`sub`) from contact emails, unified `/admin/setup` handling, added end-to-end `published_at` support, stored domain-neutral media paths, secured standard-build initial setup with a derived one-time password, and improved theme ZIP import.

---

## [0.9.0-beta.1] - 2026-11-24

> Baseline: Version reset at `0.9.0` (`0.9-beta.1` core / `0.9.0` database schema).

### Added & Changed
- Added password-protected articles, full-text multi-language RSS 2.0, `/llm.txt` & `/llms.txt`, JSON-LD and OG meta generation, 3-layer decoupled datasets, Internal/Closed frontend mode, storage monitoring, and interactive deployment wizard.
- Redesigned Admin Console with 3 light/dark palettes, switched themes to instance-wide sharing, added `default_locale`-driven multilingual routing, made Cloudflare Access optional alongside password login, and removed the standalone Media Bed mode.

### Fixed & Security
- Enforced strict multi-tenant `site_id` isolation, session revocation on password/role changes, `CF_ACCESS_AUD` validation, multilingual homepage/hreflang routing fixes, and admin UI dropdown positioning.
