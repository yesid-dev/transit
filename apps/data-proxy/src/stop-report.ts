/**
 * Codec for compact per-stop trip report rows written by Python in
 * `apps/db/src/transit_ops/live/trip_partitions.py`.
 *
 * Older publications emitted 13 fields (before scheduled_arrival, scheduled_departure and
 * trip_headsign) or 15 fields (before trip_headsign). The wire format is positional JSON arrays;
 * this module owns the field order and validates every row at the seam.
 */

import type {
  LineId,
  LiveStopUpdate as ContractStopUpdate,
  LiveTripUpdate as ContractTripUpdate,
  StopId,
  TripId,
} from "../../../contracts/v2.ts";

export const STOP_REPORT_FIELDS = [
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
] as const;

export const MIN_STOP_REPORT_LENGTH = 13;
export const MAX_STOP_REPORT_LENGTH = STOP_REPORT_FIELDS.length;

export interface StopReport {
  trip_id: TripId | null;
  route_id: LineId | null;
  direction_id: number | string | null;
  start_date: string | null;
  start_time: string | null;
  relationship: number | string | null;
  delay: number | null;
  sequence: number | string | null;
  arrival: string | number | null;
  departure: string | number | null;
  arrival_delay: number | null;
  departure_delay: number | null;
  stop_relationship: number | string | null;
  scheduled_arrival?: string | number | null;
  scheduled_departure?: string | number | null;
  trip_headsign?: string | null;
}

type StoredScalar<T> = [number] extends [NonNullable<T>] ? T | string : T;

/**
 * Storage-decoded form of `LiveStopUpdate` (`contracts/v2.ts`): current publications emit the exact
 * `LiveStopUpdate` shape (`relationship: number`), while legacy 13/15-field rows may carry string
 * scalars or omit trailing fields.
 */
export type DecodedStopUpdate = {
  [K in keyof ContractStopUpdate]?: StoredScalar<ContractStopUpdate[K]> | null;
};

/**
 * Storage-decoded form of `LiveTripUpdate` (`contracts/v2.ts`), derived from the shared contract so
 * field names cannot drift.
 */
export type DecodedTripUpdate = {
  [K in keyof Omit<ContractTripUpdate, "stops">]?: StoredScalar<ContractTripUpdate[K]> | null;
} & {
  stops?: DecodedStopUpdate[];
};

function fail(rowIndex: number, detail: string): never {
  throw new Error(`Invalid stop report row ${rowIndex}: ${detail}`);
}

function readNullableString<T extends string = string>(
  row: readonly unknown[],
  index: number,
  rowIndex: number,
): T | null {
  const value = row[index];
  if (value === null || typeof value === "string") return value as T | null;
  fail(rowIndex, `${STOP_REPORT_FIELDS[index]} must be string or null`);
}

function readNullableNumber(row: readonly unknown[], index: number, rowIndex: number): number | null {
  const value = row[index];
  if (value === null || (typeof value === "number" && Number.isFinite(value))) return value;
  fail(rowIndex, `${STOP_REPORT_FIELDS[index]} must be finite number or null`);
}

function readNullableNumberOrString(
  row: readonly unknown[],
  index: number,
  rowIndex: number,
): number | string | null {
  const value = row[index];
  if (value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  fail(rowIndex, `${STOP_REPORT_FIELDS[index]} must be string, finite number or null`);
}

export function decodeStopReport(row: unknown, rowIndex = 0): StopReport {
  if (!Array.isArray(row)) {
    fail(rowIndex, "expected an array");
  }
  if (row.length < MIN_STOP_REPORT_LENGTH || row.length > MAX_STOP_REPORT_LENGTH) {
    fail(
      rowIndex,
      `expected ${MIN_STOP_REPORT_LENGTH} to ${MAX_STOP_REPORT_LENGTH} fields, got ${row.length}`,
    );
  }
  const report: StopReport = {
    trip_id: readNullableString<TripId>(row, 0, rowIndex),
    route_id: readNullableString<LineId>(row, 1, rowIndex),
    direction_id: readNullableNumberOrString(row, 2, rowIndex),
    start_date: readNullableString(row, 3, rowIndex),
    start_time: readNullableString(row, 4, rowIndex),
    relationship: readNullableNumberOrString(row, 5, rowIndex),
    delay: readNullableNumber(row, 6, rowIndex),
    sequence: readNullableNumberOrString(row, 7, rowIndex),
    arrival: readNullableNumberOrString(row, 8, rowIndex),
    departure: readNullableNumberOrString(row, 9, rowIndex),
    arrival_delay: readNullableNumber(row, 10, rowIndex),
    departure_delay: readNullableNumber(row, 11, rowIndex),
    stop_relationship: readNullableNumberOrString(row, 12, rowIndex),
  };
  if (row.length > 13 && row[13] !== undefined) {
    report.scheduled_arrival = readNullableNumberOrString(row, 13, rowIndex);
  }
  if (row.length > 14 && row[14] !== undefined) {
    report.scheduled_departure = readNullableNumberOrString(row, 14, rowIndex);
  }
  if (row.length > 15 && row[15] !== undefined) {
    report.trip_headsign = readNullableString(row, 15, rowIndex);
  }
  return report;
}

export function decodeStopReports(stopId: StopId, payload: unknown): DecodedTripUpdate[] {
  if (!Array.isArray(payload)) {
    throw new Error("Invalid stop report payload: expected an array");
  }
  return payload.map((row, rowIndex) => {
    const report = decodeStopReport(row, rowIndex);
    const stop: DecodedStopUpdate = {
      stop_id: stopId,
      sequence: report.sequence,
      arrival: report.arrival,
      departure: report.departure,
      arrival_delay: report.arrival_delay,
      departure_delay: report.departure_delay,
      relationship: report.stop_relationship,
      ...(report.scheduled_arrival !== undefined ? { scheduled_arrival: report.scheduled_arrival } : {}),
      ...(report.scheduled_departure !== undefined ? { scheduled_departure: report.scheduled_departure } : {}),
    };
    return {
      trip_id: report.trip_id,
      route_id: report.route_id,
      direction_id: report.direction_id,
      start_date: report.start_date,
      start_time: report.start_time,
      relationship: report.relationship,
      delay: report.delay,
      ...(report.trip_headsign !== undefined ? { trip_headsign: report.trip_headsign } : {}),
      stops: [stop],
    };
  });
}
