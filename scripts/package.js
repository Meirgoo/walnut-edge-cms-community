import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseWranglerJsonc } from './sync-theme-assets.mjs';
import { buildMdCoreAsset } from './build-md-core.mjs';
import { ensureMaterialSymbolsSubset } from './sync-material-symbols-subset.mjs';
import { syncStaticAssetVersions } from './sync-asset-versions.mjs';

export const SKIP_COPY_DIRS = new Set([
    '.git',
    '.idea',
    '.vscode',
    'node_modules',
    'dist',
    'dist-community',
    'dist-pro',
    'performance',
    'release',
    'release-artifacts',
    '.wrangler',
    'keys',
    'tests'
]);

export const SKIP_COPY_FILES = new Set([
    '.DS_Store'
]);

export function removeIfExists(targetPath) {
    if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true });
    }
}

export function copyDirFiltered(srcDir, destDir, extraSkipDirs = new Set()) {
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (SKIP_COPY_DIRS.has(entry.name) || extraSkipDirs.has(entry.name)) continue;
        if (
            SKIP_COPY_FILES.has(entry.name)
            || entry.name.startsWith('._')
            || entry.name === '.dev.vars'
            || entry.name.startsWith('.env')
            || entry.name.endsWith('.pem')
            || entry.name.endsWith('.enc')
        ) continue;
        const srcPath = path.join(srcDir, entry.name);
        const destPath = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
            const rel = path.relative(process.cwd(), srcPath).split(path.sep).join('/');
            if (rel === 'tests/.run') continue;
            copyDirFiltered(srcPath, destPath, extraSkipDirs);
        } else if (entry.isFile()) {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}

export function readCoreVersion(rootDir = process.cwd()) {
    const verFile = path.join(rootDir, 'src/engine/version.ts');
    if (fs.existsSync(verFile)) {
        const match = fs.readFileSync(verFile, 'utf8').match(/WALNUT_VERSION\s*=\s*['"]([^'"]+)['"]/);
        if (match && match[1]) return match[1].trim();
    }
    const pkgFile = path.join(rootDir, 'package.json');
    if (fs.existsSync(pkgFile)) {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        if (pkg?.version) return String(pkg.version).trim();
    }
    return '1.0.0';
}

export function createMinifyTemplatePlugin() {
    return {
        name: 'minify-templates',
        setup(build) {
            build.onLoad({ filter: /\.(ts|tsx)$/ }, async (args) => {
                if (args.path.includes('node_modules')) return;
                let code = fs.readFileSync(args.path, 'utf8');
                let modified = false;

                code = code.replace(/(\.(?:prepare|queryAll|queryFirst|stmt|query|exec)\s*\(\s*)`([\s\S]*?)`/g, (m, p, sql) => {
                    modified = true;
                    const cleanedSql = sql.replace(/^\s*--.*$/gm, '').replace(/\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
                    return `${p}\`${cleanedSql}\``;
                });

                code = code.replace(/`(\s*<[\s\S]*?>[\s\S]*?)`/g, (m, html) => {
                    if (/<(?:pre|code|textarea)\b/i.test(html)) return m;
                    modified = true;
                    return `\`${html.replace(/<!--[\s\S]*?-->/g, '').replace(/\n\s*/g, ' ').replace(/>\s+</g, '><').trim()}\``;
                });

                if (modified) {
                    return { contents: code, loader: args.path.endsWith('tsx') ? 'tsx' : 'ts' };
                }
            });
        }
    };
}

export function stripExtraR2BucketsFromWrangler(wranglerObj) {
    if (wranglerObj && Array.isArray(wranglerObj.r2_buckets)) {
        wranglerObj.r2_buckets = wranglerObj.r2_buckets.filter((b) => b?.binding === 'BUCKET');
    }
    return wranglerObj;
}

export function copyThemeAssetsFiltered(themesSrcDir, themesDestDir) {
    if (!fs.existsSync(themesSrcDir)) return;
    const walk = (dir, themeRoot, destRoot) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (SKIP_COPY_FILES.has(entry.name) || entry.name.startsWith('._') || entry.name.startsWith('.')) continue;
            const srcPath = path.join(dir, entry.name);
            const rel = path.relative(themeRoot, srcPath).split(path.sep).join('/');
            if (entry.isDirectory()) {
                if (rel !== 'assets' && !rel.startsWith('assets/')) continue;
                walk(srcPath, themeRoot, destRoot);
            } else if (entry.isFile()) {
                if (!rel.startsWith('assets/')) continue;
                const destPath = path.join(destRoot, rel);
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                fs.copyFileSync(srcPath, destPath);
            }
        }
    };
    for (const slugEntry of fs.readdirSync(themesSrcDir, { withFileTypes: true })) {
        if (!slugEntry.isDirectory() || slugEntry.name.startsWith('.') || slugEntry.name === 'standalone') continue;
        walk(path.join(themesSrcDir, slugEntry.name), path.join(themesSrcDir, slugEntry.name), path.join(themesDestDir, slugEntry.name));
    }
}

