/**
 * Shared public `/v2` answer contracts for `apps/data-proxy` and `apps/web`.
 *
 * Pure erasable TypeScript with zero runtime dependencies so both the Cloudflare data-proxy Worker
 * (Node native TypeScript stripping + Wrangler esbuild) and SvelteKit (`apps/web` + warm runner)
 * import the exact same answer types, constants, and boundary guards.
 */

declare const CityIdBrand: unique symbol;
declare const LineIdBrand: unique symbol;
declare const StopIdBrand: unique symbol;
declare const TripIdBrand: unique symbol;
declare const VehicleIdBrand: unique symbol;
declare const BlockIdBrand: unique symbol;

export type CityId = string & { readonly [CityIdBrand]: true };
export type LineId = string & { readonly [LineIdBrand]: true };
export type StopId = string & { readonly [StopIdBrand]: true };
export type TripId = string & { readonly [TripIdBrand]: true };
export type VehicleId = string & { readonly [VehicleIdBrand]: true };
export type BlockId = string & { readonly [BlockIdBrand]: true };

export interface LocalizedText {
  en: string;
  fr: string;
}

export const PROXY_HEALTH_STATES = ["ok", "unavailable", "unconfigured"] as const;
export type ProxyHealthState = (typeof PROXY_HEALTH_STATES)[number];

/** `GET /v2/health` (service-binding health probe between `apps/web` and `apps/data-proxy`). */
export interface ProxyHealthAnswer {
  engine: ProxyHealthState;
}

export const CORRIDOR_REASONS = [
  "network_corridors_unsupported",
  "segment_runs_version_required",
  "segment_runs_missing",
] as const;
export type CorridorReason = (typeof CORRIDOR_REASONS)[number];

export const RECORD_CONFLICT_REASONS = [
  ...CORRIDOR_REASONS,
  "map_layer_unsupported",
  "delay_distribution_unsupported",
] as const;
export type RecordConflictReason = (typeof RECORD_CONFLICT_REASONS)[number];

/** `HTTP 409` JSON body returned by `apps/data-proxy` when an Engine capability or table is unavailable. */
export interface RecordConflictAnswer {
  reason: RecordConflictReason;
  message?: string;
}

// ---------------------------------------------------------------------------
// Public City Catalog (`GET /v2/cities`)
// ---------------------------------------------------------------------------

export type CityNameLanguage = "en" | "fr";

export interface NameSeparators {
  ends: string;
  languages?: string;
  language_order?: [CityNameLanguage, CityNameLanguage];
}

export type CityBounds = [number, number, number, number];

export interface CityProviderLabel {
  city: string;
  operator: string;
  city_of?: string;
}

export interface LiveDataLineGap {
  route_types: number[];
  route_ids: LineId[];
  labels?: {
    en?: { short: string; long: string };
    fr?: { short: string; long: string };
  };
}

/**
 * Full download licence declared on a provider in `/v2/cities` and required by `apps/data-proxy`
 * to serve `/v2/{city}/download`.
 */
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

/**
 * `download_licence` accepted by `apps/web` on `GET /v2/cities`: all public providers serve the
 * full `ProviderDownloadLicence`, while lightweight fixtures may omit fields other than `attribution`.
 */
export interface PublicCityDownloadLicence {
  checked_on?: string;
  source_date_required?: boolean;
  name?: LocalizedText;
  attribution: LocalizedText;
  url?: LocalizedText;
  limits?: LocalizedText;
  non_endorsement?: LocalizedText;
  source?: LocalizedText;
}

export interface PublicProvider {
  id: CityId;
  labels: { en: CityProviderLabel; fr: CityProviderLabel };
  fit_bounds?: CityBounds | null;
  max_bounds?: CityBounds | null;
  geocode_context?: string | null;
  posters_url?: string | null;
  alert_links: { en?: string; fr?: string };
  inputs: Record<string, boolean>;
}

