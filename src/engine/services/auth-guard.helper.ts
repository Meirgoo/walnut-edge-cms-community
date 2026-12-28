import type { DAL } from '../dal';
import type { AuthenticatedUser, HookContext } from '../types';
import { isSiteAdminUser } from '../core/utils';
import { resolveMasterSiteId } from '../core/dal/sites.dal';
import { findSiteMemberRole } from '../core/dal/auth.dal';

export async function resolveActiveSiteId(dal: DAL, candidateSiteId?: string): Promise<string> {
    if (candidateSiteId && candidateSiteId.trim()) {
        return candidateSiteId.trim();
    }
    const masterId = await resolveMasterSiteId(dal.db);
    if (masterId) return masterId;
    const defaultSite = await dal.findFirstActiveSite();
    return defaultSite?.id || 'site_default';
}

export function assertAdminUser(ctx: HookContext<any>): void {
    if (!isSiteAdminUser(ctx.user)) {
        throw new Error('UNAUTHORIZED_ACCESS_REQUIRED');
    }
}

export async function assertSiteAdmin(dal: DAL, siteId: string, user?: AuthenticatedUser | null): Promise<void> {
    if (!user) {
        throw new Error('SECURITY_UNAUTHORIZED: Authentication required.');
    }
    if (user.auth_provider === 'api_token') {
        if (user.token_site_id !== siteId) {
            throw new Error(`SECURITY_UNAUTHORIZED: API token is not scoped to site "${siteId}".`);
        }
        return;
    }
    if (user.global_role !== 'superadmin') {
        const memberRole = await findSiteMemberRole(dal.db, siteId, user.id);
        if (memberRole !== 'admin') {
            throw new Error(`SECURITY_UNAUTHORIZED: User "${user.id}" is not an authorized administrator of site "${siteId}".`);
        }
    }
}

export async function requireScopedSiteAdmin(ctx: HookContext<any>, explicitSiteId?: string): Promise<string> {
    const siteId = await resolveActiveSiteId(ctx.dal, explicitSiteId ?? ctx.data?.siteId ?? ctx.siteId);
    await assertSiteAdmin(ctx.dal, siteId, ctx.user);
    return siteId;
}

export function denyCrossSite(): never {
    throw new Error('FORBIDDEN_CROSS_SITE_ACCESS');
}

export function assertPresent<T>(val: T | null | undefined): T {
    if (!val) denyCrossSite();
    return val;
}
