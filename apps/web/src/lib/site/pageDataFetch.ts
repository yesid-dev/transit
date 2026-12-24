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

function isAborted(
	error: unknown,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): boolean {
	if (init?.signal?.aborted) return true;
	if (input instanceof Request && input.signal.aborted) return true;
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
	if (response.status >= 500 && response.status <= 599 && !isJsonResponse(response)) {
		try {
			onServerError?.(response.status);
		} catch {
			// Reporting must not alter the response handed back to SvelteKit.
		}
	}
	return response;
}

export interface PageDataFetchObservers {
	readonly onRetry?: (error: unknown) => void;
	readonly onServerError?: (status: number) => void;
}

/**
 * Kit 3.1.1 resolves the first NDJSON line even for fixed application/json data.
 * Consume a clone first so a truncated fixed response fails before navigation
 * commits. Keep the original Response and leave deferred streams untouched.
 *
 * One immediate re-ask for a lost or cut page-data GET is bounded and safe: HTTP
 * error responses are returned from the first attempt and never re-asked, and every
 * re-ask is reported (distinguishing a lost connection from a malformed 200 body)
 * so both transport drops and body-format defects stay visible. Non-JSON 5xx answers
 * (for example an edge 502 HTML page) skip SvelteKit's handleError hook, so they are
 * reported here without re-asking.
 */
export function pageDataFetch(
	fetcher: typeof fetch,
	origin: string,
	observers?: PageDataFetchObservers,
): typeof fetch {
	return async (input, init) => {
		if (!isPageDataGet(input, init, origin)) return fetcher(input, init);
		try {
			return reportNonJsonServerError(
				await fetchPageData(fetcher, input, init),
				observers?.onServerError,
			);
		} catch (error) {
			if (isAborted(error, input, init)) throw error;
			try {
				observers?.onRetry?.(error);
			} catch {
				// Reporting must not stop the single re-ask.
			}
			return reportNonJsonServerError(
				await fetchPageData(fetcher, input, init),
				observers?.onServerError,
			);
		}
	};
}
