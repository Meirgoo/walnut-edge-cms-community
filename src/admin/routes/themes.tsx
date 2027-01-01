import { Hono } from 'hono';
import { raw } from 'hono/html';
import type { AppHonoEnv } from '../../engine/types';
import { ThemeManifestZod } from '../../engine/types';
import { getThemesManagementData, findBrokenPageBlocksBySite } from '../../engine/core/dal/dashboard.dal';
import { getAdminLocale, t } from '../../engine/core/i18n';
import { findThemeById, findThemeVersions } from '../../engine/core/dal/themes.dal';
import { fetchAsset } from '../../engine/core/assets';
import { renderTemplate } from '../../engine/render/template';
import { normalizeContentSlug } from '../../shared/content-rules';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { scanThemeSecurityCode } from '../../shared/theme-security';
import { ThemesListPage } from '../pages/ThemesList';
import { parseJson } from '../../engine/core/utils-core';
import { getAdminRouteContext } from './context';
import { runAdminPipeline, resolveAdminErrorStatus } from './pipeline';
import { renderStatusBadge, asciiSafeJson } from './common-ui';

export const themesRouter = new Hono<AppHonoEnv>();

themesRouter.get('/', async (c) => {
    const ctx = await getAdminRouteContext(c);

    const [{ allThemes, deletedThemes, templates, components, schemas }, brokenDiagnostic] = await Promise.all([
        getThemesManagementData(ctx.db, ctx.activeSiteId),
        findBrokenPageBlocksBySite(ctx.db, ctx.activeSiteId)
    ]);
    const themeNode = (ctx.activeSite?.theme_id ? allThemes.find(th => th.id === ctx.activeSite.theme_id || th.slug === ctx.activeSite.theme_id) : undefined) || allThemes[0] || undefined;

    return c.html(
        <ThemesListPage
            themeNode={themeNode}
            allThemes={allThemes}
            deletedThemes={deletedThemes}
            templates={templates}
            components={components}
            schemas={schemas}
            brokenDiagnostic={brokenDiagnostic}
            {...ctx}
        />
    );
});

themesRouter.get('/api/broken-blocks', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const diag = await findBrokenPageBlocksBySite(ctx.db, ctx.activeSiteId);
    return c.json({ success: true, ...diag });
});

themesRouter.post('/api/import', async (c) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);

    try {
        const body = await c.req.parseBody();
        let jsonStr = (body['theme_json'] as string || '').trim();
        const jsonFile = body['file'] as File;

        if (jsonFile && typeof jsonFile.text === 'function') {
            jsonStr = await jsonFile.text();
        }

        if (!jsonStr) {
            return c.html(await renderStatusBadge(t(locale, 'themes.invalid_json_file'), 'text-red-600'), 400);
        }

        const scanResult = scanThemeSecurityCode(jsonStr);
        if (!scanResult.safe) {
            return c.html(await renderStatusBadge(t(locale, 'themes.threat_intercepted', { threat: scanResult.matched || '' }), 'text-red-600'), 403);
        }

        const pkg = JSON.parse(jsonStr);
        await runAdminPipeline<
            { pkg: Record<string, any> },
            { themeNodeId: string; success: boolean }
        >(c, 'THEME_IMPORT', { pkg }, siteId);

        c.header('HX-Refresh', 'true');
        return c.html(await renderStatusBadge(t(locale, 'themes.import_success'), 'text-amber-700'));
    } catch (e: any) {
        return c.html(await renderStatusBadge(t(locale, 'themes.import_failed', { reason: e.message || 'Error' }), 'text-red-600'), 400);
    }
});

const handleChunkApi = (c: any, fn: () => Promise<any>) => fn().then(res => c.json(res)).catch((e: any) => c.json({ error: e.message || 'CHUNK_ERROR' }, e.status || 500));

