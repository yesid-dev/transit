import { retryAfterMs, waitWithSignal } from '#lib/live/livePoll.ts';

/** Longest Retry-After wait to honour before giving up on a re-ask. */
const MAX_RETRY_AFTER_MS = 5_000;
/** Suppress repeated re-asks for the same page target during one click or outage burst. */
const RETRY_COOLDOWN_MS = 5_000;

/** The address and per-page retry key of a page-data GET, or null for any other request. */
function pageDataTarget(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	origin: string,
): { address: string; retryKey: string } | null {
	const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
	if (method !== 'GET') return null;
	let url: URL;
	try {
		url = new URL(input instanceof Request ? input.url : input, origin);
	} catch {
		return null;
	}
	url.hash = '';
	if (
		url.origin !== origin ||
		(!url.pathname.endsWith('/__data.json') && !url.pathname.endsWith('.html__data.json'))
	) {
		return null;
	}
	const address = url.href;
	url.searchParams.delete('x-sveltekit-invalidated');
	return { address, retryKey: url.href };
}

/** Stops a download nobody will read. One that already broke has nothing left to stop. */
export function cancelBody(body: { cancel: () => Promise<void> } | null | undefined): void {
	void body?.cancel().catch(() => {});
}

/** Page data already fetched and checked, by its exact address. */
export type PageAnswers = Map<string, Response>;
/** What the latest reload prepared. SvelteKit's request for one of them gets it, once. */
let prepared: PageAnswers = new Map();

/** Cancels the answers nobody took and forgets them, so that none can be served afterwards. */
export function dropAnswers(answers: PageAnswers): void {
	for (const { body } of answers.values()) cancelBody(body);
	answers.clear();
}

/** Lends checked answers to SvelteKit's next requests. A reload overtakes the one before it. */
export function prepareAnswers(answers: PageAnswers): void {
	if (prepared !== answers) dropAnswers(prepared);
	prepared = answers;
}

function takePrepared(address: string): Response | undefined {
	const answer = prepared.get(address);
	prepared.delete(address);
	return answer;
}

function isRequestAborted(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
	if (init?.signal?.aborted) return true;
	return input instanceof Request && input.signal.aborted;
}

function isAborted(
	error: unknown,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): boolean {
	if (isRequestAborted(input, init)) return true;
	return (
		typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
	);
}

function isJsonResponse(response: Response): boolean {
	return (
		response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ===
		'application/json'
	);
}

function isPlatformErrorResponse(response: Response): boolean {
	if (isJsonResponse(response)) return false;
	return response.status === 429 || (response.status >= 500 && response.status <= 599);
}

/** Milliseconds to wait before re-asking, or null when Retry-After is long or unreadable. */
function retryDelayMs(response: Response): number | null {
	const header = response.headers.get('retry-after');
	if (header === null || header.trim() === '') return 0;
	const ms = retryAfterMs(header);
	if (ms === null || ms > MAX_RETRY_AFTER_MS) return null;
	return ms;
}

async function fetchPageData(
	fetcher: typeof fetch,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): Promise<Response> {
	const response = await fetcher(input, init);
	if (response.ok && isJsonResponse(response)) {
		await response.clone().json();
	}
	return response;
}

function reportNonJsonServerError(
	response: Response,
	onServerError: ((status: number) => void) | undefined,
): Response {
	if (isPlatformErrorResponse(response)) {
		try {
			onServerError?.(response.status);
		} catch {
			// Reporting must not alter the response handed back to SvelteKit.
		}
	}
	return response;
}

export interface PageDataFetchObservers {
	readonly onRetry?: (cause: unknown) => void;
	readonly onServerError?: (status: number) => void;
}

/**
 * Kit 3.1.1 resolves the first NDJSON line even for fixed application/json data.
 * Consume a clone first so a truncated fixed response fails before navigation
 * commits. Keep the original Response and leave deferred streams untouched.
 *
 * At most one bounded re-ask per page target (shared across tap preload, click and
 * error-page root layout loads) is safe when the failure is a transport or platform
 * condition: a rejected fetch, a truncated or malformed 200 JSON body, a 429 answer,
 * or a non-JSON 5xx answer (for example an evicted isolate or edge 502 HTML page).
 * Short Retry-After waits (up to 5 s) are honoured before re-asking; longer or
 * unreadable Retry-After headers skip the re-ask. SvelteKit answers application load
 * failures as JSON, so any JSON response of any status is returned from the first
 * attempt and never re-asked. Every re-ask is reported, and any non-JSON 429 or 5xx
 * returned to SvelteKit is reported here because SvelteKit skips handleError for
 * non-OK data answers. Never navigate from this wrapper because it also serves
 * preloads and invalidateAll().
 *
 * An answer a reload has already checked (`prepareAnswers`) is served from here, so no
 * other code ever has to replace `fetch`.
 */
export function pageDataFetch(
	fetcher: typeof fetch,
	origin: string,
	observers?: PageDataFetchObservers,
): typeof fetch {
	const retryStates = new Map<string, 'in_flight' | number>();

	function canStartRetry(key: string): boolean {
		const state = retryStates.get(key);
		if (state === undefined) return true;
		if (state === 'in_flight') return false;
		if (Date.now() < state) return false;
		retryStates.delete(key);
		return true;
	}

	function recordRetryCooldown(key: string): void {
		const now = Date.now();
		if (retryStates.size >= 32) {
			for (const [entryKey, entryState] of retryStates) {
				if (typeof entryState === 'number' && now >= entryState) retryStates.delete(entryKey);
			}
		}
		retryStates.set(key, now + RETRY_COOLDOWN_MS);
	}

	return async (input, init) => {
		const target = pageDataTarget(input, init, origin);
		if (target === null) return fetcher(input, init);
		// SvelteKit asks without a signal. A request with one is a reload checking an answer itself.
		const ready = init?.signal ? undefined : takePrepared(target.address);
		if (ready) return ready;
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		let retryCause: unknown;
		let delayMs = 0;
		try {
			const first = await fetchPageData(fetcher, input, init);
			if (!isPlatformErrorResponse(first) || isRequestAborted(input, init)) {
				return first;
			}
			const waitMs = retryDelayMs(first);
			if (waitMs === null || !canStartRetry(target.retryKey)) {
				if (waitMs === null && retryStates.get(target.retryKey) !== 'in_flight') {
					recordRetryCooldown(target.retryKey);
				}
				return reportNonJsonServerError(first, observers?.onServerError);
			}
			cancelBody(first.body);
			retryCause = first;
			delayMs = waitMs;
		} catch (error) {
			if (isAborted(error, input, init) || !canStartRetry(target.retryKey)) throw error;
			retryCause = error;
		}
		retryStates.set(target.retryKey, 'in_flight');
		let retrySucceeded = false;
		let retryAborted = false;
		try {
			if (delayMs > 0) await waitWithSignal(delayMs, signal);
			try {
				observers?.onRetry?.(retryCause);
			} catch {
				// Reporting must not stop the single re-ask.
			}
			const second = await fetchPageData(fetcher, input, init);
			retrySucceeded = !isPlatformErrorResponse(second);
			return reportNonJsonServerError(second, observers?.onServerError);
		} catch (error) {
			if (isAborted(error, input, init)) retryAborted = true;
			throw error;
		} finally {
			if (retrySucceeded || retryAborted) {
				if (retryStates.get(target.retryKey) === 'in_flight') {
					retryStates.delete(target.retryKey);
				}
			} else {
				recordRetryCooldown(target.retryKey);
			}
		}
	};
}
