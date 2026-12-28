#!/usr/bin/env node
/**
 * Walnut Edge CMS - Preset Theme R2 Asset Synchronizer
 * Collects preset theme static files under themes/<slug> (excluding manifest.json, tokens.json, and templates/)
 * and uploads them to the configured Cloudflare R2 bucket under keys theme/<slug>/<relPath>.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

let cachedEsbuild = undefined;
function tryLoadEsbuild() {
    if (cachedEsbuild !== undefined) return cachedEsbuild;
    try {
        const req = createRequire(import.meta.url);
        cachedEsbuild = req('esbuild');
    } catch {
        cachedEsbuild = null;
    }
    return cachedEsbuild;
}

function prepareUploadPath(file) {
    const ext = path.extname(file.fullPath).toLowerCase();
    if ((ext !== '.js' && ext !== '.css') || file.fullPath.endsWith('.min.js') || file.fullPath.endsWith('.min.css')) {
        return { uploadPath: file.fullPath, cleanup: null };
    }
    const esbuild = tryLoadEsbuild();
    if (!esbuild?.transformSync) {
        return { uploadPath: file.fullPath, cleanup: null };
    }
    try {
        const raw = fs.readFileSync(file.fullPath, 'utf8');
        const res = esbuild.transformSync(raw, {
            loader: ext === '.css' ? 'css' : 'js',
            minify: true,
            target: 'es2022'
        });
        if (!res?.code || res.code.length >= raw.length) {
            return { uploadPath: file.fullPath, cleanup: null };
        }
        const tmpFile = path.join(os.tmpdir(), `walnut-theme-${process.pid}-${Date.now()}-${path.basename(file.fullPath)}`);
        fs.writeFileSync(tmpFile, res.code, 'utf8');
        return {
            uploadPath: tmpFile,
            cleanup: () => { try { fs.unlinkSync(tmpFile); } catch {} }
        };
    } catch {
        return { uploadPath: file.fullPath, cleanup: null };
    }
}

const MIME_MAP = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject'
};

export function inferThemeAssetContentType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_MAP[ext] || 'application/octet-stream';
}

/**
 * Strip JSONC comments (outside string literals) and trailing commas before JSON.parse.
 */
export function parseWranglerJsonc(raw) {
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (inString) {
            out += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < raw.length && raw[i] !== '\n') i++;
            if (i < raw.length) out += '\n';
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
            i++;
            continue;
        }
        out += ch;
    }
    const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(withoutTrailingCommas);
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveFromRoots(relSegments, cwd = process.cwd()) {
    const candidates = [
        path.resolve(cwd, ...relSegments),
        path.resolve(cwd, '..', ...relSegments),
        path.resolve(SCRIPT_DIR, ...relSegments),
        path.resolve(SCRIPT_DIR, '..', ...relSegments)
    ];
    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return candidates[0];
}

export function resolveDefaultThemesDir(cwd = process.cwd()) {
    return resolveFromRoots(['themes'], cwd);
}

export function resolveDefaultWranglerConfig(configArg = 'wrangler.jsonc', cwd = process.cwd()) {
    const raw = String(configArg || 'wrangler.jsonc').trim() || 'wrangler.jsonc';
    if (raw !== 'wrangler.jsonc') {
        return path.resolve(cwd, raw);
    }
    return resolveFromRoots(['wrangler.jsonc'], cwd);
}

export function resolveWranglerInvocation(cwd = process.cwd()) {
    const binName = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler';
    const explicitBin = String(process.env.WRANGLER_BIN || '').trim();
    if (explicitBin && fs.existsSync(explicitBin)) {
        return { cmd: explicitBin, prefixArgs: [] };
    }
    const localBin = resolveFromRoots(['node_modules', '.bin', binName], cwd);
    if (fs.existsSync(localBin)) {
        return { cmd: localBin, prefixArgs: [] };
    }
    for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, binName);
        if (fs.existsSync(candidate)) {
            return { cmd: candidate, prefixArgs: [] };
        }
    }
    return { cmd: 'npx', prefixArgs: ['wrangler'] };
}