themesRouter.post('/api/chunk/init', (c) => handleChunkApi(c, async () => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.json<any>();
    const manifestParsed = ThemeManifestZod.safeParse(body.manifest);
    if (!manifestParsed.success) throw { message: 'INVALID_MANIFEST', status: 400 };
    const manifest = manifestParsed.data;
    const scanName = scanThemeSecurityCode(manifest.name + (manifest.description || ''));
    if (!scanName.safe) throw { message: 'UNSAFE_THEME_CODE', status: 403 };

    const themeSlug = manifest.slug || manifest.id;
    const mergedTokens = (body.tokens && Object.keys(body.tokens).length > 0)
        ? body.tokens
        : (manifest.tokens || {});

    const { themeNodeId } = await runAdminPipeline<
        { siteId: string; themeSlug: string; themeTitle: string; themeSummary: string; metadataJson: string },
        { themeNodeId: string; success: boolean }
    >(c, 'THEME_CHUNK_INIT', {
        siteId, themeSlug, themeTitle: manifest.name, themeSummary: manifest.description || '',
        metadataJson: JSON.stringify({ ...manifest, tokens: mergedTokens })
    }, siteId);
    return { success: true, themeId: themeSlug, themeNodeId };
}));

themesRouter.post('/api/chunk/asset', (c) => handleChunkApi(c, async () => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.json<any>();
    const themeId = body.theme_id?.replace(/[^a-zA-Z0-9_-]/g, '') || 'theme';
    const cleanPath = (body.file_path || '').replace(/^\/+/, '').replace(/\.\./g, '');
    if (!cleanPath) throw { message: 'INVALID_PATH', status: 400 };

    // Only store static browser assets in R2; HTML templates and config JSON belong in D1.
    if (!cleanPath.startsWith('assets/') || /\.(html|json)$/i.test(cleanPath)) {
        return { success: true, path: cleanPath, skipped: true };
    }

    if (/\.(js|mjs|html|svg)$/i.test(cleanPath)) {
        let textToScan = body.content;
        if (body.is_base64) {
            try {
                const bin = atob(String(body.content || ''));
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                textToScan = new TextDecoder('utf-8').decode(bytes);
            } catch {
                throw { message: 'INVALID_BASE64_CONTENT', status: 400 };
            }
        }
        const scanMode = /\.(js|mjs)$/i.test(cleanPath) ? 'js' : 'html';
        const scan = scanThemeSecurityCode(textToScan, scanMode);
        if (!scan.safe) throw { message: 'UNSAFE_ASSET_CODE', status: 403 };
    }
    await runAdminPipeline(c, 'THEME_CHUNK_ASSET', { siteId, themeSlug: themeId, relPath: cleanPath, content: body.content, isBase64: body.is_base64, contentType: body.content_type }, siteId);
    return { success: true, path: cleanPath };
}));

themesRouter.post('/api/chunk/blocks', (c) => handleChunkApi(c, async () => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.json<any>();
    const { count } = await runAdminPipeline<
        { siteId: string; themeSlug?: string; themeNodeId?: string; components?: any[]; templates?: any[]; schemas?: any[] },
        { count: number; success: boolean }
    >(c, 'THEME_CHUNK_BLOCKS', { siteId, themeSlug: body.theme_id, themeNodeId: body.theme_node_id, components: body.components, templates: body.templates, schemas: body.schemas }, siteId);
    return { success: true, count };
}));

themesRouter.post('/api/chunk/finish', (c) => handleChunkApi(c, async () => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.json<any>();
    const res = await runAdminPipeline<
        { siteId: string; themeSlug: string; themeNodeId?: string; activate?: boolean },
        { success: boolean; themeNodeId?: string }
    >(c, 'THEME_CHUNK_FINISH', { siteId, themeSlug: body.theme_id, themeNodeId: body.theme_node_id, activate: body.activate }, siteId);
    return { success: true, themeNodeId: res?.themeNodeId };
}));

