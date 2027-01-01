# Changelog

All notable changes to **Walnut Edge CMS** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Current Stable Release: **`1.0.1`** (`1.0.1` core / `1.0.0` database schema + `0004` incremental performance indexes / `1.0.1` official `Univers` & `Folio` themes).

## [1.0.1] - 2027-01-01

> **Performance, Hardening & Editorial UX Release (`v1.0.1`)**: Drops cold-start and hot-path edge CPU toward the `<= 10ms` Workers free-tier budget, hardens multi-tenant security and runtime resilience, refreshes Admin & Visitor (`Univers` / `Folio` `v1.0.1`) UX, and bundles standalone `univers.zip` and `folio.zip` inside all release tarballs for one-click in-place theme upgrades. Existing `v1.0.0` instances upgrade in place via `node deploy.mjs` (**Upgrade** mode, automatically applying the idempotent `0004_v1_1_indexes.sql` index & normalization migration).

### Performance
- **Three-Layer Cold-Start & Edge Cache Compression (`ADR-030`)**:
  - Split `src/index.tsx` into an ultra-thin visitor cold entry (`~15 KB`) with lazy-loaded `app-gateway.ts`, Action-level lazy plugins (`lazy-plugins.ts` + `commercial/index.ts`, `-98.3%` gateway init closure), domain-cohesive ESM chunks (`bundle-{core,content,data,ops,settings}` + `bundle-{article,page-micro,dataset,theme,ops-pro,growth-pro}`), and read-only render slices (`-38.3%` `dynamic-renderer` static closure).
  - Separated POP `caches.default` internal storage TTL (`max-age=86400`, 24h Grace) from client `Cache-Control` (`X-Edge-Client-CC`), bringing `/robots.txt`, `/sitemap.xml`, `/feed.*`, `/rss.xml`, `/llm*.txt`, and `/search-index.json` under POP SWR caching with inline lightweight revalidation inside `edge-hit.ts`.
  - Added configurable **POP 0-D1 Trust Window** (`routing.edge_zero_d1_ttl_seconds`, default `60s`, supports `0` off to `3600s`; `6h` for `/robots.txt`, `>= 300s` for aggregates, `<= 60s` for precompiled 404s) paired with a zero-`JSON.parse` **6-scalar read-replica probe (`probeSiteEdgeScalar`)** on expiry and an isolated `siteEdgeLiteCache` / `siteEdgeProbeCache` layer.
  - Merged cold `EDGE-MISS` reads into a single `runDirectUnconstrainedBatch` read-replica RPC (narrow `sites` + narrow `site_routes` + `system_meta` + locale-aware `/404` `LIMIT 1` + parameterized page slugs), inlined clean `301/302` redirects and 60s-cached confirmed 404s, and moved 0-D1 / 0-POP machine-probe short-circuiting (`isMachineProbePath`) ahead of POP lookup.
  - Persisted public translation fallbacks safely as `entity_type = 'fallback'` in `site_routes` (isolated from sitemaps, feeds, Cron, and route conflicts); added policy-level non-dirtying on `SITE_UPDATE` for pure cache/routing/feed/IndexNow settings; capped Cron `recompile_dirty_routes` to `8` pages/tick with `cron_next_wake_at` 1-SQL idle short-circuiting and backoff up to `240m`; lightweight-inlined anonymous `GET /api/status` and `GET /admin/api/session`.
- **Append-Only Performance Indexes (`migrations/0004_v1_1_indexes.sql`)**: Added 6 composite indexes across `scheduled_tasks`, `articles`, `pages`, `micros`, `site_routes`, and `entity_versions` plus idempotent lowercase `primary_domain` and `.000Z` UTC timestamp normalization.
- **R2 Plan A Zero-D1 Asset Gating**: Mirrored `visibility`, `deleted`, and `site_id` onto R2 `customMetadata` for `/content/*` assets and variants, enforcing 0-D1 soft-delete (`404`) and private (`403` / site-admin `200 private, no-store`) checks with `public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400`.

