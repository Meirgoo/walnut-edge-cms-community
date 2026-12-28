export const ALLOWED_ECOSYSTEM_APPS = new Set(['grain']);
export const ECOSYSTEM_APP_HEADERS = ['X-Edge-Ecosystem-App', 'X-Ecosystem-App'] as const;
export const ECOSYSTEM_PROTOCOL_VERSION = 1;
export const SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS = new Set<number>([1]);
export const ECOSYSTEM_PROTOCOL_VERSION_HEADERS = ['X-Edge-Ecosystem-Version', 'X-Ecosystem-Protocol-Version'] as const;

export function resolveEcosystemProtocolVersion(
    headerValue?: string | null,
    bodyValue?: unknown
): { ok: true; version: number } | { ok: false; raw: string } {
    const rawCandidate = (headerValue !== undefined && headerValue !== null && String(headerValue).trim() !== '')
        ? headerValue
        : bodyValue;
    if (rawCandidate === undefined || rawCandidate === null || String(rawCandidate).trim() === '') {
        return { ok: true, version: ECOSYSTEM_PROTOCOL_VERSION };
    }
    const cleaned = String(rawCandidate).trim().toLowerCase().replace(/^v/, '');
    const parsed = Number(cleaned);
    if (!Number.isInteger(parsed) || !SUPPORTED_ECOSYSTEM_PROTOCOL_VERSIONS.has(parsed)) {
        return { ok: false, raw: String(rawCandidate).trim() };
    }
    return { ok: true, version: parsed };
}