export function parseSyncThemeArgs(argv = process.argv.slice(2)) {
    const opts = {
        local: false,
        remote: true,
        bucket: '',
        theme: '',
        config: 'wrangler.jsonc',
        selectBucket: false,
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
        } else if (arg === '--select-bucket') {
            opts.selectBucket = true;
        } else if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else if (arg === '--bucket' && argv[i + 1]) {
            opts.bucket = String(argv[++i]).trim();
        } else if (arg.startsWith('--bucket=')) {
            opts.bucket = arg.slice('--bucket='.length).trim();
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

export function collectPresetThemeAssets(themesDir = resolveDefaultThemesDir(), opts = {}) {
    const entries = [];
    if (!fs.existsSync(themesDir)) return entries;
    const onlyTheme = opts?.theme ? String(opts.theme).trim() : '';

    const walk = (dir, themeSlug, themeRoot) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            if (item.name.startsWith('.') || item.name === '.DS_Store') continue;
            const fullPath = path.join(dir, item.name);
            const relInsideTheme = path.relative(themeRoot, fullPath).split(path.sep).join('/');

            if (item.isDirectory()) {
                if (relInsideTheme !== 'assets' && !relInsideTheme.startsWith('assets/')) continue;
                walk(fullPath, themeSlug, themeRoot);
                continue;
            }
            if (!item.isFile()) continue;
            if (!relInsideTheme.startsWith('assets/')) {
                continue;
            }
            entries.push({
                themeSlug,
                relPath: relInsideTheme,
                r2Key: `theme/${themeSlug}/${relInsideTheme}`,
                fullPath,
                contentType: inferThemeAssetContentType(fullPath)
            });
        }
    };

    for (const dirEntry of fs.readdirSync(themesDir, { withFileTypes: true })) {
        if (!dirEntry.isDirectory() || dirEntry.name.startsWith('.') || dirEntry.name === 'standalone') continue;
        if (onlyTheme && dirEntry.name !== onlyTheme) continue;
        const themeRoot = path.join(themesDir, dirEntry.name);
        walk(themeRoot, dirEntry.name, themeRoot);
    }

    return entries;
}

export function syncThemesToR2({ themesDir = resolveDefaultThemesDir(), bucketName, remote = true, theme, configPath } = {}) {
    if (!bucketName) {
        throw new Error('Missing R2 bucket name for theme asset synchronization.');
    }
    const files = collectPresetThemeAssets(themesDir, { theme });
    if (files.length === 0) {
        return 0;
    }
    const { cmd, prefixArgs } = resolveWranglerInvocation();
    for (let idx = 0; idx < files.length; idx++) {
        const file = files[idx];
        const target = `${bucketName}/${file.r2Key}`;
        const prepared = prepareUploadPath(file);
        const args = [
            ...prefixArgs,
            'r2',
            'object',
            'put',
            target,
            '--file',
            prepared.uploadPath,
            '--content-type',
            file.contentType,
            remote ? '--remote' : '--local'
        ];
        if (configPath) {
            args.push('--config', configPath);
        }
        console.log(`[${idx + 1}/${files.length}] Uploading ${file.r2Key} -> ${bucketName}`);
        try {
            execFileSync(cmd, args, { stdio: 'inherit' });
        } catch (err) {
            throw new Error(
                `Failed to upload "${file.r2Key}" to R2 bucket "${bucketName}" (${remote ? 'remote' : 'local'}): ${err?.message || err}`
            );
        } finally {
            prepared.cleanup?.();
        }
    }
    return files.length;
}

/**
 * `wrangler dev` simulates the BUCKET binding with `preview_bucket_name` while `r2 object put --local`
 * writes to the literal bucket name, so a local sync must target the preview id or the dev Worker sees an empty bucket (404).
 */
export function resolveThemeSyncBucketName(wranglerConfig, { remote }) {
    const buckets = wranglerConfig?.r2_buckets || [];
    const primary = buckets.find((b) => b?.binding === 'BUCKET') || buckets[0];
    if (!primary) return '';
    return remote ? primary.bucket_name : (primary.preview_bucket_name || primary.bucket_name);
}

function listRemoteR2Buckets(configPath) {
    const { cmd, prefixArgs } = resolveWranglerInvocation();
    const args = [...prefixArgs, 'r2', 'bucket', 'list', '--json'];
    if (configPath && fs.existsSync(configPath)) {
        args.push('--config', configPath);
    }
    const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (res.status !== 0) {
        return null;
    }
    const raw = String(res.stdout || '').trim();
    const startIdx = raw.indexOf('[');
    if (startIdx < 0) return null;
    try {
        const parsed = JSON.parse(raw.slice(startIdx));
        return Array.isArray(parsed)
            ? parsed.map((b) => String(b?.name || '').trim()).filter(Boolean)
            : null;
    } catch {
        return null;
    }
}

