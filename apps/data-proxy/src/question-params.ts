import {
  isCaptureScopeKind,
  parseCaptureScope,
  type CaptureScope,
  type LineId,
  type StopId,
} from "../../../contracts/v2.ts";
import { CITY_ID, QUESTIONS, scheduleId, valueCheck, type QuestionRule } from "./question-catalogue.ts";

const LAYER_CUTS = ["lines"] as const;
const STRETCH_MEASURES = ["stretch_timing", "stretch_time_lost", "stretch_clear_run_speed"] as const;

export interface RouteParamSpec {
  required: string[];
  optional: string[];
}

/** Each question's parameter names, from the Engine's catalogue. */
export const QUESTION_PARAMS: Record<string, RouteParamSpec> = Object.fromEntries(
  [...QUESTIONS.values()].map((question) => [question.name, {
    required: question.params.filter((param) => param.required).map((param) => param.name),
    optional: question.params.filter((param) => !param.required).map((param) => param.name),
  }]),
);
const RULES = new Map([...QUESTIONS.values()].map((question) => [
  question.name,
  new Map(question.params.map((param) => [param.name, param.rule])),
]));
const CHECKS = new Map([...RULES].map(([route, rules]) => [
  route,
  new Map([...rules].map(([name, rule]) => [name, valueCheck(rule)])),
]));
const ruleOf = (route: string, name: string): QuestionRule | undefined => RULES.get(route)?.get(name);
// /v2/{city}/{name} questions, /v2/{name} questions, and those whose city must be a plain ID.
const CITY_ROUTES = new Set([...QUESTIONS.values()].filter((q) => q.city === "path").map((q) => q.name));
const NETWORK_PATHS = new Set([...QUESTIONS.values()].filter((q) => q.city === "none").map((q) => `/v2/${q.name}`));
const CITY_ID_ROUTES = new Set([...QUESTIONS.values()]
  .filter((q) => q.cache.kind === "index" || q.cache.kind === "live").map((q) => q.name));

export type LiveTripScope = CaptureScope;

export interface LiveArrivalsParams {
  stops: StopId[];
  lines: LineId[] | null;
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
  const catalog = NETWORK_PATHS.has(url.pathname);
  const pathMatch = /^\/v2\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  const match = pathMatch && CITY_ROUTES.has(pathMatch[2] ?? "") ? pathMatch : null;
  if (!catalog && !match) return null;

  const city = match?.[1] ?? null;
  const route = match?.[2] ?? url.pathname.slice("/v2/".length);
  if (CITY_ID_ROUTES.has(route) && (!city || !CITY_ID.test(city))) {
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
    const check = CHECKS.get(route)?.get(name);
    const isValid = !check || check(value);
    if (params.has(name) || !value || !isValid) {
      throw new Error(`invalid or repeated ${name}`);
    }
    params.set(name, value);
  }
  for (const name of required) {
    if (!params.has(name)) throw new Error(`provide ${name}`);
  }
  if (params.has("lines") && ruleOf(route, "lines")?.kind === "line_ids") {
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
    if (!isCaptureScopeKind(kind)) {
      throw new Error("provide one line, stop, or trip");
    }
    const parsedScope = parseCaptureScope(kind, id);
    if (!parsedScope) throw new Error("invalid scope ID");
    scope = parsedScope;
  }
  if (route === "live-arrivals") {
    const parseCsvIds = <T extends string>(raw: string, max: number, label: string): T[] => {
      const items = [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))];
      if (items.length < 1 || items.length > max ||
          !items.every((id) => id.length <= 256 && scheduleId(id))) {
        throw new Error(`provide 1 to ${max} valid ${label}`);
      }
      return items.sort() as T[];
    };
    const listSize = (name: string) => ruleOf(route, name)?.maximum ?? 0;
    const stopIds = parseCsvIds<StopId>(params.get("stops")!, listSize("stops"), "stop IDs");
    params.set("stops", stopIds.join(","));
    let lines: LineId[] | null = null;
    if (params.has("lines")) {
      lines = parseCsvIds<LineId>(params.get("lines")!, listSize("lines"), "line IDs");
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
