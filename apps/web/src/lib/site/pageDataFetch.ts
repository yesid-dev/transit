function isPageDataGet(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	origin: string,
): boolean {
	const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
	if (method !== 'GET') return false;
	let url: URL;
	try {
		url = new URL(input instanceof Request ? input.url : input, origin);
	} catch {
		return false;
	}
	return (
		url.origin === origin &&
		(url.pathname.endsWith('/__data.json') || url.pathname.endsWith('.html__data.json'))
	);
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
 * One immediate re-ask for a page-data GET is bounded and safe when the failure is
 * a transport or platform condition: a rejected fetch, a truncated or malformed
 * 200 JSON body, a 429 answer, or a non-JSON 5xx answer (for example an evicted
 * isolate or edge 502 HTML page). SvelteKit answers application load failures as
 * JSON, so any JSON response of any status is returned from the first attempt and
 * never re-asked. Every re-ask is reported, and a non-JSON 429 or 5xx that remains
 * after the second attempt is reported here because SvelteKit skips handleError for
 * non-OK data answers. Never navigate from this wrapper because it also serves
 * preloads and invalidateAll().
 */
export function pageDataFetch(
	fetcher: typeof fetch,
	origin: string,
	observers?: PageDataFetchObservers,
): typeof fetch {
	return async (input, init) => {
		if (!isPageDataGet(input, init, origin)) return fetcher(input, init);
		let retryCause: unknown;
		try {
			const first = await fetchPageData(fetcher, input, init);
			if (!isPlatformErrorResponse(first) || isRequestAborted(input, init)) {
				return first;
			}
			void first.body?.cancel().catch(() => {});
			retryCause = first;
		} catch (error) {
			if (isAborted(error, input, init)) throw error;
			retryCause = error;
		}
		try {
			observers?.onRetry?.(retryCause);
		} catch {
			// Reporting must not stop the single re-ask.
		}
		return reportNonJsonServerError(
			await fetchPageData(fetcher, input, init),
			observers?.onServerError,
		);
	};
}