/** One public city entry served by `GET /v2/cities`. */
export interface PublicCity extends PublicProvider {
  name_separators?: NameSeparators;
  timezone: string;
  record_through?: string | null;
  bounds: CityBounds | null;
  basemap_v2_url?: string | null;
  attribution?: string | null;
  download_licence?: PublicCityDownloadLicence | null;
  live_source_lag_seconds?: number;
  max_gap_seconds?: number;
  unpublished_vehicle_fields?: string[];
  record_from?: string | null;
  lines_without_live_data: LiveDataLineGap[];
}

/** Public city catalog served by `GET /v2/cities`. */
export interface CityCatalog {
  default_provider: CityId;
  providers: PublicCity[];
  cleaning_version?: number;
}

/** Public city catalog including the optional 16-hex `answer_revision` field. */
export interface VersionedCityCatalog extends CityCatalog {
  answer_revision?: string;
}

export interface StretchReceipts {
  days: Record<string, string>;
  months: Record<string, string>;
}

/**
 * Upstream `/cities` provider view read by `apps/data-proxy` before stripping internal Engine
 * fields (`basemap_url`, `record_receipts`, `stretch_receipts`) and forwarding `PublicCity` fields.
 */
export interface PublicCityProvider {
  id: CityId;
  timezone: string;
  basemap_url?: string | null;
  basemap_v2_url?: string | null;
  record_from?: string | null;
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

/**
 * Upstream `/cities` catalog view read by `apps/data-proxy` before stripping `record_receipts_revision`
 * and `capabilities` to serve `GET /v2/cities`.
 */
export interface PublicCityCatalog {
  cleaning_version?: string | number;
  answer_revision?: string;
  default_provider?: CityId;
  record_receipts_revision?: string;
  providers: PublicCityProvider[];
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Clean Dated Downloads (`GET /v2/{city}/download`)
// ---------------------------------------------------------------------------

export const DOWNLOAD_DAY_STATUSES = ["complete", "missing", "not_measured"] as const;
export type DownloadDayStatus = (typeof DOWNLOAD_DAY_STATUSES)[number];

export const DOWNLOAD_UNMEASURED_REASONS = [
  "no_raw_captures",
  "no_schedule_edition",
  "schedule_archive_unreadable",
] as const;
export type DownloadUnmeasuredReason = (typeof DOWNLOAD_UNMEASURED_REASONS)[number];

export const DOWNLOAD_DAY_REASONS = ["no_manifest", ...DOWNLOAD_UNMEASURED_REASONS] as const;
export type DownloadDayReason = (typeof DOWNLOAD_DAY_REASONS)[number];

export interface DownloadLicence {
  checked_on: string;
  contact: string;
  non_endorsement: LocalizedText;
  name: LocalizedText;
  attribution: LocalizedText;
  url: LocalizedText;
  limits: LocalizedText;
  changes: LocalizedText;
}

export interface DownloadFileEntry {
  name: string;
  byte_size: number;
  sha256: string;
}

export interface DownloadListedFile extends DownloadFileEntry {
  url: string;
}

/** `GET /v2/{city}/download[?date=YYYY-MM-DD]` and `days[*]` in `DownloadRangeListing`. */
export interface DownloadDayListing {
  city: CityId;
  service_date: string;
  cleaning_version: string;
  licence: DownloadLicence;
  status: DownloadDayStatus;
  reason?: DownloadDayReason;
  alerts_not_tracked: boolean;
  files: DownloadListedFile[];
  readme_url: string | null;
}

/** `GET /v2/{city}/download?from=YYYY-MM-DD&to=YYYY-MM-DD`. */
export interface DownloadRangeListing {
  city: CityId;
  from: string;
  to: string;
  cleaning_version: string;
  unavailable: boolean;
  days: DownloadDayListing[];
}

// ---------------------------------------------------------------------------
// Live Capture Feeds & Scoped Live Trips (`GET /v2/{city}/live`, `GET /v2/{city}/live-trips`)
// ---------------------------------------------------------------------------

export const CAPTURE_FAMILIES = ["vehicle_positions", "trip_updates", "alerts"] as const;
export type CaptureFamily = (typeof CAPTURE_FAMILIES)[number];

export const CAPTURE_ATTEMPT_FAILURES = ["source_unreadable", "source_unreachable"] as const;
export type CaptureAttemptFailure = (typeof CAPTURE_ATTEMPT_FAILURES)[number];

/** Planned quiet-hours pause window with server-computed local UTC offsets. */
export interface CaptureFeedPause {
  from: string;
  until: string;
}

/** `feeds[*]` in `GET /v2/{city}/live` and `feed` in `GET /v2/{city}/live-trips`. */
export interface CaptureFeed {
  family: CaptureFamily;
  captured_at: string | null;
  source_at: string | null;
  fresh_for_seconds: number;
  source_lag_seconds: number;
  read_failed: boolean;
  expected_every_seconds?: number | null;
  bytes?: number | null;
  attempted_at?: string | null;
  attempt_failure?: CaptureAttemptFailure | null;
  paused?: CaptureFeedPause | null;
}

export const CAPTURE_SCOPE_KINDS = ["line", "stop", "trip"] as const;
export type CaptureScopeKind = (typeof CAPTURE_SCOPE_KINDS)[number];

export type CaptureScope =
  | { kind: "line"; id: LineId }
  | { kind: "stop"; id: StopId }
  | { kind: "trip"; id: TripId };

/**
 * One stop prediction inside `LiveTripUpdate.stops` on `GET /v2/{city}/live-trips`.
 * `relationship` is the GTFS-RT `StopTimeUpdate.ScheduleRelationship` integer
 * (`0` SCHEDULED, `1` SKIPPED, `2` NO_DATA, `3` UNSCHEDULED).
 */
export interface LiveStopUpdate {
  stop_id: StopId | null;
  sequence: number | null;
  arrival: number | null;
  departure: number | null;
  scheduled_arrival?: number | null;
  scheduled_departure?: number | null;
  arrival_delay: number | null;
  departure_delay: number | null;
  relationship: number;
}

/**
 * One trip update inside `CaptureTripReport.trip_updates` on `GET /v2/{city}/live-trips`.
 * `relationship` is the GTFS-RT `TripDescriptor.ScheduleRelationship` integer
 * (`0` SCHEDULED, `1` ADDED, `2` UNSCHEDULED, `3` CANCELED, `5` REPLACEMENT, `6` DUPLICATED, `7` DELETED, `8` NEW).
 */
export interface LiveTripUpdate {
  trip_id: TripId;
  trip_headsign?: string | null;
  scheduled_start?: number | null;
  scheduled_origin?: StopId | null;
  route_id: LineId | null;
  direction_id: number | null;
  start_date: string | null;
  start_time: string | null;
  relationship: number;
  delay: number | null;
  stops: LiveStopUpdate[];
}

/** `GET /v2/{city}/live-trips?line=...|stop=...|trip=...`. */
export interface CaptureTripReport {
  version: 2;
  city: CityId;
  feed: CaptureFeed;
  trip_updates: LiveTripUpdate[];
}

/** `HTTP 503` JSON body returned while a ranged live trip bundle is mid-rotation. */
export interface LiveTripsRefreshing {
  message: string;
  state: "refreshing";
}

// ---------------------------------------------------------------------------
// Open Data Catalog (`GET /v2/open-data/catalog.json`)
// ---------------------------------------------------------------------------

export interface OpenDataDuckLake {
  url: string;
  snapshot_url: string;
  sha256: string;
  byte_size: number;
  duckdb_min_version: string;
  attach_sql: string;
}

export interface OpenDataSummary {
  providers: number;
  days: number;
  files: number;
  total_bytes: number;
}

export interface OpenDataProviderLicence {
  checked_on: string;
  source_date_required: boolean;
  latest_source_date: string | null;
  name: LocalizedText;
  attribution: LocalizedText;
  url: LocalizedText;
  limits: LocalizedText;
  non_endorsement: LocalizedText;
}

export interface OpenDataDayFile {
  rows: number;
  byte_size: number;
  sha256: string;
  path: string;
}

export interface OpenDataDay {
  service_date: string;
  source_date?: string;
  alerts_tracked: boolean;
  files: Record<string, OpenDataDayFile>;
}

export interface OpenDataProvider {
  id: CityId;
  name: string;
  timezone: string;
  labels: Record<string, { city: string; operator: string }>;
  record_from: string | null;
  record_through: string | null;
  days_measured: number;
  latest_source_date: string | null;
  alerts_tracked: boolean;
  total_bytes: number;
  total_rows: number;
  licence: OpenDataProviderLicence | null;
  days: OpenDataDay[];
}

export interface OpenDataColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface OpenDataTable {
  name: string;
  file: string;
  primary_key: string[];
  description: LocalizedText;
  columns: OpenDataColumn[];
}

export interface OpenDataStarterQuery {
  id: string;
  title: LocalizedText;
  description: LocalizedText;
  sql: string;
}

export interface OpenDataLiveApi {
  snapshot_url_template: string;
  trips_url_template: string;
  arrivals_url_template: string;
}

/** `GET /v2/open-data/catalog.json`. */
export interface OpenDataCatalog {
  format_version: number;
  generated_at_utc: string;
  cleaning_version: string;
  builder_git_commit: string | null;
  ducklake: OpenDataDuckLake;
  files_base_url: string;
  live_api: OpenDataLiveApi;
  summary: OpenDataSummary;
  providers: OpenDataProvider[];
  tables: OpenDataTable[];
  starter_queries: OpenDataStarterQuery[];
}

// ---------------------------------------------------------------------------
// Pure Runtime Guards Shared Across Proxy and Tests
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const entry of Object.values(value)) {
    if (typeof entry !== "string") return false;
  }
  return true;
}

