import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { hashPassword, verifyPassword, needsPasswordRehash, parsePasswordHashMeta } from '../core/auth/crypto';
import { nanoId } from '../kernel';
import {
    type IPluginEngine,
    type HookContext,
    type SiteRole,
    type AuthenticatedUser
} from '../types';
import {
    buildCreateUserStatement,
    buildAddSiteMemberStatement,
    buildUpdateUserStatement,
    buildUpdateUserPasswordStatement,
    findUserById,
    findUserMetadataById,
    buildUpdateUserMetadataStatement,
    buildUpsertSiteMemberRoleStatement,
    buildDeleteSiteMemberStatement,
    buildDeleteUserStatement,
    buildClearUserCfAccessSubStatement,
    buildIncrementUserTokenVersionStatement,
    buildDeleteUserMetadataStatement,
    hasOtherSiteMemberships,
    findUserForAuth,
    findUsersByEmailOrUsername,
    findSiteMemberRole
} from '../core/dal/auth.dal';
import { buildRevokeApiTokensByCreatorStatement } from '../core/dal/tokens.dal';
import { assertSiteAdmin, resolveActiveSiteId, assertPresent } from './auth-guard.helper';

export interface CreateUserActionParams {
    siteId: string;
    username: string;
    email: string;
    passwordPlain: string;
    role: SiteRole;
    globalRole?: 'user' | 'superadmin';
}

export interface EditUserActionParams {
    userId: string;
    username: string;
    email: string;
    globalRole: string;
    siteId: string;
    role: SiteRole;
    newPassword?: string;
}

export interface LoginContextResult {
    success: boolean;
    user?: AuthenticatedUser;
    error?: string;
}

async function buildUserRemovalStatements(
    db: D1Database,
    userId: string,
    siteId: string,
    isSuperAdmin: boolean
): Promise<D1PreparedStatement[]> {
    const sharedElsewhere = !isSuperAdmin && await hasOtherSiteMemberships(db, userId, siteId);
    if (sharedElsewhere) {
        // Only sever membership and tokens for the current site so shared users on other sites are preserved.
        return [
            buildDeleteSiteMemberStatement(db, userId, siteId),
            buildIncrementUserTokenVersionStatement(db, userId),
            buildRevokeApiTokensByCreatorStatement(db, userId, siteId)
        ];
    }
    return [
        buildDeleteSiteMemberStatement(db, userId),
        buildDeleteUserMetadataStatement(db, userId),
        buildRevokeApiTokensByCreatorStatement(db, userId),
        buildDeleteUserStatement(db, userId)
    ];
}