async function handleThemeAction(
    c: any,
    action: string,
    dataOrGetter: Record<string, any> | ((siteId: string) => Record<string, any> | Promise<Record<string, any>>),
    successMsgOrKey: string,
    opts: { isKey?: boolean; emptyOnSuccess?: boolean; noRefresh?: boolean } = {}
) {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const data = typeof dataOrGetter === 'function' ? await dataOrGetter(siteId) : dataOrGetter;
        await runAdminPipeline(c, action, data, siteId);
        if (opts.emptyOnSuccess) {
            return c.body(null, 200);
        }
        const msg = (opts.isKey ?? true) ? t(locale, successMsgOrKey) : successMsgOrKey;
        if (opts.noRefresh) {
            c.header('HX-Trigger', asciiSafeJson({ showToast: { message: msg, type: 'success' } }));
            return c.body(null, 200);
        }
        c.header('HX-Refresh', 'true');
        return c.html(await renderStatusBadge(msg, 'text-amber-700'));
    } catch (e: any) {
        const failKey = (opts.isKey ?? true) ? successMsgOrKey.replace(/_success$/, '_failed') : '';
        const errMsg = failKey ? t(locale, failKey, { reason: e.message }) : (e.message || t(locale, 'common.error'));
        if (opts.noRefresh) {
            c.header('HX-Trigger', asciiSafeJson({ showToast: { message: errMsg, type: 'error' } }));
            return c.text(errMsg, 400);
        }
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: errMsg, type: 'error' } }));
        return c.html(await renderStatusBadge(errMsg, 'text-red-600 text-xs'), 400);
    }
}

themesRouter.post('/api/activate/:id', async (c) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        await runAdminPipeline(c, 'THEME_ACTIVATE', { themeId: c.req.param('id') }, siteId);
        const reqDb = getRequestDb(c, 'first-primary') ?? c.env.DB;
        const diag = await findBrokenPageBlocksBySite(reqDb, siteId);
        c.header('X-Broken-Pages-Count', String(diag.broken_pages_count));
        c.header('X-Broken-Blocks-Count', String(diag.broken_blocks_count));
        if (diag.broken_pages_count > 0) {
            c.header('HX-Trigger', asciiSafeJson({
                themeBrokenBlocks: diag,
                showToast: {
                    message: t(locale, 'themes.broken_blocks_detected_toast', {
                        pages: diag.broken_pages_count,
                        blocks: diag.broken_blocks_count
                    }),
                    type: 'warning'
                }
            }));
        }
        c.header('HX-Refresh', 'true');
        return c.html(await renderStatusBadge(t(locale, 'themes.activate_success'), 'text-amber-700'));
    } catch (e: any) {
        const errMsg = t(locale, 'themes.update_failed', { reason: e.message });
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: errMsg, type: 'error' } }));
        return c.html(await renderStatusBadge(errMsg, 'text-red-600 text-xs'), 400);
    }
});

themesRouter.delete('/api/template/:id', (c) =>
    handleThemeAction(c, 'TEMPLATE_DELETE', (siteId) => ({ siteId, templateId: c.req.param('id') }), 'themes.delete_failed', { emptyOnSuccess: true })
);

themesRouter.delete('/api/component/:id', (c) =>
    handleThemeAction(c, 'COMPONENT_DELETE', (siteId) => ({ siteId, componentId: c.req.param('id') }), 'themes.delete_failed', { emptyOnSuccess: true })
);

themesRouter.post('/api/repo-import', async (c) => {
    const siteId = c.get('siteId') || '';
    const locale = getAdminLocale(c);
    try {
        const body = await c.req.json<any>();
        const result = await runAdminPipeline<
            { siteId?: string; repoUrl: string; branch?: string; token?: string; activate?: boolean },
            { success: boolean; themeId: string; themeNodeId: string; version: string }
        >(c, 'THEME_REPO_IMPORT', {
            siteId,
            repoUrl: body.repo_url || body.repoUrl,
            branch: body.branch,
            token: body.token,
            activate: !!body.activate
        }, siteId);

        c.header('HX-Refresh', 'true');
        return c.json(result);
    } catch (e: any) {
        return c.json({ error: e.message || t(locale, 'themes.import_failed', { reason: 'Error' }) }, resolveAdminErrorStatus(e));
    }
});

