import { cacheMatch, CLOSED_TTL, OPEN_TTL, scheduleCachePut } from "./answer-cache.ts";
import { cleanStorage, type CleanStorage } from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import { exposedCorsHeaders, jsonMessage, noStoreHeaders, noStoreJson, preflightResponse, type HeaderRecord } from "./cors.ts";
import {
  downloadLicence,
  downloadReadme,
  renderDownloadLicence,
  type DownloadFileEntry,
  type DownloadLicence,
} from "./download-licences.ts";
import { formatContentRange, formatUnsatisfiableRange, parseByteRange } from "./http-range.ts";
import { serviceDate } from "./question-params.ts";
import { admit, cleaningVersion, loadPublicCities, serviceToday } from "./questions.ts";
import type { PublicCityProvider } from "./types.ts";
import { isRecord, parsePublicCityCatalog } from "./validate.ts";

const TABLES = [
  "stop_events", "trip_days", "scheduled_stop_times", "vehicle_positions",
  "alerts", "feed_polls", "prediction_samples", "segment_runs",
].map((table) => `${table}.parquet`);
const SEGMENT_RUNS = "segment_runs.parquet";
const UNMEASURED = new Set(["no_raw_captures", "no_schedule_edition", "schedule_archive_unreadable"]);
const HEADERS = noStoreHeaders(exposedCorsHeaders("Content-Disposition", "Retry-After"));
const ALLOW = "GET, HEAD, OPTIONS";
const MAX_RANGE_DAYS = 400;
const RANGE_CONCURRENCY = 16;

interface RawDownloadDay {
  status: "missing" | "not_measured" | "complete";
  reason?: string;
  alerts_not_tracked?: boolean;
  source_date?: string;
  files: DownloadFileEntry[];
}

interface DownloadDayListing {
  city: string;
  service_date: string;
  cleaning_version: string;
  licence: DownloadLicence;
  status: "missing" | "not_measured" | "complete";
  reason?: string;
  alerts_not_tracked: boolean;
  files: Array<DownloadFileEntry & { url: string }>;
  readme_url: string | null;
}

function parseDownloadFileEntry(value: unknown): DownloadFileEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.name !== "string" ||
    typeof value.byte_size !== "number" || !Number.isSafeInteger(value.byte_size) || value.byte_size <= 0 ||
    typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)
  ) {
    return null;
  }
  return { name: value.name, byte_size: value.byte_size, sha256: value.sha256 };
}

function parseRawDownloadDay(value: unknown): RawDownloadDay | null {
  if (!isRecord(value)) return null;
  if (value.status !== "missing" && value.status !== "not_measured" && value.status !== "complete") {
    return null;
  }
  if (!Array.isArray(value.files)) return null;
  const files: DownloadFileEntry[] = [];
  for (const entry of value.files) {
    const parsed = parseDownloadFileEntry(entry);
    if (!parsed) return null;
    files.push(parsed);
  }
  if (value.reason !== undefined && typeof value.reason !== "string") return null;
  if (value.alerts_not_tracked !== undefined && typeof value.alerts_not_tracked !== "boolean") return null;
  if (value.source_date !== undefined && typeof value.source_date !== "string") return null;
  return {
    status: value.status,
    ...(value.reason !== undefined ? { reason: value.reason } : {}),
    ...(value.alerts_not_tracked !== undefined ? { alerts_not_tracked: value.alerts_not_tracked } : {}),
    ...(value.source_date !== undefined ? { source_date: value.source_date } : {}),
    files,
  };
}

export function isDownloadPath(path: string): boolean {
  return /^\/v2\/[^/]+\/download(?:\/|$)/.test(path);
}

function message(status: number, text: string, headers: HeaderRecord = {}): Response {
  return jsonMessage(status, text, { headers: { ...HEADERS, ...headers } });
}

function remember(
  ctx: ProxyContext,
  key: Request,
  body: string,
  ttl: number,
): void {
  scheduleCachePut(ctx.cache, key, body, {
    ttl,
    waitUntil: ctx.waitUntil,
    label: "Transit download cache write failed",
  });
}