### Added
- **Cacheable `/:slug.md` Endpoint & Anti-Cache-Poisoning `Accept: text/markdown` Negotiation**: Added lazy-loaded `markdown-route.ts` serving `text/markdown; charset=utf-8` on `/:slug.md` (strictly gated on public published articles and non-internal mode), returning non-cacheable `302` + `Cache-Control: private, no-store` + `Vary: Accept` when HTML URLs receive `Accept: text/markdown` (preventing Cloudflare CDN cache poisoning), injecting `<link rel="alternate" type="text/markdown" />`, and adding a Safari-safe "Copy Markdown" button on article pages.
- **Core Native IndexNow**: Added `seo.indexnow_key` setting with client-side random generator, POP-cached root `/{key}.txt` verification file in `edge-hit.ts`, and async `waitUntil` IndexNow notifications sequenced after Zone Purge on public content mutations.
- **Explicit Cache & Feed Controls in Site Settings**: Exposed `routing.edge_zero_d1_ttl_seconds`, `routing.edge_swr_ttl_seconds` (default `0` smart `X-Edge-Site-Ver` watermark), `routing.cdn_s_maxage_seconds`, and `seo.feed_mode` (`full` | `summary`) + `seo.feed_limit` (`10` | `20` | `50`).
- **Digital Garden & Wiki-Link Closure**:
  - Marked D1-resolved wiki-links with `class="internal"` and missing/unpublished targets with `class="internal broken"`; added `backfillBrokenWikiRelationTargets` and inbound reverse dirty-marking on both `ARTICLE_SAVE` and `PAGE_SAVE` so publishing a previously missing target automatically heals referencing pages.
  - Enriched `/search-index.json` with lightweight public outbound `links[]` from `content_relations` (zero private/draft leakage) and opt-in `seo.search_index_headings` H2 heading extraction.
  - Added hover preview popovers (40-entry shared prefetch cache, `DOMParser` safe parsing) and session-only Reader Mode (deliberately not persisted to `localStorage`) in `Univers`.
- **Theme Contract Upgrades (`Univers` & `Folio` `v1.0.1`)**:
  - Added `ui_schema[].visible_when` conditional field visibility in Page Editor;
  - Added CSS `@layer walnut.base, walnut.theme, walnut.utils;` cascade contract, non-blocking `global_assets.print_styles` (`media="print"`), SSR dual-mode YIQ `--edge-on-primary` contrast (`#edge-site-contrast`), RTL `<html dir>` / `<main dir>` isolation, and CSS BiDi isolation for `<pre>`/`<code>`;
  - Added `.univers-canvas` 3-track breakout grid with `feature_image_width` (`default` | `wide` | `full` | `hidden`), dark-mode `logo_url_dark`, desktop navbar `ResizeObserver` `···` overflow menu, mobile sticky `<details>` TOC with SVG reading progress ring, Stretched Link cards, and default-on navbar `show_search` on fresh installs;
  - Bundled standalone `univers.zip` and `folio.zip` (`v1.0.1`) in `release/` and inside all Pro & Community release tarballs while keeping fresh-install D1 `0003_seed_univers_theme.sql` intact.
- **Admin Minimalist UI Refresh (P0–P2) & Ergonomics**: Removed nested list cards, capped typography at `font-semibold`, unified `rounded-xl`, consolidated Dashboard into LayerCard, centered Settings/Profile (`max-w-4xl mx-auto`), added `<walnut-row-menu>` `document.body` Portal `⋯` menus, 48px thin editor topbars with Quiet Inputs and undo delete toasts, mobile Sheet drawers, dashed `+` quick-create missing-locale pills, reference-counted `window.walnutBodyLock`, bfcache-safe `visibilitychange` sidebar scroll persistence, `Cmd/Ctrl+B` sidebar collapse, `j`/`k`/`Enter` list keyboard navigation, and IME `isComposing` guards.

### Changed
- **Complete Visitor/Admin CSS Decoupling**: Compiled `themes/univers/assets/css/tailwind.css` (`~14 KB raw / ~3.5 KB gz`, `-87%` vs `/shared/app.css`) with its own `themes/univers/tailwind.config.js`, made `route-fallback.dal.ts` error pages self-contained inline CSS, and eliminated all `/shared/app.css` loading on visitor routes.
- **Site-First Cloudflare Zone Purge**: Prioritized `sites.settings.cf_zone_id` / `cf_api_token` over Worker environment `CF_ZONE_ID` / `CF_API_TOKEN` fallbacks so multi-root-domain setups purge cleanly across zones without collisions.
- **Zero Circular Dependencies & Strict D1 Generics**: Eliminated all 2-node circular dependencies across `src/` (`vault <-> sites.dal`, `dal <-> types`), removed unused `seo.plugin.ts`, and eliminated all untyped / `<any>` D1 query calls (`353/353` tests, `3.41% <= 5.5%` clone gate).

