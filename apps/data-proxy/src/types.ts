export type WaitUntil = (promise: Promise<unknown>) => void;

export type FetchFn = (input: Request | URL | string, init?: RequestInit) => Promise<Response>;

export interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete?(request: Request | string): Promise<boolean>;
}

export interface KvMetadata {
  contentType?: string;
  freshUntil?: number;
  tag?: string;
  settled?: boolean;
  /** Epoch ms of the put. Lets a later put skip an unchanged answer without letting its expiry lapse. */
  writtenAt?: number;
  /** SHA-256 of the stored body, so a later put can tell an unchanged answer without reading it. */
  sha256?: string;
}

export interface KvStore {
  getWithMetadata(key: string): Promise<{ value: string | null; metadata: KvMetadata | null }>;
  /** The body as a stream, so a caller that only needs the metadata can cancel it unread. */
  getWithMetadata(key: string, type: "stream"): Promise<{ value: ReadableStream | null; metadata: KvMetadata | null }>;
  put(
    key: string,
    value: string | ReadableStream | ArrayBuffer | ArrayBufferView,
    options?: { expirationTtl?: number; metadata?: KvMetadata },
  ): Promise<void>;
}

export interface R2ObjectBodyLike {
  etag?: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  body: ReadableStream<Uint8Array>;
  json<T = unknown>(): Promise<T>;
}

export interface R2Store {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: string | ReadableStream | ArrayBuffer | ArrayBufferView,
    options?: {
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string };
    },
  ): Promise<unknown>;
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface EngineFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface UsageDataPoint {
  indexes?: string[];
  blobs?: string[];
  doubles?: number[];
}

export interface UsageDataset {
  writeDataPoint(event?: UsageDataPoint): void;
}

interface BindingPorts {
  ENGINE?: EngineFetcher;
  QUESTION_LIMIT?: RateLimiter;
  CRAWLER_QUESTION_LIMIT?: RateLimiter;
  QUESTION_ANSWERS?: R2Store;
  QUESTION_LAST_GOOD?: KvStore;
  PROXY_USAGE?: UsageDataset;
}

/**
 * Generated Wrangler Env is the single source of truth for variable and secret names;
 * binding properties are narrowed to their minimal runtime ports so tests can provide
 * in-memory adapters without implementing full Cloudflare SDK classes.
 */
export type ProxyBindings = Partial<Omit<Env, keyof BindingPorts>> & BindingPorts;

export type Authorize = () => Response | null | Promise<Response | null>;

export type {
  CityCatalog,
  LocalizedText,
  ProviderDownloadLicence,
  PublicCity,
  PublicCityCatalog,
  PublicCityProvider,
  StretchReceipts,
} from "../../../contracts/v2.ts";