export function listRelativeFiles(rootDir, baseDir = rootDir) {
    if (!fs.existsSync(rootDir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const full = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listRelativeFiles(full, baseDir));
        } else if (entry.isFile()) {
            out.push(path.relative(baseDir, full).split(path.sep).join('/'));
        }
    }
    return out.sort();
}

function minifyStagedStaticAssets(rootDir) {
    if (!fs.existsSync(rootDir)) return;
    const stack = [rootDir];
    while (stack.length > 0) {
        const dir = stack.pop();
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
                continue;
            }
            if (!entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (ext !== '.js' && ext !== '.css') continue;
            if (entry.name.endsWith('.min.js') || entry.name === 'app.css' || entry.name === 'md-core.js' || entry.name === 'content-rules.js') continue;
            const raw = fs.readFileSync(full, 'utf8');
            const out = esbuild.transformSync(raw, {
                loader: ext === '.css' ? 'css' : 'js',
                minify: true,
                legalComments: 'none',
                target: 'es2022'
            });
            if (out && typeof out.code === 'string' && out.code.length > 0 && out.code.length < raw.length) {
                fs.writeFileSync(full, out.code, 'utf8');
            }
        }
    }
}

export function stageDeployableAssets(stageDir, options = {}) {
    const sourceDir = options.sourceDir ? path.resolve(options.sourceDir) : process.cwd();
    const cfaEnabled = options.cfaEnabled !== false;
    const includeLicense = options.includeLicense !== false;
    const keepAllBuckets = options.keepAllBuckets === true;
    const coreVersion = readCoreVersion(sourceDir);

    copyDirFiltered(path.join(sourceDir, 'public'), path.join(stageDir, 'public'), new Set(['styles']));
    if (typeof options.cleanStagePublic === 'function') {
        options.cleanStagePublic(stageDir);
    }

    copyThemeAssetsFiltered(path.join(sourceDir, 'themes'), path.join(stageDir, 'themes'));
    minifyStagedStaticAssets(path.join(stageDir, 'public'));
    minifyStagedStaticAssets(path.join(stageDir, 'themes'));
    copyDirFiltered(path.join(sourceDir, 'migrations'), path.join(stageDir, 'migrations'));

    const rootPkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
    const stagePkg = {
        name: rootPkg.name || 'walnut',
        version: rootPkg.version || coreVersion,
        private: true,
        type: 'module',
        license: includeLicense ? (rootPkg.license || 'MIT') : 'UNLICENSED',
        scripts: { deploy: 'node deploy.mjs' }
    };
    fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(stagePkg, null, 2) + '\n', 'utf8');

    if (typeof options.setupDeployScripts === 'function') {
        options.setupDeployScripts(stageDir, sourceDir);
    } else {
        fs.copyFileSync(path.join(sourceDir, 'scripts/deploy.mjs'), path.join(stageDir, 'deploy.mjs'));
    }
    fs.copyFileSync(path.join(sourceDir, 'scripts/sync-theme-assets.mjs'), path.join(stageDir, 'sync-theme-assets.mjs'));

    fs.writeFileSync(
        path.join(stageDir, '.walnut-release-manifest.json'),
        JSON.stringify({
            edition: keepAllBuckets ? 'pro' : 'community',
            cfaEnabled,
            publicFiles: listRelativeFiles(path.join(stageDir, 'public'))
        }, null, 2) + '\n',
        'utf8'
    );

    const licenseSrc = path.join(sourceDir, 'LICENSE');
    if (includeLicense && fs.existsSync(licenseSrc)) {
        fs.copyFileSync(licenseSrc, path.join(stageDir, 'LICENSE'));
    } else {
        removeIfExists(path.join(stageDir, 'LICENSE'));
    }

    if (Array.isArray(options.extraRootFiles)) {
        for (const item of options.extraRootFiles) {
            const srcFile = typeof item === 'string' ? path.join(sourceDir, item) : item?.src;
            const destName = typeof item === 'string' ? path.basename(item) : item?.destName;
            if (srcFile && destName && fs.existsSync(srcFile)) {
                fs.copyFileSync(srcFile, path.join(stageDir, destName));
            }
        }
    }

    const rawWrangler = fs.readFileSync(path.join(sourceDir, 'wrangler.jsonc'), 'utf8');
    const wranglerObj = parseWranglerJsonc(rawWrangler);
    wranglerObj.main = 'dist/index.js';
    delete wranglerObj.build;
    if (!keepAllBuckets) {
        stripExtraR2BucketsFromWrangler(wranglerObj);
        delete wranglerObj.analytics_engine_datasets;
        if (wranglerObj.vars && typeof wranglerObj.vars === 'object') {
            delete wranglerObj.vars.FEATURE_TOPOLOGY;
            delete wranglerObj.vars.FEATURE_BULK_LANDING;
            delete wranglerObj.vars.FEATURE_TRAFFIC_ANALYTICS;
        }
    }
    if (Array.isArray(wranglerObj.r2_buckets)) {
        wranglerObj.r2_buckets = wranglerObj.r2_buckets.map((b) => {
            const copy = { ...b };
            delete copy.preview_bucket_name;
            return copy;
        });
    }
    if (wranglerObj.vars && typeof wranglerObj.vars === 'object') {
        delete wranglerObj.vars.CF_ACCESS_MODE;
    }
    if (Array.isArray(wranglerObj.d1_databases)) {
        wranglerObj.d1_databases = wranglerObj.d1_databases
            .filter((db) => db?.binding !== 'test_DB' && db?.database_name !== 'walnut-test-db')
            .map((db) => ({
                ...db,
                database_name: db.database_name === 'test_DB' ? 'walnut-db' : db.database_name,
                database_id: ''
            }));
    }
    fs.writeFileSync(path.join(stageDir, 'wrangler.jsonc'), JSON.stringify(wranglerObj, null, 2) + '\n', 'utf8');
}

