# Walnut Edge CMS Theme Development Contract

> Self-contained theme specification covering package structure, manifest declarations, component schemas, template blueprints, dataset schemas, slot assembly, `@api:` bindings, template engine syntax, and frontend runtime hooks.

---

## 1. Directory Layout, Three-Tier Templates & Packaging Rules

### Disambiguating "Template" Layers
| Layer | Location | Purpose & Runtime Behavior |
| :--- | :--- | :--- |
| **Document Shell** | `templates/layout.html` | Root HTML skeleton (`<!DOCTYPE html>`, `{{{edge_head}}}`, `{{slot:*}}`, `{{{edge_foot}}}`). Only `templates/layout.html` (`base.html`, `skeleton.html`, or `manifest.layout_file`) auto-populates `layout_html`. Standalone `templates/<slug>.html` files only backfill matching `manifest.templates[]` HTML (`layout_html` / `template_path`), not visual blocks. |
| **Component Fragment** | `blocks/<component-slug>.html` | Reusable block HTML template snippet (`components/*.html` also accepted in ZIP import). Backfills `template_html` only; schemas and defaults stay in `manifest.json`. |
| **Page Blueprint / Master** | `manifest.templates[]` (or admin `page_type: "template"`) | Ordered list of `PageBlock[]` forming an entire page layout (cloneable starter pages, article detail master layout, or single-page shared chrome wrapper via `@slot:page_content`). |

### Archive Structure
```text
<archive-root>/                      # Pack contents at ZIP root (do NOT wrap in an extra top folder)
├── manifest.json                    # [Required] Theme metadata, components, blueprints & schemas
├── tokens.json                      # [Optional] Design tokens (overrides manifest.tokens during import)
├── templates/
│   └── layout.html                  # [Recommended] Document skeleton
├── blocks/                          # [Optional] Standalone component HTML fragments
│   └── <component-slug>.html        # Auto-matched by filename slug (or manifest template_path)
├── schemas/                         # [Optional] Dataset schema JSON files (schemas/*.json)
│   └── <schema-slug>.json
└── assets/                          # Static assets served under /theme/<slug>/assets/*
    ├── preview.png                  # Local preview image MUST live under assets/
    ├── css/style.css                # Loaded ONLY when declared in global_assets.styles
    └── js/main.js                   # Loaded ONLY when declared in global_assets.scripts
```

**Packaging & Matching Rules**:
1. **`blocks/<component-slug>.html` Matching**: ZIP chunked import matches filenames against `manifest.components[]` via `comp.slug === fileSlug`, `comp.type === fileSlug`, or `comp.template_path` suffix; Git repository import reads ONLY explicit `comp.template_path`. Providing both `blocks/<slug>.html` naming and `template_path` supports both import paths cleanly.
2. **Static Asset Isolation & No Missing Image Paths**: Only non-`.html`, non-`.json` files under `assets/` upload to asset storage (`/theme/<slug>/assets/*`). Placing `preview.png` outside `assets/` drops it during ZIP upload. **Never reference non-existent asset paths** (e.g. a missing `assets/preview.png` or fictional `assets/logo.svg`) in `manifest.json` or templates to avoid 404s—leave optional image fields empty or use inline `<svg>` when no image file is bundled.
3. **ZIP Root Rule**: Compress files directly inside the theme root so `manifest.json`, `assets/`, and `schemas/` sit at archive root (single outer wrapper folders are tolerated by the importer, but packing at ZIP root is recommended).
4. **Inline Locales (Optional) & Explicit Assets**: Translation dictionaries are optional—themes may omit `locales` and write default-language copy directly in templates, or declare inline dictionaries under `manifest.json` `locales`. Stylesheets and scripts are NOT auto-guessed—declare all CSS/JS explicitly using theme-relative paths (auto-prefixed with `/theme/<slug>/`):
   ```json
   "preview_image": "assets/preview.png",
   "global_assets": {
     "styles": ["assets/css/style.css"],
     "scripts": ["assets/js/main.js"]
   }
   ```

---

## 2. Theme Manifest & Design Tokens (`manifest.json`)

| Field | Type | Req | Default / Notes |
| :--- | :--- | :---: | :--- |
| `id` | `string` | ✅ | Unique theme identifier |
| `slug` | `string` | ❌ | URL/asset prefix slug; falls back to `id` |
| `name` | `string` | ✅ | Display title |
| `version` | `string` | ✅ | Semantic version (e.g. `"1.0.0"`), appended as `?v=` cache-buster |
| `description` / `author` / `preview_image` | `string` | ❌ | Optional metadata; relative `preview_image` paths (e.g. `"assets/preview.png"`) resolve under `/theme/<slug>/` and render as the theme card cover image above theme selection |
| `repo_url` / `demo_url` | `string` | ❌ | Optional `https://` source repository & live demo links displayed alongside Version History on the Themes card (`repo_config.url` takes precedence when Git-imported) |
| `default_locale` | `string` | ❌ | Default `'zh-CN'` |
| `locales` | `Record<string, Record<string, any>>` | ❌ | Optional inline dictionaries keyed by BCP-47 tag (`"zh-CN"`, `"en-US"`): string keys expose as `{{i18n.*}}`; optional nested `editor` object localizes PageEditor & Themes labels for `components`, `templates`, and `md_components` |
| `color_schemes` | `Array<'light' \| 'dark'>` | ❌ | Defaults to `['light', 'dark']`; single-value locks user theme toggle |
| `global_assets` | `{ styles?: string[]; scripts?: string[] }` | ❌ | Declared CSS links and `defer` JS scripts; relative `"assets/..."` entries auto-prefix `/theme/<slug>/` |
| `layout_html` / `layout_file` | `string` | ❌ | Inline layout string or path (e.g. `"templates/layout.html"`) |
| `custom_css` / `custom_js` | `string` | ❌ | Optional global theme-level inline CSS / JS |
| `tokens` | `Record<string, any>` | ❌ | Design metadata (`primaryColor`, `primaryColorDark`, `borderRadius`, `fontFamily`) |
| `md_components` | `Record<string, string>` | ❌ | Container templates using **`{{{content}}}`** (compiled Markdown), **`{{{raw_content}}}`** (HTML-escaped verbatim body for math/code containers), and optional **`{{{title}}}`** / `{{#if title}}...{{/if}}`, e.g. `"md_components": { "tip": "<div class=\"callout\">{{#if title}}<strong>{{{title}}}</strong>{{/if}}<div>{{{content}}}</div></div>" }` |
| `components` | `ComponentManifest[]` | ❌ | Headless component definitions |
| `templates` | `TemplateBlueprint[]` | ❌ | Cloneable page blueprints & default article master layout |
| `schemas` | `SchemaDefinition[]` | ❌ | Bundled dataset schemas |