### Security & Stability
- **Single-Flight Anti-Deadlock & Header Hardening**: Upgraded `runSingleFlightValue` with monotonic `generation` fencing and timeout takeover to prevent `workerd` cancelled-request deadlocks (covering `vault.ts`, `site-fast.dal.ts`, and `i18n.ts` `loadAdminLocales`); added `keepOutOfSharedCaches()` stripping `CDN-Cache-Control`/`Surrogate-Control` on `private`/`no-store`/`Set-Cookie` responses; added `r2-assets.ts` `body.cancel()`, 3-pass URL decoding, safe inline MIME allowlist, and `sandbox` CSP.
- **Multi-Tenant, Upload, SSR & Commercial Hardening**: Blocked `preview_token` bypass of internal mode on discovery/aggregate routes; removed `?__edge_dev_auth` URL backdoor; hardened SVG/XML upload scanning and `sanitizeHtmlFragment` SSR gating; added `isTrustedSiteOriginHost()` checks before `edgeCache.put`; enforced `d1-session` broken-guard latch; hardened `ext-proxy.ts`, `worker-bridge.plugin.ts` (with 5-failure/30s circuit breaker), `webhook.plugin.ts` fail-closed DoH, `d1-exporter.plugin.ts` export/import scrubbing, `whitelabel.plugin.ts` empty-key fail-closed, `api-token-bridge.plugin.ts` site scoping, and `wrangler.jsonc` / `deploy.mjs` default-on Workers `observability`.

### Fixed
- Fixed `block-renderer.ts` `resolveThemeAssetProps` erroneously prefixing non-URL style/config keys ending in `_width`/`_fit`/`_style` (such as `feature_image_width`) with `/theme/{slug}/`.
- Fixed ZIP overwrite uploads on existing themes (`theme-security.ts` `Function\s*\(` `/i` false positive on IIFEs and `navigator.clipboard.writeText` false positive, UTF-8 Base64 JS decoding in `themes.tsx`, VCS snapshot sync in `THEME_CHUNK_BLOCKS`, and `THEME_REPO_IMPORT` version incrementing).
- Fixed `site_routes` PK collisions on short CJK slugs, anonymous `/admin/login` `edge_d1_bookmark` emission bypassing POP cache, `getOrBuildSiteCacheIndex` parameterized page count write amplification, `TASK_EXECUTED` idle wake storms, `THEME_PURGE` orphan R2 cleanup, `DATASET_COLLECTION_DELETE` version cleanup, and `CONTENT_PURGE` sibling translation dirtying.

## [1.0.0] - 2026-12-22

> **First Stable Release (`v1.0.0`)**: Recommended baseline for all new deployments (`0001~0003` clean schema, `schema_version = '1.0.0'`). Existing `0.9.0-beta.4` instances can upgrade via `node deploy.mjs` (**Upgrade** mode, which auto-reconciles `articles.maturity -> progress`), with `scripts/upgrade-beta4-to-v1.sql` provided as a manual SQL fallback. Instances on `beta.2` or earlier require a fresh install (export data, fresh install, re-import).

### Added
- **Extended Template Syntax**: Added 2-level nested `{{#each}}` (`ownItemScope` isolation, `@index`/`@first`/`@last`, with 50-item inner and 1,000 total iteration guardrails), single-comparison `==` / `!=`, `{{else if}}`, and `{{#unless}}`.
- **Extended Markdown Syntax**: Added footnotes (`[^1]`), GitHub/Obsidian callouts (`> [!NOTE]`), `==highlight==`, reference links, bracket-balanced bare/angle autolinks, fenced code titles (`title="..."`) with tolerant extra meta handling, captioned `<figure>` layout preservation, and `<details>` / `<summary>` / `<kbd>` / `<sub>` / `<sup>`.
- **Parameterized Single Pages (`:tag` / `:category`) & `/page/:n` Pagination**: Enabled `page_type === 'single'` pages to declare a single whitelisted `:tag` or `:category` segment with `/page/:n` suffixes, bound explicitly via `tag=:tag`, `category=:category`, and `page=:page` (max 1 paginated block/page, emitting `pagination` and `<link rel="prev/next">`, `302 + no-store` on `/page/1` or non-canonical taxonomy case, real `404` on empty/out-of-range results, and `skipSiteRoutesPersist: true` to keep `site_routes` and `sitemap.xml` clean).
- **Inline Scalar `{@api:...&pick=...}` Interpolation**: Supported single-brace `{@api:<kind>:<query>&pick=<field>}` inline evaluation strictly inside page `block.props` strings (explicit `pick=` required, max 20 expressions/page sharing request `apiCache`, non-recursive, HTML-escaped with code-fence/backtick shielding inside `type: "markdown"` props, and wired into route dependency dirtying).
- **`Univers` Theme (`v1.0.0`) Enhancements**:
  - Native `<dialog class="univers-lightbox">` lightbox for gallery and article prose images (skipping linked images);
  - `univers-lead-form` `layout: "inline"` single-row subscribe mode;
  - Collapsible sidebar category `<details>` groups in `univers-article-archive`;
  - Multi-column grouped `univers-footer` and dropdown `univers-navbar` menus with hover bridge;
  - Single-line scrolling notice bar, optional `Cmd+K` site search, and dataset client-side filters & search;
  - Full bilingual component, template, and `md_components` contracts synced across `themes/univers/`, `themes/standalone/univers/`, and `0003_seed_univers_theme.sql`.
