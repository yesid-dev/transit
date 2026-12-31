// Pin what the public question parser accepts, rejects and forwards for every question.
// The baseline in fixtures/question-params-behaviour.json was recorded from the parser
// before the question catalogue moved to the Engine. Record it again only after an
// intended change, with TRANSIT_RECORD_QUESTION_BEHAVIOUR=1, and review the diff.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { QUESTIONS, readCatalogue } from "../src/question-catalogue.ts";
import { parseQuestion } from "../src/question-params.ts";

const BASELINE = resolve(import.meta.dirname, "./fixtures/question-params-behaviour.json");
const RECORD = process.env.TRANSIT_RECORD_QUESTION_BEHAVIOUR === "1";
const WINDOW = "from=2026-01-05&to=2026-01-06";
const LINES = encodeURIComponent(JSON.stringify(["B", "A", "A"]));
const IDS = ["A1", "%20A1", "A%0A1", "A%C2%A0B", "a+b", "x".repeat(257)];

const SAMPLES: Record<string, string[]> = {
  line: IDS,
  stop: IDS,
  trip: IDS,
  from_stop: IDS,
  to_stop: IDS,
  vehicle: IDS,
  block: IDS,
  effect: ["NO_SERVICE", "%20x"],
  cause: ["STRIKE", "x%0A"],
  direction: ["0", "1", "2"],
  hour: ["0", "09", "23", "24", "x"],
  hour_from: ["0", "06", "23", "24"],
  hour_to: ["0", "24", "25"],
  route_type: ["3", "03", "12345"],
  time_band: ["morning", "all", "noon"],
  day_type: ["weekday", "weekend", "sunday", "holiday"],
  departure: ["08:00:00", "123:00:00", "8:00:00", "08:60:00"],
  alert_details: ["1", "0"],
  include_overall: ["1", "0"],
  include_method: ["0", "1", "2"],
  view: ["map", "list"],
  format: ["json", "csv", "xml"],
  lang: ["en", "fr", "de"],
  group: ["day", "week", "hour", "stop", "stop_id", "segment", "line_stop", "stretch", "bogus"],
  measure: ["on_time", "late", "alert_counts", "delay_distribution", "stretch_timing", "Bad", "x-y"],
  kind: ["line", "vehicle", "segment", "bogus"],
  class: ["all", "3:night", "unknown:regular", "bogus"],
  limit: ["1", "12", "50", "51", "100", "500", "501", "0", "007", "x"],
  lines: [LINES, encodeURIComponent("[]"), encodeURIComponent("[1]"), "nope", "A,B", "B,A,%20A"],
  stops: ["S1", "S2,S1,S1", "", ",", Array.from({ length: 11 }, (_, i) => `S${i}`).join(",")],
  date: ["2026-01-05", "2026-1-5", "2026-02-30", "0000-01-01"],
  step: ["15", "60", "060", "30"],
  before: ["2026-01-05", "2026-13-01", "2026-01-12"],
  after: ["2026-01-12", "x", "2026-01-05"],
  from: ["2026-01-05", "2026-1-5", "2026-01-07", "2024-01-01"],
  to: ["2026-01-06", "2026-02-30", "2025-12-31", "2027-12-31"],
  cache: ["only", "yes"],
  zzz: ["1"],
};

const BASES: Record<string, string> = {
  "/v2/demo/measure": `measure=on_time&${WINDOW}`,
  "/v2/demo/ranking": `measure=on_time&kind=line&${WINDOW}`,
  "/v2/demo/data-health": WINDOW,
  "/v2/demo/missing-data": WINDOW,
  "/v2/demo/gps-integrity": WINDOW,
  "/v2/demo/blocks": "date=2026-01-05&block=B1",
  "/v2/demo/fleet-supply": "date=2026-01-05",
  "/v2/demo/schedule-diff": "before=2026-01-05&after=2026-01-12",
  "/v2/demo/feed-validation": "",
  "/v2/demo/search-index": "",
  "/v2/demo/schedule-index": "",
  "/v2/demo/schedule-map": "",
  "/v2/demo/corridor-map": "",
  "/v2/demo/live": "",
  "/v2/demo/live-trips": "line=L1",
  "/v2/demo/live-arrivals": "stops=S1",
  "/v2/cities": "",
  "/v2/how-we-measure": "",
};

const CUTS = ["line", "direction", "hour", "time_band", "hour_from", "hour_to", "day_type", "route_type",
  "effect", "cause", "format", "lang", "from_stop", "to_stop", "include_method"];