### Design Tokens Precedence & Runtime CSS Variables
- **Import Precedence**: When `tokens.json` exists in a ZIP or repository theme, it takes precedence and **overwrites `manifest.tokens`** (`tokens = tokens.json || manifest.tokens`).
- **CSS Variable Scope**: At runtime, the core **ONLY injects `--edge-primary`** (driven by site appearance settings `primary_color` / `primary_color_dark`, rendered into `:root` and `html.dark`). Theme token keys such as `borderRadius`, `fontFamily`, and `primaryColorDark` are stored as theme metadata only and are **NOT** auto-emitted as CSS custom properties—define your theme CSS variables inside `assets/css/style.css` and consume `var(--edge-primary, <fallback>)` for the site accent color.

---

## 3. Component Contract (`components[]`), Schemas & Blueprints

### `ComponentManifest`
| Field | Type | Req | Default / Notes |
| :--- | :--- | :---: | :--- |
| `slug` | `string` | ✅ | Unique component key (alias `type`) |
| `name` | `string` | ✅ | Display name (`title` optional UI alias) |
| `description` | `string` | ❌ | Concise usage & visual placement guidance |
| `summary` | `string` | ❌ | Gallery card summary |
| `category` | `string` | ❌ | e.g. `'navigation'`, `'hero'`, `'layout'`, `'content'`, `'data'`, `'media'`, `'form'` |
| `icon` | `string` | ❌ | Material Symbols icon name, default `'widgets'` |
| `slots` | `string[]` | ❌ | Allowed layout slots, default `['main']`; index `0` is default target slot |
| `template_html` | `string` | ❌ | Component HTML fragment (or loaded via `blocks/<slug>.html` / `template_path`) |
| `template_path` | `string` | ❌ | Explicit path (e.g. `"blocks/hero.html"`) required for Git repo imports |
| `default_props` | `Record<string, any>` | ❌ | Prefills newly added PageEditor blocks (note: admin Themes list & component gallery do not render live component preview `iframe`s); `ui_schema[].default` inherits from `default_props[key]` automatically when omitted, and explicit `""` in user props overrides defaults verbatim |
| `ui_schema` | `UiField[]` | ❌ | Visual property editor field definitions (omit redundant `default` matching `default_props[key]` unless binding a dynamic `@api:...` default) |
| `data_slots` | `Array<{ key: string; label?: string; required?: boolean }>` | ❌ | Semantic item fields exposed for visual dataset `field_map` projection |
| `allow_custom_js` | `boolean` | ❌ | Strictly `false` by default; must be `true` to allow `props.custom_js` |

### `ui_schema[]` Field Types, Tab Grouping & Nested Lists
- Standard types: `'text'`, `'textarea'`, **`'markdown'`**, `'number'`, `'boolean'` (`'switch'`), `'select'` (`options: string[] | { label, value }[]`), `'image'`, `'url'`, `'json'`.
- **Tab Grouping (`group?: string`)**:
  - Optional grouping key controlling PageEditor block card sub-tabs. Built-in keys `'content'`, `'style'`, and `'advanced'` automatically map to localized tab labels; any other non-empty string renders verbatim as a custom tab label.
  - **On-Demand Tabs**: When no field in `ui_schema` declares a non-empty `group` (and `allow_custom_js !== true`), the editor renders a single flat form without tabs. As soon as at least one field specifies `group`, ungrouped fields default to `'content'`, followed by explicit groups in order of first appearance (plus `'custom_js'` when `allow_custom_js === true`).
  - **SSR Boundary**: Runtime resolution acts strictly by field **`type`** (e.g. `url`, `markdown`, `image`), never by `group`; whether a prop renders into HTML attributes/markup or inline CSS variables is decided solely by the component template.
- **List Fields**: The property editor triggers the repeatable list + `@api:` toggle UI when **`widget: "list"`** (preferred canonical form: **`type: "json", widget: "list"`**; compatible aliases: `type: "array"` or `widget: "array"` — avoid bare `type: "list"` without `widget`). Subfields reuse standard `{ key, label, type, options?, placeholder?, default? }` objects under `item_fields` (or `item_schema`):
```json
{
  "key": "items",
  "label": "Cards",
  "type": "json",
  "widget": "list",
  "item_fields": [
    { "key": "title", "label": "Title", "type": "text" },
    { "key": "url", "label": "Link", "type": "url" },
    { "key": "tags", "label": "Tags (comma-separated)", "type": "text" }
  ],
  "default": []
}
```
- **Markdown Fields (`type: "markdown"`)**: Edited in a monospace textarea and compiled before rendering via Markdown + `md_components` + wikilinks + URL sanitization; output with triple braces `{{{fieldKey}}}`.

### `PageBlock`, `TemplateBlueprint` & `SchemaDefinition`
- **`PageBlock`** (minimal valid block):
  - `field_map` **direction**: `{ "<component_data_slot>": "<dataset_source_field>" }` — the **key** is the component's `data_slots[].key`, and the **value** is the dataset source field name.
