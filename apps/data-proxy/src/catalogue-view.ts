import type {
  CityId,
  PublicCityCatalog,
  PublicCityProvider,
  StretchReceipts,
} from "../../../contracts/v2.ts";
import { publicBasemapUrl } from "./basemap.ts";
import { engineCapabilities, type EngineCapabilities } from "./engine-skew.ts";
import { parsePublicCityCatalog } from "./validate.ts";

const DEFAULT_MAX_ENTRIES = 4;
const DATA_ORIGIN = /^https:\/\/data1?\.yesid\.dev$/;
const RECEIPTS_REVISION_PATTERN = /^[a-f0-9]{64}$/;

export function cleaningVersion(value: unknown): string | null {
  const version = String(value ?? "");
  return /^[1-9][0-9]{0,15}$/.test(version) ? version : null;
}

export function answerRevision(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value) ? value : null;
}

export interface CatalogueView {
  readonly version: string | null;
  readonly revision: string | null;
  readonly receiptsRevision: string | null;
  readonly receiptsHeader: string | null;
  readonly defaultProvider: CityId | null;
  readonly hasDefaultProvider: boolean;
  readonly capabilities: EngineCapabilities;
  provider(city: string | null | undefined): PublicCityProvider | undefined;
  receipts(city: string | null | undefined): Record<string, string> | undefined;
  stretchReceipts(city: string | null | undefined): StretchReceipts | undefined;
  publicJson(origin?: string): string;
}

export interface CatalogueCache {
  read(raw: string): CatalogueView | null;
  clear(): void;
}

export interface CreateCatalogueCacheOptions {
  maxEntries?: number;
  parse?: (raw: string) => PublicCityCatalog | null;
}

function buildCatalogueView(catalog: PublicCityCatalog): CatalogueView {
  const providersById = new Map<string, PublicCityProvider>();
  for (const provider of catalog.providers) {
    if (!providersById.has(provider.id)) providersById.set(provider.id, provider);
  }
  const version = cleaningVersion(catalog.cleaning_version);
  const revision = answerRevision(catalog.answer_revision);
  const receiptsRevision = catalog.record_receipts_revision ?? null;
  const receiptsHeader =
    receiptsRevision !== null && RECEIPTS_REVISION_PATTERN.test(receiptsRevision)
      ? receiptsRevision
      : null;
  const defaultProvider = catalog.default_provider ?? null;
  const hasDefaultProvider = defaultProvider !== null && providersById.has(defaultProvider);
  const capabilities = engineCapabilities(catalog.capabilities);
  const publicBodies = new Map<string, string>();

  function publicJson(origin = "https://data.yesid.dev"): string {
    const normalizedOrigin = DATA_ORIGIN.test(origin) ? origin : "https://data.yesid.dev";
    const cached = publicBodies.get(normalizedOrigin);
    if (cached !== undefined) return cached;
    const {
      record_receipts_revision: _receiptsRevision,
      capabilities: _capabilities,
      ...publicCatalog
    } = catalog;
    const serialized = JSON.stringify({
      ...publicCatalog,
      providers: catalog.providers.map(
        ({ basemap_url, record_receipts: _r, stretch_receipts: _s, ...provider }) => ({
          ...provider,
          basemap_v2_url: publicBasemapUrl(provider.id, basemap_url, normalizedOrigin),
        }),
      ),
    });
    publicBodies.set(normalizedOrigin, serialized);
    return serialized;
  }

  return {
    version,
    revision,
    receiptsRevision,
    receiptsHeader,
    defaultProvider,
    hasDefaultProvider,
    capabilities,
    provider(city) {
      return city ? providersById.get(city) : undefined;
    },
    receipts(city) {
      return city ? providersById.get(city)?.record_receipts : undefined;
    },
    stretchReceipts(city) {
      return city ? providersById.get(city)?.stretch_receipts : undefined;
    },
    publicJson,
  };
}

/**
 * Bounded LRU cache of immutable parsed `/cities` views so repeated questions in a Worker
 * isolate reuse the parsed catalog, capability statement and serialized public `/v2/cities`
 * payload without re-parsing JSON or mutating cached state.
 */
export function createCatalogueCache({
  maxEntries = DEFAULT_MAX_ENTRIES,
  parse = parsePublicCityCatalog,
}: CreateCatalogueCacheOptions = {}): CatalogueCache {
  const entries = new Map<string, CatalogueView>();

  return {
    read(raw) {
      const hit = entries.get(raw);
      if (hit) {
        entries.delete(raw);
        entries.set(raw, hit);
        return hit;
      }
      const parsed = parse(raw);
      if (!parsed) return null;
      const view = buildCatalogueView(parsed);
      if (maxEntries > 0) {
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
        entries.set(raw, view);
      }
      return view;
    },
    clear() {
      entries.clear();
    },
  };
}

const defaultCatalogueCache = createCatalogueCache();

export function readCatalogueView(raw: string): CatalogueView | null {
  return defaultCatalogueCache.read(raw);
}
