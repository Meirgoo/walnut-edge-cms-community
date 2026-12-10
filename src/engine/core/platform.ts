export interface PlatformCache {
    match(request: Request | string): Promise<Response | undefined>;
    put(request: Request | string, response: Response): Promise<void>;
    delete(request: Request | string): Promise<boolean>;
}

export interface PlatformAssets {
    fetch(request: Request | string): Promise<Response>;
}

export interface PlatformExecutionContext {
    waitUntil(promise: Promise<any>): void;
    passThroughOnException?(): void;
}

export interface PlatformPreparedStatement {
    bind(...values: unknown[]): PlatformPreparedStatement;
    first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[]; success?: boolean; meta?: Record<string, any> }>;
    run<T = Record<string, unknown>>(): Promise<{ results?: T[]; success: boolean; meta?: Record<string, any> }>;
    raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface PlatformDatabase {
    prepare(query: string): PlatformPreparedStatement;
    batch<T = unknown>(statements: PlatformPreparedStatement[]): Promise<Array<{ results: T[]; success?: boolean; meta?: Record<string, any> }>>;
    exec?(query: string): Promise<any>;
    dump?(): Promise<ArrayBuffer>;
    withSession?(constraintOrBookmark?: string): any;
}

export interface PlatformBucketObject {
    body?: ReadableStream<Uint8Array> | null;
    httpMetadata?: Record<string, any>;
    size?: number;
    etag?: string;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PlatformBucket {
    get(key: string): Promise<PlatformBucketObject | null>;
    put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob, options?: Record<string, any>): Promise<any>;
    delete(keys: string | string[]): Promise<void>;
    list(options?: Record<string, any>): Promise<{ objects: Array<{ key: string; size?: number; uploaded?: Date; httpMetadata?: Record<string, any> }>; truncated?: boolean; cursor?: string }>;
}

export interface PlatformRuntimeEnv {
    DB: PlatformDatabase | any;
    BUCKET: PlatformBucket | any;
    BUCKET_BACKUP?: PlatformBucket | any;
    KV?: any;
    ASSETS?: PlatformAssets;
    CACHE?: PlatformCache | null;
    AI?: any;
    ENVIRONMENT?: 'development' | 'production' | 'test';
    SESSION_SECRET?: string;
    TRUST_PROXY_HEADERS?: boolean | string;
    CLIENT_IP_HEADER?: string;
    PUBLIC_ASSETS_DOMAIN?: string;
    [key: string]: any;
}

/**
 * Resolve the active edge/HTTP cache: injected `env.CACHE` takes precedence
 * (`null` explicitly disables caching), otherwise fall back to Cloudflare `caches.default`.
 */
export function getEdgeCache(env?: Record<string, any> | null): PlatformCache | undefined {
    if (env && env.CACHE !== undefined) {
        return (env.CACHE as PlatformCache | null) || undefined;
    }
    const globalEnv = (globalThis as any).__CF_ENV__;
    if (globalEnv && globalEnv.CACHE !== undefined) {
        return (globalEnv.CACHE as PlatformCache | null) || undefined;
    }
    return (globalThis as any).caches?.default as PlatformCache | undefined;
}

export function createDefaultExecutionContext(
    onError?: (err: unknown) => void
): PlatformExecutionContext {
    return {
        waitUntil(promise: Promise<any>) {
            Promise.resolve(promise).catch((err) => {
                if (onError) onError(err);
                else console.error('[PlatformWaitUntil Error]', err);
            });
        }
    };
}