async function activeVersion(
  ctx: ProxyContext,
  origin: string,
  city: string,
  date: string,
): Promise<string | null> {
  const key = new Request(`${origin}/__transit_download_cache/v2/version`);
  const cached = await cacheMatch(ctx.cache, key);
  if (cached) return cleaningVersion(await cached.text());
  if (!ctx.env.ENGINE) return null;
  // A single-day health request reports the live engine's version, including on missing days.
  const query = new URLSearchParams({ city, from: date, to: date });
  const response = await ctx.env.ENGINE.fetch(new Request(`https://transit-engine.internal/data-health?${query}`, {
    headers: { authorization: `Bearer ${ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN}` },
  }));
  if (!response.ok) return null;
  const version = cleaningVersion(response.headers.get("x-transit-cleaning-version"));
  await response.body?.cancel();
  if (version) remember(ctx, key, version, OPEN_TTL);
  return version;
}

async function readDay(
  bucket: CleanStorage,
  ctx: ProxyContext,
  origin: string,
  city: string,
  date: string,
  version: string,
  today: string,
): Promise<RawDownloadDay> {
  const directory = `${city}/${date}/v${version}`;
  const key = new Request(`${origin}/__transit_download_cache/v2/${directory}`);
  const cached = await cacheMatch(ctx.cache, key);
  if (cached) {
    try {
      const parsed = parseRawDownloadDay(await cached.json());
      if (parsed) return parsed;
    } catch {}
  }

  const object = await bucket.get(`${directory}/manifest.json`);
  if (!object) {
    const missing: RawDownloadDay = { status: "missing", reason: "no_manifest", files: [] };
    remember(ctx, key, JSON.stringify(missing), OPEN_TTL);
    return missing;
  }
  const manifest: unknown = await object.json();
  if (
    !isRecord(manifest) ||
    manifest.provider !== city ||
    manifest.service_date !== date ||
    manifest.cleaning_version !== version
  ) {
    throw new Error("Clean download manifest identity mismatch");
  }

  let day: RawDownloadDay;
  if (typeof manifest.status === "string" && UNMEASURED.has(manifest.status) && !("files" in manifest)) {
    day = { status: "not_measured", reason: manifest.status, files: [] };
  } else {
    const alertsNotTracked = manifest.alerts === "not_tracked";
    const expected = TABLES.filter((name) =>
      (!alertsNotTracked || name !== "alerts.parquet") &&
      (Number(version) >= 12 || name !== SEGMENT_RUNS));
    if (manifest.status !== undefined || (manifest.alerts !== undefined && !alertsNotTracked) ||
        !isRecord(manifest.files) || Object.keys(manifest.files).length !== expected.length) {
      throw new Error("Invalid clean download manifest");
    }
    const manifestFiles = manifest.files;
    const files: DownloadFileEntry[] = expected.map((name) => {
      const entry = manifestFiles[name];
      if (!isRecord(entry) ||
          typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
          typeof entry.byte_size !== "number" || !Number.isSafeInteger(entry.byte_size) || entry.byte_size <= 0) {
        throw new Error("Invalid clean download file identity");
      }
      return { name, byte_size: entry.byte_size, sha256: entry.sha256 };
    });
    day = { status: "complete", alerts_not_tracked: alertsNotTracked, files };
    if (typeof manifest.source_date === "string") day.source_date = manifest.source_date;
  }
  remember(ctx, key, JSON.stringify(day), date < today ? CLOSED_TTL : OPEN_TTL);
  return day;
}

