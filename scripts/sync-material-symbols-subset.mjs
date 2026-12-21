import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const DEFAULT_FONT_REL_PATH = 'public/shared/material-symbols-subset.woff2';
const MAX_SUBSET_BYTES = 64 * 1024;
const VERSIONED_CSS_TARGETS = [
    'public/admin/layouts/admin-layout.html',
    'public/auth/pages/setup.html',
    'public/auth/pages/setup-already-installed.html',
    'public/shared/connect-grain.html'
];

// WOFF2 standard known table tags (index 0..62 per WOFF2 spec §5)
const WOFF2_KNOWN_TAGS = [
    'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
    'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
    'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
    'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
    'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
    'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
    'Gloc', 'Feat', 'Sill'
];

// Dynamically constructed icon names (theme presets / JS expressions / status maps)
const DYNAMIC_ICON_WHITELIST = [
    'chevron_right',
    'folder_delete',
    'home',
    'inbox',
    'label',
    'menu_open',
    'menu',
    'arrow_upward',
    'arrow_downward',
    'unfold_more'
];

const IGNORE_TEXT_TOKENS = new Set(['asc', 'desc', 'true', 'false', 'null', 'undefined']);

/**
 * Parse GSUB ligature icon names directly from a WOFF2 font without external tools.
 */