```json
{
  "id": "blk_hero_1",
  "component": "my-hero",
  "target_slot": "main",
  "props": {
    "heading": "Hello",
    "items": "@api:dataset:collection=projects&limit=6"
  },
  "field_map": { "title": "name", "description": "summary" }
}
```
- **`TemplateBlueprint` (`manifest.templates[]`)**:
  - Fields: `id`, `slug` (required), `name` / `title`, `description?`, `layout?` (default `'default'`), `blocks: PageBlock[]` (or `template_path?` / `layout_html?`).
  - **Clone Blueprints vs. Master Pages & Homepage (`/`)**: Activating/importing a theme only switches the active theme pointer—it **never** auto-generates `/` or any pages by magic slug, nor inspects `@slot:page_content` to separate `manifest.templates[]` entries. Instead, every blueprint in `manifest.templates[]` can be manually cloned into a `page_type: "single"` page (e.g. slug `/`) by the admin, **or** auto-selected as the article master when `slug` contains `'article'`; wrapping child page `main` blocks via `@slot:page_content` applies when a page binds a `page_type: "template"` master page in the admin.
  - **`@slot:page_content` Placement**: Every single-page master template (`page_type: "template"`) must include `@slot:page_content` inside its `blocks[]` (NOT in `layout.html`) so bound single pages can expand their `main` blocks into the layout (`PAGE_CREATE` defaults empty new template pages to include this block):
    `{ "id": "slot_main", "component": "@slot:page_content", "target_slot": "main" }`
  - **Default Article Master Rule**: When rendering an article without an explicit bound `template_page_id`, the runtime automatically falls back first to the site's `settings.default_template_page_id`, then to the first `manifest.templates[]` entry whose **`slug` contains `'article'`** (e.g. `"tpl-mytheme-article"`).
