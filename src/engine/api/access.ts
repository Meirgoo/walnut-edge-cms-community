import type { Context } from 'hono';
import type { AppHonoEnv } from '../types';
import { findSiteById, resolveSiteWithMemoryCache } from '../core/dal/site-fast.dal';
import { createHookContext } from '../kernel';
import { DEFAULT_DEV_HOST } from '../core/url';
import { parseJson } from '../core/utils-core';

export async function resolveApiReadAccess(
    c: Context<AppHonoEnv>,
    db: any,
    siteId: string,
    isAuthorizedUser: boolean,
    requiredScope: string
): Promise<{ allowApiOnly: boolean; site?: any } | { err: Response }> {
    const authHeader = c.req.header('authorization') || '';
    const rawApiToken = (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') || (c.req.header('x-api-key') || '').trim();
    const pluginEngine = c.get('pluginEngine');
    let hasValidApiToken = false;

    // Explicit Bearer / X-Api-Key credentials must fail closed when invalid instead of falling back to cookie sessions.
    if (rawApiToken) {
        if (!pluginEngine?.hasService('API_TOKEN_VERIFY')) {
            return { err: c.json({ error: 'Forbidden: Commercial API token guard is required', code: 'COMMERCIAL_FEATURE_REQUIRED' }, 403) };
        }
        try {
            const verifyRes = await pluginEngine.runPipeline(createHookContext({
                action: 'API_TOKEN_VERIFY',
                data: { token: rawApiToken, siteId, requiredScope },
                c,
                siteId,
                dbConstraint: 'first-unconstrained'
            })) as { valid: boolean; error?: string };
            if (!verifyRes?.valid) {
                return { err: c.json({ error: `Unauthorized: ${verifyRes?.error || 'Invalid API token'}`, code: verifyRes?.error || 'UNAUTHORIZED_TOKEN' }, 401) };
            }
            hasValidApiToken = true;
        } catch (err: any) {
            const msg = String(err?.message || 'FORBIDDEN');
            const status = msg.startsWith('LICENSE_') ? 403 : 401;
            return { err: c.json({ error: msg, code: msg }, status as any) };
        }
    }

    const allowApiOnly = isAuthorizedUser || hasValidApiToken;
    if (!allowApiOnly) {
        const host = c.get('host') || DEFAULT_DEV_HOST;
        const resolvedSite = await resolveSiteWithMemoryCache(db, host);
        const site = (resolvedSite && resolvedSite.id === siteId) ? resolvedSite : await findSiteById(db, siteId);
        if (site) {
            const settings = parseJson<Record<string, any>>(site.settings, {});
            const rawMode = settings.site_mode as string | undefined;
            const isInternal = rawMode === 'internal' || rawMode === 'maintenance' || settings.routing?.maintenance_mode === 1;
            if (isInternal) {
                if (pluginEngine?.hasService('API_TOKEN_VERIFY')) {
                    return { err: c.json({ error: 'Unauthorized: Valid commercial API token required for internal mode', code: 'API_TOKEN_REQUIRED' }, 401) };
                }
                return { err: c.json({ error: 'Forbidden: Internal mode closes public API access', code: 'INTERNAL_MODE_API_FORBIDDEN' }, 403) };
            }
        }
        return { allowApiOnly: false, site };
    }

    return { allowApiOnly: true };
}