export function isLocalizedText(value: unknown): value is LocalizedText {
  return isRecord(value) && typeof value.en === "string" && typeof value.fr === "string";
}

export function isProviderDownloadLicence(value: unknown): value is ProviderDownloadLicence {
  return (
    isRecord(value) &&
    typeof value.checked_on === "string" &&
    (value.source_date_required === undefined || typeof value.source_date_required === "boolean") &&
    isLocalizedText(value.name) &&
    isLocalizedText(value.attribution) &&
    isLocalizedText(value.url) &&
    isLocalizedText(value.limits) &&
    isLocalizedText(value.non_endorsement) &&
    isLocalizedText(value.source)
  );
}

export function isDownloadDayStatus(value: unknown): value is DownloadDayStatus {
  return typeof value === "string" && (DOWNLOAD_DAY_STATUSES as readonly string[]).includes(value);
}

export function isDownloadUnmeasuredReason(value: unknown): value is DownloadUnmeasuredReason {
  return typeof value === "string" && (DOWNLOAD_UNMEASURED_REASONS as readonly string[]).includes(value);
}

export function isDownloadDayReason(value: unknown): value is DownloadDayReason {
  return typeof value === "string" && (DOWNLOAD_DAY_REASONS as readonly string[]).includes(value);
}

export function isCorridorReason(value: unknown): value is CorridorReason {
  return typeof value === "string" && (CORRIDOR_REASONS as readonly string[]).includes(value);
}

