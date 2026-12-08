// The Question catalogue the Engine declares, read at build time from its generated copy.
// Refresh question-catalogue.json from apps/engine with
// `uv run --locked python -m transit_engine.question_catalogue`; never edit it by hand.
// The proxy's rules come from this copy, never from the running Engine. What an older
// running Engine can answer is decided in engine-skew.ts from its capability statement.
import generated from "./question-catalogue.json" with { type: "json" };
import { isRecord } from "./validate.ts";

export type RuleKind = "one_of" | "pattern" | "integer" | "schedule_id" | "date" | "line_ids" | "id_list";

export interface QuestionRule {
  kind: RuleKind;
  values?: string[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
}

export interface QuestionParam {
  name: string;
  required: boolean;
  rule?: QuestionRule;
  /** The Engine's value when the parameter is left out. */
  default?: string;
  /** False for a parameter only the proxy reads. */
  forwarded?: false;
}

export interface CatalogueQuestion {
  name: string;
  /** "path": asked as /v2/{city}/{name}; "none": /v2/{name}. */
  city: "path" | "none";
  params: QuestionParam[];
  lane: "record" | "heavy" | "catalogue" | null;
  /**
   * "record": versioned answers; "index": kept until older than refresh_s; "live": the live
   * publication; "cities": the provider catalogue.
   */
  cache: { kind: "record" | "index" | "live" | "cities"; refresh_s?: number };
  /** Whether the warm-up route may ask it. */
  warm: boolean;
}

const RULE_KINDS = new Set(["one_of", "pattern", "integer", "schedule_id", "date", "line_ids", "id_list"]);
const CACHE_KINDS = new Set(["record", "index", "live", "cities"]);
const LANES = new Set(["record", "heavy", "catalogue", null]);

function fail(reason: string): never {
  throw new Error(`question-catalogue.json: ${reason}`);
}

const optionalNumber = (value: unknown) => value === undefined || Number.isSafeInteger(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function readRule(value: unknown): QuestionRule {
  if (!isRecord(value) || typeof value.kind !== "string" || !RULE_KINDS.has(value.kind) ||
      (value.values !== undefined && !strings(value.values)) ||
      (value.pattern !== undefined && typeof value.pattern !== "string") ||
      !optionalNumber(value.minimum) || !optionalNumber(value.maximum)) {
    fail("invalid rule");
  }
  return value as unknown as QuestionRule;
}

function readParam(value: unknown): QuestionParam {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.required !== "boolean" ||
      (value.default !== undefined && typeof value.default !== "string") ||
      (value.forwarded !== undefined && value.forwarded !== false)) {
    fail("invalid parameter");
  }
  if (value.rule !== undefined) readRule(value.rule);
  return value as unknown as QuestionParam;
}

/** Check the generated catalogue's shape, so a bad copy fails the build and the tests. */
export function readCatalogue(value: unknown): Map<string, CatalogueQuestion> {
  if (!isRecord(value) || !Array.isArray(value.questions)) fail("missing questions");
  if (typeof value.city_id !== "string") fail("missing city_id");
  const questions = new Map<string, CatalogueQuestion>();
  for (const row of value.questions) {
    if (!isRecord(row) || typeof row.name !== "string" || !/^[a-z][a-z-]*$/.test(row.name) ||
        (row.city !== "path" && row.city !== "none") || !Array.isArray(row.params) ||
        !LANES.has(row.lane as string | null) || !isRecord(row.cache) ||
        !CACHE_KINDS.has(row.cache.kind as string) || !optionalNumber(row.cache.refresh_s) ||
        (row.cache.kind === "index") !== (row.cache.refresh_s !== undefined) ||
        typeof row.warm !== "boolean" || questions.has(row.name)) {
      fail(`invalid question ${String(isRecord(row) ? row.name : row)}`);
    }
    row.params.forEach(readParam);
    questions.set(row.name, row as unknown as CatalogueQuestion);
  }
  return questions;
}

export const QUESTIONS: ReadonlyMap<string, CatalogueQuestion> = readCatalogue(generated);

const anchored = (pattern: string) => new RegExp(`^(?:${pattern})$`);

/** The city id form the Engine's catalogue declares, unanchored: one segment of a path pattern. */
export const CITY_ID_SEGMENT: string = generated.city_id;

/** The one form a city id takes in a question path. */
export const CITY_ID: RegExp = anchored(CITY_ID_SEGMENT);

/**
 * The first check a value gets on its question's route. Dates and ID lists have none: their
 * question checks them after every parameter is read, with its own messages.
 */
export function valueCheck(rule: QuestionRule | undefined): ((value: string) => boolean) | undefined {
  switch (rule?.kind) {
    case "one_of": {
      const values = rule.values ?? [];
      return (value) => values.includes(value);
    }
    case "pattern": {
      const expression = anchored(rule.pattern ?? fail("pattern rule without a pattern"));
      return (value) => expression.test(value);
    }
    case "integer": {
      const expression = anchored(rule.pattern ?? fail("integer rule without a pattern"));
      const minimum = rule.minimum ?? -Infinity;
      const maximum = rule.maximum ?? Infinity;
      return (value) => expression.test(value) && Number(value) >= minimum && Number(value) <= maximum;
    }
    case "schedule_id":
      return scheduleId;
    default:
      return undefined;
  }
}

/** An identifier copied from a published feed: no surrounding space and no control characters. */
export function scheduleId(value: string): boolean {
  return value === value.trim() && !/[^\S ]|\p{C}/u.test(value);
}
