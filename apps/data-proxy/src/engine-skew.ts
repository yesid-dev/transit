// Decide, before the call, what the Engine that will answer can answer.
//
// The proxy deploys when a change merges; the Engine is released by hand and can be older
// for days. Each Engine states what it answers in its cities answer (`capabilities`).
// An Engine released before that statement existed sends none: it is read as the frozen
// baseline in engine-baseline.json, never as "answers everything" or "answers nothing".
import baseline from "./engine-baseline.json" with { type: "json" };
import type { RecordConflictAnswer } from "../../../contracts/v2.ts";
import type { ParsedQuestion } from "./question-params.ts";
import { isRecord } from "./validate.ts";

export interface EngineCapabilities {
  /**
   * Each question the Engine answers, with the parameters it accepts: the values it
   * accepts, or true for any value the parameter's rule allows.
   */
  questions: Record<string, Record<string, string[] | true>>;
  /** The [measure, group] pairs it draws on a map. */
  map_readings: Array<[string, string]>;
}

export type SkewDecision =
  | { kind: "ask" }
  /** Ask `upstream` instead: the same question without the parameters in `omitted`. */
  | { kind: "narrower"; upstream: URL; omitted: string[] }
  /**
   * Do not ask: the answer is not available yet. `conflict` is the 409 body, or null to
   * serve the last good answer, else "engine unavailable".
   */
  | { kind: "unavailable"; conflict: RecordConflictAnswer | null };

// Parameters that only cut down an answer the caller filters again, so an Engine that
// lacks them can be asked without them.
const FILTERS: Record<string, readonly string[]> = { "schedule-map": ["lines"] };
const ASK: SkewDecision = { kind: "ask" };

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function readCapabilities(value: unknown): EngineCapabilities | null {
  if (!isRecord(value) || !isRecord(value.questions) || !Array.isArray(value.map_readings)) return null;
  for (const params of Object.values(value.questions)) {
    if (!isRecord(params) || !Object.values(params).every((accepted) => accepted === true || strings(accepted))) {
      return null;
    }
  }
  if (!value.map_readings.every((pair) => strings(pair) && pair.length === 2)) return null;
  return value as unknown as EngineCapabilities;
}

const BASELINE: EngineCapabilities = readCapabilities(baseline.capabilities) ?? (() => {
  throw new Error("engine-baseline.json: invalid capabilities");
})();

/** The capabilities an Engine stated in its cities answer, or the baseline when it stated none. */
export function engineCapabilities(statement: unknown): EngineCapabilities {
  return readCapabilities(statement) ?? BASELINE;
}

/** The parameters of the question the Engine does not accept, by name. */
function unsupported(question: ParsedQuestion, engine: EngineCapabilities): string[] {
  const accepted = Object.hasOwn(engine.questions, question.route) ? engine.questions[question.route] : undefined;
  if (!accepted) return [question.route];
  const missing = [...question.upstream.searchParams].filter(([name, value]) => {
    if (name === "city") return false;
    const values = Object.hasOwn(accepted, name) ? accepted[name] : undefined;
    return values === undefined || (values !== true && !values.includes(value));
  }).map(([name]) => name);
  const params = question.upstream.searchParams;
  if (question.map && !engine.map_readings.some(([measure, group]) =>
    params.get("measure") === measure && params.get("group") === group)) {
    missing.push("view");
  }
  return [...new Set(missing)];
}

/** What a question the Engine cannot answer gets, or null when it has no such form. */
function notAvailable(question: ParsedQuestion): SkewDecision | null {
  if (question.layerMap) return { kind: "unavailable", conflict: { reason: "map_layer_unsupported" } };
  if (question.networkCorridors) {
    return { kind: "unavailable", conflict: { reason: "network_corridors_unsupported" } };
  }
  if (question.map) return { kind: "unavailable", conflict: null };
  if (question.delayDistribution) {
    return {
      kind: "unavailable",
      conflict: { reason: "delay_distribution_unsupported", message: "engine unavailable" },
    };
  }
  return null;
}

/**
 * The statement is read from the cities answer, but the Engine has two origins and a
 * failover can hand the question to the other one on another release. When the Engine
 * that answered is not the one that made the statement and it refuses the question, the
 * answer is not available yet; it is not the caller's mistake. Null when the question has
 * no such form, or when the stated Engine itself refused.
 */
export function refusedByAnotherRelease(
  question: ParsedQuestion,
  stated: string | null,
  answered: string | null,
): SkewDecision | null {
  return stated && answered && stated !== answered ? notAvailable(question) : null;
}

export function decide(question: ParsedQuestion, engine: EngineCapabilities): SkewDecision {
  const missing = unsupported(question, engine);
  if (!missing.length) return ASK;
  const gone = notAvailable(question);
  if (gone) return gone;
  const filters = FILTERS[question.route] ?? [];
  if (missing.every((name) => filters.includes(name))) {
    const upstream = new URL(question.upstream);
    for (const name of missing) upstream.searchParams.delete(name);
    return { kind: "narrower", upstream, omitted: missing };
  }
  // No narrower form: the Engine refuses the question with its own message, as before.
  return ASK;
}
