import { defaultEdgeCache } from "./answer-cache.ts";
import type { EdgeCache, FetchFn, ProxyBindings, WaitUntil } from "./types.ts";

const EMPTY_CITIES: ReadonlySet<string> = new Set();
const EMPTY_BASEMAPS: ReadonlyMap<string, string> = new Map();
const noopWaitUntil: WaitUntil = () => {};
const defaultFetch: FetchFn = (input, init) => globalThis.fetch(input, init);

export interface ProxyAssets {
  publicCities?: ReadonlySet<string>;
  openDataCities?: ReadonlySet<string>;
  retiredBasemaps?: ReadonlyMap<string, string>;
  defaultCity?: string;
}

export interface ProxyContext {
  readonly env: ProxyBindings;
  readonly cache: EdgeCache | null;
  readonly fetch: FetchFn;
  readonly waitUntil: WaitUntil;
  readonly publicCities: ReadonlySet<string>;
  readonly openDataCities: ReadonlySet<string>;
  readonly retiredBasemaps: ReadonlyMap<string, string>;
  readonly defaultCity?: string;
}

export interface ProxyContextOptions extends ProxyAssets {
  env?: ProxyBindings;
  cache?: EdgeCache | null;
  fetch?: FetchFn;
  waitUntil?: WaitUntil;
}

/** Build the Workers runtime adapter from Cloudflare's generated Env and ExecutionContext. */
export function createWorkerContext(
  env: Env,
  ctx: ExecutionContext,
  assets: ProxyAssets = {},
): ProxyContext {
  return {
    env,
    cache: defaultEdgeCache(),
    fetch: defaultFetch,
    waitUntil: (promise) => ctx.waitUntil(promise),
    publicCities: assets.publicCities ?? EMPTY_CITIES,
    openDataCities: assets.openDataCities ?? assets.publicCities ?? EMPTY_CITIES,
    retiredBasemaps: assets.retiredBasemaps ?? EMPTY_BASEMAPS,
    defaultCity: assets.defaultCity,
  };
}

/** Build a ProxyContext with explicit adapters (used by local scripts and tests). */
export function createProxyContext(options: ProxyContextOptions = {}): ProxyContext {
  return {
    env: options.env ?? {},
    cache: options.cache ?? null,
    fetch: options.fetch ?? defaultFetch,
    waitUntil: options.waitUntil ?? noopWaitUntil,
    publicCities: options.publicCities ?? EMPTY_CITIES,
    openDataCities: options.openDataCities ?? options.publicCities ?? EMPTY_CITIES,
    retiredBasemaps: options.retiredBasemaps ?? EMPTY_BASEMAPS,
    defaultCity: options.defaultCity,
  };
}