themesRouter.post('/api/update/:id', async (c) => {
    const siteId = c.get('siteId') || '';
    const themeId = c.req.param('id');
    const locale = getAdminLocale(c);
    try {
        const result = await runAdminPipeline<
            { siteId?: string; themeId: string; force?: boolean },
            { success: boolean; updated: boolean; alreadyLatest?: boolean; version: string; versionNumber?: number }
        >(c, 'THEME_UPDATE', { siteId, themeId, force: true }, siteId);

        c.header('HX-Refresh', 'true');
        const msg = result.alreadyLatest
            ? t(locale, 'themes.already_latest', { version: result.version })
            : t(locale, 'themes.update_success', { version: result.version });
        return c.html(await renderStatusBadge(msg, 'text-amber-700'));
    } catch (e: any) {
        const errMsg = t(locale, 'themes.update_failed', { reason: e.message });
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: errMsg, type: 'error' } }));
        return c.html(await renderStatusBadge(errMsg, 'text-red-600'), 400);
    }
});

themesRouter.post('/api/rollback/:id', (c) =>
    handleThemeAction(c, 'THEME_ROLLBACK', async (siteId) => {
        const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, any>;
        return {
            siteId,
            themeId: c.req.param('id'),
            targetVersionId: (body['version_id'] as string) || c.req.query('version_id'),
            targetVersionNumber: body['version_number'] ? Number(body['version_number']) : undefined
        };
    }, 'themes.rollback_success')
);

const themeIdAction = (act: string, key: string) => (c: any) =>
    handleThemeAction(c, act, (siteId) => ({ siteId, themeId: c.req.param('id') }), key);

themesRouter.delete('/api/:id', themeIdAction('THEME_DELETE', 'themes.delete_success'));

themesRouter.post('/api/restore/:id', themeIdAction('THEME_RESTORE', 'themes.restore_success'));

themesRouter.delete('/api/purge/:id', themeIdAction('THEME_PURGE', 'themes.purge_success'));

const scrubThemeMetaSnapshot = (rawMeta: unknown): unknown => {
    if (!rawMeta) return rawMeta;
    const isStr = typeof rawMeta === 'string';
    const obj = isStr ? parseJson<Record<string, any>>(rawMeta, {}) : (typeof rawMeta === 'object' ? { ...(rawMeta as Record<string, any>) } : null);
    if (!obj || typeof obj !== 'object') return rawMeta;
    if (obj.repo_config && typeof obj.repo_config === 'object') {
        const rc = { ...obj.repo_config };
        delete rc.encrypted_token;
        delete rc.token_iv;
        delete rc.access_token;
        delete rc.token;
        obj.repo_config = rc;
    }
    return isStr ? JSON.stringify(obj) : obj;
};

themesRouter.get('/api/versions/:id', async (c) => {
    const ctx = await getAdminRouteContext(c);
    const themeId = c.req.param('id');
    const theme = await findThemeById(ctx.db, themeId, ctx.activeSiteId);
    if (!theme) return c.json({ error: t(ctx.locale, 'themes.theme_not_found_msg') }, 404);
    const versions = await findThemeVersions(ctx.db, theme.id);
    const safeTheme = { ...theme, metadata: scrubThemeMetaSnapshot(theme.metadata) as any };
    const safeVersions = (versions || []).map((v: any) => ({
        ...v,
        metadata_snapshot: scrubThemeMetaSnapshot(v.metadata_snapshot)
    }));
    return c.json({ theme: safeTheme, versions: safeVersions });
});

const parseThemeBody = async (c: any, extra?: (b: any) => any) => {
    const b = (await c.req.parseBody().catch(() => ({}))) as Record<string, any>;
    return {
        name: b.name ? String(b.name) : undefined,
        slug: b.slug ? String(b.slug) : undefined,
        author: b.author !== undefined ? String(b.author) : undefined,
        description: b.description !== undefined ? String(b.description) : undefined,
        ...(extra ? extra(b) : {})
    };
};

