const COMMON_CUTS = [
  "line", "direction", "hour", "time_band", "hour_from", "hour_to", "day_type", "route_type", "effect", "cause", "format", "lang", "from_stop", "to_stop", "include_method",
] as const;
const LAYER_CUTS = ["lines"] as const;
const STRETCH_MEASURES = ["stretch_timing", "stretch_time_lost", "stretch_clear_run_speed"] as const;

export interface RouteParamSpec {
  required: string[];
  optional: string[];
}

export const QUESTION_PARAMS: Record<string, RouteParamSpec> = {
  measure: {
    required: ["from", "to", "measure"],
    optional: [...COMMON_CUTS, ...LAYER_CUTS, "stop", "departure", "vehicle", "group", "alert_details", "view", "include_overall"],
  },
  ranking: {
    required: ["from", "to", "measure", "kind"],
    optional: [...COMMON_CUTS, "class", "limit"],
  },
  "search-index": { required: [], optional: ["cache"] },
  "schedule-index": { required: [], optional: [] },
  "schedule-map": { required: [], optional: ["lines"] },
  "corridor-map": { required: [], optional: [] },
  "feed-validation": { required: [], optional: ["date"] },
  live: { required: [], optional: [] },
  "live-trips": { required: [], optional: ["line", "stop", "trip"] },
  "live-arrivals": { required: ["stops"], optional: ["lines", "limit"] },
  cities: { required: [], optional: [] },
  "data-health": { required: ["from", "to"], optional: [] },
  "missing-data": { required: ["from", "to"], optional: ["group", "format", "lang"] },
  "gps-integrity": { required: ["from", "to"], optional: ["group", "format", "lang"] },
  blocks: { required: ["date"], optional: ["block", "vehicle", "line", "format", "lang"] },
  "fleet-supply": { required: ["date"], optional: ["step", "format", "lang"] },
  "schedule-diff": { required: ["before", "after"], optional: ["line", "direction", "format", "lang"] },
  "how-we-measure": { required: [], optional: ["lang"] },
};

const oneOf = (...values: string[]) => (value: string): boolean => values.includes(value);
const scheduleId = (value: string): boolean => value === value.trim() && !/[^\S ]|\p{C}/u.test(value);
const VALID: Record<string, (value: string) => boolean> = {
  measure: (value) => /^[a-z][a-z0-9_]*$/.test(value),
  line: scheduleId,
  stop: scheduleId,
  trip: scheduleId,
  from_stop: scheduleId,
  to_stop: scheduleId,
  vehicle: scheduleId,
  block: scheduleId,
  effect: scheduleId,
  cause: scheduleId,
  direction: oneOf("0", "1"),
  departure: (value) => /^[0-9]{2,6}:[0-5][0-9]:[0-5][0-9]$/.test(value),
  alert_details: oneOf("1"),
  include_overall: oneOf("1"),
  include_method: oneOf("0", "1"),
  hour: (value) => /^(?:[01]?[0-9]|2[0-3])$/.test(value),
  hour_from: (value) => /^(?:[01]?[0-9]|2[0-3])$/.test(value),
  hour_to: (value) => /^(?:[01]?[0-9]|2[0-4])$/.test(value),
  route_type: (value) => /^[0-9]{1,4}$/.test(value),
  time_band: oneOf("all", "overnight", "morning", "midday", "afternoon", "evening"),
  day_type: oneOf("weekday", "weekend", "saturday", "sunday"),
  group: oneOf("day", "week", "hour", "day_type", "weekday_hour", "direction", "stop", "departure", "line", "stop_id", "segment", "line_stop", "stretch", "vehicle", "effect", "cause"),
  kind: oneOf("line", "stop", "departure", "vehicle", "segment"),
  class: (value) => /^(?:all|(?:[0-9]+|unknown|mixed):(?:night|frequent|regular))$/.test(value),
  limit: (value) => /^[0-9]{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 500,
  step: oneOf("15", "60"),
  format: oneOf("json", "csv"),
  lang: oneOf("en", "fr"),
  view: oneOf("map"),
  cache: oneOf("only"),
};

export interface LiveTripScope {
  kind: string;
  id: string;
}

export interface LiveArrivalsParams {
  stops: string[];
  lines: string[] | null;
  limit: number;
}

export interface ParsedQuestion {
  city: string | null;
  route: string;
  start: string | null;
  end: string | null;
  before: string | null;
  after: string | null;
  csv: boolean;
  key: string;
  upstream: URL;
  scope: LiveTripScope | undefined;
  arrivals: LiveArrivalsParams | undefined;
  map: boolean;
  networkCorridors: boolean;
  delayDistribution: boolean;
  cacheOnly: boolean;
  layerMap: boolean;
  stretch: boolean;
}

export function serviceDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return NaN;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? +date : NaN;
}