- **Admin Content & Dataset Workflows**:
  - Unified single-row and batch dataset collection export via `#content-transfer-modal` with paste auto-detection (`create` new collection vs `append` existing);
  - Progressive step-by-step `@api` autocomplete in Page Editor;
  - Scoped stateless HMAC draft preview links (`?preview_token=...`);
  - Throttled Cron heartbeat (`recordSchedulerHeartbeatIfDue`) and word-level `Intl.Segmenter` VCS diff viewer;
  - `sort_order` metadata on articles/micros with `@api` `latest|oldest|title|order|last_read` sort modes;
  - BroadcastChannel multi-tab session sync, single-slug topology grouping, and `draft` template cloning with `HX-Redirect`.
- **Theme Hub & Asset Tooling**: Added theme card preview covers with `repo_url`/`demo_url` links, a 3-tab formatted component contract viewer (`HTML` / defaults / schema), localized component/template/`md_components` schemas, per-file SHA-256 asset short-hash versioning (`?v=<8-char>`), and Material Symbols subset build tooling.
- **Grain Ecosystem v1 Protocol**: Switched to permanent `siteId + target + source_id` upsert (removed 24h idempotency window), enabled up to 5 concurrent device tokens per site with revocation in Settings, added structured `book`/`reading` metadata, `target: "book_state"` (`grain-books` dataset), `POST /api/ecosystem/media/upload` R2 cover upload, `GET /api/ecosystem/status`, explicit `v1` protocol versioning, a rate-limited `GET /connect/grain` landing page (`intent://` + `grain://` dual-channel handoff), and an ISO/IEC 18004 pixel QR decoder (`v1`–`v12`).
- **WorkerBridge v1 Contract & Sample Extensions**: Froze `docs/extension-contract.md` and `walnut-extension.json` v1 validation (`audit-workers-tab` import, idempotent D1/KV provisioning in `deploy-pro.mjs`, `secrets` prompting, `post_deploy_script` confirmation); added `@ext:island mode="mount"`, multi-dimensional AND-filtered `inject_frontend_script`, `#edge-route-state` with `edge:page-enter`/`leave`/`theme-change`, theme anchors (`data-entity-id`, `data-edge-slot="item-meta"`) and 6 `--edge-*` CSS variables, `/api/v1/*?updated_since=`, collection-isolated `datasets:read:<slug>` / `datasets:write:<slug>` PAT scopes, and 3 zero-dependency sample extensions under `examples/workers/{comments,subscribe,dispatch}`.
- **HTTPS Redirect, Packaging & Verification Tooling**: Added default-on `routing.force_https` (`301` HTTP→HTTPS), standalone `dist-community/` packaging (`scripts/package-community.mjs`), consolidated `themes/standalone/{univers,folio}` sharing `scripts/pack-theme.mjs` (shipping `folio.zip`, `README.md`, and `README.zh-CN.md` inside Community tarballs and `.github/assets/` for repository previews), duplicate-code gate (`scan-duplicates.js` `<= 5.5%` + `jscpd`), `npm run test:worker` (Miniflare multi-Worker E2E), and `npm run test:real` (extracted release archive Playwright E2E).