export function isCaptureScopeKind(value: unknown): value is CaptureScopeKind {
  return typeof value === "string" && (CAPTURE_SCOPE_KINDS as readonly string[]).includes(value);
}

/**
 * Shared entity/schedule identifier rule matching `scheduleId` in `apps/data-proxy` plus the
 * 256-character ceiling: non-empty, no surrounding whitespace, and no control or non-space
 * whitespace characters.
 */
export function validEntityId(id: string | null | undefined): id is string {
  return Boolean(id && id.length <= 256 && id === id.trim() && !/[^\S ]|\p{C}/u.test(id));
}

export function validLineId(id: string | null | undefined): id is LineId {
  return validEntityId(id);
}

export function validStopId(id: string | null | undefined): id is StopId {
  return validEntityId(id);
}

export function validTripId(id: string | null | undefined): id is TripId {
  return validEntityId(id);
}

export function validVehicleId(id: string | null | undefined): id is VehicleId {
  return validEntityId(id);
}

export function validBlockId(id: string | null | undefined): id is BlockId {
  return validEntityId(id);
}

/**
 * Parse and validate a `(kind, id)` URL parameter pair into a discriminated `CaptureScope` using
 * the proxy's `scheduleId` and 256-character rules, returning `null` when `id` is invalid.
 */
