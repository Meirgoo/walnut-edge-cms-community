import type { Context } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { findActiveSites } from '../../engine/core/dal/sites.dal';
import { findUserAdminSites } from '../../engine/core/dal/auth.dal';
import { getAdminLocale } from '../../engine/core/i18n';
import { DEFAULT_DEV_HOST } from '../../engine/core/url';
import { parseJson } from '../../engine/core/utils-core';
import { getRequestDb } from '../../engine/core/dal/d1-session';
import { hasCommercialFeature } from '../install-guard';

/**
 * Lightweight admin route context & request parsing helpers.
 * Kept separate from admin/routes/common.ts so non-content routes never pull themes.dal or relations.dal.
 */
export async function getAdminRouteContext(c: Context<AppHonoEnv>, preloadedSites?: any[]) {
    const db = getRequestDb(c, 'first-primary') ?? c.env.DB;
    const user = c.get('user');
    const isSuperAdmin = c.get('isSuperAdmin');
    const siteId = c.get('siteId');
    const locale = getAdminLocale(c);
    const canUseFeature = (feature: string = 'cms:*') => hasCommercialFeature(c, feature);
    const commercialVfs = (c.get('commercialVfs' as any) ?? null) as any;

    const tDbStart = performance.now();
    const cachedSites = !preloadedSites ? (c.get('adminSites' as any) as any[] | undefined) : undefined;
    const sites = preloadedSites || cachedSites || (
        isSuperAdmin
            ? await findActiveSites(db)
            : (user?.id ? await findUserAdminSites(db, user.id) : await findActiveSites(db))
    );
    if (!preloadedSites && !cachedSites) {
        c.set('adminSites' as any, sites);
        const timing = c.get('serverTiming' as any) as any;
        if (timing?.add) timing.add('db_sites', performance.now() - tDbStart);
    }
    const activeSite = (siteId ? sites.find(s => s.id === siteId) : sites[0]) || sites[0];
    const activeSiteId = activeSite?.id || '';
    const currentDomain = activeSite?.primary_domain || DEFAULT_DEV_HOST;
    const requestHost = c.get('host') || c.req.header('host') || DEFAULT_DEV_HOST;

    return {
        db,
        user,
        currentUser: user,
        isSuperAdmin: Boolean(isSuperAdmin),
        siteId,
        locale,
        canUseFeature,
        commercialVfs,
        sites,
        activeSite,
        activeSiteId,
        currentSiteId: activeSiteId,
        currentDomain,
        requestHost,
        autoClaimedDomain: String(c.get('autoClaimedDomain' as any) || ''),
        cfAccessEmail: c.get('cfAccessEmail') || '',
        cfAccessTeam: c.get('cfAccessTeam') || '',
        csrfToken: String(c.get('adminCsrfToken' as any) || '')
    };
}

export const parseNodeMetadata = (metadata: unknown): Record<string, any> => parseJson<Record<string, any>>(metadata, {});

export function extractNodeCategory(metaObj: Record<string, any>, fallback = ''): string {
    const raw = metaObj && typeof metaObj.category === 'string' ? metaObj.category.trim() : '';
    return (raw && raw !== '/') ? raw : fallback;
}

export function parseEntityIds(input: unknown): string[] {
    if (Array.isArray(input)) return input;
    if (typeof input === 'string') {
        try {
            const parsed = JSON.parse(input);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

export async function extractReqEntityIds(c: Context<any>): Promise<string[]> {
    const isJson = Boolean(c.req.header('content-type')?.includes('application/json'));
    const body = isJson ? await c.req.json().catch(() => ({})) : await c.req.parseBody().catch(() => ({}));
    return parseEntityIds((body as any).ids);
}