### Changed
- **Sync/Async Cache Invalidation Split**: Kept atomic D1 `is_dirty = 1` marking inside pipeline `execute` steps (`skipPurge: true`) to preserve Read-Your-Own-Writes, while moving POP `caches.default`, Cloudflare Zone purge, and sitemap rebuilds into non-blocking `after` (`waitUntil`) hooks.
- **Template Engine Default HTML Escaping**: Aligned `renderTemplate` with Mustache/Handlebars conventions (`{{key}}` HTML-escapes all scalar values from `values` and `i18n`, while `{{{key}}}` renders pre-rendered trusted HTML), backed by static brace guardrails in `theme-repo.ts` and `scan-security-guards.js`.
- **Streamlined `Univers` Theme Baseline (`19` Components)**: Merged `univers-timeline` into `univers-content-feed`, pruned near-duplicate presets and `UniversSocialSidebar` to stay comfortably below D1 statement size ceilings, and restored structural control `ui_schema[].default` values (`show_tags`, `show_meta_bar`, etc.) while keeping prose fields free of SSR default leaks.
- **Community Webhook & Admin Access**: Allowed site admins to manage site-level webhooks on `/admin/webhooks/*` without requiring `superadmin` or a commercial license for basic form webhooks; routed `ARTICLE_CREATE_FROM_JSON`, `PAGE_CREATE_FROM_JSON`, and `TOPOLOGY_CREATE_TRANSLATION` through `runPipeline`.
- **Single-Source Rules & Route Convergence**: Consolidated 6 `@api:` parsers into `src/shared/content-rules.ts` / `api-protocol.ts`, unified reserved-route/slug/wikilink/taxonomy rules, merged 3 route-compile write pipelines into `cache-index.dal.ts`, unified 4-entity VCS semantic diff with `metadata_snapshot` updates, standardized `/_*` reserved prefixes and first-segment locale slug bans (`en/*`, `zh/*`), kept explicit `routing.force_https` HTTP→HTTPS `301` redirects while forcing `302 + no-store` on `/en/`/`/zh/` trailing slashes and `404` on `/robots.txt/`/`/sitemap.xml/`, and pushed SQLite `LIMIT`/robots predicates into `content.dal.ts` / `site-feeds.dal.ts`.
- **Taxonomy & Translation Group Isolation**: Removed non-media `folder` across articles, pages, and micros (`folder` kept exclusively on `media_assets`), standardized articles/micros on `metadata.category` + `metadata.tags` + `progress`, decoupled `metadata.tags` from `metadata.keywords`, isolated `articles` and `pages` `translation_group_id` constraints and `translation_group_names` namespaces, and restricted topology/route counts to `entity_type IN ('home', 'page', 'article', 'redirect')`.
- **Schema Baseline & Deployment Hardening**: Merged `0004_upgrade_and_backfill.sql` into `0001_initial_schema.sql`, aligned `articles.progress` (with `deploy.mjs` auto-rename and `scripts/upgrade-beta4-to-v1.sql`), replaced plaintext `CF_ACCESS_MODE` env vars with `.walnut-release-manifest.json` CFA detection, tightened `SESSION_SECRET` protection on upgrade/rebind, added `BUCKET_BACKUP` migration handling, and enabled Pro `FEATURE_FLAGS` by default with `isLicenseFeatureGranted` gating.
- **Editor, Frontend Shared Utilities & i18n Cleanup**: Added custom `#editor-core` undo/redo history and multi-line block formatting in `editor.js`, preloaded shared `content-rules.js` / `admin-utils.js` / `edge-select.js` helpers, deduplicated media/table/toast utilities into `admin-utils.js`, lazy-loaded `qr-code.js`, symmetrically pruned 89 unused or outdated i18n dictionary keys, and standardized naming to **Walnut Edge CMS** (short: **Walnut**).

