import type { Context } from 'hono';
import type { AppHonoEnv } from '../engine/types';
import { getSharedPluginEngine, isLicenseFeatureGranted } from '../engine/kernel';
import { isSystemInstalled } from '../engine/core/dal/runtime-cache.dal';
import { getRawD1Database } from '../engine/core/dal/d1-session';

const installedDbSet = new WeakSet<object>();

export function resetSystemInstalledCache(db?: any): void {
    if (db) {
        const raw = (getRawD1Database(db) || db) as object;
        installedDbSet.delete(raw);
    }
}

export async function checkSystemInstalledCached(db: any): Promise<boolean> {
    if (!db) return false;
    const rawKey = (getRawD1Database(db) || db) as object;
    if (installedDbSet.has(rawKey)) return true;
    const installed = await isSystemInstalled(db);
    if (installed) {
        installedDbSet.add(rawKey);
    }
    return installed;
}

export function hasCommercialFeature(c: Context<AppHonoEnv>, feature: string = 'cms:*'): boolean {
    const isBuildCommunity = typeof __BUILD_EDITION__ !== 'undefined' && __BUILD_EDITION__ === 'community';
    if (isBuildCommunity) return false;

    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    if (!pluginEngine.hasCommercialPlugins()) return false;

    const licenseResult = c.get('licenseResult' as any);
    if (!licenseResult || !licenseResult.valid) {
        return false;
    }

    const features: string[] = Array.isArray(licenseResult.features)
        ? licenseResult.features
        : (Array.isArray(licenseResult.payload?.limits?.features) ? licenseResult.payload.limits.features : []);

    return isLicenseFeatureGranted(features, feature);
}

export function initAdminPluginEngine(c: Context<AppHonoEnv>) {
    const pluginEngine = c.get('pluginEngine') || getSharedPluginEngine();
    c.set('pluginEngine', pluginEngine);
    return pluginEngine;
}

// Force full-page redirect when HTMX requests originate outside /admin (e.g. boosted public pages) to prevent injecting the admin shell into a public body.
export function handleExternalHtmxShellRedirect(c: Context<AppHonoEnv>): Response | null {
    if (!c.req.header('HX-Request')) return null;
    const hxCur = c.req.header('HX-Current-URL');
    let isExternalHxUrl = false;
    if (hxCur) {
        try {
            isExternalHxUrl = !new URL(hxCur, 'http://l').pathname.startsWith('/admin');
        } catch {
            isExternalHxUrl = true;
        }
    }
    if (c.req.header('HX-Boosted') === 'true' || isExternalHxUrl) {
        c.header('HX-Redirect', c.req.url);
        return c.body(null, 200);
    }
    return null;
}
