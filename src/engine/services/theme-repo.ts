import { ThemeManifestZod } from '../types';
import { isSafeCoreWebhookUrl, verifySafeOutboundUrlWithDoH } from './webhook.plugin';
import { isReservedWikiPrefix } from '../../shared/content-rules';

export interface RepoConfig {
    url: string;
    type: 'github' | 'gitlab' | 'gitea' | 'custom';
    branch: string;
    encrypted_token?: string;
    token_iv?: string;
    last_synced_at?: string;
    commit_hash?: string;
}

export interface ParsedRepoInfo {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    repoType: 'github' | 'gitlab' | 'gitea' | 'custom';
}

export interface RepoThemeAsset {
    file_path: string;
    content: string;
    is_base64: boolean;
    content_type?: string;
}

export interface RepoThemeData {
    manifest: any;
    tokens: Record<string, any>;
    assets: RepoThemeAsset[];
    components: any[];
    templates: any[];
    schemas: any[];
    commitHash?: string;
    repoConfig: RepoConfig;
}

export type ThemeCodeScanMode = 'html' | 'js' | 'css';

function decodeJsObfuscations(input: string): string {
    return input
        .replace(/\\u\{([0-9a-f]+)\}/gi, (_, hex) => {
            const cp = parseInt(hex, 16);
            return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
        .replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
        .replace(/(['"`])\s*\+\s*(['"`])/g, '');
}

// Defense-in-depth scan: decodes unicode/hex escapes and string concatenation before matching hazardous sinks.
export function scanThemeSecurityCode(content: string, mode: ThemeCodeScanMode = 'html'): { safe: boolean; matched?: string } {
    if (!content || typeof content !== 'string') return { safe: true };
    const base = mode === 'js'
        ? content.trim().replace(/^<script\b[^>]*>/i, '').replace(/<\/script\b[^>]*>\s*$/i, '')
        : content;
    const normalized = mode === 'html'
        ? base
            .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
            .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCharCode(parseInt(dec, 10) || 0))
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&apos;|&#0?39;/gi, "'")
            .replace(/&colon;/gi, ':')
            .replace(/&tab;/gi, '\t')
            .replace(/&newline;/gi, '\n')
        : (mode === 'js' ? decodeJsObfuscations(base) : base);
    const dangerousPatterns = [
        { pattern: /(?:^|[^\w$.])eval\s*\(|\(\s*0\s*,\s*eval\s*\)|(?:window|self|globalThis)\s*(?:\?\.)?\s*\.\s*eval\b/i, name: 'eval()' },
        { pattern: /(?:^|[^\w$.])Function\s*\(|(?:\?\.\s*constructor|\.constructor)\s*(?:\?\.\s*constructor|\.constructor)|Reflect\s*\.\s*construct\s*\(\s*Function/i, name: 'Function()' },
        { pattern: /\b(?:setTimeout|setInterval|setImmediate)\s*\(\s*['"`]/i, name: 'string-eval timer' },
        { pattern: /\bdocument\s*(?:\?\.)?\s*\.\s*(?:cookie|domain)\b/i, name: 'document.cookie/domain' },
        { pattern: /\bdocument\s*(?:\?\.)?\s*\.\s*write(?:ln)?\s*\(/i, name: 'document.write()' },
        { pattern: /(?:\?\.)?\s*\.\s*(?:innerHTML|outerHTML)\s*=/i, name: 'innerHTML/outerHTML assignment' },
        { pattern: /(?:\?\.)?\s*\.\s*(?:insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe)\s*\(/i, name: 'unsafe DOM HTML sink' },
        { pattern: /(?:\?\.\s*)?\[\s*['"`](?:eval|Function|constructor|cookie|innerHTML|outerHTML|__proto__|prototype)['"`]\s*\]/i, name: 'computed dangerous property access' },
        ...(mode === 'js' ? [{ pattern: /\b(?:window|self|globalThis|document)\s*(?:\?\.)?\s*\[/i, name: 'computed global property access' }] : []),
        { pattern: /\b(?:import|importScripts)\s*\(/i, name: 'dynamic import()/importScripts()' },
        { pattern: /\bnavigator\.(?:sendBeacon|credentials|clipboard)\b/i, name: 'navigator exfiltration/credential API' },
        { pattern: /\b(?:window\.parent|window\.top|self\.parent)\b/i, name: 'window.parent/top' },
        { pattern: /\b__proto__\b|\b(?:Object|Reflect)\.setPrototypeOf\b/i, name: 'prototype pollution' },
        { pattern: /javascript\s*:/i, name: 'javascript: pseudo-protocol' },
        { pattern: /data\s*:\s*(?:text\/html|image\/svg\+xml)/i, name: 'hazardous data: URL' },
        { pattern: /<\s*\/\s*(?:style|script)\b/i, name: 'closing style/script tag breakout' },
        { pattern: /<\s*script\b/i, name: '<script> tag' },
        { pattern: /\bon[a-z]{2,}\s*=/i, name: 'inline on* handler' },
        ...(mode !== 'css' ? [
            { pattern: /<\s*foreignObject\b/i, name: '<foreignObject> tag' },
            { pattern: /<\s*iframe\b/i, name: '<iframe> tag' },
            { pattern: /<\s*object\b/i, name: '<object> tag' },
            { pattern: /<\s*embed\b/i, name: '<embed> tag' },
            { pattern: /<\s*base\b/i, name: '<base> tag' },
            { pattern: /<\s*meta[^>]*http-equiv\s*=\s*['"]?refresh/i, name: '<meta http-equiv="refresh"> tag' }
        ] : [
            { pattern: /@import\b/i, name: 'CSS @import' },
            { pattern: /expression\s*\(/i, name: 'CSS expression()' }
        ])
    ];

    for (const item of dangerousPatterns) {
        if (item.pattern.test(normalized)) {
            return { safe: false, matched: item.name };
        }
    }
    return { safe: true };
}

export function assertThemeSafe(content: string, label: string, mode: ThemeCodeScanMode = 'html'): void {
    const sec = scanThemeSecurityCode(content, mode);
    if (!sec.safe) {
        throw new Error(`SECURITY_THREAT_INTERCEPTED: ${label} contains hazardous code: ${sec.matched}`);
    }
}

export interface ThemeTemplateLintReport {
    errors: string[];
    warnings: string[];
}

// Flag raw HTML slots written with double braces ({{...}} escapes HTML) or unsupported nested #each blocks.
export function inspectThemeTemplateWarnings(meta: Record<string, any> | null | undefined): ThemeTemplateLintReport {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!meta || typeof meta !== 'object') return { errors, warnings };

    const checkTemplate = (tpl: string, label: string, isMdComponent = false) => {
        if (!tpl) return;
        const htmlSlotPat = isMdComponent
            ? /(?<!\{)\{\{(?!\{)\s*(content|raw_content)\s*\}\}(?!\})/g
            : /(?<!\{)\{\{(?!\{)\s*(content_html|page\.content|raw_content)\s*\}\}(?!\})/g;
        for (const m of tpl.matchAll(htmlSlotPat)) {
            errors.push(`${label} uses double braces {{${m[1]}}} for raw HTML slot; use {{{${m[1]}}}} instead`);
        }
        for (const m of tpl.matchAll(/(?<!\{)\{\{(?!\{)\s*(edge_head|edge_foot)\s*\}\}(?!\})/g)) {
            warnings.push(`${label} uses {{${m[1]}}}; prefer {{{${m[1]}}}} for raw document anchors`);
        }
        // Allow up to 2-level nested {{#each}} blocks while flagging deeper nesting or self-referential outer key reuse.
        const eachStack: string[] = [];
        let warnedDepth = false;
        let warnedSameKey = false;
        for (const tok of tpl.matchAll(/\{\{\s*(#each\b\s*([^}]*)|\/each\b)\s*\}\}/g)) {
            if (tok[1].startsWith('#each')) {
                const expr = String(tok[2] || '').trim();
                if (eachStack.length >= 1 && expr && eachStack.includes(expr) && !warnedSameKey) {
                    warnedSameKey = true;
                    warnings.push(`${label} nests {{#each ${expr}}} inside an outer loop with the same key; use this.<field> on the inner loop`);
                }
                eachStack.push(expr);
                if (eachStack.length > 2 && !warnedDepth) {
                    warnedDepth = true;
                    warnings.push(`${label} nests {{#each}} more than 2 levels deep; runtime caps nesting at 2 levels`);
                }
            } else if (eachStack.length > 0) {
                eachStack.pop();
            }
        }
        // Keep banning complex boolean logic, partials, and {{#with}} helpers while allowing single == / != and {{else if}} / {{#unless}}.
        if (/\{\{\s*(?:>\s*[\w./-]+|#with\b)/i.test(tpl)) {
            warnings.push(`${label} uses unsupported Handlebars syntax ({{> partial}} or {{#with}})`);
        }
        for (const m of tpl.matchAll(/\{\{\s*(?:#if|#unless|else\s+if)\s+([^}]+)\}\}/g)) {
            const cond = String(m[1] || '').trim();
            if (/(?:&&|\|\||[()<>]|===|!==)/.test(cond)) {
                warnings.push(`${label} uses unsupported complex condition "${cond}"; only single == / != literal comparisons are supported`);
                break;
            }
        }
    };

    if (meta.layout_html) checkTemplate(String(meta.layout_html), 'Theme layout_html');
    if (meta.layoutHtml) checkTemplate(String(meta.layoutHtml), 'Theme layout_html');
    if (meta.md_components && typeof meta.md_components === 'object') {
        for (const [k, tpl] of Object.entries(meta.md_components)) {
            if (typeof tpl === 'string' && tpl) checkTemplate(tpl, `Markdown component [${k}]`, true);
        }
    }
    for (const tpl of (Array.isArray(meta.templates) ? meta.templates : [])) {
        const html = tpl?.template_html || tpl?.templateHtml || '';
        if (html) checkTemplate(String(html), `Template [${tpl?.slug || tpl?.key || 'unknown'}]`);
    }
    for (const comp of (Array.isArray(meta.components) ? meta.components : [])) {
        const html = comp?.template_html || comp?.template || '';
        if (html) checkTemplate(String(html), `Component [${comp?.slug || comp?.name || 'unknown'}]`);
    }

    return { errors, warnings };
}

export function assertThemeManifestSafe(meta: Record<string, any> | null | undefined): void {
    if (!meta || typeof meta !== 'object') return;
    if (meta.layout_html) assertThemeSafe(String(meta.layout_html), 'Theme layout_html', 'html');
    if (meta.layoutHtml) assertThemeSafe(String(meta.layoutHtml), 'Theme layout_html', 'html');
    if (meta.custom_css) assertThemeSafe(String(meta.custom_css), 'Theme custom_css', 'css');
    if (meta.custom_js) assertThemeSafe(String(meta.custom_js), 'Theme custom_js', 'js');
    if (meta.md_components && typeof meta.md_components === 'object') {
        for (const [k, tpl] of Object.entries(meta.md_components)) {
            if (isReservedWikiPrefix(k)) {
                throw new Error(`RESERVED_WIKI_PREFIX: md_components cannot redefine reserved prefix "${k}" (article/page/micro)`);
            }
            if (typeof tpl === 'string' && tpl) assertThemeSafe(tpl, `Markdown component [${k}]`, 'html');
        }
    }
    for (const tpl of (Array.isArray(meta.templates) ? meta.templates : [])) {
        const html = tpl?.template_html || tpl?.templateHtml || '';
        if (html) assertThemeSafe(String(html), `Template [${tpl?.slug || tpl?.key || 'unknown'}]`, 'html');
        const metaHtml = tpl?.metadata?.html;
        if (metaHtml) assertThemeSafe(String(metaHtml), `Template [${tpl?.slug || tpl?.key || 'unknown'}] metadata.html`, 'html');
        if (Array.isArray(tpl?.blocks)) {
            for (const blk of tpl.blocks) {
                const blkJs = blk?.props?.custom_js ?? blk?.custom_js;
                if (typeof blkJs === 'string' && blkJs) {
                    assertThemeSafe(blkJs, `Template [${tpl?.slug || tpl?.key || 'unknown'}] block [${blk?.component || 'block'}] custom_js`, 'js');
                }
            }
        }
    }
    for (const layout of (Array.isArray(meta.layouts) ? meta.layouts : [])) {
        const lHtml = layout?.template_html || layout?.templateHtml || layout?.metadata?.html || layout?.html || '';
        if (lHtml) assertThemeSafe(String(lHtml), `Layout [${layout?.slug || layout?.key || 'unknown'}]`, 'html');
    }
    for (const comp of (Array.isArray(meta.components) ? meta.components : [])) {
        const html = comp?.template_html || comp?.template || '';
        if (html) assertThemeSafe(String(html), `Component [${comp?.slug || comp?.name || 'unknown'}]`, 'html');
        const defaultJs = comp?.default_props?.custom_js;
        if (typeof defaultJs === 'string' && defaultJs) {
            assertThemeSafe(defaultJs, `Component [${comp?.slug || comp?.name || 'unknown'}] custom_js`, 'js');
        }
    }
    const lint = inspectThemeTemplateWarnings(meta);
    if (lint.errors.length > 0) {
        throw new Error(`THEME_TEMPLATE_LINT_ERROR: ${lint.errors[0]}`);
    }
}

export function parseGitRepoUrl(rawUrl: string, defaultBranch = 'main'): ParsedRepoInfo {
    const trimmed = rawUrl.trim().replace(/\.git\/?$/, '');
    let urlObj: URL;
    try {
        urlObj = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    } catch {
        throw new Error('INVALID_REPO_URL');
    }

    if (urlObj.protocol !== 'https:' || urlObj.username || urlObj.password || !isSafeCoreWebhookUrl(urlObj.toString())) {
        throw new Error('INVALID_REPO_URL');
    }

    const host = urlObj.hostname.toLowerCase();
    const parts = urlObj.pathname.split('/').filter(Boolean);

    if (parts.length < 2) {
        throw new Error('INVALID_REPO_URL');
    }

    const owner = parts[0];
    const repo = parts[1];
    let branch = defaultBranch;

    if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'src' || parts[2] === '-/tree')) {
        branch = parts.slice(3).join('/');
    }

    let repoType: 'github' | 'gitlab' | 'gitea' | 'custom';
    if (host === 'github.com' || host.endsWith('.github.com')) {
        repoType = 'github';
    } else if (host === 'gitlab.com' || host.startsWith('gitlab.') || host.endsWith('.gitlab.com')) {
        repoType = 'gitlab';
    } else if (host === 'gitea.com' || host.startsWith('gitea.') || host.endsWith('.gitea.io')) {
        repoType = 'gitea';
    } else {
        repoType = 'custom';
    }

    return { host, owner, repo, branch, repoType };
}

export interface FetchRepoOptions {
    repoUrl: string;
    branch?: string;
    token?: string;
    fetchFn?: typeof fetch;
}

export async function fetchRepoThemeData(options: FetchRepoOptions): Promise<RepoThemeData> {
    const fetchImpl = options.fetchFn || globalThis.fetch;
    const parsed = parseGitRepoUrl(options.repoUrl, options.branch || 'main');
    const { host, owner, repo, branch, repoType } = parsed;
    if (repoType === 'custom') {
        throw new Error('UNSUPPORTED_GIT_HOST');
    }
    if (!(await verifySafeOutboundUrlWithDoH(`https://${host}/`, [], fetchImpl))) {
        throw new Error('INVALID_REPO_URL');
    }
    const token = options.token?.trim();
    let commitHash: string | undefined = undefined;
    const githubApiOrigin = host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;

    const headers: Record<string, string> = {
        'User-Agent': 'Edge-Theme-Service/1.0'
    };

    if (token) {
        if (repoType === 'gitlab') {
            headers['PRIVATE-TOKEN'] = token;
        } else {
            headers['Authorization'] = `token ${token}`;
        }
    }

    async function fetchFileFromRepo(filePath: string): Promise<string | null> {
        const cleanPath = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanPath || /[\x00-\x1f\x7f]/.test(cleanPath)) return null;
        const segments = cleanPath.split('/').filter(Boolean);
        if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null;
        const encodedPath = segments.map((s) => encodeURIComponent(s)).join('/');
        const encOwner = encodeURIComponent(owner);
        const encRepo = encodeURIComponent(repo);
        try {
            if (repoType === 'gitlab') {
                const projectId = encodeURIComponent(`${owner}/${repo}`);
                const url = `https://${host}/api/v4/projects/${projectId}/repository/files/${encodeURIComponent(segments.join('/'))}/raw?ref=${encodeURIComponent(branch)}`;
                const res = await fetchImpl(url, { headers, redirect: 'manual' });
                return res.ok ? await res.text() : null;
            }
            if (repoType === 'gitea') {
                const url = `https://${host}/api/v1/repos/${encOwner}/${encRepo}/raw/branch/${encodeURIComponent(branch)}/${encodedPath}`;
                const res = await fetchImpl(url, { headers, redirect: 'manual' });
                return res.ok ? await res.text() : null;
            }
            const url = `${githubApiOrigin}/repos/${encOwner}/${encRepo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
            const res = await fetchImpl(url, { headers: { ...headers, Accept: 'application/vnd.github.v3+json' }, redirect: 'manual' });
            if (!res.ok) return null;
            const data = await res.json() as any;
            if (data.content && data.encoding === 'base64') {
                return atob(data.content.replace(/\s+/g, ''));
            }
            if (data.download_url) {
                let dlUrlObj: URL;
                try {
                    dlUrlObj = new URL(data.download_url);
                } catch {
                    return null;
                }
                if (dlUrlObj.protocol !== 'https:' || !(await verifySafeOutboundUrlWithDoH(dlUrlObj.toString(), [], fetchImpl))) {
                    return null;
                }
                const sameOriginAsApi = dlUrlObj.hostname.toLowerCase() === 'api.github.com';
                const dlHeaders = sameOriginAsApi ? headers : { 'User-Agent': headers['User-Agent'] };
                const rawRes = await fetchImpl(dlUrlObj.toString(), { headers: dlHeaders, redirect: 'manual' });
                return rawRes.ok ? await rawRes.text() : null;
            }
            return null;
        } catch {
            return null;
        }
    }

    const manifestText = await fetchFileFromRepo('manifest.json');
    if (!manifestText) {
        throw new Error('MANIFEST_NOT_FOUND');
    }

    let manifestRaw: any;
    try {
        manifestRaw = JSON.parse(manifestText);
    } catch {
        throw new Error('INVALID_JSON');
    }

    const manifestParsed = ThemeManifestZod.safeParse(manifestRaw);
    if (!manifestParsed.success) {
        throw new Error(`INVALID_MANIFEST: Theme manifest validation failed: ${manifestParsed.error.issues.map(i => i.message).join(', ')}`);
    }
    const manifest = manifestParsed.data;

    const secName = scanThemeSecurityCode(`${manifest.name} ${manifest.description || ''}`);
    if (!secName.safe) {
        throw new Error(`SECURITY_THREAT_INTERCEPTED: Theme metadata contains hazardous code: ${secName.matched}`);
    }

    try {
        const encOwner = encodeURIComponent(owner);
        const encRepo = encodeURIComponent(repo);
        if (repoType === 'gitlab') {
            const url = `https://${host}/api/v4/projects/${encodeURIComponent(`${owner}/${repo}`)}/repository/commits/${encodeURIComponent(branch)}`;
            const res = await fetchImpl(url, { headers, redirect: 'manual' });
            if (res.ok) {
                const c = await res.json() as any;
                if (typeof c?.id === 'string' && c.id) commitHash = c.id;
            }
        } else if (repoType === 'gitea') {
            const url = `https://${host}/api/v1/repos/${encOwner}/${encRepo}/commits?sha=${encodeURIComponent(branch)}&limit=1`;
            const res = await fetchImpl(url, { headers, redirect: 'manual' });
            if (res.ok) {
                const c = await res.json() as any;
                if (Array.isArray(c) && typeof c[0]?.sha === 'string') commitHash = c[0].sha;
            }
        } else {
            const url = `${githubApiOrigin}/repos/${encOwner}/${encRepo}/commits/${encodeURIComponent(branch)}`;
            const res = await fetchImpl(url, { headers: { ...headers, Accept: 'application/vnd.github.v3+json' }, redirect: 'manual' });
            if (res.ok) {
                const c = await res.json() as any;
                if (typeof c?.sha === 'string' && c.sha) commitHash = c.sha;
            }
        }
    } catch {}

    const fetchRawFile = fetchFileFromRepo;

    const tokensContent = await fetchRawFile('tokens.json');
    let tokens: Record<string, any> = {};
    if (tokensContent) {
        try {
            tokens = JSON.parse(tokensContent);
        } catch {}
    }

    const rawComps = Array.isArray(manifest.components) ? manifest.components : (Array.isArray((manifest as any).blocks) ? (manifest as any).blocks : []);
    const compTexts = await Promise.all(rawComps.map((c: any) => c.template_path ? fetchRawFile(c.template_path) : Promise.resolve(null)));
    const components: any[] = rawComps.map((comp: any, i: number) => {
        const tplHtml = compTexts[i] || comp.templateHtml || comp.template_html || comp.template || '';
        assertThemeSafe(tplHtml, `Component [${comp.name || comp.type}] template`);
        return {
            ...comp,
            slug: comp.slug || comp.type,
            templateHtml: tplHtml,
            template_html: tplHtml
        };
    });

    const rawTemplates = Array.isArray(manifest.templates) ? manifest.templates.filter((t: any) => t && typeof t === 'object') : [];
    const rawLayouts = Array.isArray(manifest.layouts) ? manifest.layouts : [];
    const rawDatasets = Array.isArray(manifest.dataset_templates) ? manifest.dataset_templates : [];

    const [tplTexts, layoutTexts, dsTexts] = await Promise.all([
        Promise.all(rawTemplates.map((tpl: any) => tpl.template_path ? fetchRawFile(tpl.template_path) : Promise.resolve(null))),
        Promise.all(rawLayouts.map((layout: any) => layout.template_path ? fetchRawFile(layout.template_path) : Promise.resolve(null))),
        Promise.all(rawDatasets.map((ds: any) => ds.schema_binding ? fetchRawFile(ds.schema_binding) : Promise.resolve(null)))
    ]);

    const templates: any[] = [];
    rawTemplates.forEach((tpl: any, i: number) => {
        const tplHtml = tplTexts[i] || tpl.templateHtml || tpl.template_html || '';
        if (tplHtml) {
            assertThemeSafe(tplHtml, `Template [${tpl.name || tpl.slug || tpl.id}] `);
        }
        if (Array.isArray(tpl.blocks)) {
            assertThemeSafe(JSON.stringify(tpl.blocks), `Template [${tpl.name || tpl.slug || tpl.id}] blocks`);
        }
        templates.push({
            ...tpl,
            slug: tpl.slug || tpl.key || tpl.id,
            name: tpl.name || tpl.title || tpl.slug,
            ...(tplHtml ? { templateHtml: tplHtml } : {})
        });
    });

    rawLayouts.forEach((layout: any, i: number) => {
        const lHtml = layoutTexts[i] || '';
        assertThemeSafe(lHtml, `Page layout [${layout.name || layout.key}] `);
        templates.push({
            slug: layout.key,
            name: layout.name,
            metadata: { layout: layout.key, html: lHtml }
        });
    });

    const schemas: any[] = rawDatasets.map((ds: any, i: number) => {
        let sData: any = {};
        if (dsTexts[i]) {
            try { sData = JSON.parse(dsTexts[i]!); } catch {}
        }
        return {
            slug: ds.type,
            name: ds.name,
            metadata: sData
        };
    });

    const assets: RepoThemeAsset[] = [];
    const knownAssetPaths = new Set<string>();

    if (manifest.global_assets) {
        if (Array.isArray(manifest.global_assets.styles)) {
            manifest.global_assets.styles.forEach((p: string) => knownAssetPaths.add(p));
        }
        if (Array.isArray(manifest.global_assets.scripts)) {
            manifest.global_assets.scripts.forEach((p: string) => knownAssetPaths.add(p));
        }
    }
    if (Array.isArray(manifest.assets)) {
        manifest.assets.forEach((p: unknown) => {
            if (typeof p === 'string' && p.trim()) knownAssetPaths.add(p.trim());
        });
    }

    const assetList = Array.from(knownAssetPaths).map(p => p.replace(/^\/+/, ''));
    const assetContents = await Promise.all(assetList.map(cleanA => fetchRawFile(cleanA)));
    assetList.forEach((cleanA, i) => {
        const content = assetContents[i];
        if (content !== null) {
            const scanMode = cleanA.endsWith('.css') ? 'css' : (/\.(js|mjs)$/i.test(cleanA) ? 'js' : 'html');
            assertThemeSafe(content, `Static asset [${cleanA}] `, scanMode);
            assets.push({
                file_path: cleanA,
                content,
                is_base64: false,
                content_type: cleanA.endsWith('.css') ? 'text/css' : (cleanA.endsWith('.js') ? 'application/javascript' : 'text/plain')
            });
        }
    });

    return {
        manifest,
        tokens,
        assets,
        components,
        templates,
        schemas,
        commitHash,
        repoConfig: {
            url: options.repoUrl,
            type: repoType,
            branch,
            ...(commitHash ? { commit_hash: commitHash } : {}),
            last_synced_at: new Date().toISOString()
        }
    };
}