### Security
- **Theme Asset MIME & Scanner Hardening**: Enforced strict extension-to-MIME derivation on `THEME_CHUNK_ASSET` (ignoring client-supplied `Content-Type` headers and scanning all text/SVG/script/style assets); extended `assertThemeSafe` CSS mode to block `</style>`, `<script`, `on*=`, `javascript:`, and `expression(`; decoded named/numeric HTML entities before scanning and blocked `<iframe srcdoc`, `<object`, and `<embed>`; caught optional-chained and mixed-quote JS obfuscations; scanned `layouts` HTML and `blocks[].custom_js` in `assertThemeManifestSafe`; wired `THEME_CHUNK_BLOCKS` and `THEME_FORK` into security scanning; isolated Git API `Authorization` headers strictly to matching GitHub hosts (`UNSUPPORTED_GIT_HOST`).
- **Session-Bound HMAC CSRF & Same-Origin Enforcement**: Replaced static CSRF constants with per-session HMAC-SHA256 tokens (`deriveAdminCsrfToken` / `verifyAdminCsrfToken`), enforced fail-closed same-origin verification when `Origin`/`Referer`/`Sec-Fetch-Site` are all absent on Cookie-authenticated writes (exempting explicit Bearer/PAT tokens), and converted `/admin/switch-locale` from `GET` to CSRF-protected `POST`.
- **Fail-Closed Guards, Secret Scrubbing & SSR/SSRF Protection**: Locked `system_meta['oem_seal']` writes strictly to verified licenses (`valid === true`), enforced fail-closed `assertCommercialSiteAdmin` / `assertPatCreatorActive` guards and `400` validation for empty article titles / invalid roles / empty PAT scopes, tightened `isCustomWhitelabel` fallback boundaries (and replaced non-RFC placeholder domains with `example.com`), recursively scrubbed stringified `metadata` secrets in webhook outbound/restore payloads, sanitized `redirect_url` before persistence, added `resolveSiteSelfHosts` SSRF checks in `WorkerBridgePlugin`, and enforced full `md-core.ts` sanitization on `micros.content_html` ingest paths plus a fast feature probe before SSR injection on `@api:` `content_html`.

### Fixed
- Fixed `Univers` dark-contrast tones, dark-mode TOC active specificity, clean archive cover visibility, navbar dropdown hover gap, sidebar single-category truncation, and lead-form `compact`/`inline` grid alignment.
- Eliminated masked `'••••••••'` URL round-trip locks on webhook and Cloudflare token forms, and preserved existing WorkerBridge contract fields during edits.
- Fixed `themes.dal.ts` `ON CONFLICT` updates failing to sync `current_version_id` pointers.
- Added `isPathCanonicalMatch` checks before POP `edgeCache.match`, and tightened `saveArticleChunkInPlace` and version/trash restore guards.

### Removed
- **Legacy Aliases & Dual-Read Fallbacks**: Removed `NODE_*` actions/aliases, `Node` / `NodeVersion` / `GardenMaturity` / `toVirtualNode` aliases, redundant `nodes` arrays on REST payloads, `themes.dal.ts` `*Nodes` proxy getters, static `isCommercial` checks, site-level `license_key` fallbacks, plaintext/unsalted vault decryption fallbacks, `JWT_SECRET` / `TRUST_PROXY_HEADERS` aliases, `adaptD1SnapshotV09ToV10`, and runtime dual-reads for `pages.parentId`, non-media `folder`, `metadata.access_permission`, `metadata.translation_group_id`, `pages.metadata.blocks`, `metadata.scheduled_at`, flat site-settings, `footer_scripts`, and `custom_header_html`.
- **Unused Endpoints, Jobs & UI Debt**: Consolidated `PAGE_DELETE`/`MICRO_DELETE` into `CONTENT_DELETE`; retired unused `API_EXTERNAL_DISPATCH`, `API_TOKEN_UPDATE_SCOPES`, `TOPOLOGY_MOUNT_NAV`, `AUDIT_LOG_PURGE`, `vacuum_db`, `d1_backup` (merged into `r2_scheduled_backup`), `topology_health_audit`, `/api/articles` unused `target`/`fields` parameters, hardcoded virtual archive route handlers, dead standalone modal branches, and the `admin.js` 60s theme polling timer.

---

## [0.9.0-beta.4] - 2026-12-09

> **In-Place Upgrade (`beta.3` → `beta.4` / Schema `0.9.4`)**: Instances running `0.9.0-beta.3` (`0.9.3`) can upgrade directly via `node deploy.mjs` (**Upgrade** mode) or `npx wrangler d1 migrations apply <DB_NAME> --remote`, which executes the consolidated `0004_upgrade_and_backfill.sql` migration (`form_submissions`, index optimizations, legacy metadata backfills, and `schema_version = '0.9.4'`). Upgrading from `beta.2` or earlier still requires a fresh install (export, install, re-import).