async function resolveRemoteTargetBucketInteractive(configuredBucket, configPath, forcePrompt) {
    const remoteBuckets = listRemoteR2Buckets(configPath);
    const hasConfiguredOnRemote = Boolean(configuredBucket && remoteBuckets && remoteBuckets.includes(configuredBucket));
    if (hasConfiguredOnRemote && !forcePrompt) {
        return configuredBucket;
    }
    const canPrompt = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!canPrompt) {
        return configuredBucket;
    }
    if (!remoteBuckets || remoteBuckets.length === 0) {
        if (configuredBucket && !forcePrompt) return configuredBucket;
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
            const ans = (await rl.question(`Enter target remote R2 bucket name${configuredBucket ? ` (default: ${configuredBucket})` : ''}: `)).trim();
            return ans || configuredBucket;
        } finally {
            rl.close();
        }
    }
    if (configuredBucket && !hasConfiguredOnRemote) {
        console.warn(`⚠️ Bucket "${configuredBucket}" from wrangler config was not found in remote Cloudflare R2 buckets.`);
    }
    console.log('\nAvailable remote R2 buckets:');
    remoteBuckets.forEach((name, idx) => console.log(`  [${idx + 1}] ${name}`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const ans = (await rl.question(`Select R2 bucket [1-${remoteBuckets.length}] or enter bucket name (default 1): `)).trim();
        if (!ans) return remoteBuckets[0];
        const num = Number(ans);
        if (Number.isInteger(num) && num >= 1 && num <= remoteBuckets.length) {
            return remoteBuckets[num - 1];
        }
        return ans;
    } finally {
        rl.close();
    }
}

function isCliExecution() {
    if (!process.argv[1] || path.basename(process.argv[1]) !== 'sync-theme-assets.mjs') {
        return false;
    }
    try {
        const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
        const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
        return entryReal === selfReal;
    } catch {
        return true;
    }
}

if (isCliExecution()) {
    const opts = parseSyncThemeArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(`Usage: node scripts/sync-theme-assets.mjs [options]
  --remote                 Upload to remote Cloudflare R2 bucket (default)
  --local                  Upload to local wrangler dev R2 preview bucket
  --bucket <name>          Override target R2 bucket name (ignores wrangler.jsonc bucket)
  --theme <slug>           Sync only a specific theme directory under themes/<slug>
  --config <path>          Path to wrangler config file (default: wrangler.jsonc)
  --select-bucket          Interactively pick remote R2 bucket from your Cloudflare account`);
        process.exit(0);
    }

    const configPath = resolveDefaultWranglerConfig(opts.config);
    const themesDir = resolveDefaultThemesDir();
    let bucketName = opts.bucket;
    if (!bucketName) {
        if (!fs.existsSync(configPath)) {
            console.error(`❌ Wrangler config not found at "${opts.config}". Pass --bucket <name> or --config <path>.`);
            process.exit(1);
        }
        const cfg = parseWranglerJsonc(fs.readFileSync(configPath, 'utf8'));
        bucketName = resolveThemeSyncBucketName(cfg, { remote: opts.remote });
    }

    if (opts.remote && !opts.bucket) {
        bucketName = await resolveRemoteTargetBucketInteractive(bucketName, fs.existsSync(configPath) ? configPath : '', opts.selectBucket);
    }

    if (!bucketName) {
        console.error('❌ Missing R2 bucket name. Configure r2_buckets[0].bucket_name in wrangler.jsonc or pass --bucket <name>.');
        process.exit(1);
    }

    if (!fs.existsSync(themesDir)) {
        console.error(`❌ Themes directory not found at "${themesDir}". Run from project root or check themes/ directory.`);
        process.exit(1);
    }

    try {
        const count = syncThemesToR2({
            themesDir,
            bucketName,
            remote: opts.remote,
            theme: opts.theme,
            configPath: fs.existsSync(configPath) ? configPath : undefined
        });
        if (count === 0) {
            console.error(
                `❌ Found 0 preset theme assets under "${themesDir}"${opts.theme ? ` for theme "${opts.theme}"` : ''}. Verify the theme slug and assets directory.`
            );
            process.exit(1);
        }
        console.log(`✅ Synced ${count} preset theme asset(s) from "${themesDir}" to R2 bucket "${bucketName}" (${opts.remote ? 'remote' : 'local'}).`);
    } catch (err) {
        console.error(`❌ ${err?.message || err}`);
        console.error('💡 Hint: Check Cloudflare auth (`npx wrangler login`) or specify the exact R2 bucket via `--bucket <bucket_name>` / `--select-bucket`.');
        process.exit(1);
    }
}
