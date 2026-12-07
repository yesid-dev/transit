import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeStopReport,
  decodeStopReports,
  MAX_STOP_REPORT_LENGTH,
  MIN_STOP_REPORT_LENGTH,
  STOP_REPORT_FIELDS,
} from "../src/stop-report.ts";
import {
  isCorridorReason,
  isDownloadDayReason,
  isDownloadDayStatus,
  isLocalizedText,
  isProviderDownloadLicence,
  parseCaptureScope,
  parsePublicCityCatalog,
} from "../../../contracts/v2.ts";
import { readLiveTrips } from "../src/live-trips.ts";

const stopScopeId = (id: string) => {
  const scope = parseCaptureScope("stop", id);
  if (scope?.kind !== "stop") throw new Error("expected stop scope");
  return scope.id;
};

test("STOP_REPORT_FIELDS pins the exact 16-column wire order against a literal row", () => {
  assert.deepEqual(STOP_REPORT_FIELDS, [
    "trip_id",
    "route_id",
    "direction_id",
    "start_date",
    "start_time",
    "relationship",
    "delay",
    "sequence",
    "arrival",
    "departure",
    "arrival_delay",
    "departure_delay",
    "stop_relationship",
    "scheduled_arrival",
    "scheduled_departure",
    "trip_headsign",
  ]);
  assert.equal(MIN_STOP_REPORT_LENGTH, 13);
  assert.equal(MAX_STOP_REPORT_LENGTH, 16);

  // Every position carries a distinct value so a column swap fails immediately.
  const literalRow = [
    "trip-0",
    "route-1",
    2,
    "20261205",
    "04:05:06",
    5,
    60,
    7,
    1700000008,
    1700000009,
    10,
    11,
    12,
    1700000013,
    1700000014,
    "Headsign 15",
  ];

  assert.deepEqual(decodeStopReport(literalRow), {
    trip_id: "trip-0",
    route_id: "route-1",
    direction_id: 2,
    start_date: "20261205",
    start_time: "04:05:06",
    relationship: 5,
    delay: 60,
    sequence: 7,
    arrival: 1700000008,
    departure: 1700000009,
    arrival_delay: 10,
    departure_delay: 11,
    stop_relationship: 12,
    scheduled_arrival: 1700000013,
    scheduled_departure: 1700000014,
    trip_headsign: "Headsign 15",
  });

  assert.deepEqual(decodeStopReports(stopScopeId("stop-99"), [literalRow]), [
    {
      trip_id: "trip-0",
      route_id: "route-1",
      direction_id: 2,
      start_date: "20261205",
      start_time: "04:05:06",
      relationship: 5,
      delay: 60,
      trip_headsign: "Headsign 15",
      stops: [
        {
          stop_id: "stop-99",
          sequence: 7,
          arrival: 1700000008,
          departure: 1700000009,
          arrival_delay: 10,
          departure_delay: 11,
          relationship: 12,
          scheduled_arrival: 1700000013,
          scheduled_departure: 1700000014,
        },
      ],
    },
  ]);
});

test("decodeStopReports tolerates older 13-field and 15-field rows and omits absent trailing fields", () => {
  const row13 = ["t13", null, null, null, null, 0, null, 1, null, 124, null, null, 0];
  const row15 = ["t15", "80", 0, "20261205", "14:00:00", "SCHEDULED", 30, 2, 100, 120, 30, 30, "SCHEDULED", 70, 90];

  const [decoded13, decoded15] = decodeStopReports(stopScopeId("s1"), [row13, row15]);
  assert.deepEqual(decoded13, {
    trip_id: "t13",
    route_id: null,
    direction_id: null,
    start_date: null,
    start_time: null,
    relationship: 0,
    delay: null,
    stops: [
      {
        stop_id: "s1",
        sequence: 1,
        arrival: null,
        departure: 124,
        arrival_delay: null,
        departure_delay: null,
        relationship: 0,
      },
    ],
  });
  assert.ok(decoded13);
  assert.equal(Object.hasOwn(decoded13, "trip_headsign"), false);
  const stop13 = decoded13.stops?.[0];
  assert.ok(stop13);
  assert.equal(Object.hasOwn(stop13, "scheduled_arrival"), false);
  assert.equal(Object.hasOwn(stop13, "scheduled_departure"), false);

  assert.deepEqual(decoded15, {
    trip_id: "t15",
    route_id: "80",
    direction_id: 0,
    start_date: "20261205",
    start_time: "14:00:00",
    relationship: "SCHEDULED",
    delay: 30,
    stops: [
      {
        stop_id: "s1",
        sequence: 2,
        arrival: 100,
        departure: 120,
        arrival_delay: 30,
        departure_delay: 30,
        relationship: "SCHEDULED",
        scheduled_arrival: 70,
        scheduled_departure: 90,
      },
    ],
  });
  assert.ok(decoded15);
  assert.equal(Object.hasOwn(decoded15, "trip_headsign"), false);
});