### Added
- **Unified Dual-Runtime Markdown Kernel (`md-core.ts`) & Validation SSOT (`content-rules.ts`)**: Extracted a zero-dependency ESM Markdown parser/sanitizer shared by the Worker and `/public/shared/md-core.js` with `.md-preview-prose` CSS scoping, deterministic heading anchor IDs (`-1`/`-2` dedupe), indentation-stack nested lists, GFM task lists (`disabled` checkbox whitelist), nested blockquotes, backslash escapes, and `{{{title}}}` / `{{{raw_content}}}` slots with pre-shielded code blocks; added `src/shared/content-rules.ts` -> `/public/shared/content-rules.js` unifying three-tier slug normalization (`article`, `page`, single-segment), reserved routes, locale rules, and code-shielded `extractWikiSlugs`.
- **Stateless In-Memory Editor Preview (`POST /admin/preview/render`)**: Replaced "save-before-preview" on Article and Page editors with an authenticated stateless `POST /admin/preview/render` endpoint (`Cache-Control: no-store`) rendering live unsaved editor state directly into `#sandboxed-preview-iframe` (`sandbox="allow-scripts"`, `srcdoc`) with zero D1 writes and zero VCS snapshots.
- **Core Capabilities & Protected Form Inbox**: Added static `/search-index.json` + rate-limited `GET /api/search`, parallel `prev_article`/`next_article`/`related_articles` (`@api:prev`/`next`/`prev_next`/`related`) with strict locale `LIMIT 1` queries, declarative paginated archive routes (`/{base}/page/:n`, `/tags/:tag`, `/category/:cat`), client-generated R2 WebP thumbnail variants (`/content/*?w=&size=`), and protected `form_submissions` inbox fallback + burst rate limiting for `POST /api/forms/submit`.
- **Mobile Admin & Timezone/Pagination Alignment**: Added compact mobile topbar (`#mobile-admin-topbar`) and slide-over sidebar/inspector drawers (`< 768px`), aligned site timezone `datetime-local` round-trips across editors/tasks/audits, added full-form `localStorage` draft recovery + local VCS refresh across all 4 entity editors, unified list multi-filtering (`filterState` + `applyTableFilters()`), and added server-side pagination (`?page=&limit=`) plus chunked batch feedback.
- **`WorkerBridge` Multi-Subscriber Broadcast, Anti-Loop & Degrade Escape**: Added multi-subscriber thin-envelope broadcasts (up to 5/event), `X-Edge-Event-Origin` / `X-Edge-Event-Depth` anti-loop breakers, per-extension `allow_ext_auth`, `ext_degrade_mode` kill switch (`503 + X-Edge-Degraded: 1`), `rebind` deployment mode in `deploy.mjs`, and isolated `[4] extension` Pro deployer (`deploy-pro.mjs`).
- **Playwright Deep UI E2E & CI Security Guard**: Added `tests/deep-ui-e2e.test.ts` and `scripts/scan-security-guards.js` (`[8/8]` static CI gate), expanding the verified suite to 46 suites / 301 tests.

### Changed
- **Schema `0.9.4` Consolidation (`0001` & `0004_upgrade_and_backfill.sql`)**: Consolidated `form_submissions`, redundant index drops, composite indexes (`idx_site_members_user`, `idx_media_site_created`, publish-schedule/translation-group/route-dirty/relations indexes), and legacy `visibility` / `translation_group_id` column backfills; removed SQL `NOT LIKE` and legacy JSON metadata fallbacks in DAL queries.
- **Taxonomy Archive `noindex, follow` & Slug Normalization**: Added `<meta name="robots" content="noindex, follow">` (and `X-Robots-Tag: noindex, follow`) on `/tags/*` and `/category/*` archive pages to prevent thin-archive crawl bloat while preserving link discovery, and introduced `normalizeTaxonomySlug` (lowercase + whitespace/punctuation to `-`, merging variants like `Cloudflare Workers` -> `cloudflare-workers` and `Walnut`/`walnut` -> `walnut`, with `302` canonical redirects on active non-canonical archive paths).
- **Safe Default `status` & Import `statusMode`**: Closed implicit `'published'` fallbacks when `status` is omitted on save APIs (omitted on create defaults to `'draft'`; omitted on update preserves existing DB status) and added explicit `statusMode` (`'draft'` downgrade vs `'preserve'`) with preserved `visibility` in batch import (`CONTENT_BATCH_IMPORT`, `DATASET_BATCH_IMPORT`, and `#content-transfer-modal`).
- **SEO Canonicalization, 301 Restraint & Sitemap `lastmod`**: Enforced trailing-slash `301` only on resolved non-home routes while preserving query strings, stripped query/hash in `buildCanonicalUrl()` / `og:url` / `hreflang`, computed article `updated_at` and page `max(page.updated_at, @api:*)` in `enrichSitemapIndexLastmods`, and added `future published_at -> 'scheduled'` auto-correction across backend and editors.
- **ECDSA P-384 Licensing, Instance-Level Scope & Superadmin Whitelabel**: Switched license signatures to ECDSA P-384 (`lic.v1.{kid}`) with `scrypt` hardened local master vault (`v: 2`) and `VAULT_REENCRYPT_SECRETS`; unified commercial licensing to instance-level (`system_meta['instance_license_key']`) and superadmin-only global whitelabel (`system_meta['instance_whitelabel']`) with mandatory CF Access verification on global mutations in Pro builds; stripped `BUCKET_BACKUP` from Community packaging and `deploy.mjs`.
- **Cross-Cutting Security, Caching & Bundle Hardening**: Enforced `hasTrustedProxySignal()` in `isSecureContext(c)` and symmetric `Secure` cookie deletion, JS de-obfuscation in `scanThemeSecurityCode`, strict `D1` `<= 45` chunk transactions, `WebhookProPlugin` hook composition (`tapBefore`/`tapAfter`), and Gzip compression ratio enforcement (`<= 3.30x`).

