#!/usr/bin/env node
/**
 * Walnut Edge CMS - Interactive Cloudflare Deployment & Upgrade Wizard
 * Supports three modes:
 *   - fresh   (Clean Install): only allows a new Worker and blank D1/R2 resources; blocks if existing data is found.
 *   - upgrade (Upgrade Deploy): explicitly targets existing Worker/D1/R2, runs pending D1 incremental migrations,
 *     clears & re-pushes Workers Static Assets, and leaves R2 dynamic data (media & theme assets) untouched.
 *   - rebind  (New Worker -> Existing Storage): creates a new Worker bound to existing Walnut D1 & R2 without touching R2.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { syncThemesToR2, parseWranglerJsonc } from './sync-theme-assets.mjs';

const BASELINE_MIGRATIONS = new Set([
    '0001_initial_schema.sql',
    '0002_seed_initial_site.sql',
    '0003_seed_univers_theme.sql'
]);

function detectLocale() {
    const langArg = process.argv.find((a) => a.startsWith('--lang='));
    const raw = (
        (langArg ? langArg.slice('--lang='.length) : '') ||
        process.env.WALNUT_LANG ||
        process.env.LC_ALL ||
        process.env.LANG ||
        Intl.DateTimeFormat().resolvedOptions().locale ||
        'en'
    ).toLowerCase();
    return raw.startsWith('zh') ? 'zh' : 'en';
}

const LOCALE = detectLocale();

const I18N = {
    zh: {
        banner: '\n🌰 Walnut Edge CMS 交互式部署与升级向导 (Cloudflare Workers + D1 + R2)\n',
        missing_wrangler_json: '❌ 未在当前目录找到 wrangler.jsonc，请在解压后的发行包根目录运行 node deploy.mjs。',
        checking_auth: '🔍 正在检测 Cloudflare Wrangler 登录状态...',
        auth_ok: '✅ 已登录 Cloudflare 账号。',
        auth_missing: '⚠️ 当前尚未登录 Cloudflare，请先完成授权登录。',
        ask_login: '是否立即启动 `npx wrangler login` 进行登录？(Y/n): ',
        login_aborted: '❌ 已取消部署，请先手动执行 `npx wrangler login` 后重试。',
        mode_prompt: '\n🧭 请选择部署模式:\n  [1] 纯净安装 (仅允许新建 Worker 与全新空白 D1 / R2，存在数据直接阻断)\n  [2] 升级部署 (显式指定既有 Worker / D1 / R2，按需执行 D1 增量并重推 Assets，不动 R2 动态数据)\n  [3] 新建 Worker 关联已有存储 (创建新 Worker 并绑定既有 D1 / R2，不动既有数据)\n{extras}请输入编号 (默认 1): ',
        mode_fresh_selected: '🆕 当前模式：纯净安装 (Fresh Install)',
        mode_upgrade_selected: '♻️ 当前模式：升级部署 (Upgrade)',
        mode_rebind_selected: '🔗 当前模式：新建 Worker 关联已有存储 (Rebind)',
        ask_new_worker_name: '请输入新建 Worker 服务名称 (默认 {name}): ',
        ask_upgrade_worker_name: '请输入要升级的既有 Worker 服务名称 (默认 {name}): ',
        checking_worker: '🔍 正在检查 Worker "{name}" 状态...',
        worker_fresh_exists_blocked: '❌ 纯净安装阻断：Worker "{name}" 已存在于当前 Cloudflare 账号中。为避免覆盖既有服务或配置冲突，请更换新名称，或改用「升级部署」模式。',
        worker_fresh_unverified_blocked: '❌ 纯净安装阻断：无法验证 Worker "{name}" 在当前 Cloudflare 账号中的存在状态，为防止覆盖既有线上服务已拒绝继续。',
        worker_upgrade_missing_blocked: '❌ 操作阻断：当前账号中未找到既有 Worker "{name}"，请核对名称或改用「纯净安装」模式。',
        worker_upgrade_verified: '✅ 已确认既有 Worker: {name}',
        d1_scanning: '\n📦 正在查询账号下已有的 D1 数据库...',
        d1_ask_new_name: '请输入新建空白 D1 数据库名称 (默认 {name}): ',
        d1_fresh_blocked_non_blank: '❌ 纯净安装阻断：D1 数据库 "{name}" 已存在且非空（含数据表: {tables}）。纯净安装只允许空白 D1，禁止写入已有库。',
        d1_fresh_blocked_unverified: '❌ 纯净安装阻断：D1 数据库 "{name}" 已存在且无法确认是否为空，已拒绝继续。',
        d1_fresh_reused_blank: '✅ 已验证现有 D1 "{name}" 为完全空白库 ({id})，可用于纯净安装。',
        d1_creating: '🚀 正在创建 D1 数据库 "{name}"...',
        d1_created: '✅ 已创建并绑定空白 D1 数据库: {name} ({id})',
        d1_create_failed: '❌ 创建或解析 D1 数据库失败，请检查 Wrangler 权限或手动填写 wrangler.jsonc。',
        d1_upgrade_none: '❌ 操作阻断：当前账号下没有任何既有 D1 数据库可供关联。',
        d1_upgrade_select_prompt: '请选择要关联的既有 D1 数据库 (必须显式指定):\n{list}\n请输入编号 [1-{max}]: ',
        invalid_selection: '⚠️ 输入无效，请输入 1 到 {max} 之间的编号。',
        d1_upgrade_invalid_db: '❌ 操作阻断：所选 D1 数据库 "{name}" 不是已安装的 Walnut Edge CMS 库（缺少 system_meta 或 site_routes），已拒绝写入。',
        d1_upgrade_unreachable_db: '❌ 操作阻断：无法连接或查询远端 D1 数据库 "{name}"（{reason}），已拒绝写入。',
        d1_upgrade_linked: '✅ 已显式绑定既有 D1: {name} ({id}) [schema_version: {ver}, installed: {inst}]',
        d1_upgrade_check: '\n🗄️ 正在比对 D1 版本与增量迁移脚本 (远端: {remoteVer}, 目标: {targetVer})...',
        d1_upgrade_skip_uptodate: '✅ D1 结构已是最新版本，无待执行的增量脚本，跳过迁移。',
        d1_upgrade_skip_no_incremental: 'ℹ️ 远端 schema_version={remoteVer} 与目标 {targetVer} 不一致，但 migrations/ 中无未执行的增量脚本，跳过迁移。',
        d1_upgrade_warn_baseline_conflict: '⚠️ 检测到既有库已安装 Walnut Edge CMS，但 d1_migrations 缺少基线 0001~0003 记账；为避免 0003_seed_univers_theme.sql 重复写入报错，已跳过全量基线迁移（如需大版本重构请走导出 -> 纯净重建 -> 导入）。',
        d1_upgrade_applying_incremental: '🚀 检测到待执行的 D1 增量迁移脚本: {files}\n正在应用增量迁移 (`wrangler d1 migrations apply --remote`)...',
        d1_replication_checking: '🌐 正在检测并尝试为 D1 ({id}) 启用区域只读副本 (read_replication: auto)...',
        d1_replication_enabled: '✅ 已为 D1 开启区域只读副本 (read_replication: auto)，读请求将通过 Sessions API 自动路由至就近只读节点。',
        d1_replication_already_enabled: '✅ 当前 D1 已启用区域只读副本 (read_replication: auto)。',
        d1_replication_warn_unsupported: '⚠️ 未能在部署期启用 D1 区域只读副本（当前账号权限、套餐或 API 暂不支持，不影响部署；代码内 Sessions API 在单主库模式下完全兼容）：{reason}',
        r2_checking: '\n🪣 正在查询账号下已有的 R2 存储桶...',
        r2_ask_new_name: '请输入新建空白 {binding} R2 存储桶名称 (默认 {name}): ',
        r2_fresh_blocked_non_empty: '❌ 纯净安装阻断：R2 存储桶 "{name}" 已存在且非空（对象数: {count}）。纯净安装只允许空白 R2 桶。',
        r2_fresh_blocked_unverified: '❌ 纯净安装阻断：R2 存储桶 "{name}" 已存在且无法验证是否为空，已拒绝继续。',
        r2_fresh_reused_blank: '✅ 已验证现有 R2 桶 ({binding}): {name} 为空白桶，可用于纯净安装。',
        r2_creating: '🚀 正在创建 R2 存储桶 ({binding}): {name}...',
        r2_created: '✅ 已创建并绑定空白 R2 存储桶 ({binding}): {name}',
        r2_warn: '❌ 创建 R2 存储桶 "{name}" 失败（请确认账号已启用 R2 服务）: {msg}',
        r2_upgrade_none: '❌ 操作阻断：当前账号下没有任何既有 R2 存储桶可供关联。',
        r2_upgrade_select_prompt: '请显式指定既有 {binding} R2 存储桶:\n{list}\n请输入编号 [1-{max}]: ',
        r2_reused: '✅ 已显式绑定既有 R2 存储桶 ({binding}): {name}',
        r2_backup_single_prompt: '\n💾 检测到商业版备份桶 (BUCKET_BACKUP)，当前账号仅发现 1 个主 R2 桶。\n   输入新桶名将立即创建并绑定专用冷备桶（默认 {defaultName}，直接回车即创建；输入 skip 跳过暂不绑定）: ',
        r2_backup_multi_prompt: '\n💾 请配置商业版备份 R2 存储桶 (BUCKET_BACKUP):\n{list}\n输入编号 [1-{max}] 复用已有桶，输入 new 新建默认桶 ({defaultName}) 或 new:<桶名>，或输入 skip 跳过: ',
        r2_backup_skipped: '⏭️ 已跳过绑定 BUCKET_BACKUP（可在 Cloudflare 建桶并绑定 BUCKET_BACKUP 后重新关联；未绑定时冷备将回退主桶）。',
        pro_upgrade_cfa_notice: '\n============================================================\n⚠️ [商业版升级 CFA 提醒] 若本次是从社区标准版升级至商业版，请确认：\n   1) Worker 变量已手动配置 CF_ACCESS_TEAM_NAME 与 CF_ACCESS_AUD；\n   2) Cloudflare Zero Trust 已保护 /admin/setup、/admin/auth/cf-access 与 /admin/root/*（切勿封锁 /admin/*）；\n   3) 超级管理员需通过 Cloudflare Access 登录一次以完成身份绑定，方可修改商业授权或全局白标。\n============================================================',
        r2_syncing_themes: '\n🎨 正在初始化空白 R2 存储桶 ({name}) 的预置主题资源...',
        r2_sync_themes_ok: '✅ 已同步 {count} 个预置主题静态资源至 R2 (/theme/*)。',
        r2_sync_themes_warn: '⚠️ 预置主题资源上传 R2 失败，可稍后手动运行 `node sync-theme-assets.mjs --remote`: {msg}',
        r2_upgrade_untouched: '\n⏭️ 复用既有存储，跳过 R2 同步：R2（含多媒体与主题资产，包括预置主题）属于站点动态数据，保持原样不作任何覆盖或清理。',
        cf_access_disabled_info: '\n🛡️ 检测到社区标准版（未启用 Cloudflare Access），已跳过 Access 配置（开箱即用密码初始化与登录）。',
        cf_access_team_prompt: '\n🛡️ [可选] Cloudflare Zero Trust Access Team Name (当前: {cur}，如 myteam，留空跳过): ',
        cf_access_team_prompt_optional_keep: '\n🛡️ [可选] Cloudflare Zero Trust Access Team Name (当前: {cur}，直接回车保留当前值): ',
        cf_access_team_prompt_required: '\n🛡️ [必填] Cloudflare Zero Trust Access Team Name (如 myteam): ',
        cf_access_team_prompt_required_keep: '\n🛡️ [必填] Cloudflare Zero Trust Access Team Name (当前: {cur}，直接回车保留当前值): ',
        cf_access_aud_prompt: '🛡️ [必填] Cloudflare Access Application AUD Tag (当前: {cur}): ',
        cf_access_aud_missing: '⚠️ 未填写 CF_ACCESS_AUD，出于安全原因暂不启用 CF Access JWT 校验（可稍后补充后重部署）。',
        cf_access_enabled: '✅ 已启用生产环境 Cloudflare Access JWT 强验签 (Team: {team}, AUD: {aud})\n📌 请在 Cloudflare Zero Trust 中仅保护以下 3 个精确路径（严禁封锁 /admin/*，否则将导致密码登录与 AJAX 失效）：\n   1) /admin/setup\n   2) /admin/auth/cf-access\n   3) /admin/root/*',
        cf_access_pro_required: '❌ 商业版部署强制要求绑定 Cloudflare Zero Trust Access（必须配置 CF_ACCESS_TEAM_NAME 与 CF_ACCESS_AUD）。请前往 Cloudflare Zero Trust 创建 Self-hosted 应用并保护 /admin/setup、/admin/auth/cf-access、/admin/root/* 后重试。',
        cf_access_missing_warn: '⚠️ 未启用 CF Access：仅当需要零信任网关时才需配置 CF_ACCESS_TEAM_NAME 与 CF_ACCESS_AUD。',
        analytics_prompt: '\n📊 是否启用 Cloudflare Analytics Engine (PAGE_METRICS)？需先在 Cloudflare 控制台手动开通 Analytics Engine (y/N): ',
        analytics_skipped: '⏭️ 已跳过 Analytics Engine 绑定（已从本次部署配置中移除 analytics_engine_datasets）。',
        analytics_auto_fallback: '⚠️ 检测到当前账号尚未开通 Cloudflare Analytics Engine，正在自动移除 analytics_engine_datasets 并重试部署...',
        secret_checking: '\n🔐 正在检测 Worker 密钥 ({key})...',
        secret_preserved: '✅ 检测到已存在 {key}，已保留既有密钥（不会覆盖现有会话/令牌）。',
        secret_upgrade_conservative_skip: '⏭️ 升级部署保守策略：未检测到或无法读取远端 {key}，已保持原样，绝不自动生成或覆盖密钥。',
        secret_creating: '🔑 未检测到 {key}，已生成随机密钥，将在 Worker 首次上线后自动写入 Cloudflare Secrets...',
        vars_upgrade_preserved: '🛡️ 升级部署保守策略：跳过环境变量修改并附带 `--keep-vars`，完整保留线上既有环境变量配置。',
        secret_uploading: '\n🔑 正在写入新建 Worker 密钥 ({key})...',
        secret_created: '✅ 已安全写入 {key}。',
        secret_warn: '⚠️ 写入 {key} 失败，请手动执行 `npx wrangler secret put {key} --name {name}` 完成写入。',
        migrating: '\n🗄️ 正在执行远程 D1 数据库初始化迁移 (`wrangler d1 migrations apply --remote`)...',
        migrate_ok: '✅ 远程 D1 数据库迁移完成。',
        d1_aligning_maturity_col: '🔄 正在对齐历史字段 articles.maturity -> articles.progress ...',
        assets_purging_stale: '\n🧹 升级部署：正在清理本地残留旧静态文件并强制过期远端 Workers Static Assets (`--old-asset-ttl 0`)...',
        assets_pruned_local: '✅ 已清理 {count} 个不在新版本清单中的本地旧 ./public 文件。',
        subdomain_checking: '\n🌐 保守策略：正在同步远端 *.workers.dev 与预览链接开关...',
        subdomain_preserved: '✅ 已同步并保留远端路由开关：workers_dev={workersDev}, preview_urls={previewUrls}（不会擅自重开已关闭的默认路由）。',
        subdomain_explicit_kept: '✅ 已保留本地 wrangler.jsonc 中显式配置的路由开关：workers_dev={workersDev}。',
        subdomain_probe_failed_prompt: '⚠️ 无法自动读取远端 *.workers.dev 开关状态。若你已绑定自定义域名并手动关闭了默认路由，请选 Y 保持关闭；若仍通过 *.workers.dev 访问请选 n。\n是否在本次升级中禁用默认 *.workers.dev 路由？(y/N): ',
        deploying: '\n🚀 正在部署 Walnut Edge CMS 到 Cloudflare Workers...',
        deploy_ok: '\n🎉 部署完成！请访问上方输出的 *.workers.dev 地址（首次安装请打开 /admin/setup 完成建站初始化）。',
        upgrade_ok: '\n🎉 升级部署完成！新版本 Worker 与 Static Assets 已全量替换上线，D1 与 R2 动态数据已按策略处理。',
        rebind_ok: '\n🎉 关联部署完成！新 Worker 已绑定既有 D1 与 R2 存储上线，原静态与媒体资产保持完好。\n⚠️ 提示：新 Worker 已生成独立 SESSION_SECRET，原有登录会话将失效；库内加密配置（Webhook/API Token）需在后台重新保存或手动写入原 SESSION_SECRET。',
        nocfa_setup_banner: '\n============================================================\n🔐 一次性初始化密码（仅首次 /admin/setup 有效，请立即保存）：\n   {password}\n👉 请访问部署站点路径 /admin/setup 输入该凭证完成建站。\n============================================================',
        aborted: '\n❌ 部署过程已中断。'
    },
    en: {
        banner: '\n🌰 Walnut Edge CMS Interactive Deployment & Upgrade Wizard (Cloudflare Workers + D1 + R2)\n',
        missing_wrangler_json: '❌ wrangler.jsonc not found in current directory. Please run `node deploy.mjs` inside the extracted release root.',
        checking_auth: '🔍 Checking Cloudflare Wrangler authentication...',
        auth_ok: '✅ Authenticated with Cloudflare.',
        auth_missing: '⚠️ Not logged in to Cloudflare yet.',
        ask_login: 'Run `npx wrangler login` now? (Y/n): ',
        login_aborted: '❌ Deployment cancelled. Run `npx wrangler login` manually and try again.',
        mode_prompt: '\n🧭 Select deployment mode:\n  [1] Clean Install (only allows a new Worker and blank D1/R2; blocks if existing data is found)\n  [2] Upgrade Deploy (explicitly choose existing Worker/D1/R2, run incremental D1 migrations & replace Assets, leave R2 untouched)\n  [3] New Worker -> Existing Storage (create new Worker bound to existing D1/R2 without modifying R2 data)\n{extras}Enter choice (default 1): ',
        mode_fresh_selected: '🆕 Mode: Clean Install (Fresh)',
        mode_upgrade_selected: '♻️ Mode: Upgrade Deploy',
        mode_rebind_selected: '🔗 Mode: New Worker -> Existing Storage (Rebind)',
        ask_new_worker_name: 'Enter new Worker name (default {name}): ',
        ask_upgrade_worker_name: 'Enter existing Worker name to upgrade (default {name}): ',
        checking_worker: '🔍 Checking Worker "{name}"...',
        worker_fresh_exists_blocked: '❌ Clean install blocked: Worker "{name}" already exists on this Cloudflare account. Use a new name or switch to Upgrade mode.',
        worker_fresh_unverified_blocked: '❌ Clean install blocked: Could not verify whether Worker "{name}" already exists on this Cloudflare account; aborting to avoid overwriting an existing service.',
        worker_upgrade_missing_blocked: '❌ Operation blocked: Worker "{name}" was not found on this Cloudflare account. Verify the name or switch to Clean Install mode.',
        worker_upgrade_verified: '✅ Verified existing Worker: {name}',
        d1_scanning: '\n📦 Listing existing D1 databases...',
        d1_ask_new_name: 'Enter new blank D1 database name (default {name}): ',
        d1_fresh_blocked_non_blank: '❌ Clean install blocked: D1 database "{name}" already exists and is not blank (tables: {tables}). Only blank D1 is allowed.',
        d1_fresh_blocked_unverified: '❌ Clean install blocked: D1 database "{name}" already exists and could not be verified empty.',
        d1_fresh_reused_blank: '✅ Verified existing D1 "{name}" is completely blank ({id}); proceeding with clean install.',
        d1_creating: '🚀 Creating D1 database "{name}"...',
        d1_created: '✅ Created and bound blank D1 database: {name} ({id})',
        d1_create_failed: '❌ Failed to create or parse D1 database. Please check Wrangler permissions or edit wrangler.jsonc manually.',
        d1_upgrade_none: '❌ Operation blocked: no existing D1 databases found on this Cloudflare account.',
        d1_upgrade_select_prompt: 'Explicitly select the existing D1 database to bind:\n{list}\nEnter choice [1-{max}]: ',
        invalid_selection: '⚠️ Invalid selection. Enter a number between 1 and {max}.',
        d1_upgrade_invalid_db: '❌ Operation blocked: D1 database "{name}" is not an initialized Walnut Edge CMS database (missing system_meta or site_routes).',
        d1_upgrade_unreachable_db: '❌ Operation blocked: failed to query remote D1 database "{name}" ({reason}).',
        d1_upgrade_linked: '✅ Bound existing D1: {name} ({id}) [schema_version: {ver}, installed: {inst}]',
        d1_upgrade_check: '\n🗄️ Checking D1 schema version & pending migrations (remote: {remoteVer}, target: {targetVer})...',
        d1_upgrade_skip_uptodate: '✅ D1 schema is already up to date with no pending incremental migrations; skipping.',
        d1_upgrade_skip_no_incremental: 'ℹ️ Remote schema_version={remoteVer} differs from target {targetVer}, but no unapplied incremental scripts exist in migrations/; skipping.',
        d1_upgrade_warn_baseline_conflict: '⚠️ Existing Walnut DB has no baseline 0001~0003 records in d1_migrations; skipping baseline migrations to avoid 0003 seed collisions (use export -> clean rebuild -> import for major schema changes).',
        d1_upgrade_applying_incremental: '🚀 Pending incremental D1 migration(s): {files}\nApplying (`wrangler d1 migrations apply --remote`)...',
        d1_replication_checking: '🌐 Checking and enabling regional D1 Read Replication (read_replication: auto) for {id}...',
        d1_replication_enabled: '✅ Enabled D1 Read Replication (read_replication: auto); read queries via Sessions API will route to nearest replicas.',
        d1_replication_already_enabled: '✅ D1 Read Replication is already enabled (read_replication: auto).',
        d1_replication_warn_unsupported: '⚠️ Could not enable D1 Read Replication during deploy (account plan/permissions or API unsupported; safe to ignore, Sessions API stays compatible): {reason}',
        r2_checking: '\n🪣 Listing existing R2 buckets...',
        r2_ask_new_name: 'Enter new blank {binding} R2 bucket name (default {name}): ',
        r2_fresh_blocked_non_empty: '❌ Clean install blocked: R2 bucket "{name}" already exists and is non-empty (objects: {count}). Clean install requires a blank bucket.',
        r2_fresh_blocked_unverified: '❌ Clean install blocked: R2 bucket "{name}" already exists and emptiness could not be verified.',
        r2_fresh_reused_blank: '✅ Verified existing R2 bucket ({binding}): {name} is empty; proceeding with clean install.',
        r2_creating: '🚀 Creating R2 bucket ({binding}): {name}...',
        r2_created: '✅ Created and bound blank R2 bucket ({binding}): {name}',
        r2_warn: '❌ Failed to create R2 bucket "{name}" (ensure R2 is enabled on your Cloudflare account): {msg}',
        r2_upgrade_none: '❌ Operation blocked: no existing R2 buckets found on this Cloudflare account.',
        r2_upgrade_select_prompt: 'Explicitly select existing {binding} R2 bucket:\n{list}\nEnter choice [1-{max}]: ',
        r2_reused: '✅ Bound existing R2 bucket ({binding}): {name}',
        r2_backup_single_prompt: '\n💾 Pro edition supports dedicated backup bucket (BUCKET_BACKUP), while only 1 primary bucket exists.\n   Enter a new bucket name to create now (default {defaultName}, Enter to create, or "skip" to skip): ',
        r2_backup_multi_prompt: '\n💾 Configure Pro backup R2 bucket (BUCKET_BACKUP):\n{list}\nEnter [1-{max}] to reuse, "new" / "new:<name>" to create (default {defaultName}), or "skip" to skip: ',
        r2_backup_skipped: '⏭️ Skipped BUCKET_BACKUP binding (snapshots fall back to primary BUCKET until a dedicated BUCKET_BACKUP is attached).',
        pro_upgrade_cfa_notice: '\n============================================================\n⚠️ [Pro Upgrade CFA Notice] If upgrading from a Community Edition without CFA, make sure:\n   1) Worker vars include CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD;\n   2) Cloudflare Zero Trust protects /admin/setup, /admin/auth/cf-access, and /admin/root/* (never block /admin/*);\n   3) Superadmin logs in once via Cloudflare Access on /admin/login to bind their identity before saving commercial license/whitelabel.\n============================================================',
        r2_syncing_themes: '\n🎨 Initializing blank R2 bucket ({name}) with preset theme assets...',
        r2_sync_themes_ok: '✅ Uploaded {count} preset theme asset(s) to R2 (/theme/*).',
        r2_sync_themes_warn: '⚠️ Failed to upload preset theme assets to R2; run `node sync-theme-assets.mjs --remote` manually: {msg}',
        r2_upgrade_untouched: '\n⏭️ Reusing existing storage, skipping R2 sync: R2 (media & theme assets, including preset themes) holds dynamic site data and is left untouched.',
        cf_access_disabled_info: '\n🛡️ Standard community build detected (Cloudflare Access not enabled); skipping Access setup (password init & login work out of the box).',
        cf_access_team_prompt: '\n🛡️ [Optional] Cloudflare Zero Trust Access Team Name (current: {cur}, e.g. myteam, Enter to skip): ',
        cf_access_team_prompt_optional_keep: '\n🛡️ [Optional] Cloudflare Zero Trust Access Team Name (current: {cur}, Enter to keep current): ',
        cf_access_team_prompt_required: '\n🛡️ [Required] Cloudflare Zero Trust Access Team Name (e.g. myteam): ',
        cf_access_team_prompt_required_keep: '\n🛡️ [Required] Cloudflare Zero Trust Access Team Name (current: {cur}, Enter to keep current): ',
        cf_access_aud_prompt: '🛡️ [Required] Cloudflare Access Application AUD Tag (current: {cur}): ',
        cf_access_aud_missing: '⚠️ CF_ACCESS_AUD is missing; skipping CF Access JWT verification for safety.',
        cf_access_enabled: '✅ Enabled production Cloudflare Access JWT verification (Team: {team}, AUD: {aud})\n📌 Protect ONLY these 3 exact paths in Cloudflare Zero Trust Access (never block /admin/* or password login/AJAX will fail):\n   1) /admin/setup\n   2) /admin/auth/cf-access\n   3) /admin/root/*',
        cf_access_pro_required: '❌ Pro edition deployment requires Cloudflare Zero Trust Access (both CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD are required). Create a Self-hosted Access app protecting /admin/setup, /admin/auth/cf-access, and /admin/root/*, then retry.',
        cf_access_missing_warn: '⚠️ CF Access not configured (optional unless using Zero Trust Access).',
        analytics_prompt: '\n📊 Enable Cloudflare Analytics Engine (PAGE_METRICS)? Requires Analytics Engine enabled in Cloudflare Dashboard (y/N): ',
        analytics_skipped: '⏭️ Skipped Analytics Engine binding (removed analytics_engine_datasets from deployment config).',
        analytics_auto_fallback: '⚠️ Cloudflare Analytics Engine is not enabled on this account; removing analytics_engine_datasets and retrying deploy...',
        secret_checking: '\n🔐 Checking Worker secret ({key})...',
        secret_preserved: '✅ Existing {key} detected and preserved (sessions/tokens remain valid).',
        secret_upgrade_conservative_skip: '⏭️ Upgrade conservative policy: remote {key} not confirmed or unavailable; left untouched and never overwritten.',
        secret_creating: '🔑 {key} not found. Generated a random secret; it will be uploaded right after the Worker deploys...',
        vars_upgrade_preserved: '🛡️ Upgrade conservative policy: skipping vars prompts and passing `--keep-vars` to preserve existing remote environment variables.',
        secret_uploading: '\n🔐 Uploading new Worker secret ({key})...',
        secret_created: '✅ Uploaded {key} to Cloudflare Secrets.',
        secret_warn: '⚠️ Could not upload {key}. Please run `npx wrangler secret put {key} --name {name}` manually.',
        migrating: '\n🗄️ Applying initial remote D1 migrations (`wrangler d1 migrations apply --remote`)...',
        migrate_ok: '✅ Remote D1 migrations applied.',
        d1_aligning_maturity_col: '🔄 Aligning legacy column articles.maturity -> articles.progress ...',
        assets_purging_stale: '\n🧹 Upgrade: clearing stale local static files and expiring old remote Workers Static Assets (`--old-asset-ttl 0`)...',
        assets_pruned_local: '✅ Removed {count} stale local ./public file(s) absent from the release manifest.',
        subdomain_checking: '\n🌐 Conservative policy: checking remote *.workers.dev & preview URL settings...',
        subdomain_preserved: '✅ Preserved remote route toggles: workers_dev={workersDev}, preview_urls={previewUrls} (disabled routes stay off).',
        subdomain_explicit_kept: '✅ Kept explicit local wrangler.jsonc setting: workers_dev={workersDev}.',
        subdomain_probe_failed_prompt: '⚠️ Could not detect remote *.workers.dev state automatically. If you bound custom domains and disabled workers.dev manually, enter Y to keep it off.\nDisable default *.workers.dev route for this upgrade? (y/N): ',
        deploying: '\n🚀 Deploying Walnut Edge CMS to Cloudflare Workers...',
        deploy_ok: '\n🎉 Clean install complete! Visit the *.workers.dev URL printed above (open /admin/setup for initial site setup).',
        upgrade_ok: '\n🎉 Upgrade deploy complete! Worker code and Static Assets replaced; D1 and R2 handled safely.',
        rebind_ok: '\n🎉 Rebind deploy complete! New Worker attached to existing D1 & R2 storage; existing assets untouched.\n⚠️ Note: A new SESSION_SECRET was generated for this Worker—prior login sessions are invalidated, and stored encrypted credentials (Webhook/API Token) must be re-saved in Admin or updated with the original SESSION_SECRET.',
        nocfa_setup_banner: '\n============================================================\n🔐 One-Time Setup Password (valid only for initial /admin/setup):\n   {password}\n👉 Open /admin/setup on your deployed URL and enter this credential.\n============================================================',
        aborted: '\n❌ Deployment aborted.'
    }
};

export { LOCALE };

export function msg(key, vars = {}) {
    let text = I18N[LOCALE][key] || I18N.en[key] || key;
    for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
}

export function normalizeDeployMode(rawInput, extraModes = []) {
    const clean = String(rawInput || '').trim().toLowerCase();
    if (!clean || clean === '1' || clean === 'fresh') return 'fresh';
    if (clean === '2' || clean === 'upgrade') return 'upgrade';
    if (clean === '3' || clean === 'rebind') return 'rebind';
    for (const extra of extraModes) {
        if (!extra || !extra.key) continue;
        if (clean === extra.key || (Array.isArray(extra.aliases) && extra.aliases.includes(clean))) {
            return extra.key;
        }
    }
    return 'fresh';
}

export function buildDeployModeBehavior(mode) {
    if (mode === 'upgrade') {
        return { isUpgrade: true, isRebind: false, workerMustExist: true, storageMustExist: true, preserveRemoteConfig: true };
    }
    if (mode === 'rebind') {
        return { isUpgrade: false, isRebind: true, workerMustExist: false, storageMustExist: true, preserveRemoteConfig: false };
    }
    return { isUpgrade: false, isRebind: false, workerMustExist: false, storageMustExist: false, preserveRemoteConfig: false };
}

export function filterWranglerR2Buckets(wranglerConfig, { includeBackupBucket = false } = {}) {
    if (!wranglerConfig || !Array.isArray(wranglerConfig.r2_buckets)) return [];
    if (includeBackupBucket) return wranglerConfig.r2_buckets;
    wranglerConfig.r2_buckets = wranglerConfig.r2_buckets.filter((b) => b?.binding !== 'BUCKET_BACKUP');
    return wranglerConfig.r2_buckets;
}

export function shouldShowNoCfaSetupBanner({ deployMode, cfaEnabled, wranglerConfig, pendingRandomSecret, secretUploaded, existingInstalled }) {
    if (deployMode === 'upgrade') return false;
    if (existingInstalled) return false;
    const resolvedCfa = typeof cfaEnabled === 'boolean'
        ? cfaEnabled
        : (wranglerConfig?.vars?.CF_ACCESS_MODE !== 'disabled');
    return Boolean(!resolvedCfa && pendingRandomSecret && secretUploaded);
}

export function parseWranglerJsonOutput(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        const arrIdx = text.indexOf('[');
        const objIdx = text.indexOf('{');
        const startIdx = (arrIdx >= 0 && objIdx >= 0) ? Math.min(arrIdx, objIdx) : Math.max(arrIdx, objIdx);
        if (startIdx < 0) return null;
        const closeChar = text[startIdx] === '[' ? ']' : '}';
        let endIdx = text.lastIndexOf(closeChar);
        while (endIdx >= startIdx) {
            try {
                return JSON.parse(text.slice(startIdx, endIdx + 1));
            } catch {
                endIdx = text.lastIndexOf(closeChar, endIdx - 1);
            }
        }
        return null;
    }
}

export function detectTargetSchemaVersion(rootDir = process.cwd()) {
    const seedPath = path.join(rootDir, 'migrations/0002_seed_initial_site.sql');
    if (fs.existsSync(seedPath)) {
        const sql = fs.readFileSync(seedPath, 'utf8');
        const m = sql.match(/'schema_version'\s*,\s*'([^']+)'/);
        if (m) return m[1];
    }
    const verPath = path.join(rootDir, 'src/engine/version.ts');
    if (fs.existsSync(verPath)) {
        const ts = fs.readFileSync(verPath, 'utf8');
        const m = ts.match(/WALNUT_SCHEMA_VERSION\s*=\s*['"]([^'"]+)['"]/);
        if (m) return m[1];
    }
    return '';
}

export function resolveIncrementalPlan({
    localMigrations = [],
    appliedMigrations = [],
    remoteSchemaVersion = '',
    targetSchemaVersion = '',
    installed = false
}) {
    const appliedSet = new Set(appliedMigrations);
    const pendingMigrations = localMigrations
        .filter((f) => f && f.endsWith('.sql') && !appliedSet.has(f))
        .sort();

    if (pendingMigrations.length === 0) {
        if (!targetSchemaVersion || !remoteSchemaVersion || remoteSchemaVersion === targetSchemaVersion) {
            return { action: 'skip_uptodate', pendingMigrations: [] };
        }
        return { action: 'skip_no_incremental', pendingMigrations: [] };
    }

    const touchesBaselineSeed = pendingMigrations.some((f) => BASELINE_MIGRATIONS.has(f));
    const pendingIncremental = pendingMigrations.filter((f) => !BASELINE_MIGRATIONS.has(f));
    if (installed && touchesBaselineSeed) {
        if (pendingIncremental.length > 0) {
            return {
                action: 'apply_incremental_without_baseline',
                pendingMigrations: pendingIncremental,
                skippedBaseline: pendingMigrations.filter((f) => BASELINE_MIGRATIONS.has(f))
            };
        }
        return { action: 'warn_baseline_conflict', pendingMigrations };
    }

    return { action: 'apply', pendingMigrations };
}

export function readReleaseManifest(rootDir = process.cwd()) {
    const manifestPath = path.join(rootDir, '.walnut-release-manifest.json');
    if (!fs.existsSync(manifestPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
        return null;
    }
}

export function resolvePackageCfaEnabled({ requireCFA = false, rootDir = process.cwd(), wranglerConfig = null } = {}) {
    if (requireCFA === true) return true;
    const manifest = readReleaseManifest(rootDir);
    if (manifest && typeof manifest.cfaEnabled === 'boolean') {
        return manifest.cfaEnabled;
    }
    if (wranglerConfig?.vars?.CF_ACCESS_MODE === 'disabled') {
        return false;
    }
    return true;
}

export function pruneStalePublicAssets(rootDir = process.cwd()) {
    const publicDir = path.join(rootDir, 'public');
    const manifest = readReleaseManifest(rootDir);
    if (!manifest || !fs.existsSync(publicDir)) {
        return { prunedCount: 0 };
    }
    if (!Array.isArray(manifest.publicFiles)) {
        return { prunedCount: 0 };
    }
    const allowed = new Set(manifest.publicFiles.map((p) => String(p).replace(/\\/g, '/')));
    let prunedCount = 0;

    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
                if (fs.readdirSync(full).length === 0) {
                    fs.rmdirSync(full);
                }
            } else if (entry.isFile()) {
                const rel = path.relative(publicDir, full).split(path.sep).join('/');
                if (!allowed.has(rel)) {
                    fs.unlinkSync(full);
                    prunedCount++;
                }
            }
        }
    };
    walk(publicDir);
    return { prunedCount };
}

export function buildUpgradeDeployArgs() {
    // Immediately expire previous static assets and preserve all remote Worker plain vars untouched.
    return ['deploy', '--old-asset-ttl', '0', '--keep-vars'];
}

export function resolveSecretAction({ isUpgrade = false, workerExists = false, secretListOk = false, hasSecret = false }) {
    // Never overwrite or rotate SESSION_SECRET on upgrades or when targeting an existing Worker.
    if (isUpgrade || workerExists === true) {
        return hasSecret ? 'preserve' : 'skip_conservative';
    }
    return (secretListOk && hasSecret) ? 'preserve' : 'create';
}

export function parseAccountIdsFromWhoami(whoamiRaw, preferredAccountId = '') {
    const ids = [];
    const pushId = (val) => {
        const clean = String(val || '').trim();
        if (clean && !ids.includes(clean)) {
            ids.push(clean);
        }
    };
    pushId(preferredAccountId);
    const parsed = typeof whoamiRaw === 'string' ? parseWranglerJsonOutput(whoamiRaw) : whoamiRaw;
    if (parsed && Array.isArray(parsed.accounts)) {
        for (const acc of parsed.accounts) {
            pushId(acc?.id);
        }
    }
    return ids;
}

export function buildCloudflareAuthHeaders(authPayload) {
    if (!authPayload || typeof authPayload !== 'object') return null;
    if ((authPayload.type === 'oauth' || authPayload.type === 'api_token') && authPayload.token) {
        return { Authorization: `Bearer ${authPayload.token}` };
    }
    if (authPayload.type === 'api_key' && authPayload.key && authPayload.email) {
        return {
            'X-Auth-Key': String(authPayload.key),
            'X-Auth-Email': String(authPayload.email)
        };
    }
    return null;
}

export function applyUpgradeSubdomainConfig(wranglerConfig, remoteState) {
    if (!wranglerConfig || typeof wranglerConfig !== 'object' || !remoteState || typeof remoteState !== 'object') {
        return { changed: false, workersDev: wranglerConfig?.workers_dev, previewUrls: wranglerConfig?.preview_urls };
    }
    let changed = false;
    // Populate omitted toggles from remote state so `wrangler deploy` never silently re-enables disabled *.workers.dev routes.
    if (typeof wranglerConfig.workers_dev !== 'boolean' && typeof remoteState.enabled === 'boolean') {
        wranglerConfig.workers_dev = remoteState.enabled;
        changed = true;
    }
    const remotePreviews = typeof remoteState.previews_enabled === 'boolean'
        ? remoteState.previews_enabled
        : remoteState.previewsEnabled;
    if (typeof wranglerConfig.preview_urls !== 'boolean' && typeof remotePreviews === 'boolean') {
        wranglerConfig.preview_urls = remotePreviews;
        changed = true;
    }
    return {
        changed,
        workersDev: wranglerConfig.workers_dev,
        previewUrls: wranglerConfig.preview_urls
    };
}

export function assertFreshWorkerAvailable(workerStatus, workerName) {
    if (workerStatus?.exists === true) {
        throw new Error(msg('worker_fresh_exists_blocked', { name: workerName }));
    }
    if (workerStatus?.exists !== false) {
        throw new Error(msg('worker_fresh_unverified_blocked', { name: workerName }));
    }
}

export function assertUpgradeWorkerExists(workerStatus, workerName) {
    if (workerStatus?.exists !== true) {
        throw new Error(msg('worker_upgrade_missing_blocked', { name: workerName }));
    }
}

export function assertFreshD1Blank(d1State, dbName) {
    if (!d1State || !d1State.reachable) {
        throw new Error(msg('d1_fresh_blocked_unverified', { name: dbName }));
    }
    if (!d1State.isBlank) {
        throw new Error(msg('d1_fresh_blocked_non_blank', {
            name: dbName,
            tables: (d1State.tables || []).slice(0, 6).join(', ')
        }));
    }
}

export function assertUpgradeD1Valid(d1State, dbName) {
    if (!d1State || !d1State.reachable) {
        throw new Error(msg('d1_upgrade_unreachable_db', {
            name: dbName,
            reason: d1State?.error || 'wrangler d1 execute failed'
        }));
    }
    if (!d1State.hasSystemMeta || !d1State.hasSiteRoutes) {
        throw new Error(msg('d1_upgrade_invalid_db', { name: dbName }));
    }
}

export function assertFreshR2Blank(r2Info, bucketName) {
    if (!r2Info || !r2Info.reachable) {
        throw new Error(msg('r2_fresh_blocked_unverified', { name: bucketName }));
    }
    if (!r2Info.isEmpty) {
        throw new Error(msg('r2_fresh_blocked_non_empty', {
            name: bucketName,
            count: r2Info.objectCount
        }));
    }
}

export function captureWrangler(args, opts = {}) {
    return spawnSync('npx', ['wrangler', ...args], {
        cwd: opts.cwd || process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

export function runWranglerCapture(args, opts = {}) {
    return execFileSync('npx', ['wrangler', ...args], {
        cwd: opts.cwd || process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

export function runWranglerInteractive(args, inputStr, opts = {}) {
    const res = spawnSync('npx', ['wrangler', ...args], {
        cwd: opts.cwd || process.cwd(),
        stdio: inputStr !== undefined ? ['pipe', 'inherit', 'inherit'] : 'inherit',
        input: inputStr,
        encoding: 'utf8'
    });
    if (res.status !== 0) {
        throw new Error(`wrangler ${args.join(' ')} exited with code ${res.status}`);
    }
}

export function inspectWorkerExists(workerName) {
    const res = captureWrangler(['deployments', 'list', '--name', workerName, '--json']);
    if (res.status === 0) {
        return { exists: true };
    }
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (/10007|does not exist|could not find|not found/i.test(combined)) {
        return { exists: false };
    }
    const secRes = captureWrangler(['secret', 'list', '--name', workerName, '--json']);
    if (secRes.status === 0) return { exists: true };
    const secCombined = `${secRes.stdout || ''}\n${secRes.stderr || ''}`;
    if (/10007|does not exist|could not find|not found/i.test(secCombined)) {
        return { exists: false };
    }
    return { exists: null, error: combined.trim() };
}

export function resolveCloudflareApiContext(configAccountId = '') {
    let authHeaders = null;
    if (process.env.CLOUDFLARE_API_TOKEN) {
        authHeaders = buildCloudflareAuthHeaders({ type: 'api_token', token: process.env.CLOUDFLARE_API_TOKEN });
    } else if (process.env.CLOUDFLARE_API_KEY && process.env.CLOUDFLARE_EMAIL) {
        authHeaders = buildCloudflareAuthHeaders({
            type: 'api_key',
            key: process.env.CLOUDFLARE_API_KEY,
            email: process.env.CLOUDFLARE_EMAIL
        });
    } else {
        const tokRes = captureWrangler(['auth', 'token', '--json']);
        if (tokRes.status === 0) {
            authHeaders = buildCloudflareAuthHeaders(parseWranglerJsonOutput(tokRes.stdout));
        }
    }
    if (!authHeaders) return null;

    const preferredAccountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || configAccountId || '';
    const whoamiRes = captureWrangler(['whoami', '--json']);
    const accountIds = parseAccountIdsFromWhoami(whoamiRes.status === 0 ? whoamiRes.stdout : '', preferredAccountId);
    return { authHeaders, accountIds };
}

export async function enableD1ReadReplicationIfSupported(databaseId, options = {}) {
    const dbId = String(databaseId || '').trim();
    if (!dbId) {
        return { ok: false, status: 'skipped', reason: 'missing database_id' };
    }

    const fetchImpl = options.fetchImpl || fetch;
    const ctx = (options.authHeaders && Array.isArray(options.accountIds))
        ? { authHeaders: options.authHeaders, accountIds: options.accountIds }
        : resolveCloudflareApiContext(options.configAccountId || '');
    if (!ctx || !ctx.authHeaders || ctx.accountIds.length === 0) {
        return { ok: false, status: 'unavailable', reason: 'missing Cloudflare API credentials or account ID' };
    }

    let lastReason = 'unknown error';
    for (const accountId of ctx.accountIds) {
        const dbUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(dbId)}`;
        try {
            const getResp = await fetchImpl(dbUrl, {
                method: 'GET',
                headers: ctx.authHeaders,
                signal: AbortSignal.timeout(8000)
            });
            if (!getResp.ok) {
                lastReason = `GET HTTP ${getResp.status}`;
                continue;
            }
            const getBody = await getResp.json().catch(() => null);
            const currentMode = getBody?.result?.read_replication?.mode;
            if (currentMode === 'auto') {
                return { ok: true, status: 'already_enabled', mode: 'auto', accountId };
            }

            const putResp = await fetchImpl(dbUrl, {
                method: 'PUT',
                headers: {
                    ...ctx.authHeaders,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ read_replication: { mode: 'auto' } }),
                signal: AbortSignal.timeout(8000)
            });
            const putBody = await putResp.json().catch(() => null);
            if (putResp.ok && putBody?.success) {
                return {
                    ok: true,
                    status: 'enabled',
                    mode: putBody?.result?.read_replication?.mode || 'auto',
                    accountId
                };
            }
            const errMsg = putBody?.errors?.[0]?.message || `PUT HTTP ${putResp.status}`;
            lastReason = errMsg;
        } catch (err) {
            lastReason = err?.message || String(err);
        }
    }

    return { ok: false, status: 'unsupported', reason: lastReason };
}

export async function fetchRemoteWorkerSubdomain(workerName, configAccountId) {
    const ctx = resolveCloudflareApiContext(configAccountId);
    if (!ctx) return { ok: false };

    for (const accountId of ctx.accountIds) {
        try {
            const resp = await fetch(
                `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`,
                { headers: ctx.authHeaders, signal: AbortSignal.timeout(8000) }
            );
            if (!resp.ok) continue;
            const body = await resp.json();
            if (body?.success && body?.result && typeof body.result.enabled === 'boolean') {
                return {
                    ok: true,
                    enabled: body.result.enabled,
                    previewsEnabled: typeof body.result.previews_enabled === 'boolean' ? body.result.previews_enabled : undefined
                };
            }
        } catch {
            // Try next candidate account if multi-account or transient network error occurs.
        }
    }
    return { ok: false };
}

function runRemoteD1Sql(dbName, sql) {
    // Run from tmpdir so Wrangler resolves the remote DB by name without choking on an uninitialized local wrangler.jsonc (empty database_id).
    const res = captureWrangler(
        ['d1', 'execute', dbName, '--remote', '--json', '--yes', '--command', sql],
        { cwd: os.tmpdir() }
    );
    if (res.status !== 0) {
        const errText = `${res.stderr || ''}\n${res.stdout || ''}`.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
        return { ok: false, results: null, error: errText || `exit ${res.status}` };
    }
    const parsed = parseWranglerJsonOutput(res.stdout);
    if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].results)) {
        return { ok: true, results: parsed[0].results, error: '' };
    }
    return { ok: false, results: null, error: 'unexpected JSON output from wrangler d1 execute' };
}

export function inspectD1State(dbName) {
    const tableQuery = runRemoteD1Sql(
        dbName,
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_cf_KV' ORDER BY name"
    );
    if (!tableQuery.ok || !tableQuery.results) {
        return {
            reachable: false,
            error: tableQuery.error || 'query failed',
            tables: [],
            isBlank: false,
            hasSystemMeta: false,
            hasSiteRoutes: false,
            installed: false,
            schemaVersion: '',
            appliedMigrations: []
        };
    }
    const tables = tableQuery.results.map((r) => String(r?.name || '')).filter(Boolean);
    const hasSystemMeta = tables.includes('system_meta');
    const hasSiteRoutes = tables.includes('site_routes');
    const hasMigrationsTable = tables.includes('d1_migrations');

    let installed = false;
    let schemaVersion = '';
    if (hasSystemMeta) {
        const metaQuery = runRemoteD1Sql(dbName, "SELECT key, value FROM system_meta WHERE key IN ('installed','schema_version')");
        for (const r of metaQuery.results || []) {
            if (r?.key === 'installed' && r?.value === 'true') installed = true;
            if (r?.key === 'schema_version') schemaVersion = String(r?.value || '');
        }
    }

    let appliedMigrations = [];
    if (hasMigrationsTable) {
        const migQuery = runRemoteD1Sql(dbName, 'SELECT name FROM d1_migrations ORDER BY id ASC');
        appliedMigrations = (migQuery.results || []).map((r) => String(r?.name || '')).filter(Boolean);
    }

    let articlesHasLegacyMaturity = false;
    if (tables.includes('articles')) {
        const colsQuery = runRemoteD1Sql(dbName, 'PRAGMA table_info(articles)');
        const colNames = new Set((colsQuery.results || []).map((c) => String(c?.name || '').toLowerCase()));
        articlesHasLegacyMaturity = colNames.has('maturity') && !colNames.has('progress');
    }

    return {
        reachable: true,
        error: '',
        tables,
        isBlank: tables.length === 0,
        hasSystemMeta,
        hasSiteRoutes,
        installed,
        schemaVersion,
        appliedMigrations,
        articlesHasLegacyMaturity
    };
}

function inspectR2BucketObjects(bucketName) {
    const res = captureWrangler(['r2', 'bucket', 'info', bucketName, '--json']);
    if (res.status !== 0) {
        return { reachable: false, objectCount: -1, isEmpty: false };
    }
    const info = parseWranglerJsonOutput(res.stdout);
    if (!info || typeof info !== 'object') {
        return { reachable: false, objectCount: -1, isEmpty: false };
    }
    const countRaw = info.object_count ?? info.objects ?? info.metrics?.published?.objectCount;
    const sizeRaw = info.payload_size ?? info.storage_size ?? info.metrics?.published?.payloadSize ?? 0;
    const objectCount = Number(countRaw);
    const storageSize = Number(sizeRaw);
    if (!Number.isFinite(objectCount)) {
        return { reachable: false, objectCount: -1, isEmpty: false };
    }
    return {
        reachable: true,
        objectCount,
        isEmpty: objectCount === 0 && (!Number.isFinite(storageSize) || storageSize === 0)
    };
}

export async function promptExplicitChoice(rl, promptText, max) {
    while (true) {
        const raw = (await rl.question(promptText)).trim();
        const idx = Number.parseInt(raw, 10);
        if (Number.isFinite(idx) && idx >= 1 && idx <= max) {
            return idx - 1;
        }
        console.warn(msg('invalid_selection', { max }));
    }
}

export async function ensureWranglerLogin(rl) {
    console.log(msg('checking_auth'));
    let authed = false;
    try {
        const whoami = runWranglerCapture(['whoami']);
        if (whoami && !/not authenticated|please run.*login/i.test(whoami)) {
            authed = true;
        }
    } catch {
        authed = false;
    }

    if (authed) {
        console.log(msg('auth_ok'));
        return;
    }
    console.log(msg('auth_missing'));
    const ans = (await rl.question(msg('ask_login'))).trim().toLowerCase();
    if (ans === 'n' || ans === 'no') {
        console.error(msg('login_aborted'));
        process.exit(1);
    }
    runWranglerInteractive(['login']);
}

export function listRemoteD1s() {
    try {
        const parsed = parseWranglerJsonOutput(runWranglerCapture(['d1', 'list', '--json']));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function listRemoteR2Buckets() {
    const existingBuckets = new Set();
    try {
        const parsedR2 = parseWranglerJsonOutput(runWranglerCapture(['r2', 'bucket', 'list', '--json']));
        if (Array.isArray(parsedR2)) {
            for (const b of parsedR2) {
                if (b?.name) existingBuckets.add(b.name);
            }
        }
    } catch {
        try {
            const txtR2 = runWranglerCapture(['r2', 'bucket', 'list']);
            for (const m of txtR2.matchAll(/name:\s*([^\s\n]+)/gi)) {
                existingBuckets.add(m[1]);
            }
        } catch {}
    }
    return existingBuckets;
}

export async function selectExistingD1(rl, existingD1s) {
    if (existingD1s.length === 0) {
        throw new Error(msg('d1_upgrade_none'));
    }
    const listText = existingD1s
        .map((db, idx) => `  [${idx + 1}] ${db.name} (${db.uuid || db.id || ''})`)
        .join('\n');
    const pickedIdx = await promptExplicitChoice(
        rl,
        msg('d1_upgrade_select_prompt', { list: listText, max: existingD1s.length }),
        existingD1s.length
    );
    const picked = existingD1s[pickedIdx];
    const targetDbName = picked.name;
    const targetDbId = picked.uuid || picked.id || '';
    const d1State = inspectD1State(targetDbName);
    assertUpgradeD1Valid(d1State, targetDbName);
    console.log(msg('d1_upgrade_linked', {
        name: targetDbName,
        id: targetDbId,
        ver: d1State.schemaVersion || 'unknown',
        inst: String(d1State.installed)
    }));
    return { targetDbName, targetDbId, d1State };
}

export async function selectExistingR2Buckets(rl, wranglerConfig, existingBucketList, options = {}) {
    const kept = [];
    const availableBuckets = [...(existingBucketList || [])];
    const workerName = String(options.workerName || wranglerConfig?.name || 'walnut').trim() || 'walnut';
    const createBucketFn = typeof options.createBucket === 'function'
        ? options.createBucket
        : (name) => runWranglerCapture(['r2', 'bucket', 'create', name]);
    const checkBucketEmptyFn = typeof options.inspectBucket === 'function'
        ? options.inspectBucket
        : inspectR2BucketObjects;
    const defaultBackupName = `${workerName}-assets-backup`;

    const ensureBackupBucket = (binding, targetName) => {
        if (availableBuckets.includes(targetName)) {
            const info = checkBucketEmptyFn(targetName);
            assertFreshR2Blank(info, targetName);
            console.log(msg('r2_fresh_reused_blank', { binding, name: targetName }));
            return targetName;
        }
        console.log(msg('r2_creating', { binding, name: targetName }));
        try {
            createBucketFn(targetName);
            availableBuckets.push(targetName);
            console.log(msg('r2_created', { binding, name: targetName }));
            return targetName;
        } catch (err) {
            throw new Error(msg('r2_warn', { name: targetName, msg: err?.message || '' }));
        }
    };

    for (const r2Entry of wranglerConfig.r2_buckets || []) {
        const binding = r2Entry?.binding || 'BUCKET';
        if (binding === 'BUCKET_BACKUP') {
            if (availableBuckets.length <= 1) {
                const rawAns = (await rl.question(msg('r2_backup_single_prompt', { defaultName: defaultBackupName }))).trim();
                const lower = rawAns.toLowerCase();
                if (lower === 'skip' || lower === 's') {
                    console.log(msg('r2_backup_skipped'));
                    continue;
                }
                r2Entry.bucket_name = ensureBackupBucket(binding, rawAns || defaultBackupName);
                kept.push(r2Entry);
                continue;
            }
            const r2ListText = availableBuckets.map((bName, idx) => `  [${idx + 1}] ${bName}`).join('\n');
            while (true) {
                const rawAns = (await rl.question(msg('r2_backup_multi_prompt', {
                    list: r2ListText,
                    max: availableBuckets.length,
                    defaultName: defaultBackupName
                }))).trim();
                const lower = rawAns.toLowerCase();
                if (lower === 'skip' || lower === 's') {
                    console.log(msg('r2_backup_skipped'));
                    break;
                }
                if (lower === 'new' || lower.startsWith('new:')) {
                    const customName = rawAns.slice(3).replace(/^:/, '').trim() || defaultBackupName;
                    r2Entry.bucket_name = ensureBackupBucket(binding, customName);
                    kept.push(r2Entry);
                    break;
                }
                const idx = Number.parseInt(rawAns, 10);
                if (Number.isFinite(idx) && idx >= 1 && idx <= availableBuckets.length) {
                    r2Entry.bucket_name = availableBuckets[idx - 1];
                    console.log(msg('r2_reused', { binding, name: r2Entry.bucket_name }));
                    kept.push(r2Entry);
                    break;
                }
                console.warn(msg('invalid_selection', { max: availableBuckets.length }));
            }
            continue;
        }
        if (availableBuckets.length === 0) {
            throw new Error(msg('r2_upgrade_none'));
        }
        const r2ListText = availableBuckets.map((bName, idx) => `  [${idx + 1}] ${bName}`).join('\n');
        const pickedIdx = await promptExplicitChoice(
            rl,
            msg('r2_upgrade_select_prompt', { binding, list: r2ListText, max: availableBuckets.length }),
            availableBuckets.length
        );
        r2Entry.bucket_name = availableBuckets[pickedIdx];
        console.log(msg('r2_reused', { binding, name: r2Entry.bucket_name }));
        kept.push(r2Entry);
    }
    if (Array.isArray(wranglerConfig.r2_buckets)) {
        wranglerConfig.r2_buckets = kept;
    }
}

export async function syncRemoteSubdomainToggle(rl, chosenWorkerName, wranglerConfig, wranglerPath) {
    if (typeof wranglerConfig.workers_dev === 'boolean') {
        console.log(msg('subdomain_explicit_kept', { workersDev: wranglerConfig.workers_dev }));
        return;
    }
    console.log(msg('subdomain_checking'));
    const remoteSubdomain = await fetchRemoteWorkerSubdomain(chosenWorkerName, wranglerConfig.account_id);
    if (remoteSubdomain.ok) {
        const applied = applyUpgradeSubdomainConfig(wranglerConfig, remoteSubdomain);
        if (applied.changed) {
            fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');
        }
        console.log(msg('subdomain_preserved', {
            workersDev: String(applied.workersDev),
            previewUrls: String(applied.previewUrls ?? 'default')
        }));
    } else {
        const disableAns = (await rl.question(msg('subdomain_probe_failed_prompt'))).trim().toLowerCase();
        if (disableAns === 'y' || disableAns === 'yes') {
            applyUpgradeSubdomainConfig(wranglerConfig, { enabled: false, previewsEnabled: false });
            fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');
        }
    }
}

export function deployWorkerWithAnalyticsFallback(wranglerConfig, wranglerPath, deployArgs) {
    console.log(msg('deploying'));
    const deployRes = spawnSync('npx', ['wrangler', ...deployArgs], { encoding: 'utf8' });
    if (deployRes.stdout) process.stdout.write(deployRes.stdout);
    if (deployRes.stderr) process.stderr.write(deployRes.stderr);
    if (deployRes.status !== 0) {
        const combinedOut = `${deployRes.stdout || ''}\n${deployRes.stderr || ''}`;
        if (
            Array.isArray(wranglerConfig.analytics_engine_datasets) &&
            /analytics.*engine|workers_analytics_engine|10089|not enabled/i.test(combinedOut)
        ) {
            console.warn(msg('analytics_auto_fallback'));
            delete wranglerConfig.analytics_engine_datasets;
            fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');
            runWranglerInteractive(deployArgs);
        } else {
            throw new Error(`wrangler ${deployArgs.join(' ')} exited with code ${deployRes.status}`);
        }
    }
}

export async function runDeployWizard(hooks = {}) {
    console.log(hooks.bannerText || msg('banner'));

    const wranglerPath = path.resolve(process.cwd(), 'wrangler.jsonc');
    if (!fs.existsSync(wranglerPath)) {
        console.error(msg('missing_wrangler_json'));
        process.exit(1);
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    try {
        await ensureWranglerLogin(rl);

        const extraModes = Array.isArray(hooks.extraModes) ? hooks.extraModes : [];
        const modeArg = process.argv.find((a) => a.startsWith('--mode='));
        let deployMode = modeArg ? normalizeDeployMode(modeArg.slice('--mode='.length), extraModes) : '';
        if (!modeArg) {
            const extrasText = hooks.modePromptExtras ? `${String(hooks.modePromptExtras).trimEnd()}\n` : '';
            const modeChoice = await rl.question(msg('mode_prompt', { extras: extrasText }));
            deployMode = normalizeDeployMode(modeChoice, extraModes);
        }

        if (extraModes.some((m) => m?.key === deployMode) && typeof hooks.onCustomMode === 'function') {
            await hooks.onCustomMode(deployMode, { rl, wranglerPath });
            return;
        }

        const behavior = buildDeployModeBehavior(deployMode);
        console.log(msg(
            deployMode === 'upgrade' ? 'mode_upgrade_selected'
                : deployMode === 'rebind' ? 'mode_rebind_selected'
                    : 'mode_fresh_selected'
        ));

        const wranglerConfig = parseWranglerJsonc(fs.readFileSync(wranglerPath, 'utf8'));
        filterWranglerR2Buckets(wranglerConfig, { includeBackupBucket: hooks.includeBackupBucket === true });
        if (wranglerConfig.observability === undefined) {
            wranglerConfig.observability = { enabled: true, head_sampling_rate: 1 };
        }

        const defaultWorkerName = wranglerConfig.name || 'walnut';
        const chosenWorkerName = (await rl.question(
            msg(behavior.workerMustExist ? 'ask_upgrade_worker_name' : 'ask_new_worker_name', { name: defaultWorkerName })
        )).trim() || defaultWorkerName;
        console.log(msg('checking_worker', { name: chosenWorkerName }));
        const workerStatus = inspectWorkerExists(chosenWorkerName);
        if (behavior.workerMustExist) {
            assertUpgradeWorkerExists(workerStatus, chosenWorkerName);
            console.log(msg('worker_upgrade_verified', { name: chosenWorkerName }));
        } else {
            assertFreshWorkerAvailable(workerStatus, chosenWorkerName);
        }
        wranglerConfig.name = chosenWorkerName;

        console.log(msg('d1_scanning'));
        const existingD1s = listRemoteD1s();

        let targetDbName = '';
        let targetDbId = '';
        let existingD1State = null;

        if (behavior.storageMustExist) {
            const selected = await selectExistingD1(rl, existingD1s);
            targetDbName = selected.targetDbName;
            targetDbId = selected.targetDbId;
            existingD1State = selected.d1State;
        } else {
            const defDbName = `${chosenWorkerName}-db`;
            targetDbName = (await rl.question(msg('d1_ask_new_name', { name: defDbName }))).trim() || defDbName;
            const existingMatch = existingD1s.find((d) => d?.name === targetDbName);
            if (existingMatch) {
                const state = inspectD1State(targetDbName);
                assertFreshD1Blank(state, targetDbName);
                targetDbId = existingMatch.uuid || existingMatch.id || '';
                console.log(msg('d1_fresh_reused_blank', { name: targetDbName, id: targetDbId }));
            } else {
                console.log(msg('d1_creating', { name: targetDbName }));
                try {
                    const createOut = runWranglerCapture(['d1', 'create', targetDbName]);
                    const uuidMatch = createOut.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
                    targetDbId = uuidMatch ? uuidMatch[0] : '';
                    if (!targetDbId) {
                        const refreshed = listRemoteD1s();
                        const found = refreshed.find((d) => d.name === targetDbName);
                        targetDbId = found?.uuid || found?.id || '';
                    }
                    if (!targetDbId) throw new Error('missing database_id');
                    console.log(msg('d1_created', { name: targetDbName, id: targetDbId }));
                } catch (err) {
                    console.error(msg('d1_create_failed'), err?.message || '');
                    process.exit(1);
                }
            }
        }

        if (!Array.isArray(wranglerConfig.d1_databases) || wranglerConfig.d1_databases.length === 0) {
            wranglerConfig.d1_databases = [{ binding: 'DB', database_name: targetDbName, database_id: targetDbId, migrations_dir: 'migrations' }];
        } else {
            wranglerConfig.d1_databases[0].database_name = targetDbName;
            wranglerConfig.d1_databases[0].database_id = targetDbId;
            if (!wranglerConfig.d1_databases[0].migrations_dir) {
                wranglerConfig.d1_databases[0].migrations_dir = 'migrations';
            }
        }
        fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');

        if (targetDbId) {
            console.log(msg('d1_replication_checking', { id: targetDbId }));
            const repRes = await enableD1ReadReplicationIfSupported(targetDbId, {
                configAccountId: wranglerConfig.account_id || ''
            });
            if (repRes.status === 'already_enabled') {
                console.log(msg('d1_replication_already_enabled'));
            } else if (repRes.status === 'enabled') {
                console.log(msg('d1_replication_enabled'));
            } else {
                console.warn(msg('d1_replication_warn_unsupported', { reason: repRes.reason || 'unsupported' }));
            }
        }

        console.log(msg('r2_checking'));
        const existingBuckets = listRemoteR2Buckets();
        const existingBucketList = Array.from(existingBuckets);
        if (behavior.storageMustExist) {
            await selectExistingR2Buckets(rl, wranglerConfig, existingBucketList, { workerName: chosenWorkerName });
        } else {
            for (const r2Entry of wranglerConfig.r2_buckets || []) {
                const binding = r2Entry?.binding || 'BUCKET';
                const defaultNewName = binding === 'BUCKET_BACKUP'
                    ? `${chosenWorkerName}-assets-backup`
                    : `${chosenWorkerName}-assets`;
                const targetBucketName = (await rl.question(
                    msg('r2_ask_new_name', { binding, name: defaultNewName })
                )).trim() || defaultNewName;
                r2Entry.bucket_name = targetBucketName;
                if (existingBuckets.has(targetBucketName)) {
                    const r2Info = inspectR2BucketObjects(targetBucketName);
                    assertFreshR2Blank(r2Info, targetBucketName);
                    console.log(msg('r2_fresh_reused_blank', { binding, name: targetBucketName }));
                } else {
                    console.log(msg('r2_creating', { binding, name: targetBucketName }));
                    try {
                        runWranglerCapture(['r2', 'bucket', 'create', targetBucketName]);
                        existingBuckets.add(targetBucketName);
                        if (!existingBucketList.includes(targetBucketName)) existingBucketList.push(targetBucketName);
                        console.log(msg('r2_created', { binding, name: targetBucketName }));
                    } catch (err) {
                        throw new Error(msg('r2_warn', { name: targetBucketName, msg: err?.message || '' }));
                    }
                }
            }
        }
        fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');

        if (behavior.storageMustExist) {
            console.log(msg('r2_upgrade_untouched'));
        } else {
            const primaryBucketName = (wranglerConfig?.r2_buckets || []).find((b) => b?.binding === 'BUCKET')?.bucket_name
                || wranglerConfig?.r2_buckets?.[0]?.bucket_name;
            const themesDir = path.resolve(process.cwd(), 'themes');
            if (primaryBucketName && fs.existsSync(themesDir)) {
                console.log(msg('r2_syncing_themes', { name: primaryBucketName }));
                try {
                    const uploadedCount = syncThemesToR2({ themesDir, bucketName: primaryBucketName, remote: true });
                    console.log(msg('r2_sync_themes_ok', { count: uploadedCount }));
                } catch (err) {
                    console.warn(msg('r2_sync_themes_warn', { msg: err?.message || '' }));
                }
            }
        }

        const secretKeyName = 'SESSION_SECRET';
        console.log(msg('secret_checking', { key: secretKeyName }));
        let secretListOk = false;
        let hasSecret = false;
        try {
            const secRaw = runWranglerCapture(['secret', 'list', '--name', chosenWorkerName, '--json']);
            const secList = parseWranglerJsonOutput(secRaw);
            if (Array.isArray(secList)) {
                secretListOk = true;
                hasSecret = secList.some((s) => s?.name === secretKeyName);
            }
        } catch {
            secretListOk = false;
            hasSecret = false;
        }

        const secretAction = resolveSecretAction({
            isUpgrade: behavior.preserveRemoteConfig,
            workerExists: workerStatus?.exists === true,
            secretListOk,
            hasSecret
        });
        let pendingRandomSecret = '';
        if (secretAction === 'preserve') {
            console.log(msg('secret_preserved', { key: secretKeyName }));
        } else if (secretAction === 'skip_conservative') {
            console.warn(msg('secret_upgrade_conservative_skip', { key: secretKeyName }));
        } else {
            console.log(msg('secret_creating', { key: secretKeyName }));
            pendingRandomSecret = crypto.randomBytes(32).toString('base64url');
        }

        if (typeof hooks.beforeCfaConfig === 'function') {
            await hooks.beforeCfaConfig({
                deployMode,
                chosenWorkerName,
                wranglerPath,
                wranglerConfig,
                behavior,
                rl
            });
        }

        const packageCfaEnabled = resolvePackageCfaEnabled({
            requireCFA: Boolean(hooks.requireCFA),
            rootDir: process.cwd(),
            wranglerConfig
        });

        if (behavior.preserveRemoteConfig) {
            console.log(msg('vars_upgrade_preserved'));
        } else {
            wranglerConfig.vars = wranglerConfig.vars || {};
            wranglerConfig.vars.ENVIRONMENT = 'production';
            delete wranglerConfig.vars.CF_ACCESS_MODE;
            if (!packageCfaEnabled) {
                delete wranglerConfig.vars.CF_ACCESS_TEAM_NAME;
                delete wranglerConfig.vars.CF_ACCESS_AUD;
                console.log(msg('cf_access_disabled_info'));
            } else {
                const existingTeam = String(wranglerConfig.vars.CF_ACCESS_TEAM_NAME || '').trim();
                const curTeam = existingTeam || '(none)';
                const teamPromptKey = hooks.requireCFA
                    ? (existingTeam ? 'cf_access_team_prompt_required_keep' : 'cf_access_team_prompt_required')
                    : (existingTeam ? 'cf_access_team_prompt_optional_keep' : 'cf_access_team_prompt');
                const teamAns = (await rl.question(msg(teamPromptKey, { cur: curTeam }))).trim();
                if (teamAns) {
                    wranglerConfig.vars.CF_ACCESS_TEAM_NAME = teamAns;
                }
                const resolvedTeam = String(wranglerConfig.vars.CF_ACCESS_TEAM_NAME || '').trim();
                if (resolvedTeam) {
                    const curAud = wranglerConfig.vars.CF_ACCESS_AUD || '(none)';
                    const audAns = (await rl.question(msg('cf_access_aud_prompt', { cur: curAud }))).trim();
                    if (audAns) {
                        wranglerConfig.vars.CF_ACCESS_AUD = audAns;
                    } else if (!wranglerConfig.vars.CF_ACCESS_AUD) {
                        delete wranglerConfig.vars.CF_ACCESS_TEAM_NAME;
                        console.warn(msg('cf_access_aud_missing'));
                    }
                }
                if (wranglerConfig.vars.CF_ACCESS_TEAM_NAME && wranglerConfig.vars.CF_ACCESS_AUD) {
                    console.log(msg('cf_access_enabled', {
                        team: wranglerConfig.vars.CF_ACCESS_TEAM_NAME,
                        aud: wranglerConfig.vars.CF_ACCESS_AUD
                    }));
                } else if (hooks.requireCFA) {
                    throw new Error(msg('cf_access_pro_required'));
                } else {
                    console.warn(msg('cf_access_missing_warn'));
                }
            }

            if (Array.isArray(wranglerConfig.analytics_engine_datasets) && wranglerConfig.analytics_engine_datasets.length > 0) {
                const aeAns = (await rl.question(msg('analytics_prompt'))).trim().toLowerCase();
                if (aeAns !== 'y' && aeAns !== 'yes') {
                    delete wranglerConfig.analytics_engine_datasets;
                    console.log(msg('analytics_skipped'));
                }
            }
            fs.writeFileSync(wranglerPath, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');
        }

        if (behavior.storageMustExist) {
            const targetSchemaVersion = detectTargetSchemaVersion(process.cwd());
            const migrationsDir = path.resolve(process.cwd(), wranglerConfig?.d1_databases?.[0]?.migrations_dir || 'migrations');
            const localMigrations = fs.existsSync(migrationsDir)
                ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
                : [];
            console.log(msg('d1_upgrade_check', {
                remoteVer: existingD1State?.schemaVersion || 'unknown',
                targetVer: targetSchemaVersion || 'unknown'
            }));
            const plan = resolveIncrementalPlan({
                localMigrations,
                appliedMigrations: existingD1State?.appliedMigrations || [],
                remoteSchemaVersion: existingD1State?.schemaVersion || '',
                targetSchemaVersion,
                installed: Boolean(existingD1State?.installed)
            });
            if (plan.action === 'skip_uptodate') {
                console.log(msg('d1_upgrade_skip_uptodate'));
            } else if (plan.action === 'skip_no_incremental') {
                console.log(msg('d1_upgrade_skip_no_incremental', {
                    remoteVer: existingD1State?.schemaVersion || 'unknown',
                    targetVer: targetSchemaVersion || 'unknown'
                }));
            } else if (plan.action === 'warn_baseline_conflict') {
                console.warn(msg('d1_upgrade_warn_baseline_conflict'));
            } else if (plan.action === 'apply_incremental_without_baseline') {
                console.warn(msg('d1_upgrade_warn_baseline_conflict'));
                console.log(msg('d1_upgrade_applying_incremental', { files: plan.pendingMigrations.join(', ') }));
                const baselineSeedSql = [
                    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);',
                    ...[...BASELINE_MIGRATIONS].map((b) => `INSERT OR IGNORE INTO d1_migrations (name) VALUES ('${b.replace(/'/g, "''")}');`)
                ].join(' ');
                runWranglerInteractive(['d1', 'execute', targetDbName, '--remote', '--yes', '--command', baselineSeedSql]);
                for (const fileName of plan.pendingMigrations) {
                    runWranglerInteractive(['d1', 'execute', targetDbName, '--remote', '--yes', '--file', path.join(migrationsDir, fileName)]);
                    const safeName = fileName.replace(/'/g, "''");
                    runWranglerInteractive(['d1', 'execute', targetDbName, '--remote', '--yes', '--command', `INSERT OR IGNORE INTO d1_migrations (name) VALUES ('${safeName}');`]);
                }
                console.log(msg('migrate_ok'));
            } else if (plan.action === 'apply') {
                console.log(msg('d1_upgrade_applying_incremental', { files: plan.pendingMigrations.join(', ') }));
                runWranglerInteractive(['d1', 'migrations', 'apply', targetDbName, '--remote']);
                console.log(msg('migrate_ok'));
            }
            if (existingD1State?.articlesHasLegacyMaturity) {
                console.log(msg('d1_aligning_maturity_col'));
                runWranglerInteractive(['d1', 'execute', targetDbName, '--remote', '--yes', '--command', 'ALTER TABLE articles RENAME COLUMN maturity TO progress;']);
            }
        } else {
            console.log(msg('migrating'));
            runWranglerInteractive(['d1', 'migrations', 'apply', targetDbName, '--remote']);
            console.log(msg('migrate_ok'));
        }

        let deployArgs = ['deploy'];
        if (behavior.preserveRemoteConfig || behavior.isRebind) {
            const { prunedCount } = pruneStalePublicAssets(process.cwd());
            if (prunedCount > 0) {
                console.log(msg('assets_pruned_local', { count: prunedCount }));
            }
            const wranglerTmp = path.resolve(process.cwd(), '.wrangler/tmp');
            if (fs.existsSync(wranglerTmp)) {
                fs.rmSync(wranglerTmp, { recursive: true, force: true });
            }
        }
        if (behavior.preserveRemoteConfig) {
            console.log(msg('assets_purging_stale'));
            await syncRemoteSubdomainToggle(rl, chosenWorkerName, wranglerConfig, wranglerPath);
            deployArgs = buildUpgradeDeployArgs();
        }

        let hookState = null;
        if (typeof hooks.beforeWorkerDeploy === 'function') {
            hookState = await hooks.beforeWorkerDeploy({
                deployMode,
                chosenWorkerName,
                wranglerPath,
                wranglerConfig,
                rl,
                deployArgs
            });
        }

        deployWorkerWithAnalyticsFallback(wranglerConfig, wranglerPath, deployArgs);

        let secretUploaded = false;
        if (pendingRandomSecret) {
            console.log(msg('secret_uploading', { key: secretKeyName }));
            try {
                runWranglerInteractive(['secret', 'put', secretKeyName, '--name', chosenWorkerName], `${pendingRandomSecret}\n`);
                console.log(msg('secret_created', { key: secretKeyName }));
                secretUploaded = true;
            } catch {
                console.warn(msg('secret_warn', { key: secretKeyName, name: chosenWorkerName }));
            }
        }

        if (typeof hooks.afterWorkerDeploy === 'function') {
            await hooks.afterWorkerDeploy({
                deployMode,
                chosenWorkerName,
                wranglerPath,
                wranglerConfig,
                rl,
                secretUploaded,
                pendingRandomSecret,
                hookState
            });
        }

        console.log(msg(
            deployMode === 'upgrade' ? 'upgrade_ok'
                : deployMode === 'rebind' ? 'rebind_ok'
                    : 'deploy_ok'
        ));
        if (deployMode === 'upgrade' && hooks.requireCFA) {
            console.log(msg('pro_upgrade_cfa_notice'));
        }
        if (shouldShowNoCfaSetupBanner({
            deployMode,
            cfaEnabled: packageCfaEnabled,
            wranglerConfig,
            pendingRandomSecret,
            secretUploaded,
            existingInstalled: Boolean(existingD1State?.installed)
        })) {
            const setupPassword = crypto
                .createHmac('sha256', pendingRandomSecret)
                .update('walnut:nocfa:setup')
                .digest('hex')
                .slice(0, 16);
            console.log(msg('nocfa_setup_banner', { password: setupPassword }));
        }
    } finally {
        rl.close();
    }
}

const isEntrypoint = process.argv[1]
    && path.basename(process.argv[1]) === 'deploy.mjs'
    && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
    runDeployWizard().catch((err) => {
        console.error(msg('aborted'), err?.message || err);
        process.exit(1);
    });
}