// The names each route is sampled with: what it accepted when recorded, plus names it must refuse.
const SAMPLED: Record<string, string[]> = {
  "/v2/demo/measure": [...CUTS, "lines", "stop", "departure", "vehicle", "group", "alert_details", "view",
    "include_overall", "measure", "from", "to", "kind", "zzz"],
  "/v2/demo/ranking": [...CUTS, "class", "limit", "measure", "kind", "from", "to", "stop", "zzz"],
  "/v2/demo/data-health": ["from", "to", "group", "format", "zzz"],
  "/v2/demo/missing-data": ["from", "to", "group", "format", "lang", "zzz"],
  "/v2/demo/gps-integrity": ["from", "to", "group", "format", "lang", "zzz"],
  "/v2/demo/blocks": ["date", "block", "vehicle", "line", "format", "lang", "step", "zzz"],
  "/v2/demo/fleet-supply": ["date", "step", "format", "lang", "line", "zzz"],
  "/v2/demo/schedule-diff": ["before", "after", "line", "direction", "format", "lang", "from", "zzz"],
  "/v2/demo/feed-validation": ["date", "from", "zzz"],
  "/v2/demo/search-index": ["cache", "lines", "zzz"],
  "/v2/demo/schedule-index": ["cache", "lines", "zzz"],
  "/v2/demo/schedule-map": ["lines", "cache", "zzz"],
  "/v2/demo/corridor-map": ["lines", "zzz"],
  "/v2/demo/live": ["line", "zzz"],
  "/v2/demo/live-trips": ["line", "stop", "trip", "zzz"],
  "/v2/demo/live-arrivals": ["stops", "lines", "limit", "line", "zzz"],
  "/v2/cities": ["lang", "zzz"],
  "/v2/how-we-measure": ["lang", "format", "zzz"],
};

const MEASURE_SHAPES = [
  "measure=on_time",
  "measure=late&group=stop_id&view=map",
  "measure=mean_time_lost&group=segment&view=map",
  "measure=mean_time_lost&group=segment&view=map&line=L1",
  "measure=clear_run_time_lost&group=segment&view=map",
  "measure=excess_wait_time&group=line_stop&view=map",
  "measure=stretch_timing&group=stretch&view=map",
  "measure=stretch_time_lost&group=stretch",
  "measure=delay_distribution",
  "measure=alert_counts&alert_details=1",
  "measure=alert_counts&alert_details=1&group=day",
  "measure=on_time&view=map",
];
const MEASURE_CUTS = [
  "",
  `lines=${LINES}`,
  `lines=${LINES}&line=L1`,
  "line=L1&direction=0&departure=08:00:00",
  "departure=08:00:00",
  "hour_from=22&hour_to=7",
  "hour_from=6&hour_to=6",
  "hour_from=6",
  "hour=9&time_band=morning",
  "route_type=03&day_type=weekend",
  "stop=S1",
  "vehicle=V1",
  "from_stop=A&to_stop=B",
  "format=csv",
  "format=csv&lang=fr&include_method=1",
  "format=csv&include_method=0",
  "include_method=0&lang=fr",
  "include_overall=1",
  "to=2026-01-20",
];

const EXTRA = [
  "/v2/demo/measure?measure=on_time&from=2026-01-01&to=2027-02-04",
  "/v2/demo/measure?measure=on_time&from=2026-01-01&to=2027-02-05",
  "/v2/demo/ranking?measure=on_time&kind=stop&class=all&" + WINDOW,
  "/v2/demo/ranking?measure=on_time&kind=line&class=3:night&limit=100&" + WINDOW,
  "/v2/demo/blocks?date=2026-01-05&block=B1&vehicle=V1",
  "/v2/demo/blocks?date=2026-01-05",
  "/v2/demo/blocks?date=2026-01-05&line=" + "x".repeat(300),
  "/v2/demo/schedule-diff?before=2026-01-05&after=2026-01-12&direction=1",
  "/v2/demo/schedule-diff?before=2026-01-05&after=2026-01-12&line=L1&direction=1&format=csv&lang=fr",
  "/v2/demo/search-index?cache=only",
  "/v2/demo/schedule-map?lines=" + LINES,
  "/v2/demo/live-trips?line=L1&stop=S1",
  "/v2/demo/live-trips",
  "/v2/demo/live-arrivals?stops=S2,S1&lines=L2,L1&limit=12",
  "/v2/demo/live-arrivals?stops=S1&lines=" + Array.from({ length: 21 }, (_, i) => `L${i}`).join(","),
  "/v2/BAD/schedule-index",
  "/v2/Bad_city/measure?measure=on_time&" + WINDOW,
  "/v2/" + "c".repeat(65) + "/live",
  "/v2/demo/nowhere",
  "/v2/demo/cities",
  "/v2/demo/how-we-measure",
  "/v2/demo",
  "/v2/measure",
  "/v2/demo/measure/extra",
  "/v2/internal/warm/demo/measure?measure=on_time&" + WINDOW,
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&lines=" + encodeURIComponent(JSON.stringify(Array.from({ length: 200 }, (_, i) => "L".repeat(20) + i))),
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&" + "a".repeat(4100),
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&line=%E0%A4%A",
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&noequals",
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&=x",
  "/v2/demo/measure?measure=on_time&" + WINDOW + "&",
];