export function gzipTarStageDirectory(stageDir, outTarGzPath) {
    removeIfExists(outTarGzPath);
    execFileSync('tar', ['-czf', outTarGzPath, '.'], {
        cwd: stageDir,
        stdio: 'inherit',
        env: { ...process.env, GZIP: '-9', COPYFILE_DISABLE: '1' }
    });
}

export function verifyWorkerBundleStartup(filePath, label) {
    try {
        execFileSync(
            process.execPath,
            ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(filePath).href)}).catch(e=>{console.error(e);process.exit(1);})`],
            { stdio: 'pipe' }
        );
    } catch (err) {
        const stderr = err?.stderr ? String(err.stderr).trim() : '';
        throw new Error(`Worker bundle "${label}" failed top-level startup import check: ${stderr || err.message}`);
    }
}

export function collectJsBundleFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectJsBundleFiles(full));
        else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
    return out.sort();
}

export function measureWorkerBundle(entryPath, label, strictCap = true) {
    const rootDir = fs.statSync(entryPath).isDirectory() ? entryPath : path.dirname(entryPath);
    const jsFiles = collectJsBundleFiles(rootDir);
    const buffers = jsFiles.map((f) => fs.readFileSync(f));
    const totalRaw = buffers.reduce((sum, b) => sum + b.length, 0);
    const totalGz = zlib.gzipSync(Buffer.concat(buffers)).length;
    const rawKb = totalRaw / 1024;
    const gzKb = totalGz / 1024;
    const ratio = gzKb > 0 ? rawKb / gzKb : 0;
    const entrySize = fs.existsSync(entryPath) && fs.statSync(entryPath).isFile() ? fs.statSync(entryPath).size : 0;
    if (strictCap && ratio > 3.3) {
        throw new Error(`Release bundle "${label}" Gzip ratio ${ratio.toFixed(2)}x exceeded hard cap 3.30x`);
    }
    return {
        rawKb: rawKb.toFixed(2),
        gzKb: gzKb.toFixed(2),
        ratio: ratio.toFixed(2),
        entryKb: (entrySize / 1024).toFixed(2),
        chunkCount: jsFiles.length
    };
}

export function packThemeZipArtifacts(sourceDir, artifactsDir) {
    const packScript = path.join(sourceDir, 'scripts/pack-theme.mjs');
    const result = {
        universZipPath: '',
        universZipKb: '',
        folioZipPath: '',
        folioZipKb: ''
    };
    if (!fs.existsSync(packScript)) return result;

    const packTargets = [
        { dir: path.join(sourceDir, 'themes/standalone/univers'), slugFallback: 'univers', key: 'univers' },
        { dir: path.join(sourceDir, 'themes/standalone/folio'), slugFallback: 'folio', key: 'folio' }
    ];
    for (const target of packTargets) {
        const manifestPath = path.join(target.dir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        execFileSync(process.execPath, [packScript, `--theme-dir=${target.dir}`, `--out=${artifactsDir}`], {
            stdio: 'inherit'
        });
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const slug = String(manifest.slug || target.slugFallback).trim();
        const zipPath = path.join(artifactsDir, `${slug}.zip`);
        if (fs.existsSync(zipPath)) {
            const kb = (fs.statSync(zipPath).size / 1024).toFixed(2);
            if (target.key === 'univers') {
                result.universZipPath = zipPath;
                result.universZipKb = kb;
            } else {
                result.folioZipPath = zipPath;
                result.folioZipKb = kb;
            }
        }
    }
    return result;
}

export async function buildCommunityReleaseArtifacts(options = {}) {
    const sourceDir = options.sourceDir ? path.resolve(options.sourceDir) : process.cwd();
    const artifactsDir = options.artifactsDir ? path.resolve(options.artifactsDir) : path.resolve('release');
    const version = readCoreVersion(sourceDir);
    const extraPlugins = Array.isArray(options.esbuildPlugins) ? options.esbuildPlugins : [];
    fs.mkdirSync(artifactsDir, { recursive: true });

    const themeZips = options.themeZips || packThemeZipArtifacts(sourceDir, artifactsDir);
    const communityExtraFiles = [
        'README.md',
        'README.zh-CN.md',
        ...(themeZips.universZipPath ? [{ src: themeZips.universZipPath, destName: path.basename(themeZips.universZipPath) }] : []),
        ...(themeZips.folioZipPath ? [{ src: themeZips.folioZipPath, destName: path.basename(themeZips.folioZipPath) }] : [])
    ];

    const commStageDir = path.join(artifactsDir, '.tmp-community');
    const commCfaStageDir = path.join(artifactsDir, '.tmp-community-cfa');
    removeIfExists(commStageDir);
    removeIfExists(commCfaStageDir);

    try {
        // 1. Standard zero-config Community Edition (no Cloudflare Access prerequisite)
        const commDistDir = path.join(commStageDir, 'dist');
        removeIfExists(commDistDir);
        fs.mkdirSync(commDistDir, { recursive: true });
        await esbuild.build({
            entryPoints: { index: path.join(sourceDir, 'src/index.tsx') },
            bundle: true,
            splitting: true,
            chunkNames: 'chunks/[name]-[hash]',
            minify: true,
            format: 'esm',
            target: 'es2022',
            platform: 'neutral',
            conditions: ['workerd', 'worker', 'browser'],
            external: ['cloudflare:*', 'workerd:*'],
            treeShaking: true,
            legalComments: 'none',
            charset: 'utf8',
            plugins: [...extraPlugins, createMinifyTemplatePlugin()],
            define: { __BUILD_EDITION__: '"community"', __BUILD_CFA_ENABLED__: 'false' },
            outdir: commDistDir
        });
        stageDeployableAssets(commStageDir, {
            sourceDir,
            cfaEnabled: false,
            includeLicense: true,
            extraRootFiles: communityExtraFiles,
            cleanStagePublic: options.cleanStagePublic
        });
        verifyWorkerBundleStartup(path.join(commDistDir, 'index.js'), 'walnut-edge-cms-community');
        const commTarPath = path.join(artifactsDir, `walnut-edge-cms-community-v${version}.tar.gz`);
        gzipTarStageDirectory(commStageDir, commTarPath);

        // 2. CFA-hardened Community Edition (Cloudflare Access Zero Trust on /admin/setup, /admin/auth/cf-access, /admin/root/*)
        const commCfaDistDir = path.join(commCfaStageDir, 'dist');
        removeIfExists(commCfaDistDir);
        fs.mkdirSync(commCfaDistDir, { recursive: true });
        await esbuild.build({
            entryPoints: { index: path.join(sourceDir, 'src/index.tsx') },
            bundle: true,
            splitting: true,
            chunkNames: 'chunks/[name]-[hash]',
            minify: true,
            format: 'esm',
            target: 'es2022',
            platform: 'neutral',
            conditions: ['workerd', 'worker', 'browser'],
            external: ['cloudflare:*', 'workerd:*'],
            treeShaking: true,
            legalComments: 'none',
            charset: 'utf8',
            plugins: [...extraPlugins, createMinifyTemplatePlugin()],
            define: { __BUILD_EDITION__: '"community"', __BUILD_CFA_ENABLED__: 'true' },
            outdir: commCfaDistDir
        });
        stageDeployableAssets(commCfaStageDir, {
            sourceDir,
            cfaEnabled: true,
            includeLicense: true,
            extraRootFiles: communityExtraFiles,
            cleanStagePublic: options.cleanStagePublic
        });
        verifyWorkerBundleStartup(path.join(commCfaStageDir, 'dist/index.js'), 'walnut-edge-cms-community-cfa');
        const commCfaTarPath = path.join(artifactsDir, `walnut-edge-cms-community-cfa-v${version}.tar.gz`);
        gzipTarStageDirectory(commCfaStageDir, commCfaTarPath);

        return {
            version,
            commTarPath,
            commCfaTarPath,
            commTarKb: (fs.statSync(commTarPath).size / 1024).toFixed(2),
            commCfaTarKb: (fs.statSync(commCfaTarPath).size / 1024).toFixed(2),
            commStats: measureWorkerBundle(path.join(commStageDir, 'dist/index.js'), 'walnut-edge-cms-community', false),
            commCfaStats: measureWorkerBundle(path.join(commCfaStageDir, 'dist/index.js'), 'walnut-edge-cms-community-cfa', false),
            ...themeZips
        };
    } finally {
        removeIfExists(commStageDir);
        removeIfExists(commCfaStageDir);
    }
}

async function runCommunityPackageCli() {
    await ensureMaterialSymbolsSubset();
    await buildMdCoreAsset();
    syncStaticAssetVersions();
    const distDir = path.resolve('dist');
    removeIfExists(distDir);
    fs.mkdirSync(distDir, { recursive: true });
    const outfile = path.join(distDir, 'index.js');
    const metafilePath = path.join(distDir, 'meta.json');

    console.log('⚡ 打包构建 Walnut Edge CMS Community ESM Split Worker...');
    const result = await esbuild.build({
        entryPoints: { index: path.resolve('src/index.tsx') },
        bundle: true,
        splitting: true,
        chunkNames: 'chunks/[name]-[hash]',
        minify: true,
        format: 'esm',
        target: 'es2022',
        platform: 'neutral',
        conditions: ['workerd', 'worker', 'browser'],
        external: ['cloudflare:*', 'workerd:*'],
        treeShaking: true,
        legalComments: 'none',
        charset: 'utf8',
        plugins: [createMinifyTemplatePlugin()],
        define: {
            __BUILD_EDITION__: '"community"',
            __BUILD_CFA_ENABLED__: 'false'
        },
        outdir: distDir,
        metafile: true
    });

    fs.writeFileSync(metafilePath, JSON.stringify(result.metafile, null, 2));
    const stats = measureWorkerBundle(outfile, 'dist/index.js', false);
    console.log(`\n✅ Worker 构建完成: dist/index.js (Entry: ${stats.entryKb} KB, Chunks: ${stats.chunkCount}, Total: ${stats.rawKb} KB, Gzip: ${stats.gzKb} KB, 压缩比: ${stats.ratio}x)`);
    verifyWorkerBundleStartup(outfile, 'dist/index.js');

    const rel = await buildCommunityReleaseArtifacts();
    const themeLines = [
        ...(rel.universZipPath ? [`- \`${path.basename(rel.universZipPath)}\` (${rel.universZipKb} KB): 独立 Univers 主题可覆盖升级包（已同步内置于各发行包根路径；全新安装仍自动通过 D1 迁移直写预置 Univers）。`] : []),
        ...(rel.folioZipPath ? [`- \`${path.basename(rel.folioZipPath)}\` (${rel.folioZipKb} KB): 独立极简 Folio 主题可覆盖升级包（已同步内置于各发行包根路径）。`] : [])
    ];
    const releaseNotes = [
        '# Walnut Edge CMS Community Release Artifacts',
        '',
        `- \`walnut-edge-cms-community-v${rel.version}.tar.gz\` (${rel.commTarKb} KB, Worker: ${rel.commStats.rawKb} KB): 纯免费标准社区版（开箱即用派生初始化密码与登录，无需配置 Cloudflare Access；全新安装直写预置 Univers，并内置独立 \`univers.zip\` 与 \`folio.zip\` 供后续覆盖升级）。`,
        `- \`walnut-edge-cms-community-cfa-v${rel.version}.tar.gz\` (${rel.commCfaTarKb} KB, Worker: ${rel.commCfaStats.rawKb} KB): 纯免费 CFA 安全强化版（在 \`/admin/setup\`、\`/admin/auth/cf-access\` 与 \`/admin/root/*\` 强制启用 Cloudflare Access Zero Trust 校验；全新安装直写预置 Univers，并内置独立 \`univers.zip\` 与 \`folio.zip\` 供后续覆盖升级）。`,
        ...themeLines,
        '',
        '## 快速部署 / Quick Deploy',
        '',
        '```bash',
        `tar -xzf walnut-edge-cms-community-v${rel.version}.tar.gz`,
        'node deploy.mjs',
        '```',
        ''
    ].join('\n');
    fs.writeFileSync(path.resolve('release/RELEASE_NOTES.md'), releaseNotes, 'utf8');

    console.log('\n📦 社区版部署压缩包 (Gzip -9) 生成完成:');
    console.log(`   - 标准版 (免 CFA): release/walnut-edge-cms-community-v${rel.version}.tar.gz (${rel.commTarKb} KB, Worker: ${rel.commStats.rawKb} KB)`);
    console.log(`   - CFA 强化版: release/walnut-edge-cms-community-cfa-v${rel.version}.tar.gz (${rel.commCfaTarKb} KB, Worker: ${rel.commCfaStats.rawKb} KB)`);
    if (rel.universZipPath) console.log(`   - 独立主题包 (Univers): release/${path.basename(rel.universZipPath)} (${rel.universZipKb} KB)`);
    if (rel.folioZipPath) console.log(`   - 独立主题包 (Folio): release/${path.basename(rel.folioZipPath)} (${rel.folioZipKb} KB)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    runCommunityPackageCli().catch((err) => {
        console.error('❌ 社区版打包失败:', err);
        process.exit(1);
    });
}
