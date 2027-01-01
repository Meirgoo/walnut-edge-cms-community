import { ThemeManifestZod } from '../types';
import { isSafeCoreWebhookUrl, verifySafeOutboundUrlWithDoH } from './webhook.plugin';
import {
    type ThemeCodeScanMode,
    scanThemeSecurityCode,
    assertThemeSafe,
    type ThemeTemplateLintReport,
    inspectThemeTemplateWarnings,
    assertThemeManifestSafe
} from '../../shared/theme-security';

export {
    type ThemeCodeScanMode,
    scanThemeSecurityCode,
    assertThemeSafe,
    type ThemeTemplateLintReport,
    inspectThemeTemplateWarnings,
    assertThemeManifestSafe
};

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
    // Exact public host allowlist prevents prefix-spoofed domains (e.g. gitlab.attacker.com) from bypassing SSRF policy.
    if (host === 'github.com') {
        repoType = 'github';
    } else if (host === 'gitlab.com') {
        repoType = 'gitlab';
    } else if (host === 'gitea.com') {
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

    const MAX_REPO_FILES = 80;
    const MAX_REPO_FILE_BYTES = 512 * 1024;
    let fetchedFileCount = 0;
    const makeFetchSignal = () => (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined);

    async function fetchFileFromRepo(filePath: string): Promise<string | null> {
        if (fetchedFileCount >= MAX_REPO_FILES) return null;
        fetchedFileCount++;
        const cleanPath = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanPath || /[\x00-\x1f\x7f]/.test(cleanPath)) return null;
        const segments = cleanPath.split('/').filter(Boolean);
        if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null;
        const encodedPath = segments.map((s) => encodeURIComponent(s)).join('/');
        const encOwner = encodeURIComponent(owner);
        const encRepo = encodeURIComponent(repo);
        const readBoundedText = async (res: Response): Promise<string | null> => {
            if (!res.ok) return null;
            const len = Number(res.headers?.get?.('content-length') || 0);
            if (Number.isFinite(len) && len > MAX_REPO_FILE_BYTES) return null;
            const txt = await res.text();
            return txt.length > MAX_REPO_FILE_BYTES ? null : txt;
        };
        try {
            if (repoType === 'gitlab') {
                const projectId = encodeURIComponent(`${owner}/${repo}`);
                const url = `https://${host}/api/v4/projects/${projectId}/repository/files/${encodeURIComponent(segments.join('/'))}/raw?ref=${encodeURIComponent(branch)}`;
                const res = await fetchImpl(url, { headers, redirect: 'manual', signal: makeFetchSignal() });
                return await readBoundedText(res);
            }
            if (repoType === 'gitea') {
                const url = `https://${host}/api/v1/repos/${encOwner}/${encRepo}/raw/branch/${encodeURIComponent(branch)}/${encodedPath}`;
                const res = await fetchImpl(url, { headers, redirect: 'manual', signal: makeFetchSignal() });
                return await readBoundedText(res);
            }
            const url = `${githubApiOrigin}/repos/${encOwner}/${encRepo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
            const res = await fetchImpl(url, { headers: { ...headers, Accept: 'application/vnd.github.v3+json' }, redirect: 'manual', signal: makeFetchSignal() });
            if (!res.ok) return null;
            const data = await res.json() as any;
            if (data.content && data.encoding === 'base64') {
                const decoded = atob(data.content.replace(/\s+/g, ''));
                return decoded.length > MAX_REPO_FILE_BYTES ? null : decoded;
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
                const rawRes = await fetchImpl(dlUrlObj.toString(), { headers: dlHeaders, redirect: 'manual', signal: makeFetchSignal() });
                return await readBoundedText(rawRes);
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