function urls(): string[] {
  const out: string[] = [];
  const add = (path: string, query: string) => out.push(query ? `${path}?${query}` : path);
  for (const [path, base] of Object.entries(BASES)) {
    const fields = base ? base.split("&") : [];
    add(path, base);
    for (const field of fields) {
      const name = field.split("=")[0];
      const rest = fields.filter((other) => other !== field);
      add(path, rest.join("&"));
      add(path, [...rest, `${name}=`].join("&"));
      add(path, [...fields, field].join("&"));
    }
    for (const name of SAMPLED[path] ?? []) {
      for (const value of SAMPLES[name] ?? []) {
        const rest = fields.filter((field) => field.split("=")[0] !== name);
        add(path, [...rest, `${name}=${value}`].join("&"));
      }
    }
  }
  for (const shape of MEASURE_SHAPES) {
    for (const cut of MEASURE_CUTS) {
      const fields = [...shape.split("&"), ...(cut ? cut.split("&") : [])];
      const names = new Set(fields.map((field) => field.split("=")[0]));
      const window = WINDOW.split("&").filter((field) => !names.has(field.split("=")[0]));
      add("/v2/demo/measure", [...fields, ...window].join("&"));
      add("/v2/demo/ranking", [...fields.filter((field) => !field.startsWith("view=")), "kind=line", ...window].join("&"));
    }
  }
  out.push(...EXTRA);
  return [...new Set(out)];
}

function describe(url: string): unknown {
  try {
    const question = parseQuestion(new URL(`https://data.yesid.dev${url}`));
    if (!question) return null;
    return { ...question, upstream: question.upstream.href };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

test("every public question URL parses, rejects and forwards as recorded", () => {
  const observed = Object.fromEntries(urls().map((url) => [url, describe(url)]));
  if (RECORD) {
    const rows = Object.keys(observed).sort().map((url) => `${JSON.stringify(url)}: ${JSON.stringify(observed[url])}`);
    writeFileSync(BASELINE, `{\n${rows.join(",\n")}\n}\n`);
  }
  const recorded = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(observed).sort(), Object.keys(recorded).sort());
  const changed = Object.keys(recorded).filter((url) =>
    JSON.stringify(observed[url]) !== JSON.stringify(recorded[url]));
  assert.deepEqual(changed, [], `${changed.length} of ${Object.keys(recorded).length} URLs changed`);
});

test("the generated catalogue keeps the proxy's route, warm and refresh policy", () => {
  const names = (keep: (row: NonNullable<ReturnType<typeof QUESTIONS.get>>) => boolean) =>
    [...QUESTIONS.values()].filter(keep).map((row) => row.name).sort();
  assert.deepEqual(names((row) => row.warm), [
    "cities", "data-health", "gps-integrity", "how-we-measure", "measure", "missing-data", "ranking",
    "schedule-index", "search-index",
  ]);
  assert.deepEqual(
    Object.fromEntries([...QUESTIONS.values()].filter((row) => row.cache.kind === "index")
      .map((row) => [row.name, row.cache.refresh_s])),
    { "search-index": 3600, "schedule-index": 3600, "schedule-map": 3600, "corridor-map": 3600, "feed-validation": 600 },
  );
  assert.deepEqual(names((row) => row.cache.kind === "live"), ["live", "live-arrivals", "live-trips"]);
  assert.deepEqual(names((row) => row.city === "none"), ["cities", "how-we-measure"]);
});

test("a malformed catalogue copy fails before the proxy serves anything", () => {
  const row = { name: "measure", city: "path", params: [], lane: "record", cache: { kind: "record" }, warm: true };
  const city_id = "[a-z]+";
  assert.equal(readCatalogue({ city_id, questions: [row] }).size, 1);
  for (const bad of [
    null,
    { city_id, questions: {} },
    { questions: [row] },
    { city_id, questions: [{ ...row, city: "both" }] },
    { city_id, questions: [{ ...row, lane: "fast" }] },
    { city_id, questions: [{ ...row, cache: { kind: "index" } }] },
    { city_id, questions: [{ ...row, cache: { kind: "record", refresh_s: 60 } }] },
    { city_id, questions: [{ ...row, params: [{ name: "from" }] }] },
    { city_id, questions: [{ ...row, params: [{ name: "from", required: true, rule: { kind: "regex" } }] }] },
    { city_id, questions: [row, row] },
  ]) {
    assert.throws(() => readCatalogue(bad), /question-catalogue\.json/);
  }
});