async function downloadFile(
  request: Request,
  bucket: CleanStorage,
  key: string,
  filename: string,
  file: DownloadFileEntry,
): Promise<Response> {
  const etag = `"${file.sha256}"`;
  const headers: HeaderRecord = {
    ...HEADERS,
    "content-type": "application/vnd.apache.parquet",
    "content-disposition": `attachment; filename="${filename}"`,
    "accept-ranges": "bytes",
    etag,
  };
  const head = request.method === "HEAD";
  const fresh = request.headers.get("if-none-match")?.split(",").some((tag) =>
    ["*", etag].includes(tag.trim().replace(/^W\//, "")),
  );
  if (fresh) return new Response(null, { status: 304, headers });
  const ifRange = request.headers.get("if-range");
  const range = !head && (!ifRange || ifRange === etag)
    ? parseByteRange(request.headers.get("range"), file.byte_size)
    : undefined;
  if (range === null) {
    return new Response(null, {
      status: 416, headers: { ...headers, "content-range": formatUnsatisfiableRange(file.byte_size) },
    });
  }
  const object = head
    ? await bucket.head(key)
    : await bucket.get(key, range ? { range } : undefined);
  if (!object) return message(404, "file not found");
  if (object.size !== file.byte_size) {
    await object.body?.cancel();
    return message(503, "file differs from its manifest");
  }
  if (range) headers["content-range"] = formatContentRange(range.offset, range.length, file.byte_size);
  headers["content-length"] = String(range?.length ?? file.byte_size);
  return new Response(head ? null : object.body, { status: range ? 206 : 200, headers });
}

function buildDayListing(
  city: string,
  date: string,
  version: string,
  terms: DownloadLicence,
  provider: PublicCityProvider,
  rawDay: RawDownloadDay,
): DownloadDayListing {
  const { source_date, ...day } = rawDay;
  const licence = renderDownloadLicence(terms, provider.download_licence?.source_date_required, source_date);
  const link = (filename: string): string => `/v2/${city}/download/${date}/${filename}?version=${version}`;
  return {
    city,
    service_date: date,
    cleaning_version: version,
    licence,
    ...day,
    alerts_not_tracked: day.alerts_not_tracked ??
      (provider.inputs?.i3_alerts === false && provider.inputs?.service_alerts === false),
    files: day.files.map((file) => ({ ...file, url: link(file.name) })),
    readme_url: day.status === "complete" ? link("README.txt") : null,
  };
}

function isoDateRange(fromMs: number, toMs: number): string[] {
  const dates: string[] = [];
  for (let ms = fromMs; ms <= toMs; ms += 86_400_000) {
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await fn(item, index);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export async function serveDownload(
  request: Request,
  ctx: ProxyContext,
  visitorIp: string | null = request.headers.get("cf-connecting-ip"),
): Promise<Response> {
  const url = new URL(request.url);
  const match = /^\/v2\/([a-z0-9][a-z0-9_-]{0,63})\/download(?:\/([\d-]+)\/([\w.]+))?$/.exec(url.pathname);
  const city = match?.[1];
  if (!match || !city) return message(404, "not found");
  const pathDate = match[2];
  const name = match[3];
  if (name && name !== "README.txt" && !TABLES.includes(name)) return message(404, "file not found");

  const params = [...url.searchParams];
  const firstParam = params[0];
  let requestedDate: string | null = pathDate ?? null;
  let requestedRange: { from: string; to: string; fromMs: number; toMs: number } | null = null;
  let requestedVersion: string | null = null;
  if (name) {
    const param = url.searchParams.get("version");
    if (params.length > 1 || (params.length === 1 && (firstParam?.[0] !== "version" || !param)) ||
        (param && !cleaningVersion(param))) return message(400, "invalid download parameter");
    requestedVersion = param;
    if (requestedDate !== null && !Number.isFinite(serviceDate(requestedDate))) return message(404, "invalid date");
  } else if (params.length === 0) {
    requestedDate = null;
  } else if (params.length === 1 && firstParam?.[0] === "date" && firstParam[1]) {
    requestedDate = firstParam[1];
    if (!Number.isFinite(serviceDate(requestedDate))) return message(404, "invalid date");
  } else if (params.length === 2 &&
      url.searchParams.has("from") && url.searchParams.has("to") &&
      url.searchParams.getAll("from").length === 1 && url.searchParams.getAll("to").length === 1) {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!from || !to) return message(400, "invalid download parameter");
    const fromMs = serviceDate(from);
    const toMs = serviceDate(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return message(404, "invalid date");
    const dayCount = Math.round((toMs - fromMs) / 86_400_000) + 1;
    if (fromMs > toMs || dayCount > MAX_RANGE_DAYS) return message(400, "invalid download parameter");
    requestedRange = { from, to, fromMs, toMs };
  } else {
    return message(400, "invalid download parameter");
  }

  if (request.method === "OPTIONS") {
    return preflightResponse({
      "access-control-allow-methods": name ? ALLOW : "GET, OPTIONS",
      "access-control-allow-headers": "If-None-Match, If-Range, Range",
    });
  }
  if (request.method !== "GET" && (request.method !== "HEAD" || !name)) {
    return message(405, "use GET", { allow: name ? ALLOW : "GET, OPTIONS" });
  }
  const bucket = cleanStorage(ctx);
  if (!bucket || !ctx.env.ENGINE || !ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN) {
    return message(503, "downloads not configured");
  }

  let admission: Promise<Response | null> | undefined;
  const authorize = (): Promise<Response | null> => (admission ??= admit(ctx.env, visitorIp));
  const denied = await authorize();
  if (denied) return denied;

  try {
    const cities = await loadPublicCities(ctx, url.origin, authorize);
    if (cities.error) return cities.error;
    const catalog = parsePublicCityCatalog(cities.body);
    if (!catalog) return message(503, "downloads unavailable", { "retry-after": "30" });
    const provider = catalog.providers.find((entry) => entry.id === city);
    if (!provider) return message(404, "unknown city");

    const today = serviceToday(provider.timezone);
    if (!today) return message(503, "service timezone unavailable");
    const referenceDate = requestedRange
      ? requestedRange.to
      : (requestedDate ?? new Date(serviceDate(today) - 86_400_000).toISOString().slice(0, 10));
    const version = cleaningVersion(catalog.cleaning_version) ??
      await activeVersion(ctx, url.origin, city, referenceDate);
    if (!version) return message(503, "cleaning version unavailable", { "retry-after": "30" });
    if (name && requestedVersion && requestedVersion !== version) return message(404, "cleaning version unavailable");

    if (requestedRange) {
      const dates = isoDateRange(requestedRange.fromMs, requestedRange.toMs);
      let unavailable = false;
      let unlicensed = 0;
      const settled = await mapWithConcurrency(dates, RANGE_CONCURRENCY, async (date) => {
        const terms = downloadLicence(provider, date);
        if (!terms) {
          unlicensed++;
          unavailable = true;
          return null;
        }
        try {
          const rawDay = await readDay(bucket, ctx, url.origin, city, date, version, today);
          return buildDayListing(city, date, version, terms, provider, rawDay);
        } catch {
          unavailable = true;
          return null;
        }
      });
      const days = settled.filter((entry): entry is DownloadDayListing => entry !== null);
      if (days.length === 0 && unlicensed === dates.length) {
        return message(404, "download licence unavailable");
      }
      return noStoreJson({
        city,
        from: requestedRange.from,
        to: requestedRange.to,
        cleaning_version: version,
        unavailable,
        days,
      }, { headers: HEADERS });
    }

    const date = referenceDate;
    const terms = downloadLicence(provider, date);
    if (!terms) return message(404, "download licence unavailable");
    const rawDay = await readDay(bucket, ctx, url.origin, city, date, version, today);
    const listing = buildDayListing(city, date, version, terms, provider, rawDay);
    if (!name) {
      return noStoreJson(listing, { headers: HEADERS });
    }
    if (listing.status !== "complete") return message(404, "day has no completed files");
    const filename = `transit-${city}-${date}-v${version}-${name}`;
    if (name === "README.txt") {
      return new Response(request.method === "HEAD" ? null : downloadReadme(listing.licence, date, version, rawDay.files), {
        headers: {
          ...HEADERS,
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
        },
      });
    }
    const file = rawDay.files.find((entry) => entry.name === name);
    if (!file) return message(404, "file not found");
    return await downloadFile(request, bucket, `${city}/${date}/v${version}/${name}`, filename, file);
  } catch {
    return message(503, "downloads unavailable", { "retry-after": "30" });
  }
}