```json
{
  "id": "tpl-mytheme-article",
  "slug": "tpl-mytheme-article",
  "name": "Article Detail Master",
  "layout": "default",
  "blocks": [
    { "id": "art-nav", "component": "my-navbar", "target_slot": "header", "props": {} },
    { "id": "art-body", "component": "my-article-view", "target_slot": "main", "props": {} },
    { "id": "art-side", "component": "my-toc-sidebar", "target_slot": "sidebar", "props": { "backlinks": "@api:backlinks" } },
    { "id": "art-foot", "component": "my-footer", "target_slot": "footer", "props": {} }
  ]
}
```
- **`SchemaDefinition` (`manifest.schemas[]` / `schemas/*.json`)**:
  - Fields: `slug` (required), `name` / `title`, `description?`, **`api_only?: boolean`** (top-level flag; when `true`, excludes this schema's items from all `@api:dataset:` / `@api:feed:` / public queries), `fields: Array<{ key, label, type, required?, options?, default? }>` (built-in item fields `title`, `slug`, `summary`, and `sort_order` are system-level—declare custom fields only in `fields[]`; also supports JSON Schema `properties` + `required`).
```json
{
  "slug": "projects",
  "name": "Projects",
  "api_only": false,
  "fields": [
    { "key": "badge", "label": "Badge", "type": "text", "required": true },
    { "key": "repo_url", "label": "Repo URL", "type": "url" }
  ]
}
```

---

## 4. Layout Skeleton, Slots, Assets & Article Detail Pipeline

### `layout.html` Placeholders, Minimal Example & Routing Convention
- Required anchors: `{{{edge_head}}}` inside `<head>` and `{{{edge_foot}}}` before `</body>`. `{{{edge_head}}}` automatically injects `<meta charset="UTF-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1.0">`, `<link rel="icon">`, `<title>` and SEO meta/OG/canonical/hreflang tags, inline i18n dictionary, `window.__EDGE__`, `/shared/theme-init.js`, deferred `/shared/htmx.min.js`, `--edge-primary`, declared `global_assets.styles`, and `custom_css`—themes MUST NOT duplicate `<meta charset>`, `<meta name="viewport">`, or `<title>`.
```html
<!DOCTYPE html>
<html lang="{{page.resolved_locale}}">
<head>{{{edge_head}}}</head>
<body hx-boost="true">
  <header>{{slot:header:1}}</header>
  <main>{{slot:main}}</main>
  <aside>{{slot:sidebar:3}}</aside>
  <footer>{{slot:footer:1}}</footer>
  {{{edge_foot}}}
</body>
</html>
```
- Named slots: `{{slot:<name>}}` or capped `{{slot:<name>:<quota>}}`. Default quotas if omitted: `header: 1`, `footer: 1`, `sidebar: 3`, `main: Infinity`.
- Slot queue priority: `[...templateBlocks, ...pageBlocks].slice(0, quota)`. On single pages bound to a template page (`page_type: "template"`), the `@slot:page_content` block in `blocks[]` marks where the single page's `main` blocks expand inline (if absent, single-page `main` blocks are suppressed).
- **Field Mapping (`field_map`)**: With `{ "<component_data_slot>": "<dataset_source_field>" }`, values resolve by `item[src]` -> `item.fields[src]` -> `item.metadata.fields[src]` -> `item.metadata[src]` while preserving unmapped keys. **Projected values are written directly onto each item at top level under `data_slots[].key` inside `{{#each items}}`** (e.g. mapping `"title": "name"` allows the template to output `{{title}}` directly).
- **Navigation Convention**: The site homepage route is fixed at `/` (and `/<locale>` for non-default locales); themes must not rely on auto-creating `/`, so primary navigation links are typically exposed through a Header component's `ui_schema` list prop (`widget: "list"`).

### Article Detail Page Rendering Pipeline
1. **Resolve Content & Article Master**: Visiting `/<article-slug>` compiles the article's `content_raw` into `content_html` (`page.content`) and picks the article master blueprint (`metadata.template_page_id` -> `manifest.templates[]` where `slug` includes `'article'` -> site default template).
2. **No `@slot:page_content` Needed**: Articles carry no page blocks of their own, so an article master puts its article reader component directly inside `main` (unlike single-page master templates, which use `@slot:page_content`).
3. **Consume Pre-Rendered Body & Tags**: Any component placed in `main` that renders **`{{{content_html}}}`** (or `{{{page.content}}}` / `{{{content}}}`) plus optional metadata (`{{title}}`, `{{published_date}}`, `{{reading_time}}`, `{{cover_image}}`, `{{author}}`) renders the full article—no hardcoded component slug is required. Because `page.tags` at article top level is a `string[]` (and there is no outer `#each`), iterate it directly via **`{{#each page.tags}}{{this}}{{/each}}`** (or `{{#each tags}}{{this}}{{/each}}`).

### Static Asset References Inside Templates
- **In Block Props**: String prop values whose key matches `/(logo|image|img|src|avatar|cover|banner|favicon|poster)/i` (e.g. `"assets/hero.png"`) automatically prefix `/theme/<slug>/` when relative.
- **In Raw HTML Templates / `layout.html`**: Reference actually bundled images or icons via **`{{site.assetsBase}}/assets/<file>`** (resolves to `/theme/<slug>` by default) or explicit **`/theme/<slug>/assets/<file>`**—never reference unbundled/fictional files like an absent `assets/logo.svg` (omit or inline `<svg>` instead). Never write bare relative `"assets/..."` inside nested `<img src>` tags, as multi-segment routes will break resolution.

---

## 5. `@api:` Data Protocol & Returned Fields

Bind `@api:<kind>:<query>` inside `block.props.<customKey>` (such as `items`, `cards`, `posts`, `backlinks`), pass `pick=<field>` on **any** prop (including `title`/`subtitle` or nested objects/array elements) to project a single scalar string (`row[pick] ?? row.fields?.[pick] ?? row.metadata?.[pick]`, forcing effective `limit=1` while respecting `offset`/`page`, falling back to `""`), or embed inline single-brace **`{@api:<kind>:<query>&pick=<field>}`** placeholders inside page `block.props` strings (`&pick=<field>` is **strictly required on page save** outside shielded `type: "markdown"` code spans/fences—expressions missing valid `pick=` or unclosed braces reject `PAGE_SAVE` with HTTP `400`; single-pass non-recursive, max `20` expressions per page sharing request-level `apiCache`, and **never** expanded inside `article` or `micro` bodies).
- Skipped static copy keys (when **`pick=` is NOT present**): `title`, `subtitle`, `gallery_subtitle`, `feed_subtitle`, `section_subtitle`, `heading`, `text`, `label`, `description`, `summary`.
- **Explicit Parameter Binding (No Implicit Hijacking)**: All `@api:*` parameters (`limit`, `page`, `offset`, `tag`, `category`, `progress`) are explicit block configuration values; arbitrary visitor URL query strings (such as `?page=2&tag=tech`) are **NOT** forwarded to `@api:*`. Instead, `single` pages may declare at most one whitelisted route param (`:tag` or `:category`, e.g. `tags/:tag` or `category/:category`) alongside `/page/:n` pagination suffixes, and blocks opt in by explicitly setting `tag=:tag`, `category=:category`, or `page=:page` (at most ONE block per page may bind `page=:page`, generating `{ page, limit, total, total_pages, has_prev, has_next, prev_url, next_url }` in `pagination` and `<link rel="prev">` / `<link rel="next">`).
- Pagination bounds: `limit` (`1..100`, default `20`), `page`, `offset`.

| Prefix | Supported Params | Notes |
| :--- | :--- | :--- |
| `@api:article[s]:` | `id`, `slug`, `category`, `progress`, `locale` (`auto\|all\|<code>`), `tag`, `sort` (`latest\|oldest\|title\|order`), `limit`, `page`, `offset`, `pick` | Published public articles only; default sorts by `COALESCE(published_at, created_at) DESC`; injects localized `url` & `thumbnail_url`; substitutes `:tag` / `:category` / `:page` when explicitly bound |
| `@api:micro[s]:` | `id`, `slug`, `progress`, `category`, `locale`, `tag`, `sort` (`latest\|oldest\|title\|order`), `limit`, `page`, `offset`, `pick` | Published public micro posts; default sorts by `COALESCE(published_at, created_at) DESC` (`url` stays `""`); substitutes `:tag` / `:category` / `:page` when explicitly bound |
| `@api:dataset[s]:` | `collection\|schema`, `id`, `slug`, `sort` (`order\|latest\|last_read\|created`, default `order`), `limit`, `page`, `offset`, `pick`, plus `[a-zA-Z0-9_]` JSON1 exact filters (incl. `true`/`false`/numbers) | Excludes `api_only` schemas; sorts by `sort_order DESC, updated_at DESC` (`order`), `updated_at DESC` (`latest`), `lastReadAt DESC` (`last_read`), or `created_at DESC` (`created`); flattens `metadata` & `fields` |
| `@api:media[s]:` | `id`, `mime\|type` (prefix), `folder`, `limit`, `page`, `offset`, `pick` | Public media assets only (stores relative `/content/...`; prefixes `PUBLIC_ASSETS_DOMAIN` when configured; includes `thumbnail_url` & WebP `variants` `{ sm, md }`) |
| `@api:feed[s]:` | `types` (`article,micro,dataset:<schema>`), `dataset`, `category`, `tag`, `locale`, `limit`, `page`, `offset`, `pick` | Merges & sorts chronologically by `published_at \|\| created_at` into unified `FeedItem[]` (`dataset` inside feed honors `category` filter); substitutes `:tag` / `:category` / `:page` when explicitly bound |
| `@api:backlink[s]` | Optional `id`, `slug`, `locale` (`auto\|all\|<code>`, default `auto`), `limit`, `page`, `offset`, `pick` (may be written bare as `@api:backlinks`) | Defaults to current article (`precomputed.backlinks` zero-extra-query reuse when `locale=auto` without explicit `id`/`slug`); excludes drafts, `private`/`password`/`api_only` sources, and routeless `micro` items; safely returns `[]` (`""` with `pick=`) on non-article pages without explicit `id`/`slug` |
| `@api:prev` / `@api:next` / `@api:prev_next` | Optional `id`, `slug`, `locale`, `pick` (may be written bare as `@api:prev`, `@api:next`, `@api:prev_next`) | Resolves adjacent same-locale published articles around the current article (`precomputed` reuse when `locale=auto`). `@api:prev` / `@api:next` return 0-1 `ArticleNavItem`; `@api:prev_next` returns up to 2 entries tagged with `direction: 'prev' \| 'next'` |
| `@api:related` | Optional `id`, `slug`, `locale`, `limit`, `page`, `offset`, `pick` (may be written bare as `@api:related`) | Related published articles ranked by shared tags/category around current article (0-extra-query reuse when `locale=auto`; empty `[]` on non-article pages without target) |

### Returned Item Fields Quick Reference
- **Articles**: `id`, `slug`, `type`, `locale`, `title`, `summary`, `cover_image_url`, `thumbnail_url` (`?w=480` WebP variant), `progress`, `category`, `metadata` (with `tags: string[]`, `author`, `og_image`, `aliases?: string[]`), raw Markdown `content_raw`, `url`, `published_at`, `created_at`, `updated_at` (list queries do NOT pre-render `content_html` / `content`).
- **Micros**: `id`, `slug`, `type`, `locale`, `title`, raw Markdown **`content_raw`** + precompiled HTML **`content_html`** (generated on save via Markdown/wikilink/theme container parser; no separate `summary` column), `progress`, `category`, `metadata` (`tags: string[]`), `published_at`, `created_at`, `updated_at` (`url` is empty `""`).
- **Datasets**: `id`, `collection_id`, `schema_slug`, `slug`, `title`, `summary`, `sort_order` (integer weight descending), plus flattened custom `fields` and `metadata` keys at item top level.
- **Media**: `id`, `file_name`, `title`, `summary`, `file_size`, `mime_type`, `public_url`, `url`, `image_url`, `thumbnail_url`, `variants` (`{ sm?: string, md?: string }` pointing to `w480` / `w960` WebP), `folder`, `created_at`.
- **Feed (`@api:feed:`)**: Normalized `kind` (`'article' | 'micro' | 'dataset'`), `type_label`, `date` (derived from `published_at || created_at`), `title`, `summary` (for `'micro'` items, `summary` carries raw `content_raw` alongside optional `content_raw` & precompiled `content_html`), `url`, `badge`, `published_at`, `created_at`, plus optional `id`, `category`, `progress`, `locale`, `tags` (`string[]` on article/micro), `cover_image_url`, `thumbnail_url`, `author`, `seo`.
- **Backlinks (`@api:backlinks`)**: `{ id, title, slug, url, type ('article'), progress, locale }`.
- **Prev / Next / Related (`@api:prev`, `@api:next`, `@api:prev_next`, `@api:related`)**: `{ id, title, slug, url, summary, cover_image, category, tags, published_at, locale }` (`prev_next` also adds `direction: 'prev' | 'next'`).

> **Rendering Micro / Feed Body Content**: Prefer **`{{{content_html}}}`** on `@api:micro:` and micro `FeedItem` entries to render precompiled Markdown HTML cleanly (legacy `{{content_raw}}` / `{{summary}}` remains available as raw text). Use `{{summary}}` for `article` and `dataset` feed entries.

---

## 6. Template Engine Syntax & Scopes

### Block Props & Data Binding Scope
Inside any component `template_html`:
1. **`block.props.foo`** -> Merged with structural `ui_schema` defaults and flattened directly into top-level scope as **`{{foo}}`** (do NOT prefix with `props.`; system-protected keys `powered_by`, `translations`, and `translations_json` cannot be overwritten).
2. **`block.props.<customKey>: "@api:..."`** (any non-copy prop key, or any prop with `pick=`) -> For list queries, binds the resolved array to **`{{<customKey>}}`** for `{{#each <customKey>}}`, and automatically mirrors into **`{{items}}`** if `mergedProps.items` is not already an array. When a single component binds multiple list `@api:*` keys in `props`, the template MUST explicitly use `{{#each <customKey>}}` for each key and NOT rely on the auto-mirrored `{{items}}`. Scalar `pick=` bindings only populate `<customKey>` and never mirror into `{{items}}`.

### Syntax & Escaping Rules
- `{{key}}` vs. `{{{key}}}`:
  - Both support dot paths (`site.name`, `page.title`) and return `""` for **any non-scalar object value (including arrays such as `tags: string[]`)**.
  - **`{{key}}` HTML-escapes scalar values from both data scope and `locales[locale]` (`i18n.*`)** (`&`, `<`, `>`, `"`, `'`) by default to prevent accidental XSS. Never pre-escape plain text values stored in data fields.
  - **`{{{key}}}`** resolves data scope (and raw helper slots) without HTML escaping. Always use triple braces semantically for trusted pre-rendered HTML slots (`{{{edge_head}}}`, `{{{edge_foot}}}`, `{{{content_html}}}`, `{{{content}}}`, `{{{page.content}}}`, and `type: "markdown"` component fields). `@api:micro:` and micro `FeedItem` entries provide precompiled `{{{content_html}}}` alongside `{{content_raw}}` / `{{summary}}`.
- Conditions & Negation: `{{#if expr}}...{{else if expr}}...{{else}}...{{/if}}` and `{{#unless expr}}...{{else}}...{{/unless}}` (supports nested blocks; `expr` may be a plain key path or a **single literal comparison** `path == "str"` / `path != 'str'` / `true` / `false` / number; missing paths resolve to `""` during comparison so `variant != "compact"` evaluates `true` when omitted; plain path truthiness treats `[]`, `""`, `false`, `'false'`, `'0'`, `0`, `null`, `undefined` as falsy).
- Loops (Up to 2 Levels): `{{#each listKey}}...{{/each}}` (auto-parses JSON array strings; flattens `item`, `metadata`, `fields`, `url`/`href`, `text`/`label`, `title`, `summary`/`description`, `published_date`, `progress`, `category`, `this`, `@index`/`index`, **`@first`**, **`@last`**; does **not** synthesize `tags_text` or join array fields into strings). Nested `{{#each}}` is supported up to **2 levels deep** (at most **50** items per inner loop and **1,000** total loop iterations per renderTemplate call; deeper levels are skipped at runtime and warned by `inspectThemeTemplateWarnings`). Inside nested `#each`, the source key is resolved **strictly** from the current row's flattened own scope (`ownItemScope` covering `item`, `metadata`, and `fields`, supporting `this.<field>` or `<field>` without falling back to `parentValues` or scanning unrelated objects), and scalar items (`string[]`) shadow outer item fields (`title`, `url`, `slug`, `tags`, etc.) while preserving `site.*`, `page.*`, `i18n.*`, and component props. Also exposes block-scoped **`{{pagination}}`** (`{ page, limit, total, total_pages, has_prev, has_next, prev_url, next_url }`) when the block explicitly binds `page=:page`.
- **`tags` Rendering Scope (`detail` & `list`)**:
  - **At Page/Article Top Level**: `page.tags` is `string[]`, so **`{{#each page.tags}}{{this}}{{/each}}`** (or `{{#each tags}}{{this}}{{/each}}`) renders every tag cleanly (`{{page.tags}}` alone outputs `""`).
  - **Inside `{{#each items}}` List Loops**: Both `article` (`metadata.tags`) and `micro` (`metadata.tags`) rows expose their flattened `tags: string[]` inside `ownItemScope`, so nested **`{{#each this.tags}}{{this}}{{/each}}`** renders every tag cleanly (inside that inner loop, `{{site.home_url}}` works while `{{url}}`/`{{title}}` of the outer article are shadowed). Direct `{{tags}}` still outputs `""` for array fields unless a custom dataset stores a comma-separated string.
- Markdown Containers (`md_components`): Active ONLY when rendering **full article/prose bodies** (`{{{content_html}}}` / `{{{page.content}}}`), **saved micro bodies** (`{{{content_html}}}`), and **component `ui_schema` fields with `type: "markdown"`** via `<tag>...</tag>` (optional `title="..."`), `:::tag [title]\n...\n:::`, or `[[tag: ...]]`. Keys are plain container names (e.g. `"tip"` / `"callout"` / `"math"`); templates inside `manifest.md_components` receive **`{{{content}}}`** (never `{content}`), **`{{{raw_content}}}`** (HTML-escaped raw inner text bypassing Markdown compilation—use for `:::math` / KaTeX or custom source blocks so `\\`, `\*`, `\{`, and `{{...}}` stay intact), and optional **`{{{title}}}`** / `{{#if title}}...{{/if}}` (defaulting to `""` when omitted; code fences & inline backticks are shielded before component matching so literal examples stay unrendered). If an article uses `[[tag: ...]]` without registering `tag` in `md_components`, it falls back to normal `[[wikilink]]` `<a>` parsing. Dynamic list loops over `@api:article:` or `@api:feed:` summaries do **NOT** re-run `md_components`.

### Unsupported Template Features (Must Avoid)
- ❌ No compound boolean expressions or extra operators inside `{{#if}}` / `{{#unless}}` (no `&&`, `||`, `( )`, `>`, `<`, `>=`, `<=`, `===`, `!==`; only single `==` / `!=` literal comparison is allowed).
- ❌ No `{{#with}}`, `{{> partial}}`, or custom helper functions.
- ❌ No `> 2` levels of nested `{{#each}}` (or reusing the same outer loop key on an inner loop) and no `../` parent-scope traversal (`../` is unsupported; `site.*`, `page.*`, `i18n.*`, component props, and loop metas `this`, `@index`, `@first`, `@last` are directly in scope).
- **Markdown Engine Scope (`md-core.ts`) & Frontend Offloading**: Supports ATX headings (`#`–`######`, automatically emitting deterministic Unicode-safe & deduplicated anchor `id="..."` attributes for native `#hash` navigation and theme TOCs), fenced code (` ```lang ` with optional `title="..."` header bar and tolerant ignore of extra meta tokens such as `{1-3}`), GFM tables (with column alignments), nested `<ul>`/`<ol>` & `- [ ]`/`- [x]` task lists (emitting strictly `<li class="task-list-item"><input type="checkbox" disabled>`—never allowing generic user `<input>` HTML), nested blockquotes (`>` / `> >`), **GitHub/Obsidian callouts (`> [!NOTE]`, `[!TIP]`, `[!WARNING]`, `[!IMPORTANT]`, `[!CAUTION]`, including foldable `> [!NOTE]+` / `> [!NOTE]-`)**, **footnotes (`[^1]` + multi-line `[^1]: ...`)**, **`==highlight==`** (`<mark>`), **reference-style links (`[label][ref]` / `[label][]` + `[ref]: url`)**, **bare & angle-bracket autolinks (`https://...` / `<https://...>`, balancing paired parentheses and trimming trailing CJK/ASCII punctuation)**, **standalone captioned images (`![alt](url "caption")` / standalone `<img>` with `title` -> `<figure>...<figcaption>...</figcaption></figure>` preserving width/alignment/grid classes)**, ASCII punctuation backslash escapes (`\*`, `` \` ``, `\=`, `\\`, `\#`, `\-`, `\>`, etc.), `[[wiki]]` links, and sanitized HTML subset (`<kbd>`, `<sub>`, `<sup>`, `<br>`, `<details>`, `<summary>`, `<figure>`, `<figcaption>`); **intentional writing conventions**: (1) only `*italic*` and `**bold**` trigger emphasis so `_` / `__` stay literal for technical identifiers (`my_var_name`), and (2) single line breaks inside paragraphs emit `<br />` directly (matching CJK & Obsidian habits; hard-wrapped plain text pastes preserve line breaks); **intentionally unsupported**: Setext underline headings (`===` / `---`) and 4-space indented code blocks. Heavy interactive capabilities (**Mermaid** diagrams, **KaTeX/LaTeX** math, code **copy buttons**, and **tab switching**) are strictly decoupled from Worker core—`md-core` emits standard semantic tags (`<pre><code class="language-mermaid">...</code></pre>`) or `{{{raw_content}}}` theme `md_components` containers (`data-*`), while theme frontend JS initializes them on demand (`DOMContentLoaded` + `htmx:afterSettle`).

### Built-in Template Variables
- **`site.*` (and top-level aliases)**: `site.name` (`site_name`, `brand_name`, resolves `sites.settings.brand_name` -> `sites.name` for public output), `site.home_url` (`home_url`, locale-aware root href such as `/` or `/zh`), `site.slogan` (`slogan`), `site.description` (`site_description`), `site.logo` (`logo_url`), `site.favicon`, `site.domain`, `site.copyright`, `site.email`, `site.socials` (`{ name, url, icon }[]`), `site.assetsBase`, `site.default_locale`, `powered_by` (`{ enabled, label, url }`).
  - **`site.socials[].icon` Note**: `icon` resolves to a **Material Symbols ligature keyword** (`'code'`, `'chat'`, `'mail'`, `'play_circle'`, `'menu_book'`, `'share'`). Because `{{{edge_head}}}` does NOT load Material Symbols for visitors, do NOT print `{{icon}}` as raw text unless your theme explicitly loads Material Symbols; prefer rendering `{{name}}` or mapping inline SVGs.
- **`page.*` (and top-level aliases)**: `page.title` (`title`), `page.slug`, `page.path`, `page.url`, `page.summary` (`summary`), `page.content` (`content`, `content_html`), `page.content_raw`, `page.published_date`, `page.updated_date`, `page.author`, `page.reading_time`, `page.cover_image`, `page.tags` (`string[]`), `page.category`, `page.locale`, `page.requested_locale` (`requested_locale`), `page.resolved_locale` (`resolved_locale`), `page.translation_fallback` (`translation_fallback`, `boolean`), `page.has_translations` (`has_translations`, `boolean`), `page.breadcrumbs` (`breadcrumbs`: `{ segment, path, url, title, exists, isCurrent }[]`), `page.breadcrumbs_json`, `page.prev_article` (`prev_article`), `page.next_article` (`next_article`), `page.related_articles` (`related_articles`), `page.params` (`{ tag?, category?, page? }`), `page.year`.
  - **Virtual Path Segments & Breadcrumb/Sidebar SEO Rule**: Multi-segment routes (e.g. `docs/guides/deploy`) probe existing same-locale published entities for each intermediate prefix (`docs`, `docs/guides`). Missing intermediate prefixes (`docs/guides` when uncreated) return `404` if visited directly, have **`exists: false` and `url: ""` in `breadcrumbs`**, and are **NEVER** emitted with `<a href>` or JSON-LD `BreadcrumbList` `item` URLs. Components rendering breadcrumbs (`{{#each breadcrumbs}}`) should render `<a href="{{url}}">` only when `{{#if exists}}` (and not `isCurrent`), render plain non-clickable `<span>{{title}}</span>` (or skip when configured) for virtual segments (`!exists`), and render sidebar doc trees with virtual intermediate segments as collapsible plain headers without navigation.
- **i18n, Translations & Missing-Translation Fallback**: `i18n.<key>` resolves through **`theme.locales[requestLocale]` -> `theme.locales[page.locale]` -> `theme.locales['zh-CN']` -> system built-in locale dict (`public/locales/<locale>.json` -> `'zh-CN'`) -> `""`** (keeping shell chrome and fallback notices in the visitor's requested locale during fallback; `manifest.default_locale` is not queried as a dictionary fallback key, and themes may omit `locales` entirely in favor of direct copy). `translations` (`{ locale, url, isCurrent }[]`) populates only when `> 1` published peer translations exist.
  - **Editor & Theme Localization (`locales[tag].editor`)**: Optional nested dictionary `{ categories?, common_fields?, common_options?, common_items?, templates?: { "<slug>": { name?, description? } }, md_components?: { "<key>": { name?, description? } }, components?: { "<slug>": { name?, description?, fields?, options?, items?, slots? } } }` translates template blueprints, Markdown containers, and PageEditor component titles, descriptions, field labels/placeholders, select option labels, `item_schema` labels, and `data_slots` labels for matching admin locales; missing locales or unmatched keys fall back cleanly to raw manifest labels.
  - **Recommended Architecture**: Group multilingual pages and articles via translation groups (`translation_group_id`) and let standard core routing (`translations`, `buildLocalizedRoutePath`, and automatic in-site prop URL localization) handle bilingual navigation—avoid hardcoding locale URL prefixes or duplicating client-side routing logic inside themes.
  - **In-Site Link Locale Preservation**: Root-relative navigation/CTA links in component props (e.g. `nav_links`, `footer_links`, `cta_link`, `cta_url`) are automatically normalized to preserve the active visitor locale prefix via `buildLocalizedRoutePath` (leaving `/admin/*`, `/api/*`, `/theme/*`, `/content/*`, anchors, and external URLs untouched).
  - **Missing Translation Fallback Signal**: Whenever a visitor requests either a prefixed route (e.g. `/zh/about` on an `en-US` primary site) or an unprefixed default-locale route (e.g. `/docs/domain` lacking `en-US`) whose page or article lacks a translation in `requested_locale`, the backend falls back in-place (`200` with `<link rel="canonical">` pointing to the resolved entity's canonical URL, `<meta name="robots" content="noindex, follow">`, and `X-Robots-Tag: noindex, follow`), selecting templates/chrome preferentially in `requested_locale` while setting **`page.translation_fallback = true`** (template-accessible via `{{#if page.translation_fallback}}...{{/if}}` or `{{#if translation_fallback}}...{{/if}}`), **`page.requested_locale`**, **`page.resolved_locale`**, and **`page.has_translations`**; theme templates or JS should handle all user-facing fallback notices using these flags.

---

## 7. Frontend CSS / JS Runtime Hooks

- **What `{{{edge_head}}}` Injects (and Does NOT Inject)**:
  - Automatically injects `<meta charset="UTF-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1.0">`, `<link rel="icon">`, `<title>` & SEO `<meta>` tags, `--edge-primary` style tag (when configured), declared `global_assets.styles`, `/shared/htmx.min.js`, inline i18n dictionary, `window.__EDGE__`, `/shared/theme-init.js`, `custom_css`, and conditional `window.__edgeMount`.
  - **Does NOT inject** any CSS Reset (`Preflight`), Tailwind CSS, or Material Symbols / icon fonts for anonymous visitors (unless your theme explicitly bundles its own CSS/fonts via `global_assets.styles`). Always use inline SVG icons, text/Unicode glyphs, or self-hosted theme icon fonts.
  - **`hx-boost` Behavior**: The core does **NOT** auto-add `hx-boost="true"`. Themes opt in by placing `hx-boost="true"` on `<body>` (or navigation wrappers) in `templates/layout.html` (HTMX default swap target is `body`; runtime automatically enforces `hx-boost="false"` on `/admin*` links).
- **Primary Site Accent Variable**: When configured on the site, `--edge-primary` is injected before theme stylesheets under `:root` and `html.dark` (`style="color: var(--edge-primary, #fallback)"`).
- **Dark Mode Toggle (`window.toggleThemeMode()`) & Preload Selectors**: Root class `html.dark` and attribute `html[data-theme-mode="light" | "dark" | "system"]` are locked synchronously before first paint. Preload rules automatically apply `display: none !important` to inactive `.theme-icon-light`, `.theme-icon-dark`, and `.theme-icon-system` elements. `window.toggleThemeMode()` takes **no arguments**: when `color_schemes` declares both `'light'` and `'dark'` (default), it toggles `html.dark`, updates `html[data-theme-mode="light" | "dark"]`, persists `localStorage.edge_theme_mode`, and dispatches `edge:theme-change` (`{ mode, resolved }`); single-scheme themes lock to that scheme.
- **Client State (`window.__EDGE__` + `#edge-route-state` + Block Root Ownership)**:
  - `window.__EDGE__` exposes `{ site: { id, name, locale }, route: { path, type, params, targetId, requested_locale, resolved_locale, translation_fallback, has_translations }, color_schemes, powered_by, blocks }` (never exposing `custom_js`). `<script type="application/json" id="edge-route-state">` additionally carries `{ entity: { id, type, locale } | null, theme }`; across `hx-boost` navigations `visitor.js` syncs `window.__EDGE__` from `#edge-route-state`, updates `document.documentElement.lang` / `data-page-locale`, and dispatches `edge:page-leave`, `edge:page-enter`, and `edge:theme-change` events on `window`.
  - **Container Attribution (`data-block-id`)**: `renderBlockItem` injects `data-block-id="<id>"` directly onto the component template's first root HTML element (falling back to `<div data-block-id="<id>">...</div>` only if the output has no leading element). For components with `allow_custom_js: true`, `<script>window.__edgeMount(document.currentScript, ...)</script>` appends before the root element's closing tag, so `window.__edgeMount`'s `root` (`el.closest('[data-block-id],[data-edge-comp]') || el.parentElement`) points directly to that component root element.
- **Built-in Public Endpoints & Media Variants**:
  - **Static Search Index & API**: `GET /search-index.json` returns `{ generated_at, site_id, total, items }` where each `SearchIndexItem` is `{ id, type ('article' | 'page'), title, summary, tags, category, url, locale, published_at }` (excludes drafts, `private`, `password`, `api_only`, `noindex`; closed in internal mode). `GET /api/search?q=<query>&type=all|article|page&locale=...&page=1&limit=20` (`maxLimit=50`, 60/min IP rate-limited) returns `{ query, items: SearchIndexItem[], total, pagination }`.
  - **Media Adaptive Thumbnails**: `/content/*?w=480|960` or `?size=sm|md` serves pre-generated WebP variants (`w480` / `w960`) from R2 with zero-cost fallback to original (`X-Media-Variant`).
  - **Universal Form Endpoint (`POST /api/forms/submit` or `POST /api/forms/submit/:form_id`)**: Accepts JSON, `multipart/form-data`, or URL-encoded payloads (`<= 512 KB`, flat top-level fields e.g. `{ name, email, message, form_id?, _honeypot? }` or `{ form_id?, fields: { ... } }`; `_honeypot` triggers silent drop; 20/min/form IP burst limit; strips caller `webhookUrl`/`siteId`). Returns `{ success: true, data: { submissionId, forwarded, inboxSaved, success: true } }` or `{ success: false, error, code? }` on `400`/`403`/`413`/`429`.
- **Reading Progress Hook**: Any element matching `[data-edge-reading-progress]` or `#edge-reading-progress` receives automatic scroll-percentage inline `style.width` updates (`0%`–`100%`).
- **Powered-by Visibility**: When `powered_by.enabled === true`, templates (e.g. footer) must render a visible `<a href="{{powered_by.url}}">{{powered_by.label}}</a>`.
- **Scoped Component JS (`allow_custom_js: true`)**:
  - Written inside **block `props.custom_js` or `default_props.custom_js`** (do **NOT** embed `<script>` inside `template_html`, and do **NOT** handwrite `window.__edgeMount(...)` or `document.currentScript`—the renderer injects `<script>window.__edgeMount(document.currentScript, function(root, $, $$, onCleanup){ ... })</script>` automatically and runs `onCleanup` on `htmx:beforeCleanupElement`):
  ```javascript
  const btn = $('button[data-copy]');
  if (btn) {
    const onClick = () => navigator.clipboard?.writeText(location.href);
    btn.addEventListener('click', onClick);
    onCleanup(() => btn.removeEventListener('click', onClick));
  }
  ```
- **Global Scripts (`assets/js/main.js`) & HTMX Transitions**: Global theme scripts load with `defer`; because `hx-boost` swaps `<body>` without full reloads, initialize widgets on both **`DOMContentLoaded`** and **`htmx:afterSettle`** / **`htmx:load`** (using idempotent `data-*` guards).
- **Sandboxed Preview Compatibility (`sandbox="allow-scripts"` / `null` Origin)**:
  - **Wrap All Storage Access in `try/catch`**: Admin article preview runs inside a `srcdoc` `<iframe>` with `sandbox="allow-scripts"` (opaque `null` origin without `allow-same-origin`). Any bare call to `localStorage`, `sessionStorage`, or `document.cookie` throws a `SecurityError` and aborts downstream script execution (such as TOC or Mermaid/KaTeX initialization). Always wrap storage reads/writes in `try { ... } catch {}`.
  - **Self-Host Heavy Dependencies & Avoid Network-Dependent Init**: Visitor CSP enforces `script-src 'self'` (blocking external CDNs), and preview enforces `connect-src 'none'`. Bundle libraries such as **Mermaid** or **KaTeX** into local `/theme/<slug>/assets/` (which automatically serve `Access-Control-Allow-Origin: *` for `<script type="module">`, `import()`, and `@font-face`), and ensure initial widget setup does not hard-depend on `fetch`/`XHR` requests.
- **Theme Decoupling Anchors & CSS Custom Properties**: Content/article list cards should include `data-entity-id="{{id}}"` on the card root and an anonymous empty metadata slot `<span data-edge-slot="item-meta"></span>` so external WorkerBridge extensions can batch-hydrate badges during `edge:page-enter` without business-coupled markup. Theme stylesheets should also declare the 6 standard Shadow-DOM-penetrating variables in both `:root` and `.dark`: `--edge-bg`, `--edge-fg`, `--edge-muted`, `--edge-border`, `--edge-accent`, `--edge-radius`.
- **Delivery**: Output all files adhering to the directory layout above (`manifest.json`, optional `tokens.json`, `templates/layout.html`, `blocks/*.html`, `schemas/*.json`, `assets/*`). If the authoring environment supports archive downloads, package the directory directly into an importable `.zip` with `manifest.json` at the archive root (or inside a single top-level wrapper folder).
