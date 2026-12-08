/** After a busy answer: ask again after about 5 s, then 15 s, then stop. */
export const RECOVERY_DELAYS_MS = [5_000, 15_000];

/** The longest Retry-After window a screen honours before it asks again. */
export const RETRY_WINDOW_MAX_MS = 60_000;

/** The Retry-After window to honour, bounded; 0 when there is none. */
export function retryWindowMs(retryAfterMs?: number | null): number {
	return retryAfterMs != null && Number.isFinite(retryAfterMs)
		? Math.min(RETRY_WINDOW_MAX_MS, Math.max(0, retryAfterMs))
		: 0;
}

/**
 * How long to wait before asking again after the busy answer at this attempt: the step's own
 * delay, or the Retry-After window when that is longer. Null when the steps are spent.
 */
export function busyRetryDelay(attempt: number, retryAfterMs?: number | null): number | null {
	const step = RECOVERY_DELAYS_MS[attempt];
	if (step === undefined) return null;
	return Math.max(step, retryWindowMs(retryAfterMs));
}