test("decodeStopReports fails closed with clear errors on malformed payloads, lengths and field types", () => {
  const s1 = stopScopeId("s1");
  assert.throws(() => decodeStopReports(s1, { not: "an array" }), /expected an array/);
  assert.throws(() => decodeStopReports(s1, ["not-a-row"]), /row 0: expected an array/);
  assert.throws(
    () => decodeStopReports(s1, [["too-short", null, null, null, null, 0, null, 1, null, 124, null, null]]),
    /row 0: expected 13 to 16 fields, got 12/,
  );
  assert.throws(
    () => decodeStopReports(s1, [new Array(17).fill(null)]),
    /row 0: expected 13 to 16 fields, got 17/,
  );

  const valid = ["t1", "80", 0, "20261205", "14:00:00", 0, 10, 1, 100, 110, 10, 10, 0, 90, 100, "Nord"];

  const badTripId = [...valid];
  badTripId[0] = 42;
  assert.throws(() => decodeStopReport(badTripId, 2), /row 2: trip_id must be string or null/);

  const badDelay = [...valid];
  badDelay[6] = "late";
  assert.throws(() => decodeStopReport(badDelay, 3), /row 3: delay must be finite number or null/);

  const badArrival: unknown[] = [...valid];
  badArrival[8] = { ts: 100 };
  assert.throws(() => decodeStopReport(badArrival, 4), /row 4: arrival must be string, finite number or null/);

  const badHeadsign = [...valid];
  badHeadsign[15] = 999;
  assert.throws(() => decodeStopReport(badHeadsign, 5), /row 5: trip_headsign must be string or null/);
});

test("parsePublicCityCatalog validates required fields and rejects malformed catalogs", () => {
  assert.equal(parsePublicCityCatalog("not-json"), null);
  assert.equal(parsePublicCityCatalog("[]"), null);
  assert.equal(parsePublicCityCatalog(JSON.stringify({ providers: "bad" })), null);
  assert.equal(parsePublicCityCatalog(JSON.stringify({ providers: [{ id: "stm" }] })), null);
  assert.equal(
    parsePublicCityCatalog(JSON.stringify({ cleaning_version: true, providers: [{ id: "stm", timezone: "UTC" }] })),
    null,
  );

  const valid = parsePublicCityCatalog(JSON.stringify({
    cleaning_version: 13,
    default_provider: "stm",
    extra_flag: true,
    providers: [{ id: "stm", timezone: "America/Toronto", labels: { en: { city: "Montreal" } } }],
  }));
  assert.ok(valid);
  assert.equal(valid.cleaning_version, 13);
  assert.equal(valid.extra_flag, true);
  assert.equal(valid.providers[0]?.id, "stm");
});

test("shared /v2 contract guards and live-trips reader accept scheduled_start, scheduled_origin and nullable stop_id", async () => {
  assert.equal(isLocalizedText({ en: "Yes", fr: "Oui" }), true);
  assert.equal(isLocalizedText({ en: "Yes" }), false);
  assert.equal(
    isProviderDownloadLicence({
      checked_on: "2026-12-05",
      source_date_required: false,
      name: { en: "Licence", fr: "Licence" },
      attribution: { en: "Credit", fr: "Mention" },
      url: { en: "https://example.org", fr: "https://example.org" },
      limits: { en: "As is", fr: "Tel quel" },
      non_endorsement: { en: "Independent", fr: "Independant" },
      source: { en: "Demo", fr: "de Demo" },
    }),
    true,
  );
  assert.equal(isDownloadDayStatus("complete"), true);
  assert.equal(isDownloadDayStatus("unknown"), false);
  assert.equal(isDownloadDayReason("no_manifest"), true);
  assert.equal(isDownloadDayReason("other"), false);
  assert.equal(isCorridorReason("segment_runs_missing"), true);
  assert.equal(isCorridorReason("other"), false);

  const updates = [
    {
      trip_id: "trip-1",
      trip_headsign: "North",
      scheduled_start: 28800,
      scheduled_origin: "stop-1",
      route_id: "10",
      direction_id: 0,
      start_date: "20261207",
      start_time: "08:00:00",
      relationship: 0,
      delay: 15,
      stops: [
        {
          stop_id: null,
          sequence: 1,
          arrival: null,
          departure: 1796664840,
          scheduled_arrival: null,
          scheduled_departure: 1796664825,
          arrival_delay: null,
          departure_delay: 15,
          relationship: 2,
        },
      ],
    },
  ];
  const rawUpdates = JSON.stringify(updates);
  const index = JSON.stringify({
    version: 2,
    city: "demo",
    etag: null,
    bundle: "trips.0123456789ab.bin",
    published_at_utc: "2026-12-07T17:19:23Z",
    feed: {
      family: "trip_updates",
      captured_at: "2026-12-07T17:19:23+00:00",
      source_at: "2026-12-07T17:19:10+00:00",
      fresh_for_seconds: 90,
      source_lag_seconds: 30,
      read_failed: false,
      expected_every_seconds: 30,
      bytes: 1024,
    },
    ranges: { "line:10": [0, Buffer.byteLength(rawUpdates)] },
  });
  const demoCity = parsePublicCityCatalog(
    JSON.stringify({ providers: [{ id: "demo", timezone: "UTC" }] }),
  )!.providers[0]!.id;
  const lineScope = parseCaptureScope("line", "10");
  assert.ok(lineScope);
  assert.equal(parseCaptureScope("stop", ""), null);
  assert.equal(parseCaptureScope("stop", " S1"), null);
  assert.equal(parseCaptureScope("line", "10\t1"), null);
  assert.equal(parseCaptureScope("trip", "a".repeat(257)), null);
  const result = await readLiveTrips(
    {
      async get(key) {
        const text = key.endsWith("/trips.json") ? index : rawUpdates;
        const bytes = new TextEncoder().encode(text);
        return {
          size: bytes.byteLength,
          etag: '"etag"',
          body: new Response(bytes).body,
          json: async () => JSON.parse(text),
        };
      },
    },
    demoCity,
    lineScope,
  );
  assert.ok(result);
  assert.deepEqual(result.trip_updates, updates);
});
