# Changelog

All notable changes to **Walnut CMS** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Current Public Beta: **`0.9.0-beta.3`** (`0.9.0.beta.3` core / `0.9.3` official `Univers` theme / `0.9.3` database schema).

## [0.9.0-beta.3] - 2026-12-01

> **Breaking Change (`beta.2` → `beta.3`)**: This release updates the database schema to `0.9.3` with breaking table changes. In-place upgrades from `beta.2` are not supported—please export your data, run a fresh install via `node deploy.mjs`, and re-import.


### Added
- **Route Single Source of Truth**: Added visibility tracking to the routing table so precompiled `/404` snapshots and `unlisted` pages are served directly from cache (while `password`/`private` pages remain uncached). Non-public entries are excluded from sitemaps, feeds, and `/llm*.txt`, and a default-enabled Settings toggle allows unknown or scanner paths to return `404` immediately without falling through to content tables.
- **On-Demand Route Cache Dirtying**: Added route compilation statistics and manual full-site or path-specific cache dirtying and edge purge controls in Settings.
- **Multi-Level Media Folders & Dual View**: Added nested virtual folders in the Media Library with immutable `/content/*` URLs, breadcrumbs, Grid/List view toggle, sorting, cross-folder search, drag-to-folder/upload, and synced folder pickers in editors.
- **Editor Safeguards & Writing UX**: Added automatic local draft recovery with unsaved-change warnings, a unified Image/Link modal with batch table entry, scroll-locked toolbar insertion with missing Alt/link text highlights, a searchable/creatable folder combobox, and comma-separated multi-tag input for Articles and Micros.
- **Unified Content Transfer & AI Workflows**: Consolidated batch Import (multi-file JSON/Markdown with overwrite/append modes), Export (supporting selected rows), and AI Context Export across Articles, Micros, Pages, and Datasets. Added whole-page AI JSON creation with selectable field permissions, component property tabs, batch URL prefix replacement, and breadcrumb ancestor probing.
- **SEO, Control Plane & Deployment**: Added global sitemap `changefreq`, per-article `meta_robots` (`noindex` filtering across sitemaps and feeds), editable site keywords, separated public brand name, configurable canonical redirect status (`302` default), a unified Root Control Plane (`/admin/root/*`) with lossless D1 snapshot import, and explicit Fresh vs. Upgrade modes in `deploy.mjs`.

### Changed
- **`Univers` Flagship Theme (`0.9.3`)**: Upgraded responsive multi-column layout and container queries, added navbar-driven layout/spacing/backdrop controls and two new page blueprints (blog & sidebar hub), fixed mobile drawer clipping, grouped component settings into tabs, enabled cross-slot component placement, localized dates, promoted native `@api:backlinks`, and added a translation switcher toggle.
- **`0.9.3` Schema Cleanup**: Streamlined database tables, unified content visibility (`public`/`unlisted`/`password`/`private`/`api_only`), decoupled translation groups from slug edits, unified scheduled publishing across Articles, Pages, and Micros, and precompiled Micro HTML on save.
- **Edge Performance & Idle Cron Optimization**: Trimmed visitor-route runtime overhead and lazy-loaded heavy modules, added a read-only Cron probe to skip idle D1 writes, and replaced hardcoded locale feed paths with dynamic locale-catalog expansion.
- **Admin UI, Branding & Packaging**: Unified three light/dark palettes (`walnut`, `monochrome`, `cosmic`), added light/dark default logos, multi-res favicon, and default OG image, refined Markdown list/table parsing, hid unfinished ecosystem tabs in Community Edition, and promoted the standard password-setup package (`walnut-edge-cms-community-v0.9.0.beta.3.tar.gz`) as the default Community artifact (`-cfa-` for Zero Trust).

### Fixed
- **Static Asset Versioning**: Separated core (`/shared/*`, `/admin/*`, `/auth/*`) and theme (`/theme/*`) asset versions so core assets no longer inherit stale theme versions.
- **Routing, Preview & SEO**: Fixed internal-mode cache bypass before edge cache lookup, translation-fallback `200` + `noindex` + canonical consistency, draft template previews, template metadata leaking into page SEO descriptions, and `@api:` scalar projection deduplication.
- **Auth & Admin UX**: Fixed Cloudflare Access identity binding/unbinding, unified `/admin/setup` submission, custom select event bubbling, editor toolbar scroll locking, WebP clipboard/drag uploads, standard-build setup password derivation, and ZIP archive parsing.

### Removed
- Permanently removed `pages.parent_id` (replaced by explicit slug paths and virtual folders), visitor-side `quick-actions` and foreground visual editing hooks, unused theme manifest fields, and legacy block `dataSource` / `pipeline` rendering paths.

---

## [0.9.0-beta.2] - 2026-11-25