### Fixed
- Eliminated cross-tenant VFS leaks, wildcard host/route cache poisoning, `SWR` stale persistence races, `D1_SNAPSHOT_IMPORT` admin credential overwrite bugs, `ARTICLE_CHUNK_SAVE` dirty-cache gaps, empty `metadata` clearing on updates, HTMX `4xx` error banner swallowing, `/theme/*` `null`-origin CORS for sandbox previews, circular `services -> engine/index -> dynamic-renderer -> SeoPlugin` top-level bundle initialization crash (verified via release bundle startup import checks), `/tags/*` and `/category/*` archive leakage in `/sitemap.xml` (restricted strictly to explicitly routed public indexable articles and pages), and raw-markdown/GFM/AI-contract edge cases (`_`/`__` preservation, pre-shielded code fences).

---

## [0.9.0-beta.3] - 2026-12-01

> **Breaking Change (`beta.2` → `beta.3`)**: This release updates the database schema to `0.9.3` with breaking table changes. In-place upgrades from `beta.2` are not supported—please export your data, run a fresh install via `node deploy.mjs`, and re-import.

### Added
- **Route Single Source of Truth**: Added visibility tracking to the routing table so precompiled `/404` snapshots and `unlisted` pages are served directly from cache (while `password`/`private` pages remain uncached). Non-public entries are excluded from sitemaps, feeds, and `/llm*.txt`, and a default-enabled Settings toggle allows unknown or scanner paths to return `404` immediately without falling through to content tables.
- **On-Demand Route Cache Dirtying**: Added route compilation statistics and manual full-site or path-specific cache dirtying and edge purge controls in Settings.
- **Multi-Level Media Folders & Dual View**: Added nested virtual folders in the Media Library with immutable `/content/*` URLs, breadcrumbs, Grid/List view toggle, sorting, cross-folder search, drag-to-folder/upload, and synced folder pickers in editors.
- **Editor Safeguards & Writing UX**: Added automatic local draft recovery with unsaved-change warnings, a unified Image/Link modal with batch table entry, scroll-locked toolbar insertion with missing Alt/link text highlights, a searchable/creatable folder combobox, and comma-separated multi-tag input for Articles and Micros.
- **Unified Content Transfer & AI Workflows**: Consolidated batch Import (multi-file JSON/Markdown with overwrite/append modes), Export (supporting selected rows), and AI Context Export across Articles, Micros, Pages, and Datasets. Added whole-page AI JSON creation with selectable field permissions, component property tabs, batch URL prefix replacement, and breadcrumb ancestor probing.
- **SEO, Control Plane & Deployment**: Added global sitemap `changefreq`, per-article `meta_robots` (`noindex` filtering across sitemaps and feeds), editable site keywords, separated public brand name, configurable canonical redirect status (`302` default), a unified Root Control Plane (`/admin/root/*`) with lossless D1 snapshot import, explicit Fresh vs. Upgrade modes in `deploy.mjs`, and automatic best-effort regional D1 Read Replication (`read_replication.mode = "auto"`) enablement during remote deployment.
- **D1 Sessions API Read/Write Splitting**: Wrapped D1 access in request-scoped `withSession()` facades routing reads via `'first-unconstrained'` (or validated `edge_d1_bookmark` / `x-d1-bookmark` cookies/headers without emitting `Set-Cookie` on anonymous public `GET`s) and writes, auth/setup/unlock routes, and active Cron execution via `'first-primary'`, with full single-primary fallback compatibility.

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