export function parseWoff2Ligatures(fontBuffer) {
    if (!Buffer.isBuffer(fontBuffer) || fontBuffer.subarray(0, 4).toString('ascii') !== 'wOF2') {
        throw new Error('Invalid WOFF2 font signature');
    }
    const numTables = fontBuffer.readUInt16BE(12);
    const totalCompressed = fontBuffer.readUInt32BE(16);
    let pos = 48;

    const readBase128 = () => {
        let acc = 0;
        for (let i = 0; i < 5; i++) {
            const b = fontBuffer[pos++];
            acc = (acc << 7) | (b & 0x7f);
            if ((b & 0x80) === 0) return acc;
        }
        throw new Error('Invalid UIntBase128 length in WOFF2 header');
    };

    const tables = [];
    for (let i = 0; i < numTables; i++) {
        const flags = fontBuffer[pos++];
        const tagIdx = flags & 0x3f;
        const tag = tagIdx === 63
            ? fontBuffer.toString('ascii', pos, (pos += 4))
            : WOFF2_KNOWN_TAGS[tagIdx];
        const origLength = readBase128();
        const transformVer = (flags >>> 6) & 3;
        const hasTransform = (tag === 'glyf' || tag === 'loca') ? transformVer !== 3 : transformVer !== 0;
        const transformLength = hasTransform ? readBase128() : origLength;
        tables.push({ tag, transformLength });
    }

    const decompressed = zlib.brotliDecompressSync(fontBuffer.subarray(pos, pos + totalCompressed));
    let offset = 0;
    const slices = {};
    for (const t of tables) {
        slices[t.tag] = decompressed.subarray(offset, offset + t.transformLength);
        offset += t.transformLength;
    }

    const cmap = slices.cmap;
    const gsub = slices.GSUB;
    if (!cmap || !gsub) return new Set();

    const gidToChar = new Map();
    const numRecords = cmap.readUInt16BE(2);
    for (let i = 0; i < numRecords; i++) {
        const subOff = cmap.readUInt32BE(4 + i * 8 + 4);
        if (cmap.readUInt16BE(subOff) !== 4) continue;
        const segCount = cmap.readUInt16BE(subOff + 6) / 2;
        const endOff = subOff + 14;
        const startOff = endOff + segCount * 2 + 2;
        const deltaOff = startOff + segCount * 2;
        const rangeOff = deltaOff + segCount * 2;
        for (let s = 0; s < segCount; s++) {
            const endC = cmap.readUInt16BE(endOff + s * 2);
            const startC = cmap.readUInt16BE(startOff + s * 2);
            const delta = cmap.readInt16BE(deltaOff + s * 2);
            const ro = cmap.readUInt16BE(rangeOff + s * 2);
            for (let c = startC; c <= endC && c < 128; c++) {
                const gid = ro === 0
                    ? (c + delta) & 0xffff
                    : cmap.readUInt16BE(rangeOff + s * 2 + ro + (c - startC) * 2);
                if (gid) gidToChar.set(gid, String.fromCharCode(c));
            }
        }
    }

    const readCoverage = (covOff) => {
        const fmt = gsub.readUInt16BE(covOff);
        const out = [];
        if (fmt === 1) {
            const n = gsub.readUInt16BE(covOff + 2);
            for (let i = 0; i < n; i++) out.push(gsub.readUInt16BE(covOff + 4 + i * 2));
        } else if (fmt === 2) {
            const n = gsub.readUInt16BE(covOff + 2);
            for (let i = 0; i < n; i++) {
                const s = gsub.readUInt16BE(covOff + 4 + i * 6);
                const e = gsub.readUInt16BE(covOff + 6 + i * 6);
                for (let g = s; g <= e; g++) out.push(g);
            }
        }
        return out;
    };

    const ligatures = new Set();
    const walkSubtable = (sOff, lType) => {
        if (lType === 7) {
            return walkSubtable(sOff + gsub.readUInt32BE(sOff + 4), gsub.readUInt16BE(sOff + 2));
        }
        if (lType !== 4) return;
        const covGids = readCoverage(sOff + gsub.readUInt16BE(sOff + 2));
        const setCount = gsub.readUInt16BE(sOff + 4);
        for (let i = 0; i < setCount; i++) {
            const firstChar = gidToChar.get(covGids[i]);
            if (!firstChar) continue;
            const setOff = sOff + gsub.readUInt16BE(sOff + 6 + i * 2);
            const ligCount = gsub.readUInt16BE(setOff);
            for (let j = 0; j < ligCount; j++) {
                const ligOff = setOff + gsub.readUInt16BE(setOff + 2 + j * 2);
                const compCount = gsub.readUInt16BE(ligOff + 2);
                let name = firstChar;
                let ok = true;
                for (let k = 0; k < compCount - 1; k++) {
                    const ch = gidToChar.get(gsub.readUInt16BE(ligOff + 4 + k * 2));
                    if (!ch) { ok = false; break; }
                    name += ch;
                }
                if (ok) ligatures.add(name);
            }
        }
    };

    const lookupListOff = gsub.readUInt16BE(8);
    const lCount = gsub.readUInt16BE(lookupListOff);
    for (let i = 0; i < lCount; i++) {
        const lOff = lookupListOff + gsub.readUInt16BE(lookupListOff + 2 + i * 2);
        const lType = gsub.readUInt16BE(lOff);
        const sCount = gsub.readUInt16BE(lOff + 4);
        for (let j = 0; j < sCount; j++) {
            walkSubtable(lOff + gsub.readUInt16BE(lOff + 6 + j * 2), lType);
        }
    }
    return ligatures;
}

/**
 * Scan source, admin templates, shared JS, and themes for Material Symbols icon references.
 */
