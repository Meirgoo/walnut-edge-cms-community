#!/usr/bin/env node
/**
 * Walnut Edge CMS Standalone Theme Packager
 * - Syncs edited templates/*.json, components/*.html, schemas/*.json, tokens.json, and assets/** into manifest metadata
 * - Produces a standard ZIP package at dist/<slug>.zip ready for Walnut Admin Theme ZIP import
 * - Optionally writes dist/manifest.inline.json (--inline) for single-JSON import
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const themeDirArg = process.argv.find((a) => a.startsWith('--theme-dir='));
const ROOT = themeDirArg
    ? path.resolve(themeDirArg.slice('--theme-dir='.length))
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function computeCrc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const dataBuf = entry.data;
        const crc = computeCrc32(dataBuf);
        const compressed = zlib.deflateRawSync(dataBuf, { level: 9 });
        const useDeflate = compressed.length < dataBuf.length;
        const payload = useDeflate ? compressed : dataBuf;
        const method = useDeflate ? 8 : 0;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt16LE(0, 10);
        localHeader.writeUInt16LE(0, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(payload.length, 18);
        localHeader.writeUInt32LE(dataBuf.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localChunks.push(localHeader, nameBuf, payload);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0x0800, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt16LE(0, 12);
        centralHeader.writeUInt16LE(0, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(payload.length, 20);
        centralHeader.writeUInt32LE(dataBuf.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralChunks.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + payload.length;
    }

    const centralBuf = Buffer.concat(centralChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, centralBuf, eocd]);
}

function walkFiles(dir, base = ROOT) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...walkFiles(full, base));
        } else if (entry.isFile()) {
            out.push(path.relative(base, full).split(path.sep).join('/'));
        }
    }
    return out;
}

function syncManifestAndBuild() {
    const manifestPath = path.join(ROOT, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const slug = String(manifest.slug || 'univers').trim();

    const tokensPath = path.join(ROOT, 'tokens.json');
    if (fs.existsSync(tokensPath)) {
        const tokensJson = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
        const { color_schemes, ...tokenValues } = tokensJson;
        manifest.tokens = tokenValues;
        if (Array.isArray(color_schemes)) {
            manifest.color_schemes = color_schemes;
        }
    }

    const tplFiles = walkFiles(path.join(ROOT, 'templates')).filter((f) => f.endsWith('.json'));
    if (tplFiles.length > 0) {
        manifest.templates = tplFiles.map((f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    }

    const schemaFiles = walkFiles(path.join(ROOT, 'schemas')).filter((f) => f.endsWith('.json'));
    if (schemaFiles.length > 0) {
        manifest.schemas = schemaFiles.map((f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')));
        manifest.dataset_templates = manifest.schemas.map((s) => ({
            type: s.slug || s.type,
            name: s.name || s.slug,
            schema_binding: `schemas/${s.slug || s.type}.json`
        }));
    }

    manifest.assets = walkFiles(path.join(ROOT, 'assets'));
    const serializedManifest = JSON.stringify(manifest, null, 2) + '\n';
    if (process.argv.includes('--sync')) {
        fs.writeFileSync(manifestPath, serializedManifest, 'utf8');
    }

    const zipRelFiles = [
        ...(fs.existsSync(tokensPath) ? ['tokens.json'] : []),
        ...walkFiles(path.join(ROOT, 'templates')).filter((f) => f.endsWith('.html')),
        ...walkFiles(path.join(ROOT, 'components')).filter((f) => f.endsWith('.html')),
        ...schemaFiles,
        ...manifest.assets
    ];

    const entries = [
        { name: 'manifest.json', data: Buffer.from(serializedManifest, 'utf8') },
        ...zipRelFiles.map((rel) => ({
            name: rel,
            data: fs.readFileSync(path.join(ROOT, rel))
        }))
    ];

    const outArg = process.argv.find((a) => a.startsWith('--out='));
    let repoReleaseDir = '';
    for (const relUp of ['..', '../..', '../../..']) {
        const candidateRoot = path.resolve(ROOT, relUp);
        if (fs.existsSync(path.join(candidateRoot, 'wrangler.jsonc')) && fs.existsSync(path.join(candidateRoot, 'package.json'))) {
            repoReleaseDir = path.join(candidateRoot, 'release');
            break;
        }
    }
    const distDir = outArg
        ? path.resolve(outArg.slice('--out='.length))
        : (repoReleaseDir || path.join(ROOT, 'dist'));
    fs.mkdirSync(distDir, { recursive: true });
    const zipPath = path.join(distDir, `${slug}.zip`);
    const zipBuf = buildZipBuffer(entries);
    fs.writeFileSync(zipPath, zipBuf);

    if (process.argv.includes('--inline')) {
        const layoutPath = path.join(ROOT, manifest.layout_file || 'templates/layout.html');
        const inlineManifest = {
            ...manifest,
            ...(fs.existsSync(layoutPath) ? { layout_html: fs.readFileSync(layoutPath, 'utf8') } : {}),
            components: (manifest.components || []).map((c) => {
                const compPath = path.join(ROOT, c.template_path || `components/${c.slug}.html`);
                const { template_path, ...rest } = c;
                return {
                    ...rest,
                    template_html: fs.existsSync(compPath) ? fs.readFileSync(compPath, 'utf8') : (c.template_html || '')
                };
            })
        };
        fs.writeFileSync(path.join(distDir, `${slug}.manifest.json`), JSON.stringify(inlineManifest, null, 2) + '\n', 'utf8');
    }

    console.log(`✅ Built ${path.relative(process.cwd(), zipPath)} (${(zipBuf.length / 1024).toFixed(2)} KB, ${entries.length} files)`);
}

syncManifestAndBuild();
