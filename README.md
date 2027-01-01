<div align="center">

# walnut-edge-cms-community

**A lightweight, edge-native CMS built for Cloudflare Workers, D1, and R2.**

[English](./README.md) · [简体中文](./README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v1.0.1-brightgreen.svg)](https://github.com/Meirgoo/walnut-edge-cms-community/releases)
[![Runtime](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20R2-F38020.svg)](https://workers.cloudflare.com/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

[Website](https://walnut.meirgoo.com) · [Live Demo](https://walnut-demo.meirgoo.com) · [Issues](https://github.com/Meirgoo/walnut-edge-cms-community/issues)

</div>

> **Release (`v1.0.1`)**: Walnut Edge CMS Community Edition `v1.0.1` is now available (core `v1.0.1` / schema `v1.0.0` + incremental index migration `0004` / official `Univers` & `Folio` themes `v1.0.1`, with standalone `univers.zip` and `folio.zip` bundled for in-place theme upgrades).
>
> **Upgrade Notice (`v1.0.0` / `beta.3` / `beta.4` → `v1.0.1`)**: Existing instances can upgrade in place using `node deploy.mjs` (**Upgrade** mode, which automatically applies the idempotent `0004_v1_1_indexes.sql` index migration and preserves secrets/routes); upload the bundled `univers.zip` or `folio.zip` in **Admin → Themes** to upgrade existing themes in place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./repo_static/preview_dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./repo_static/preview.png">
  <img alt="Walnut Edge CMS Preview" src="./repo_static/preview.png">
</picture>

---

## What is Walnut Edge CMS?

`walnut-edge-cms-community` is an edge site-building tool deployed on Cloudflare Workers. Designed from the ground up for the Cloudflare edge ecosystem, it offers:

- **Edge-native, zero VPS maintenance**: Runs directly on Cloudflare Workers + D1 + R2 with a minimal memory footprint and millisecond-level responses, fitting comfortably within Cloudflare's free tier.
- **Multi-format content management**: Native support for long-form articles (Markdown, bidirectional links, multi-language), lightweight micro-content streams, and custom structured datasets (projects, reading lists, curated links, etc.).
- **Decoupled themes and data**: One-click theme switching via ZIP or Git import without losing content; built-in AI contracts allow external AI tools to generate compatible themes and pages directly.
- **Multi-site & Zero Trust security**: Host unlimited sites on a single Worker instance, with optional native Cloudflare Access protection for the admin console.

---

## Quick Start

### Prerequisites

- A [Cloudflare](https://dash.cloudflare.com/) account with Workers, D1, and R2 enabled
- Node.js `>= 20` installed locally
- Cloudflare Zero Trust Access *(optional; only required for the `cfa` security-hardened build — Free plan includes up to 50 users)*

### Step 1: Configure Cloudflare Access *(Only required for the `cfa` build; skip for the standard build)*

> By default, the standard `walnut-edge-cms-community-v1.0.1.tar.gz` release skips Cloudflare Access and deploys straight in Step 2 using a one-time setup password printed by `deploy.mjs`. If you prefer Cloudflare Zero Trust Access protection on `/admin/setup`, `/admin/auth/cf-access`, and `/admin/root/*`, download the **`cfa`** package (`walnut-edge-cms-community-cfa-v1.0.1.tar.gz`) from [Releases](https://github.com/Meirgoo/walnut-edge-cms-community/releases) and complete the steps below first.

1. Go to **Cloudflare Zero Trust → Access controls → Applications → Add an application → Self-hosted**.
2. Enter an application name, set **Public Hostname** to your site domain, and configure **ONLY** these 3 exact **Paths** (strictly NEVER block `/admin/*`, which would break `/admin/login` password login and admin AJAX calls):
   - `/admin/setup`
   - `/admin/auth/cf-access`
   - `/admin/root/*`
3. Under **Policies**, create a new policy with **Action** set to **Allow** *(do not select Bypass)*, add your email under Include rules, and **save** the application.
4. Copy your **AUD Tag (`CF_ACCESS_AUD`)**: The AUD is generated automatically after saving. Open the application → **Configure → Additional settings**, and copy the full **Application Audience (AUD) Tag** at the bottom.
5. Note your **Team Name (`CF_ACCESS_TEAM_NAME`)**: Check your team domain under **Settings → Custom Pages** (`<prefix>.cloudflareaccess.com`) and enter the prefix only (e.g., `myteam`).

### Step 2: Deploy via Release Package or Run Locally from Source

#### Option 1: One-Click Deployment via Release Package (Recommended)

Download and extract `walnut-edge-cms-community-v1.0.1.tar.gz` (or `walnut-edge-cms-community-cfa-v1.0.1.tar.gz` for Zero Trust Access) from [Releases](https://github.com/Meirgoo/walnut-edge-cms-community/releases), then run the zero-dependency interactive deployment wizard in the root directory:

```bash
node deploy.mjs          # Auto-detects system language (zh / en)
node deploy.mjs --lang=en
```

The wizard supports both **Fresh Install** and **Upgrade** modes (upgrading from `beta.3` / `beta.4` builds automatically reconciles schema changes to `1.0.0`), automatically verifying authentication, creating or reusing D1/R2 resources, preserving existing secrets, applying incremental database migrations, and syncing theme static assets.

#### Option 2: Local Development from Source

```bash
git clone https://github.com/Meirgoo/walnut-edge-cms-community.git
cd walnut-edge-cms-community
npm install

# Sync official Univers theme static assets to local R2
node scripts/sync-theme-assets.mjs --local

# Start local development server
npm run dev
```

> Direct production deployment from source has not been verified yet. For production deployments to Cloudflare, please use the Release package in Option 1.

### Step 3: Initialize & Start Customizing

Visit `https://your-domain/admin/setup` (enter the one-time setup password printed by `deploy.mjs` on the standard build, or pass Cloudflare Access verification first on the `cfa` build) to create your admin account and claim your default domain.

---

## License

This project is open-sourced under the [MIT License](./LICENSE).
