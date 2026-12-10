import esbuild from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function buildBrowserIife(entryFile, outPath, globalName) {
    await esbuild.build({
        entryPoints: [path.resolve(entryFile)],
        bundle: true,
        minify: true,
        format: 'iife',
        globalName,
        target: 'es2022',
        platform: 'browser',
        legalComments: 'none',
        charset: 'utf8',
        footer: {
            js: `if (typeof window !== "undefined") window.${globalName} = ${globalName};`
        },
        outfile: outPath
    });
}

export async function buildMdCoreAsset(outPath = path.resolve('public/shared/md-core.js')) {
    await Promise.all([
        buildBrowserIife('src/engine/render/md-core.ts', outPath, 'WalnutMdCore'),
        buildBrowserIife('src/shared/content-rules.ts', path.resolve('public/shared/content-rules.js'), 'WalnutContentRules')
    ]);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    buildMdCoreAsset().catch((err) => {
        console.error('❌ Failed to build shared browser assets:', err);
        process.exit(1);
    });
}