export function collectRequiredMaterialIcons(rootDir = process.cwd()) {
    const required = new Set(DYNAMIC_ICON_WHITELIST);
    const scanRoots = ['src', 'public', 'themes'];
    const exts = new Set(['.ts', '.tsx', '.html', '.js', '.json']);
    const spanRe = /material-symbols-outlined[^>]*>([a-z0-9_]+)</g;
    const miRe = /\bmi\(\s*['"]([a-z0-9_]+)['"]/g;
    const thumbRe = /makeThumb\([^,]+,\s*['"]([a-z0-9_]+)['"]/g;
    const assignRe = /(?:ico|icon|Icon|sep|chev)[a-zA-Z0-9_]*\.(?:textContent|innerText)\s*=\s*([^\n;]+)/g;
    const jsonIconRe = /"icon"\s*:\s*"([a-z0-9_]+)"/g;

    const addToken = (tok) => {
        if (!tok || IGNORE_TEXT_TOKENS.has(tok) || !/^[a-z0-9_]+$/.test(tok)) return;
        required.add(tok);
    };

    const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && exts.has(path.extname(entry.name))) {
                const text = fs.readFileSync(full, 'utf8');
                for (const m of text.matchAll(spanRe)) addToken(m[1]);
                for (const m of text.matchAll(miRe)) addToken(m[1]);
                for (const m of text.matchAll(thumbRe)) addToken(m[1]);
                if (full.includes(`${path.sep}themes${path.sep}`) && entry.name.endsWith('.json')) {
                    for (const m of text.matchAll(jsonIconRe)) addToken(m[1]);
                }
                for (const m of text.matchAll(assignRe)) {
                    for (const q of m[1].matchAll(/['"]([a-z0-9_]+)['"]/g)) {
                        addToken(q[1]);
                    }
                }
            }
        }
    };

    for (const dir of scanRoots) {
        walk(path.join(rootDir, dir));
    }
    return required;
}

async function fetchGoogleFontsSubsetWoff2(iconNames) {
    const sorted = Array.from(new Set(iconNames)).filter(Boolean).sort();
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const cssUrl = `https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined&icon_names=${sorted.join(',')}`;
    const cssRes = await fetch(cssUrl, { headers: { 'User-Agent': ua } });
    if (!cssRes.ok) {
        throw new Error(`Google Fonts CSS request failed (${cssRes.status})`);
    }
    const cssText = await cssRes.text();
    const match = cssText.match(/url\((https:\/\/[^)]+)\)\s*format\(['"]woff2['"]\)/);
    if (!match) {
        throw new Error(`Google Fonts CSS response did not contain a WOFF2 URL`);
    }
    const fontRes = await fetch(match[1], { headers: { 'User-Agent': ua } });
    if (!fontRes.ok) {
        throw new Error(`Google Fonts WOFF2 download failed (${fontRes.status})`);
    }
    return Buffer.from(await fontRes.arrayBuffer());
}

function syncMaterialSymbolsCacheHashes(rootDir, fontBuffer, checkOnly) {
    const hash = crypto.createHash('sha256').update(fontBuffer).digest('hex').slice(0, 8);
    const updates = [];

    const checkOrRewrite = (relPath, re, buildNext) => {
        const abs = path.join(rootDir, relPath);
        if (!fs.existsSync(abs)) return;
        const cur = fs.readFileSync(abs, 'utf8');
        const next = cur.replace(re, buildNext);
        if (next !== cur) {
            if (checkOnly) updates.push(relPath);
            else fs.writeFileSync(abs, next, 'utf8');
        }
    };

    checkOrRewrite(
        'public/shared/material-symbols.css',
        /\/shared\/material-symbols-subset\.woff2(?:\?v=[a-f0-9]+)?/g,
        () => `/shared/material-symbols-subset.woff2?v=${hash}`
    );
    checkOrRewrite(
        'public/admin/layouts/admin-layout.html',
        /\/shared\/material-symbols-subset\.woff2(?:\?v=[a-f0-9]+)?/g,
        () => `/shared/material-symbols-subset.woff2?v=${hash}`
    );
    for (const rel of VERSIONED_CSS_TARGETS) {
        checkOrRewrite(
            rel,
            /\/shared\/material-symbols\.css\?v=\{\{engine_version\}\}(?:-[a-f0-9]+)?/g,
            () => `/shared/material-symbols.css?v={{engine_version}}-${hash}`
        );
    }

    if (checkOnly && updates.length > 0) {
        throw new Error(
            `Stale Material Symbols cache hash in ${updates.join(', ')}. Run \`npm run build:icons\` to sync ?v=${hash}.`
        );
    }
    return hash;
}

/**
 * Verify or on-demand rebuild public/shared/material-symbols-subset.woff2.
 */
export async function ensureMaterialSymbolsSubset(options = {}) {
    const rootDir = options.rootDir ? path.resolve(options.rootDir) : process.cwd();
    const fontPath = path.join(rootDir, DEFAULT_FONT_REL_PATH);
    const checkOnly = options.checkOnly === true;
    const force = options.force === true;
    const prune = options.prune === true;

    const required = collectRequiredMaterialIcons(rootDir);
    let existing = new Set();
    let currentBuf = null;

    if (fs.existsSync(fontPath)) {
        currentBuf = fs.readFileSync(fontPath);
        if (currentBuf.length > MAX_SUBSET_BYTES) {
            throw new Error(`${DEFAULT_FONT_REL_PATH} exceeds ${MAX_SUBSET_BYTES / 1024} KB ceiling (${(currentBuf.length / 1024).toFixed(2)} KB)`);
        }
        existing = parseWoff2Ligatures(currentBuf);
    }

    const missing = Array.from(required).filter((icon) => !existing.has(icon)).sort();
    const targetIcons = prune ? Array.from(required) : Array.from(new Set([...existing, ...required]));

    if (missing.length === 0 && !force && !prune && currentBuf) {
        const fontHash = syncMaterialSymbolsCacheHashes(rootDir, currentBuf, checkOnly);
        console.log(`✅ [MaterialSymbols] Subset verified (${existing.size} glyphs, ${required.size} referenced, ${(currentBuf.length / 1024).toFixed(2)} KB <= 64 KB, hash=${fontHash})`);
        return { updated: false, glyphs: existing.size, referenced: required.size, bytes: currentBuf.length, hash: fontHash };
    }

    if (checkOnly) {
        throw new Error(
            `Missing Material Symbols glyphs in ${DEFAULT_FONT_REL_PATH}: ${missing.join(', ')}. Run \`npm run build:icons\` to regenerate the subset.`
        );
    }

    console.log(`🔤 [MaterialSymbols] Rebuilding on-demand WOFF2 subset (${missing.length > 0 ? `adding ${missing.join(', ')}` : 'refreshing'}, total ${targetIcons.length} icons)...`);
    const woff2Buf = await fetchGoogleFontsSubsetWoff2(targetIcons);
    if (woff2Buf.length > MAX_SUBSET_BYTES) {
        throw new Error(`Rebuilt font subset exceeds ${MAX_SUBSET_BYTES / 1024} KB ceiling (${(woff2Buf.length / 1024).toFixed(2)} KB)`);
    }
    const rebuiltGlyphs = parseWoff2Ligatures(woff2Buf);
    const stillMissing = Array.from(required).filter((icon) => !rebuiltGlyphs.has(icon)).sort();
    if (stillMissing.length > 0) {
        throw new Error(`Subsetted font still missing required icons: ${stillMissing.join(', ')}`);
    }

    fs.mkdirSync(path.dirname(fontPath), { recursive: true });
    fs.writeFileSync(fontPath, woff2Buf);
    const fontHash = syncMaterialSymbolsCacheHashes(rootDir, woff2Buf, false);
    console.log(`✅ [MaterialSymbols] Updated ${DEFAULT_FONT_REL_PATH} (${rebuiltGlyphs.size} glyphs, ${(woff2Buf.length / 1024).toFixed(2)} KB <= 64 KB, hash=${fontHash})`);
    return { updated: true, glyphs: rebuiltGlyphs.size, referenced: required.size, bytes: woff2Buf.length, hash: fontHash };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    const args = new Set(process.argv.slice(2));
    ensureMaterialSymbolsSubset({
        checkOnly: args.has('--check'),
        force: args.has('--force'),
        prune: args.has('--prune')
    }).catch((err) => {
        console.error('❌ [MaterialSymbols] Subset failed:', err?.message || err);
        process.exit(1);
    });
}