export function registerUsersAuthServices(engine: IPluginEngine): void {
    engine.registerService<CreateUserActionParams, { success: boolean; userId: string; linkedExisting?: boolean }>(
        'USER_CREATE',
        async (ctx) => {
            const params = ctx.data;
            const targetSiteId = await resolveActiveSiteId(ctx.dal, params.siteId || ctx.siteId);
            await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);
            if (params.globalRole === 'superadmin' && ctx.user?.global_role !== 'superadmin') {
                throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
            }

            const email = (params.email || '').trim();
            const username = (params.username || '').trim();
            if (!email || !username) {
                throw new Error('EMAIL_AND_USERNAME_REQUIRED');
            }

            const existingMatches = await findUsersByEmailOrUsername(ctx.dal.db, email, username);
            const byEmail = existingMatches.find((u) => u.email.toLowerCase() === email.toLowerCase());
            const byUsername = existingMatches.find((u) => u.username.toLowerCase() === username.toLowerCase());

            if (byEmail) {
                if (byUsername && byUsername.id !== byEmail.id) {
                    throw new Error('USER_IDENTITY_CONFLICT');
                }
                if (ctx.user?.global_role !== 'superadmin') {
                    throw new Error('EMAIL_ALREADY_EXISTS');
                }
                // Superadmin idempotently binds existing users to the site without altering their global role or password across tenants.
                await ctx.dal.batch([
                    buildUpsertSiteMemberRoleStatement(
                        ctx.dal.db,
                        nanoId('sm'),
                        targetSiteId,
                        byEmail.id,
                        params.role || 'visitor'
                    )
                ]);
                return { success: true, userId: byEmail.id, linkedExisting: true };
            }

            if (byUsername) {
                throw new Error('USERNAME_ALREADY_EXISTS');
            }
            if (!params.passwordPlain || !params.passwordPlain.trim()) {
                throw new Error('PASSWORD_REQUIRED');
            }
            if (params.passwordPlain.trim().length < 6) {
                throw new Error('PASSWORD_TOO_SHORT');
            }

            const userId = nanoId('u');
            const memberId = nanoId('sm');
            const passwordHash = await hashPassword(params.passwordPlain);
            const globalRole = params.globalRole || 'user';

            await ctx.dal.batch([
                buildCreateUserStatement(ctx.dal.db, {
                    id: userId,
                    email,
                    username,
                    passwordHash,
                    globalRole
                }),
                buildUpsertSiteMemberRoleStatement(
                    ctx.dal.db,
                    memberId,
                    targetSiteId,
                    userId,
                    params.role || 'visitor'
                )
            ]);

            return { success: true, userId };
        }
    );

    engine.tapBefore<EditUserActionParams>('USER_UPDATE', async (ctx) => {
        const targetSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
        await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);
        if (ctx.user?.global_role !== 'superadmin') {
            if (ctx.data?.globalRole === 'superadmin') {
                throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
            }
            const targetUser = await findUserById(ctx.dal.db, ctx.data?.userId);
            if (targetUser?.global_role === 'superadmin') {
                throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
            }
            assertPresent(await findSiteMemberRole(ctx.dal.db, targetSiteId, ctx.data?.userId));
            if (targetUser && ctx.data?.globalRole && ctx.data.globalRole !== targetUser.global_role) {
                throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
            }
            const sharesOtherSites = await hasOtherSiteMemberships(ctx.dal.db, ctx.data?.userId, targetSiteId);
            if (sharesOtherSites && targetUser) {
                const mutatesGlobalIdentity = (
                    (ctx.data?.username !== undefined && ctx.data.username !== targetUser.username)
                    || (ctx.data?.email !== undefined && ctx.data.email !== targetUser.email)
                    || Boolean(ctx.data?.newPassword && ctx.data.newPassword.length >= 6)
                );
                if (mutatesGlobalIdentity) {
                    throw new Error('FORBIDDEN_CROSS_SITE_USER_MUTATION');
                }
            }
        }
    });

    engine.registerService<EditUserActionParams, { success: boolean }>('USER_UPDATE', async (ctx) => {
        const params = ctx.data;
        const targetSiteId = await resolveActiveSiteId(ctx.dal, params.siteId || ctx.siteId);
        const trimmedNewPassword = typeof params.newPassword === 'string' ? params.newPassword.trim() : '';
        if (trimmedNewPassword.length > 0 && trimmedNewPassword.length < 6) {
            throw new Error('PASSWORD_TOO_SHORT');
        }
        const nowIso = new Date().toISOString();
        const batchList: D1PreparedStatement[] = [];
        const [prevUser, prevMemberRole] = await Promise.all([
            findUserById(ctx.dal.db, params.userId),
            findSiteMemberRole(ctx.dal.db, targetSiteId, params.userId)
        ]);

        const effectiveUsername = (typeof params.username === 'string' && params.username.trim())
            ? params.username.trim()
            : (prevUser?.username || '');
        const effectiveEmail = (typeof params.email === 'string' && params.email.trim())
            ? params.email.trim()
            : (prevUser?.email || '');
        const effectiveGlobalRole = params.globalRole || prevUser?.global_role || 'user';

        const passwordHash = trimmedNewPassword.length >= 6
            ? await hashPassword(trimmedNewPassword)
            : null;
        batchList.push(
            buildUpdateUserStatement(
                ctx.dal.db,
                params.userId,
                effectiveUsername,
                effectiveEmail,
                effectiveGlobalRole,
                passwordHash,
                nowIso
            )
        );
        batchList.push(
            buildUpsertSiteMemberRoleStatement(
                ctx.dal.db,
                nanoId('sm'),
                targetSiteId,
                params.userId,
                params.role
            )
        );

        const globalDowngraded = prevUser?.global_role === 'superadmin' && effectiveGlobalRole !== 'superadmin';
        const siteDowngraded = prevMemberRole === 'admin' && params.role !== 'admin';
        if (passwordHash || globalDowngraded || siteDowngraded) {
            batchList.push(buildIncrementUserTokenVersionStatement(ctx.dal.db, params.userId));
        }
        if (globalDowngraded || siteDowngraded) {
            batchList.push(buildRevokeApiTokensByCreatorStatement(ctx.dal.db, params.userId, globalDowngraded ? undefined : targetSiteId));
        }

        await ctx.dal.batch(batchList);
        return { success: true };
    });

    engine.registerService<{ id: string }, { success: boolean }>('USER_DELETE', async (ctx) => {
        const siteId = await resolveActiveSiteId(ctx.dal, ctx.siteId);
        await assertSiteAdmin(ctx.dal, siteId, ctx.user);
        const userId = ctx.data.id;
        if (ctx.user?.id && userId === ctx.user.id) {
            throw new Error('FORBIDDEN_SELF_DELETE');
        }
        const isSuper = ctx.user?.global_role === 'superadmin';
        if (!isSuper) {
            const targetUser = await findUserById(ctx.dal.db, userId);
            if (targetUser?.global_role === 'superadmin') {
                throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
            }
            assertPresent(await findSiteMemberRole(ctx.dal.db, siteId, userId));
        }
        await ctx.dal.batch(await buildUserRemovalStatements(ctx.dal.db, userId, siteId, isSuper));
        return { success: true };
    });

    engine.registerService<{ userIds: string[] }, { count: number; success: boolean }>(
        'USER_BATCH_DELETE',
        async (ctx) => {
            const siteId = await resolveActiveSiteId(ctx.dal, ctx.siteId);
            await assertSiteAdmin(ctx.dal, siteId, ctx.user);
            const userIds = ctx.data.userIds || [];
            if (userIds.length > 15) throw new Error('BATCH_LIMIT_EXCEEDED');
            const isSuper = ctx.user?.global_role === 'superadmin';
            const statements: D1PreparedStatement[] = [];
            for (const uid of userIds) {
                if (ctx.user?.id && uid === ctx.user.id) {
                    throw new Error('FORBIDDEN_SELF_DELETE');
                }
                if (!isSuper) {
                    const targetUser = await findUserById(ctx.dal.db, uid);
                    if (targetUser?.global_role === 'superadmin') {
                        throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
                    }
                    assertPresent(await findSiteMemberRole(ctx.dal.db, siteId, uid));
                }
                statements.push(...await buildUserRemovalStatements(ctx.dal.db, uid, siteId, isSuper));
            }
            if (statements.length > 0) {
                await ctx.dal.batch(statements);
            }
            return { count: userIds.length, success: true };
        }
    );

    const assertSelfOrSuperAdmin = (ctx: HookContext<{ userId?: string }>) => {
        if (!ctx.user) throw new Error('UNAUTHENTICATED');
        const targetUid = ctx.data?.userId || ctx.user.id;
        if (ctx.user.id !== targetUid && ctx.user.global_role !== 'superadmin') {
            throw new Error('FORBIDDEN_USER_ACCESS');
        }
    };

    engine.tapBefore<{ userId: string; newPasswordHash: string }>('USER_PASSWORD_CHANGE', (ctx) => {
        assertSelfOrSuperAdmin(ctx);
        const h = typeof ctx.data?.newPasswordHash === 'string' ? ctx.data.newPasswordHash.trim() : '';
        if (!h || !parsePasswordHashMeta(h) || /\s/.test(h)) {
            throw new Error('INVALID_PASSWORD_HASH_FORMAT');
        }
    });

    engine.registerService<{ userId: string; newPasswordHash: string }, { success: boolean }>(
        'USER_PASSWORD_CHANGE',
        async (ctx) => {
            await ctx.dal.batch([
                buildUpdateUserPasswordStatement(ctx.dal.db, ctx.data.userId, ctx.data.newPasswordHash),
                buildIncrementUserTokenVersionStatement(ctx.dal.db, ctx.data.userId)
            ]);
            return { success: true };
        }
    );

    engine.tapBefore('USER_PREFERENCES_SAVE', assertSelfOrSuperAdmin);

    engine.registerService<{ userId: string; timezone?: string; editor_split_mode?: string; list_page_size?: number; quick_action_shortcut?: string }, { success: boolean; metadata: Record<string, any> }>(
        'USER_PREFERENCES_SAVE',
        async (ctx) => {
            const existing = await findUserMetadataById(ctx.dal.db, ctx.data.userId);
            const merged = {
                ...existing,
                timezone: ctx.data.timezone ?? existing.timezone ?? 'auto',
                editor_split_mode: ctx.data.editor_split_mode ?? existing.editor_split_mode ?? 'split',
                list_page_size: ctx.data.list_page_size ?? existing.list_page_size ?? 20,
                quick_action_shortcut: ctx.data.quick_action_shortcut ?? existing.quick_action_shortcut ?? 'alt+k,cmd+k'
            };
            await ctx.dal.batch([
                buildUpdateUserMetadataStatement(ctx.dal.db, ctx.data.userId, JSON.stringify(merged))
            ]);
            return { success: true, metadata: merged };
        }
    );

    engine.registerService<{ usernameOrEmail: string; passwordPlain: string }, LoginContextResult>(
        'AUTH_LOGIN',
        async (ctx) => {
            try {
                const identifier = ctx.data.usernameOrEmail;
                const user = await findUserForAuth(ctx.dal.db, identifier);

                if (!user || !user.password_hash) {
                    return { success: false, error: 'INVALID_CREDENTIALS' };
                }

                const isValid = await verifyPassword(ctx.data.passwordPlain, user.password_hash);
                if (!isValid) {
                    return { success: false, error: 'INVALID_CREDENTIALS' };
                }

                if (needsPasswordRehash(user.password_hash) && ctx.dal?.db) {
                    const upgradedHash = await hashPassword(ctx.data.passwordPlain);
                    const rehashPromise = ctx.dal.batch([
                        buildUpdateUserPasswordStatement(ctx.dal.db, user.id, upgradedHash)
                    ]).catch(() => {});
                    if (ctx.executionCtx?.waitUntil) {
                        ctx.executionCtx.waitUntil(rehashPromise);
                    } else {
                        await rehashPromise;
                    }
                }

                return {
                    success: true,
                    user: {
                        id: user.id,
                        email: user.email,
                        username: user.username,
                        global_role: user.global_role,
                        auth_provider: 'password'
                    }
                };
            } catch (e: any) {
                return { success: false, error: e.message || 'LOGIN_ERROR' };
            }
        }
    );

    engine.tapBefore<{ userId?: string }>('AUTH_LOGOUT', assertSelfOrSuperAdmin);

    engine.registerService<{ userId?: string }, { success: boolean }>('AUTH_LOGOUT', async (ctx) => {
        const targetUid = ctx.data?.userId || ctx.user?.id;
        if (targetUid && ctx.dal?.db) {
            await ctx.dal.batch([buildIncrementUserTokenVersionStatement(ctx.dal.db, targetUid)]);
        }
        return { success: true };
    });

    engine.registerService<{ userId: string; siteId?: string }, { success: boolean }>(
        'USER_UNBIND_CF_ACCESS',
        async (ctx) => {
            const targetUserId = String(ctx.data?.userId || '').trim();
            if (!targetUserId) {
                throw new Error('USER_ID_REQUIRED');
            }
            if (!ctx.user?.id) {
                throw new Error('UNAUTHORIZED');
            }
            const isSelf = ctx.user.id === targetUserId;
            if (!isSelf) {
                const targetSiteId = await resolveActiveSiteId(ctx.dal, ctx.data?.siteId || ctx.siteId);
                await assertSiteAdmin(ctx.dal, targetSiteId, ctx.user);

                const targetUser = await findUserById(ctx.dal.db, targetUserId);
                if (!targetUser) {
                    throw new Error('USER_NOT_FOUND');
                }
                if (targetUser.global_role === 'superadmin' && ctx.user.global_role !== 'superadmin') {
                    throw new Error('FORBIDDEN_PRIVILEGE_ESCALATION');
                }
                if (ctx.user.global_role !== 'superadmin') {
                    const targetMemberRole = await findSiteMemberRole(ctx.dal.db, targetSiteId, targetUserId);
                    if (!targetMemberRole) {
                        throw new Error('FORBIDDEN_CROSS_SITE_USER_ACCESS');
                    }
                    if (await hasOtherSiteMemberships(ctx.dal.db, targetUserId, targetSiteId)) {
                        throw new Error('FORBIDDEN_CROSS_SITE_USER_MUTATION');
                    }
                }
            } else {
                const selfUser = await findUserById(ctx.dal.db, targetUserId);
                if (!selfUser) {
                    throw new Error('USER_NOT_FOUND');
                }
            }

            await ctx.dal.batch([
                buildClearUserCfAccessSubStatement(ctx.dal.db, targetUserId),
                buildIncrementUserTokenVersionStatement(ctx.dal.db, targetUserId)
            ]);
            return { success: true };
        }
    );
}
