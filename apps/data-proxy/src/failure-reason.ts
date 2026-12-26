export type UsageFailureReason =
  | "limit"
  | "limiter_error"
  | "engine_full"
  | "engine_busy"
  | "paused"
  | "engine_error"
  | "timeout"
  // The caller stopped waiting: a visitor who left, or a page of the website whose own 20 s ran out.
  | "left"
  | "catalogue"
  | "live"
  | "storage"
  | "other";

const responseReasons = new WeakMap<Response, UsageFailureReason>();

/** Attach a closed 503 failure reason to a Response out-of-band without changing its headers. */
export function tagFailureReason(response: Response, reason: UsageFailureReason): Response {
  if (response.status === 503) responseReasons.set(response, reason);
  return response;
}

/** Read an explicitly attached 503 failure reason (used when rebuilding a refusal Response). */
export function readFailureReason(response: Response): UsageFailureReason | undefined {
  return response.status === 503 ? responseReasons.get(response) : undefined;
}

/** Resolve the Analytics Engine failure reason: empty for non-503, closed reason (or "other") for 503. */
export function failureReasonOf(response: Response): UsageFailureReason | "" {
  if (response.status !== 503) return "";
  return responseReasons.get(response) ?? "other";
}

export function isTimeoutError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError";
}
