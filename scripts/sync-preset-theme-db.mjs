#!/usr/bin/env node
/**
 * Walnut CMS - Direct D1 Preset Theme & Route Sync Tool
 * Updates preset theme metadata in D1 (preserving current version), appends an entity_versions
 * snapshot, marks affected site_routes dirty, and non-destructively backfills missing
 * field_map.link mappings on existing Univers links dataset pages.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    parseWranglerJsonc,
    resolveDefaultThemesDir,
    resolveDefaultWranglerConfig,
    resolveWranglerInvocation
} from './sync-theme-assets.mjs';

const D1_MAX_STATEMENT_BYTES = 98000;

export function parseSyncPresetDbArgs(argv = process.argv.slice(2)) {
    const opts = {
        local: false,
        remote: true,
        db: '',
        theme: 'univers',
        config: 'wrangler.jsonc',
        selectDb: false,
        dryRun: false,
        skipLinksPatch: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] || '');
        if (arg === '--local') {
            opts.local = true;
            opts.remote = false;
        } else if (arg === '--remote') {
            opts.local = false;
            opts.remote = true;
        } else if (arg === '--select-db') {
            opts.selectDb = true;
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--skip-links-patch') {
            opts.skipLinksPatch = true;
        } else if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else if (arg === '--db' && argv[i + 1]) {
            opts.db = String(argv[++i]).trim();
        } else if (arg.startsWith('--db=')) {
            opts.db = arg.slice('--db='.length).trim();
        } else if (arg === '--theme' && argv[i + 1]) {
            opts.theme = String(argv[++i]).trim();
        } else if (arg.startsWith('--theme=')) {
            opts.theme = arg.slice('--theme='.length).trim();
        } else if ((arg === '--config' || arg === '-c') && argv[i + 1]) {
            opts.config = String(argv[++i]).trim();
        } else if (arg.startsWith('--config=')) {
            opts.config = arg.slice('--config='.length).trim();
        }
    }
    return opts;
}

const sqlQuote = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;

export function resolvePreviewImageDbPath(slug, previewImage) {
    const raw = String(previewImage || '').trim();
    if (!raw) return '';
    if (raw.startsWith('/') || /^https?:\/\//i.test(raw)) return raw;
    return `/theme/${slug}/${raw.replace(/^\/+/, '')}`;
}

export function buildPresetThemeSyncStatements(manifest, slugOverride) {
    const slug = String(slugOverride || manifest?.slug || 'univers').trim();
    const themeId = String(manifest?.id || `theme_${slug}`).trim();
    const version = String(manifest?.version || '0.9.3').trim();
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const versionId = `ver_${slug}_${stamp}`;
    const previewDb = resolvePreviewImageDbPath(slug, manifest?.preview_image);
    const metadataJson = JSON.stringify(manifest);

    // Preserve installed version on conflict so running this tool never mutates active asset ?v= tags unexpectedly.
    const upsertThemeSql = [
        `INSERT INTO themes (id, site_id, slug, name, author, version, description, preview_image, status, metadata, current_version_id)`,
        `VALUES (${sqlQuote(themeId)}, 'site_default', ${sqlQuote(slug)}, ${sqlQuote(manifest?.name || slug)}, ${sqlQuote(manifest?.author || 'Admin')}, ${sqlQuote(version)}, ${sqlQuote(manifest?.description || '')}, ${sqlQuote(previewDb)}, 'published', ${sqlQuote(metadataJson)}, ${sqlQuote(versionId)})`,
        `ON CONFLICT(site_id, slug) DO UPDATE SET`,
        `  name = excluded.name,`,
        `  author = excluded.author,`,
        `  description = excluded.description,`,
        `  preview_image = excluded.preview_image,`,
        `  metadata = excluded.metadata,`,
        `  current_version_id = excluded.current_version_id,`,
        `  deleted_at = NULL,`,
        `  updated_at = CURRENT_TIMESTAMP;`
    ].join('\n');

    if (Buffer.byteLength(upsertThemeSql, 'utf8') > D1_MAX_STATEMENT_BYTES) {
        throw new Error(`Theme metadata SQL exceeds Cloudflare D1 statement safety ceiling (${Buffer.byteLength(upsertThemeSql, 'utf8')} bytes > ${D1_MAX_STATEMENT_BYTES}).`);
    }

    const insertVersionSql = [
        `INSERT INTO entity_versions (id, site_id, entity_type, entity_id, version_number, version_tag, metadata_snapshot, commit_message, author_id)`,
        `SELECT ${sqlQuote(versionId)}, t.site_id, 'theme', t.id,`,
        `  COALESCE((SELECT MAX(v.version_number) FROM entity_versions v WHERE v.entity_type = 'theme' AND v.entity_id = t.id), 0) + 1,`,
        `  t.version, t.metadata, ${sqlQuote(`Direct DB sync for preset theme ${slug}`)}, 'admin'`,
        `FROM themes t WHERE t.slug = ${sqlQuote(slug)} AND t.deleted_at IS NULL LIMIT 1;`
    ].join('\n');

    const markDirtySql = [
        `UPDATE site_routes`,
        `SET is_dirty = 1,`,
        `    rendered_html = NULL,`,
        `    version = COALESCE(version, 1) + 1,`,
        `    updated_at = CURRENT_TIMESTAMP`,
        `WHERE entity_type NOT IN ('redirect')`,
        `  AND site_id IN (SELECT id FROM sites WHERE theme_id IN (${sqlQuote(themeId)}, ${sqlQuote(slug)}));`
    ].join('\n');

    return { themeId, slug, version, versionId, upsertThemeSql, insertVersionSql, markDirtySql };
}

export function patchLinksFieldMapInPageMetadata(rawMetadata) {
    let meta;
    try {
        meta = typeof rawMetadata === 'string' ? JSON.parse(rawMetadata || '{}') : structuredClone(rawMetadata || {});
    } catch {
        return { changed: false, metadata: rawMetadata };
    }
    if (!meta || !Array.isArray(meta.blocks)) {
        return { changed: false, metadata: rawMetadata };
    }

    let changed = false;
    for (const block of meta.blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.component !== 'univers-dataset-viewer') continue;
        const itemsExpr = String(block.props?.items || '');
        if (!/collection=links\b/i.test(itemsExpr)) continue;

        const existingMap = (block.field_map && typeof block.field_map === 'object' && !Array.isArray(block.field_map))
            ? { ...block.field_map }
            : {};
        if (!existingMap.link) {
            existingMap.title ||= 'title';
            existingMap.description ||= 'description';
            existingMap.badge ||= 'category';
            existingMap.link = 'url';
            block.field_map = existingMap;
            changed = true;
        }
    }

    return {
        changed,
        metadata: changed ? JSON.stringify(meta) : (typeof rawMetadata === 'string' ? rawMetadata : JSON.stringify(meta))
    };
}

function resolveD1DbNameFromConfig(wranglerConfig) {
    const dbs = wranglerConfig?.d1_databases || [];
    const primary = dbs.find((d) => d?.binding === 'DB') || dbs[0];
    return String(primary?.database_name || '').trim();
}

function listRemoteD1Databases(configPath) {
    const { cmd, prefixArgs } = resolveWranglerInvocation();
    const args = [...prefixArgs, 'd1', 'list', '--json'];
    if (configPath && fs.existsSync(configPath)) {
        args.push('--config', configPath);
    }
    const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (res.status !== 0) return null;
    const raw = String(res.stdout || '').trim();
    const startIdx = raw.indexOf('[');
    if (startIdx < 0) return null;
    try {
        const parsed = JSON.parse(raw.slice(startIdx));
        return Array.isArray(parsed)
            ? parsed.map((d) => String(d?.name || d?.database_name || '').trim()).filter(Boolean)
            : null;
    } catch {
        return null;
    }
}

async function resolveRemoteTargetDbInteractive(configuredDb, configPath, forcePrompt) {
    const remoteDbs = listRemoteD1Databases(configPath);
    const hasMatch = Boolean(configuredDb && remoteDbs && remoteDbs.includes(configuredDb));
    if (hasMatch && !forcePrompt) return configuredDb;
    if (!process.stdin.isTTY || !process.stdout.isTTY) return configuredDb;

    if (!remoteDbs || remoteDbs.length === 0) {
        if (configuredDb && !forcePrompt) return configuredDb;
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
            const ans = (await rl.question(`Enter target remote D1 database name${configuredDb ? ` (default: ${configuredDb})` : ''}: `)).trim();
            return ans || configuredDb;
        } finally {
            rl.close();
        }
    }
    if (configuredDb && !hasMatch) {
        console.warn(`⚠️ Database "${configuredDb}" from wrangler config was not found in remote Cloudflare D1 list.`);
    }
    console.log('\nAvailable remote D1 databases:');
    remoteDbs.forEach((name, idx) => console.log(`  [${idx + 1}] ${name}`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const ans = (await rl.question(`Select D1 database [1-${remoteDbs.length}] or enter name (default 1): `)).trim();
        if (!ans) return remoteDbs[0];
        const num = Number(ans);
        if (Number.isInteger(num) && num >= 1 && num <= remoteDbs.length) return remoteDbs[num - 1];
        return ans;
    } finally {
        rl.close();
    }
}

function runWranglerD1File({ dbName, sqlContent, remote, configPath }) {
    const tmpFile = path.join(os.tmpdir(), `walnut-theme-sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sql`);
    fs.writeFileSync(tmpFile, sqlContent, 'utf8');
    try {
        const { cmd, prefixArgs } = resolveWranglerInvocation();
        const args = [...prefixArgs, 'd1', 'execute', dbName, remote ? '--remote' : '--local', '--file', tmpFile];
        if (remote) args.push('--yes');
        if (configPath && fs.existsSync(configPath)) args.push('--config', configPath);
        execFileSync(cmd, args, { stdio: 'inherit' });
    } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
    }
}

function queryWranglerD1Rows({ dbName, sqlCommand, remote, configPath }) {
    const { cmd, prefixArgs } = resolveWranglerInvocation();
    const args = [...prefixArgs, 'd1', 'execute', dbName, remote ? '--remote' : '--local', '--json', '--command', sqlCommand];
    if (configPath && fs.existsSync(configPath)) args.push('--config', configPath);
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const startIdx = out.indexOf('[');
    if (startIdx < 0) return [];
    const parsed = JSON.parse(out.slice(startIdx));
    if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].results)) {
        return parsed[0].results;
    }
    return [];
}

function isCliExecution() {
    if (!process.argv[1] || path.basename(process.argv[1]) !== 'sync-preset-theme-db.mjs') {
        return false;
    }
    try {
        return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return true;
    }
}

if (isCliExecution()) {
    const opts = parseSyncPresetDbArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(`Usage: node scripts/sync-preset-theme-db.mjs [options]
  --remote                 Execute against remote Cloudflare D1 database (default)
  --local                  Execute against local wrangler dev D1 SQLite
  --db <name>              Override target D1 database name
  --theme <slug>           Preset theme directory slug under themes/ (default: univers)
  --config <path>          Path to wrangler config file (default: wrangler.jsonc)
  --select-db              Interactively pick remote D1 database from your Cloudflare account
  --skip-links-patch       Skip scanning/backfilling legacy links pages missing field_map.link
  --dry-run                Validate manifest and inspect generated SQL/backfill without writing DB`);
        process.exit(0);
    }

    const configPath = resolveDefaultWranglerConfig(opts.config);
    const themesDir = resolveDefaultThemesDir();
    const manifestPath = path.join(themesDir, opts.theme, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
        console.error(`❌ Preset theme manifest not found at "${manifestPath}".`);
        process.exit(1);
    }

    let dbName = opts.db;
    if (!dbName && fs.existsSync(configPath)) {
        const cfg = parseWranglerJsonc(fs.readFileSync(configPath, 'utf8'));
        dbName = resolveD1DbNameFromConfig(cfg);
    }
    if (!opts.dryRun && opts.remote && !opts.db) {
        dbName = await resolveRemoteTargetDbInteractive(dbName, fs.existsSync(configPath) ? configPath : '', opts.selectDb);
    }
    if (!dbName && !opts.dryRun) {
        console.error('❌ Missing D1 database name. Configure d1_databases[0].database_name in wrangler.jsonc or pass --db <name>.');
        process.exit(1);
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const stmts = buildPresetThemeSyncStatements(manifest, opts.theme);
    const step2Sql = [stmts.upsertThemeSql, stmts.insertVersionSql, stmts.markDirtySql].join('\n\n') + '\n';
    const upsertBytes = Buffer.byteLength(stmts.upsertThemeSql, 'utf8');

    if (opts.dryRun) {
        console.log(`🧪 [Dry Run] Theme "${stmts.slug}" (v${stmts.version}, target DB: ${dbName || 'unset'}, mode: ${opts.remote ? 'remote' : 'local'})`);
        console.log(`   - Theme UPSERT SQL size: ${upsertBytes} / ${D1_MAX_STATEMENT_BYTES} bytes`);
        console.log(`   - Preview image column : ${resolvePreviewImageDbPath(stmts.slug, manifest.preview_image)}`);
        console.log(`   - Links field_map scan : ${opts.skipLinksPatch ? 'skipped' : 'enabled'}`);
        process.exit(0);
    }

    console.log(`🚀 [Step 2] Updating preset theme "${stmts.slug}" (v${stmts.version}, ${upsertBytes} bytes) & marking routes dirty on "${dbName}" (${opts.remote ? 'remote' : 'local'})...`);
    runWranglerD1File({
        dbName,
        sqlContent: step2Sql,
        remote: opts.remote,
        configPath: fs.existsSync(configPath) ? configPath : undefined
    });
    console.log(`✅ Preset theme "${stmts.slug}" updated and active site_routes marked dirty.`);

    if (!opts.skipLinksPatch) {
        console.log(`🔍 [Step 3] Scanning existing pages for unmapped univers-dataset-viewer (links) blocks...`);
        const candidateRows = queryWranglerD1Rows({
            dbName,
            sqlCommand: `SELECT id, site_id, slug, locale, metadata FROM pages WHERE deleted_at IS NULL AND metadata LIKE '%dataset:collection=links%'`,
            remote: opts.remote,
            configPath: fs.existsSync(configPath) ? configPath : undefined
        });

        const patchStatements = [];
        const patchedPageIds = [];
        for (const row of candidateRows) {
            const res = patchLinksFieldMapInPageMetadata(row.metadata);
            if (res.changed) {
                patchedPageIds.push(row.id);
                patchStatements.push(
                    `UPDATE pages SET metadata = ${sqlQuote(res.metadata)}, updated_at = CURRENT_TIMESTAMP WHERE id = ${sqlQuote(row.id)};`
                );
                console.log(`   • Patched field_map.link -> url on page "${row.slug}" (${row.locale}, site=${row.site_id})`);
            }
        }

        if (patchStatements.length > 0) {
            const idList = patchedPageIds.map(sqlQuote).join(', ');
            patchStatements.push(
                `UPDATE site_routes SET is_dirty = 1, rendered_html = NULL, updated_at = CURRENT_TIMESTAMP WHERE entity_type = 'page' AND entity_id IN (${idList});`
            );
            runWranglerD1File({
                dbName,
                sqlContent: patchStatements.join('\n') + '\n',
                remote: opts.remote,
                configPath: fs.existsSync(configPath) ? configPath : undefined
            });
            console.log(`✅ Patched ${patchedPageIds.length} page(s) and invalidated their compiled routes.`);
        } else {
            console.log(`✅ 0 page(s) needed links field_map backfill.`);
        }
    }

    console.log(`\n📌 Next reminders:\n   1. Sync R2 static assets (if not yet uploaded): node scripts/sync-theme-assets.mjs ${opts.remote ? '--remote' : '--local'} --theme ${stmts.slug}\n   2. Purge CDN / Edge Cache via Admin -> Site Settings -> Mark Dirty (or Cloudflare Purge Everything) because theme version stayed at ${stmts.version}.`);
}