export function parseCaptureScope(
  kind: CaptureScopeKind,
  id: string | null | undefined,
): CaptureScope | null {
  switch (kind) {
    case "line":
      return validLineId(id) ? { kind, id } : null;
    case "stop":
      return validStopId(id) ? { kind, id } : null;
    case "trip":
      return validTripId(id) ? { kind, id } : null;
  }
}

function parseStretchReceipts(value: unknown): StretchReceipts | undefined {
  if (!isRecord(value)) return undefined;
  if (!isStringRecord(value.days) || !isStringRecord(value.months)) return undefined;
  return { days: value.days, months: value.months };
}

function parseProvider(value: unknown): PublicCityProvider | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.timezone !== "string") {
    return null;
  }
  const provider: PublicCityProvider = {
    ...value,
    id: value.id as CityId,
    timezone: value.timezone,
  };
  if (value.basemap_url !== undefined) {
    provider.basemap_url = typeof value.basemap_url === "string" || value.basemap_url === null
      ? value.basemap_url
      : null;
  }
  if (value.basemap_v2_url !== undefined) {
    provider.basemap_v2_url = typeof value.basemap_v2_url === "string" || value.basemap_v2_url === null
      ? value.basemap_v2_url
      : null;
  }
  if (value.record_from !== undefined) {
    provider.record_from = typeof value.record_from === "string" || value.record_from === null
      ? value.record_from
      : null;
  }
  if (value.record_through !== undefined) {
    provider.record_through = typeof value.record_through === "string" || value.record_through === null
      ? value.record_through
      : null;
  }
  if (value.record_receipts !== undefined) {
    provider.record_receipts = isStringRecord(value.record_receipts) ? value.record_receipts : undefined;
  }
  if (value.stretch_receipts !== undefined) {
    provider.stretch_receipts = parseStretchReceipts(value.stretch_receipts);
  }
  if (value.download_licence !== undefined) {
    provider.download_licence = value.download_licence === null
      ? null
      : isProviderDownloadLicence(value.download_licence)
        ? value.download_licence
        : undefined;
  }
  if (value.inputs !== undefined) {
    if (isRecord(value.inputs)) {
      provider.inputs = {
        ...value.inputs,
        ...(typeof value.inputs.i3_alerts === "boolean" ? { i3_alerts: value.inputs.i3_alerts } : {}),
        ...(typeof value.inputs.service_alerts === "boolean" ? { service_alerts: value.inputs.service_alerts } : {}),
      };
    } else {
      provider.inputs = undefined;
    }
  }
  return provider;
}

/**
 * Parse and validate the fields of `/v2/cities` that `apps/data-proxy` reads, preserving
 * passthrough `PublicCity` properties so `/v2/cities` forwards the full catalog unchanged.
 */
export function parsePublicCityCatalog(raw: string): PublicCityCatalog | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.providers)) return null;
  const providers: PublicCityProvider[] = [];
  for (const entry of parsed.providers) {
    const provider = parseProvider(entry);
    if (!provider) return null;
    providers.push(provider);
  }
  if (
    parsed.cleaning_version !== undefined &&
    typeof parsed.cleaning_version !== "string" &&
    typeof parsed.cleaning_version !== "number"
  ) {
    return null;
  }
  if (parsed.answer_revision !== undefined && typeof parsed.answer_revision !== "string") {
    return null;
  }
  if (parsed.default_provider !== undefined && typeof parsed.default_provider !== "string") {
    return null;
  }
  if (parsed.record_receipts_revision !== undefined && typeof parsed.record_receipts_revision !== "string") {
    return null;
  }
  return {
    ...parsed,
    ...(parsed.cleaning_version !== undefined ? { cleaning_version: parsed.cleaning_version } : {}),
    ...(parsed.answer_revision !== undefined ? { answer_revision: parsed.answer_revision } : {}),
    ...(parsed.default_provider !== undefined ? { default_provider: parsed.default_provider as CityId } : {}),
    ...(parsed.record_receipts_revision !== undefined
      ? { record_receipts_revision: parsed.record_receipts_revision }
      : {}),
    providers,
  };
}