themesRouter.post('/api/create', (c) =>
    handleThemeAction(c, 'THEME_CREATE', (siteId) => parseThemeBody(c, () => ({ siteId })), 'themes.create_success')
);

themesRouter.post('/api/fork', (c) =>
    handleThemeAction(c, 'THEME_FORK', (siteId) => parseThemeBody(c, (b) => ({ siteId, sourceThemeId: String(b.sourceThemeId || '') })), 'themes.fork_success')
);

themesRouter.post('/api/clone-template-page', async (c) => {
    const siteId = c.get('siteId') || '';
    const body = await c.req.parseBody();
    const sourceTemplateId = String(body['sourceTemplateId'] || '').trim();
    const title = String(body['title'] || '').trim();
    let slug = normalizeContentSlug(String(body['slug'] || ''), 'page');
    const summary = String(body['summary'] || '').trim();

    const ctx = await getAdminRouteContext(c);
    if (!title || !slug) {
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: t(ctx.locale, 'errors.missing_required_fields'), type: 'error' } }));
        return c.text(t(ctx.locale, 'errors.missing_required_fields'), 400);
    }
    const { allThemes } = await getThemesManagementData(ctx.db, ctx.activeSiteId || siteId);
    const cleanSourceId = sourceTemplateId.replace(/^template_/, '');

    let sourceTemplate: any = undefined;
    const activeThemeKey = String(ctx.activeSite?.theme_id || '').trim();
    const orderedThemes = activeThemeKey
        ? [...allThemes].sort((a, b) => {
            const aMatch = (a.id === activeThemeKey || a.slug === activeThemeKey) ? 0 : 1;
            const bMatch = (b.id === activeThemeKey || b.slug === activeThemeKey) ? 0 : 1;
            return aMatch - bMatch;
        })
        : allThemes;
    for (const th of orderedThemes) {
        const meta = parseJson<Record<string, any>>(th.metadata, {});
        const templates = meta.templates || [];
        const match = templates.find((t: any) =>
            t.id === sourceTemplateId || t.slug === sourceTemplateId || t.key === sourceTemplateId ||
            t.id === cleanSourceId || t.slug === cleanSourceId || t.key === cleanSourceId
        );
        if (match) {
            sourceTemplate = match;
            break;
        }
    }

    const blocks = sourceTemplate?.blocks || sourceTemplate?.metadata?.blocks || [];
    const layout = sourceTemplate?.layout || sourceTemplate?.metadata?.layout || 'default';

    try {
        const result = await runAdminPipeline(c, 'PAGE_SAVE', {
            siteId: ctx.activeSiteId || siteId,
            slug,
            type: 'page',
            title,
            summary: summary || sourceTemplate?.summary || sourceTemplate?.description || '',
            contentRaw: JSON.stringify(blocks),
            status: 'draft',
            metadata: {
                page_type: 'single',
                layout,
                og_title: title,
                og_description: summary,
            }
        });

        if (result && (result.success !== false && (result.id || result.success))) {
            const newPageId = String(result.id || result.pageId || '').trim();
            c.header('HX-Redirect', newPageId ? `/admin/pages/edit/${encodeURIComponent(newPageId)}` : '/admin/pages');
            return c.text('OK');
        } else {
            const err = result?.error || 'PAGE_CLONE_FAILED';
            c.header('HX-Trigger', asciiSafeJson({ showToast: { message: err, type: 'error' } }));
            return c.text(err, 400);
        }
    } catch (e: any) {
        const msg = e?.message || 'Error';
        c.header('HX-Trigger', asciiSafeJson({ showToast: { message: msg, type: 'error' } }));
        return c.text(msg, resolveAdminErrorStatus(e) as any);
    }
});

themesRouter.post('/api/metadata/:id', (c) =>
    handleThemeAction(c, 'THEME_UPDATE_METADATA', (siteId) => parseThemeBody(c, () => ({ siteId, themeId: c.req.param('id') })), 'themes.update_success')
);
