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
}

export interface KvStore {
  getWithMetadata(key: string): Promise<{ value: string | null; metadata: KvMetadata | null }>;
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

export interface LocalizedText {
  en: string;
  fr: string;
}

export interface ProviderDownloadLicence {
  checked_on: string;
  source_date_required?: boolean;
  name: LocalizedText;
  attribution: LocalizedText;
  url: LocalizedText;
  limits: LocalizedText;
  non_endorsement: LocalizedText;
  source: LocalizedText;
}

export interface StretchReceipts {
  days: Record<string, string>;
  months: Record<string, string>;
}

export interface PublicCityProvider {
  id: string;
  timezone: string;
  basemap_url?: string | null;
  basemap_v2_url?: string | null;
  record_through?: string | null;
  record_receipts?: Record<string, string>;
  stretch_receipts?: StretchReceipts;
  download_licence?: ProviderDownloadLicence | null;
  inputs?: {
    i3_alerts?: boolean;
    service_alerts?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PublicCityCatalog {
  cleaning_version?: string | number;
  answer_revision?: string;
  default_provider?: string;
  record_receipts_revision?: string;
  providers: PublicCityProvider[];
  [key: string]: unknown;
}
