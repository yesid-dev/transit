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

async function fetchPageData(
	fetcher: typeof fetch,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): Promise<Response> {
	const response = await fetcher(input, init);
	if (
		response.ok &&
		response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ===
			'application/json'
	) {
		await response.clone().json();
	}
	return response;
}

/**
 * Kit 3.1.1 resolves the first NDJSON line even for fixed application/json data.
 * Consume a clone first so a truncated fixed response fails before navigation
 * commits. Keep the original Response and leave deferred streams untouched.
 *
 * One immediate re-ask for a lost or cut page-data GET is safe because any server
 * or app failure arrives as an HTTP response, which is never re-asked. Each re-ask
 * is reported so a rising transport loss rate stays visible instead of hidden.
 */
export function pageDataFetch(
	fetcher: typeof fetch,
	origin: string,
	onRetry?: () => void,
): typeof fetch {
	return async (input, init) => {
		if (!isPageDataGet(input, init, origin)) return fetcher(input, init);
		try {
			return await fetchPageData(fetcher, input, init);
		} catch (error) {
			if (isAborted(error, input, init)) throw error;
			try {
				onRetry?.();
			} catch {
				// Reporting must not stop the single re-ask.
			}
			return await fetchPageData(fetcher, input, init);
		}
	};
}