export function parseQuestion(url: URL): ParsedQuestion | null {
  const catalog = ["/v2/how-we-measure", "/v2/cities"].includes(url.pathname);
  const match = /^\/v2\/([^/]+)\/(measure|ranking|data-health|missing-data|gps-integrity|blocks|fleet-supply|schedule-diff|search-index|schedule-index|schedule-map|corridor-map|feed-validation|live|live-trips|live-arrivals)$/.exec(url.pathname);
  if (!catalog && !match) return null;

  const city = match?.[1] ?? null;
  const route = match?.[2] ?? url.pathname.slice("/v2/".length);
  if (["search-index", "schedule-index", "schedule-map", "corridor-map", "feed-validation", "live", "live-trips", "live-arrivals"].includes(route) && (!city || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(city))) {
    throw new Error("invalid city");
  }
  const spec = QUESTION_PARAMS[route];
  if (!spec) return null;
  const { required, optional } = spec;
  const query = url.search.slice(1);
  if (query.length > 4096) throw new Error("query string is too long");
  const params = new URLSearchParams();
  for (const field of query ? query.split("&") : []) {
    const separator = field.indexOf("=");
    if (separator < 1) throw new Error("use name=value for each parameter");
    const name = decodeURIComponent(field.slice(0, separator).replaceAll("+", " "));
    const value = decodeURIComponent(field.slice(separator + 1).replaceAll("+", " "));
    if (!required.includes(name) && !optional.includes(name)) throw new Error("unknown parameter");
    const validator = VALID[name];
    const isValid = name === "group" && route === "gps-integrity"
      ? ["day", "week"].includes(value)
      : !validator || validator(value);
    if (params.has(name) || !value || !isValid) {
      throw new Error(`invalid or repeated ${name}`);
    }
    params.set(name, value);
  }
  for (const name of required) {
    if (!params.has(name)) throw new Error(`provide ${name}`);
  }
  if (params.has("lines") && route !== "live-arrivals") {
    const ids: unknown = JSON.parse(params.get("lines")!);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 256 ||
        !ids.every((id): id is string => typeof id === "string" && id.length > 0 && [...id].length <= 256 &&
          scheduleId(id) && !/\p{Z}/u.test(id.replaceAll(" ", "")))) {
      throw new Error("provide 1 to 256 valid line IDs");
    }
    params.set("lines", JSON.stringify([...new Set(ids)].sort()));
  }

  let start = params.get("from");
  let end = params.get("to");
  const before = params.get("before");
  const after = params.get("after");
  if (required.includes("to")) {
    const days = (serviceDate(end!) - serviceDate(start!)) / 86_400_000 + 1;
    if (!(days >= 1 && days <= 400)) {
      throw new Error("provide an ordered YYYY-MM-DD range of at most 400 days");
    }
    if (params.has("alert_details") && days > 7) {
      throw new Error("alert_details supports at most 7 service dates");
    }
  }
  if (route === "blocks") {
    const day = params.get("date")!;
    if (!Number.isFinite(serviceDate(day))) {
      throw new Error("provide a valid YYYY-MM-DD date");
    }
    const selectors = ["block", "vehicle", "line"].filter((name) => params.has(name));
    const selector = selectors[0];
    if (selectors.length !== 1 || !selector) {
      throw new Error("provide exactly one of block, vehicle or line");
    }
    const selectorValue = params.get(selector);
    if (!selectorValue || selectorValue.length > 256) {
      throw new Error("selector is too long");
    }
    start = day;
    end = day;
  }
  if (route === "fleet-supply") {
    const day = params.get("date")!;
    if (!Number.isFinite(serviceDate(day))) {
      throw new Error("provide a valid YYYY-MM-DD date");
    }
    start = day;
    end = day;
  }
  if (route === "feed-validation" && params.has("date") &&
      !Number.isFinite(serviceDate(params.get("date")!))) {
    throw new Error("provide a valid YYYY-MM-DD date");
  }
  if (route === "schedule-diff") {
    const beforeMs = serviceDate(before!);
    const afterMs = serviceDate(after!);
    if (!Number.isFinite(beforeMs) || !Number.isFinite(afterMs)) {
      throw new Error("provide valid YYYY-MM-DD before and after dates");
    }
    if (beforeMs >= afterMs) {
      throw new Error("before must be earlier than after");
    }
    if (params.has("direction") && !params.has("line")) {
      throw new Error("direction requires line");
    }
  }
  if (route === "missing-data" && params.has("group") && !["day", "week"].includes(params.get("group")!)) {
    throw new Error("missing-data group must be day or week");
  }
  if (route === "gps-integrity" && params.has("group") && !["day", "week"].includes(params.get("group")!)) {
    throw new Error("gps-integrity group must be day or week");
  }
  if (params.has("departure") && (!params.has("line") || !params.has("direction"))) {
    throw new Error("departure requires line and direction");
  }
  if (params.has("alert_details") && (params.get("measure") !== "alert_counts" || params.has("group"))) {
    throw new Error("alert_details requires ungrouped alert_counts");
  }
  if (params.has("class") && params.get("kind") !== "line") {
    throw new Error("class applies to line rankings");
  }
  const delayDistribution = params.get("measure") === "delay_distribution";
  if (delayDistribution && (route !== "measure" ||
      ["group", "view", "vehicle", "effect", "cause", "from_stop", "to_stop"].some((name) => params.has(name)))) {
    throw new Error("delay_distribution requires an ungrouped punctuality measure");
  }

  for (const name of ["hour", "limit", "hour_from", "hour_to", "route_type"]) {
    if (params.has(name)) params.set(name, String(Number(params.get(name))));
  }
  const csv = params.get("format") === "csv";
  if (csv && params.get("include_method") === "0") throw new Error("include_method=0 requires JSON");
  if (params.get("include_method") === "1") params.delete("include_method");
  const map = params.get("view") === "map";
  const measureName = params.get("measure");
  const groupName = params.get("group");
  const clearRun = measureName === "clear_run_time_lost";
  const waits = measureName === "excess_wait_time" && groupName === "line_stop";
  const stretch = measureName !== null && (STRETCH_MEASURES as readonly string[]).includes(measureName);
  const layerMap = map && (waits || (clearRun && groupName === "segment") ||
    (stretch && groupName === "stretch"));
  const stops = measureName === "late" && groupName === "stop_id";
  const segments = measureName === "mean_time_lost" && groupName === "segment";
  const mapReading = map && (stops || segments || layerMap);
  if (!mapReading && (clearRun || stretch || (groupName !== null && ["line_stop", "stretch"].includes(groupName)) ||
      (route === "measure" && LAYER_CUTS.some((key) => params.has(key))))) {
    throw new Error(
      "clear runs, stretch timing, waits by line and stop, and layer filters require a map reading",
    );
  }
  const range = params.has("hour_from") || params.has("hour_to");
  if (range) {
    const rangeStart = Number(params.get("hour_from"));
    const rangeEnd = Number(params.get("hour_to"));
    if (!params.has("hour_from") || !params.has("hour_to") || rangeStart === rangeEnd) {
      throw new Error("provide different start and end hours");
    }
  }
  if ([range, params.has("hour"), params.has("time_band")].filter(Boolean).length > 1) {
    throw new Error("choose one time cut");
  }
  if (mapReading && params.has("line") && params.has("lines")) {
    throw new Error("choose one time cut and either line or lines");
  }
  if (map) {
    const scope = [...params.keys()].filter((key) =>
      !["from", "to", "measure", "group", "view", "format", "lang", "include_method"].includes(key));
    const mapCuts = [...LAYER_CUTS, "route_type", "line", "direction", "hour", "time_band", "hour_from", "hour_to", "day_type", ...(waits ? ["stop"] : [])];
    if (csv || !mapReading || scope.some((key) => !mapCuts.includes(key))) {
      throw new Error("invalid map measure");
    }
  } else if (groupName === "segment") {
    throw new Error("group=segment requires map view");
  }
  // The engine's JSON and catalog already contain both languages.
  if (!csv || params.get("lang") === "en") params.delete("lang");
  if (!csv) params.delete("format");
  if (params.get("limit") === "100") params.delete("limit");
  if (params.get("step") === "60") params.delete("step");
  params.sort();

  let scope: LiveTripScope | undefined;
  let arrivals: LiveArrivalsParams | undefined;
  if (route === "live-trips") {
    if (params.size !== 1) throw new Error("provide one line, stop, or trip");
    const first = params.entries().next().value;
    if (!first) throw new Error("provide one line, stop, or trip");
    const [kind, id] = first;
    if (id.length > 256) throw new Error("invalid scope ID");
    scope = { kind, id };
  }
  if (route === "live-arrivals") {
    const parseCsvIds = (raw: string, max: number, label: string): string[] => {
      const items = [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))];
      if (items.length < 1 || items.length > max ||
          !items.every((id) => id.length <= 256 && scheduleId(id))) {
        throw new Error(`provide 1 to ${max} valid ${label}`);
      }
      return items.sort();
    };
    const stopIds = parseCsvIds(params.get("stops")!, 10, "stop IDs");
    params.set("stops", stopIds.join(","));
    let lines: string[] | null = null;
    if (params.has("lines")) {
      lines = parseCsvIds(params.get("lines")!, 20, "line IDs");
      params.set("lines", lines.join(","));
    }
    const rawLimit = params.has("limit") ? Number(params.get("limit")) : 12;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
      throw new Error("live-arrivals limit must be 1 to 50");
    }
    if (rawLimit === 12) params.delete("limit");
    else params.set("limit", String(rawLimit));
    arrivals = { stops: stopIds, lines, limit: rawLimit };
    params.sort();
  }
  const cacheOnly = params.get("cache") === "only";
  params.delete("cache");
  const path = city === null ? `/${route}` : `/${city}/${route}`;
  const key = params.size ? `${path}?${params}` : path;
  const upstream = new URL(`https://transit-engine.internal/${route}`);
  if (city !== null) params.set("city", city);
  params.sort();
  upstream.search = params.toString();
  if (params.has("lines") && upstream.search.length > 4097) {
    throw new Error("query string is too long");
  }
  const networkCorridors = map && params.get("measure") === "mean_time_lost" &&
    params.get("group") === "segment" && !params.has("line");
  return { city, route, start, end, before, after, csv, key, upstream, scope, arrivals, map, networkCorridors, delayDistribution, cacheOnly, layerMap, stretch };
}
