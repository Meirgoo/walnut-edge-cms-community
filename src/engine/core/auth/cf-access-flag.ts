import type { Context } from 'hono';
import { isLocalHost } from '../url';

declare const __BUILD_CFA_ENABLED__: boolean | undefined;

let testCFAccessOverride: boolean | null = null;

// Allows unit tests to exercise nocfa branches without modifying the compile-time build flag.
export function setCFAccessBuildEnabledForTest(val: boolean | null): void {
    testCFAccessOverride = val;
}

export function isCFAccessBuildEnabled(): boolean {
    if (typeof __BUILD_CFA_ENABLED__ !== 'undefined' && __BUILD_CFA_ENABLED__ === false) {
        return false;
    }
    if (testCFAccessOverride !== null) {
        return testCFAccessOverride;
    }
    return typeof __BUILD_CFA_ENABLED__ === 'undefined' ? true : Boolean(__BUILD_CFA_ENABLED__);
}

export function isLocalDevCFAccessBypassEnabled(c: Context<any>): boolean {
    if (!isCFAccessBuildEnabled()) {
        return false;
    }
    if (c.env?.ENVIRONMENT !== 'development' || c.env?.ALLOW_INSECURE_DEV_CF_ACCESS !== 'true') {
        return false;
    }
    const host = String(c.get?.('host') || c.req.header('host') || '');
    return isLocalHost(host);
}