### Added
- **AI Assembly & Contract Workflows**: Published an in-app Theme Contract guide, unified AI context & import modals across Themes, Pages, and Datasets, and added joint `{ datasets, blocks }` page assembly with taxonomy hints, recent media, non-destructive schema field appending, and ghost dataset prechecks.
- **Standalone Markdown Block**: Added `markdown` schema field support and the `univers-markdown` component for rich page body blocks.
- **Theme-Switch Component Diagnostics**: Added on-demand detection for missing theme components across active pages and templates, surfaced in theme switch alerts, Dashboard cards, and Page Editor badges.
- **Dataset Weight Sorting**: Added `sort_order` support for dataset items with inline editing, batch import/export passthrough, and `@api:dataset:` weighted sorting.
- **Precompiled Micro-Content HTML**: Precompiled micro-content Markdown to HTML on save and batch import, exposed alongside raw Markdown in `@api:micro:` and `@api:feed:`.
- **Legacy URL Aliases (301 Redirects)**: Added `aliases` support for articles and pages with automatic route syncing, collision checks, and anti-loop protection.

### Changed
- **Decoupled Cloudflare Access Identity & Unbind Flow**: Separated Cloudflare Access identity (`sub`) from CMS contact emails, prioritized exact identity matching with first-time email claiming, and added unbind controls in user management.
- **Unified Setup Submission**: Unified `/admin/setup` GET and POST handling so a single exact Cloudflare Zero Trust path rule covers both setup rendering and submission.
- **End-to-End `published_at` Support**: Added UTC `published_at` pickers across Article, Page, and Micro editors and batch import, preserving existing timestamps on edit.
- **Domain-Neutral Media Storage**: Stored root-relative media paths in D1 and applied `PUBLIC_ASSETS_DOMAIN` strictly at output time.
- **`Univers` Theme (`0.9.1`) & Packaging**: Standardized `@api:dataset:collection=<slug>` syntax, aligned component schema keys, and bundled bilingual READMEs and MIT `LICENSE` into community release archives.

### Fixed
- **Standard-Build Initial Setup Password**: Secured un-CFA builds on `/admin/setup` with a fail-closed, one-time setup password derived from `SESSION_SECRET`, and fixed secret upload ordering in `deploy.mjs` for new Workers.
- **Theme ZIP Import**: Improved ZIP archive parsing with single wrapper-folder stripping, inline locale preservation, and chunked block commits.
- **Page Editor List Controls**: Fixed list fields falling back to link inputs by unifying array schema rendering with safe fallbacks.

---

## [0.9.0-beta.1] - 2026-11-24

> Baseline: Version reset at `0.9.0` (`0.9-beta.1` core / `0.9.0` database schema).

### Added
- **Password-Protected Articles**: Added `visibility: 'password'` with server-side unlock gates and automatic edge-cache bypass.
- **Full-Text Multi-Language RSS 2.0**: Added `/feed.xml`, `/rss.xml`, locale-prefixed feeds, and `<head>` auto-discovery tags.
- **SEO, Social Meta & LLM Discovery**: Added `/llm.txt` & `/llms.txt`, `X-Robots-Tag` headers, default & first-image OG tags, dynamic JSON-LD (`WebSite` / `WebPage` / `BlogPosting`), and `hreflang="x-default"`.
- **3-Layer Decoupled Datasets**: Introduced Schema → Collection → Item isolation and site-level custom metadata schemas that persist across theme switches.
- **Internal / Closed Frontend Mode**: Added configurable maintenance/closed status responses (`503`, `404`, `301`, `302`) and custom status pages.
- **Storage Monitoring**: Added built-in D1 and R2 media usage tracking with periodic calibration.
- **Deployment Wizard & Standard Package**: Added the un-CFA community release package and enhanced `deploy.mjs` with interactive D1/R2 setup, `CF_ACCESS_AUD` checks, and Analytics Engine configuration.

### Changed
- **Admin Console Redesign**: Introduced 3 light/dark palettes (`walnut`, `monochrome`, `cosmic`), focused Edit/Split article writing mode, 4-tab inspectors, an editorial Dashboard timeline with tiered alerts, unified content lists, and responsive mobile drawers.
- **`Univers` Theme & Shared Themes**: Refreshed `Univers` with the "Cosmic Shell" palette and migrated themes to instance-wide sharing across multi-site deployments.
- **Dynamic Multi-Language Routing**: Replaced hardcoded locale prefixes with `default_locale`-driven routing, locale-prefixed route caching, and automatic translated template resolution.
- **Flexible Authentication & Neutral Branding**: Made Cloudflare Access an optional login method alongside password authentication, updated public brand copy to **Walnut Edge CMS**, and neutralized runtime headers and cookies.

### Fixed & Security
- **Multi-Tenant & Session Hardening**: Enforced strict `site_id` isolation across data layers and admin routes, added session revocation on password change/logout/role downgrade, enforced `CF_ACCESS_AUD` validation when Cloudflare Access is enabled, and hardened SSR/XSS error handling.
- **Multilingual & Crawlability Fixes**: Fixed secondary-locale homepage `/en/en` duplication, `<html lang="">` resolution, sibling translation cache invalidation, `robots.txt` line endings, and `sitemap.xml` `Content-Type`.
- **Admin UI Fixes**: Fixed dropdown portal positioning in dark/glass themes, switched timezones to direct UTC offsets, and added excerpt fallbacks for untitled micro-content.

### Removed
- **Media Bed Mode**: Removed the standalone media bed mode in favor of the unified Internal mode.
