import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	clock: { kind: 'clock' },
	refresh: { kind: 'refresh' },
	configureRuntime: vi.fn(),
	configureUi: vi.fn(),
	preciseClock: vi.fn((clock: unknown) => ({ precise: clock })),
	navigating: {
		to: null as { url: URL; route: { id: string | null } } | null,
		type: null as string | null,
	},
	page: {
		url: new URL('a:'),
		route: { id: null as string | null },
	},
}));

vi.mock('$app/env', () => ({ version: '1798141110099' }));
vi.mock('$app/state', () => ({ navigating: mocks.navigating, page: mocks.page }));
vi.mock('@yesid/ui/state', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/state')>()),
	clock: mocks.clock,
}));
vi.mock('#lib/stores/index.ts', () => ({ dataRefresh: mocks.refresh }));
vi.mock('#lib/live/runtime.ts', () => ({ configureV1Runtime: mocks.configureRuntime }));
vi.mock('#lib/ui/configure.ts', () => ({ configureTransitUi: mocks.configureUi }));
vi.mock('#lib/live/preciseClock.ts', () => ({ preciseServerClock: mocks.preciseClock }));

import { handleError, init } from '../hooks.client';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.navigating.to = null;
	mocks.navigating.type = null;
	mocks.page.url = new URL('a:');
	mocks.page.route = { id: null };
});
afterEach(() => vi.unstubAllGlobals());

async function expectPending(value: unknown) {
	expect(value).toBeInstanceOf(Promise);
	const settled = vi.fn();
	void (value as Promise<unknown>).then(settled, settled);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(settled).not.toHaveBeenCalled();
}

function stubReportFetch() {
	const reportFetch = vi.fn<typeof fetch>(() =>
		Promise.resolve(new Response(null, { status: 204 })),
	);
	vi.stubGlobal('fetch', reportFetch);
	return reportFetch;
}

function lastReportCall(reportFetch: ReturnType<typeof stubReportFetch>) {
	const [endpoint, init] = reportFetch.mock.calls.at(-1) as [string, RequestInit];
	expect(endpoint).toBe('/api/client-error');
	expect(init).toMatchObject({
		method: 'POST',
		keepalive: true,
		referrerPolicy: 'no-referrer',
		headers: { 'content-type': 'application/json' },
	});
	return String(init.body);
}

function initializeFetch(response?: Response) {
	stubReportFetch();
	const fetcher = vi.fn<typeof fetch>();
	if (response) fetcher.mockResolvedValue(response);
	vi.stubGlobal('window', { fetch: fetcher, location: { origin: 'https://transit.test' } });
	init();
	return fetcher;
}

describe('client init', () => {
	it('wires app runtime stores into dependency-free v1 ports', () => {
		vi.stubGlobal('window', { fetch: vi.fn(), location: { origin: 'https://transit.test' } });
		init();

		// Live ages read the real time, not the shared clock's last tick.
		expect(mocks.preciseClock).toHaveBeenCalledWith(mocks.clock);
		expect(mocks.configureRuntime).toHaveBeenCalledWith({
			clock: { precise: mocks.clock },
			refresh: mocks.refresh,
		});
		expect(mocks.configureUi).toHaveBeenCalledOnce();
	});

	for (const dataPath of ['/map/__data.json', '/trip/T1.html__data.json']) {
		it.each([
			['truncated', '{"type":"data","nodes":[]'],
			['malformed', '{"type":"data","nodes":[]}\ninvalid'],
		])(`installs fixed-JSON protection for ${dataPath}: %s`, async (_kind, body) => {
			const response = new Response(body, { headers: { 'content-type': 'application/json' } });
			const fetcher = initializeFetch(response);
			const reportFetch = stubReportFetch();
			await expect(window.fetch(`https://transit.test${dataPath}`)).rejects.toThrow(SyntaxError);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect(reportFetch).toHaveBeenCalledOnce();
			expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
				kind: 'retry',
				name: 'page_data_malformed_body',
				route: null,
				where: null,
				version: '1798141110099',
			});
		});
	}

	it('asks once more when a page-data request gets no answer', async () => {
		const response = new Response('{"type":"data","nodes":[]}', {
			headers: { 'content-type': 'application/json' },
		});
		const fetcher = initializeFetch();
		const reportFetch = stubReportFetch();
		fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(response);

		const url = 'https://transit.test/lines/24/__data.json?provider=stm';
		const options: RequestInit = { credentials: 'same-origin' };
		expect(await window.fetch(url, options)).toBe(response);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(fetcher).toHaveBeenNthCalledWith(1, url, options);
		expect(fetcher).toHaveBeenNthCalledWith(2, url, options);
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
			kind: 'retry',
			name: 'page_data_lost_connection',
			route: null,
			where: null,
			version: '1798141110099',
		});
	});

	it.each([500, 503, 404, 429])(
		'does not ask again for a JSON response of any status (%i)',
		async (status) => {
			const response = new Response('{"message":"failed"}', {
				status,
				headers: { 'content-type': 'application/json' },
			});
			const fetcher = initializeFetch(response);
			const reportFetch = stubReportFetch();

			expect(await window.fetch('https://transit.test/lines/24/__data.json')).toBe(response);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(reportFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		['502 HTML', 502, '<html>Bad Gateway</html>', 'text/html; charset=utf-8'],
		['429 plain text', 429, 'Too Many Requests', 'text/plain; charset=utf-8'],
	])(
		'asks once more for a %s platform answer and returns the good second response',
		async (_label, status, body, contentType) => {
			const platformError = new Response(body, {
				status,
				headers: { 'content-type': contentType },
			});
			const ok = new Response('{"type":"data","nodes":[]}', {
				headers: { 'content-type': 'application/json' },
			});
			const fetcher = initializeFetch();
			const reportFetch = stubReportFetch();
			fetcher.mockResolvedValueOnce(platformError).mockResolvedValueOnce(ok);

			expect(await window.fetch('https://transit.test/lines/24/__data.json')).toBe(ok);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect(reportFetch).toHaveBeenCalledOnce();
			expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
				kind: 'retry',
				status,
				name: 'page_data_platform_error',
				route: null,
				where: null,
				version: '1798141110099',
			});
		},
	);

	it('reports and returns a repeated non-JSON 5xx answer without a third request', async () => {
		const first = new Response('<html>Bad Gateway</html>', {
			status: 502,
			headers: { 'content-type': 'text/html; charset=utf-8' },
		});
		const second = new Response('<html>Still Bad Gateway</html>', {
			status: 502,
			headers: { 'content-type': 'text/html; charset=utf-8' },
		});
		const fetcher = initializeFetch();
		const reportFetch = stubReportFetch();
		fetcher.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

		expect(await window.fetch('https://transit.test/lines/24/__data.json')).toBe(second);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(reportFetch).toHaveBeenCalledTimes(2);
		expect(JSON.parse(String((reportFetch.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
			kind: 'retry',
			status: 502,
			name: 'page_data_platform_error',
		});
		expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
			kind: 'framework',
			status: 502,
			name: 'page_data_http_error',
			route: null,
			where: null,
			version: '1798141110099',
		});

		// If the re-ask after a 502 HTML rejects, never make a third attempt.
		const networkError = new TypeError('connection dropped');
		fetcher.mockClear().mockResolvedValueOnce(
			new Response('<html>Bad Gateway</html>', {
				status: 502,
				headers: { 'content-type': 'text/html' },
			}),
		);
		fetcher.mockRejectedValueOnce(networkError);
		await expect(window.fetch('https://transit.test/lines/24/__data.json')).rejects.toBe(
			networkError,
		);
		expect(fetcher).toHaveBeenCalledTimes(2);

		// A non-JSON 404 is not a platform failure: never re-asked and stays quiet.
		reportFetch.mockClear();
		fetcher.mockClear().mockResolvedValueOnce(
			new Response('<html>Not Found</html>', {
				status: 404,
				headers: { 'content-type': 'text/html' },
			}),
		);
		await window.fetch('https://transit.test/missing/__data.json');
		expect(fetcher).toHaveBeenCalledOnce();
		expect(reportFetch).not.toHaveBeenCalled();
	});

	it('respects a short Retry-After on 429 and skips re-asking when it is long or unreadable', async () => {
		vi.useFakeTimers();
		try {
			const ok = new Response('{"type":"data","nodes":[]}', {
				headers: { 'content-type': 'application/json' },
			});
			const fetcher = initializeFetch();
			const reportFetch = stubReportFetch();

			// Short delay-seconds Retry-After: waits before sending the single re-ask.
			fetcher
				.mockResolvedValueOnce(
					new Response('Too Many Requests', {
						status: 429,
						headers: { 'content-type': 'text/plain', 'retry-after': '2' },
					}),
				)
				.mockResolvedValueOnce(ok);
			const shortWait = window.fetch('https://transit.test/lines/24/__data.json');
			await vi.advanceTimersByTimeAsync(1_999);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(reportFetch).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(await shortWait).toBe(ok);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect(reportFetch).toHaveBeenCalledOnce();

			// Short HTTP-date Retry-After: waits until that time before re-asking.
			fetcher.mockClear();
			reportFetch.mockClear();
			const okDate = new Response('{"type":"data","nodes":[]}', {
				headers: { 'content-type': 'application/json' },
			});
			const threeSecondsLater = new Date(Date.now() + 3_000).toUTCString();
			fetcher
				.mockResolvedValueOnce(
					new Response('Too Many Requests', {
						status: 429,
						headers: { 'content-type': 'text/plain', 'retry-after': threeSecondsLater },
					}),
				)
				.mockResolvedValueOnce(okDate);
			const dateWait = window.fetch('https://transit.test/lines/25/__data.json');
			await vi.advanceTimersByTimeAsync(2_000);
			expect(fetcher).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1_000);
			expect(await dateWait).toBe(okDate);
			expect(fetcher).toHaveBeenCalledTimes(2);

			// Aborting while waiting on Retry-After cancels without a second request or retry report.
			fetcher.mockClear();
			reportFetch.mockClear();
			const abortController = new AbortController();
			fetcher.mockResolvedValueOnce(
				new Response('Too Many Requests', {
					status: 429,
					headers: { 'content-type': 'text/plain', 'retry-after': '3' },
				}),
			);
			const abortedWait = window.fetch('https://transit.test/lines/26/__data.json', {
				signal: abortController.signal,
			});
			await vi.advanceTimersByTimeAsync(500);
			abortController.abort();
			await expect(abortedWait).rejects.toThrow();
			expect(fetcher).toHaveBeenCalledOnce();
			expect(reportFetch).not.toHaveBeenCalled();

			// Long or unreadable Retry-After: returns the 429 directly without re-asking and reports it.
			for (const [index, header] of [
				'30',
				new Date(Date.now() + 60_000).toUTCString(),
				'later',
			].entries()) {
				fetcher.mockClear();
				reportFetch.mockClear();
				const limited = new Response('Too Many Requests', {
					status: 429,
					headers: { 'content-type': 'text/plain', 'retry-after': header },
				});
				fetcher.mockResolvedValueOnce(limited);
				const response = await window.fetch(`https://transit.test/lines/${30 + index}/__data.json`);
				expect(response).toBe(limited);
				expect(fetcher).toHaveBeenCalledOnce();
				expect(reportFetch).toHaveBeenCalledOnce();
				expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
					kind: 'framework',
					status: 429,
					name: 'page_data_http_error',
					route: null,
					where: null,
					version: '1798141110099',
				});
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('still re-asks on a click within five seconds of a failed preload so a recovering connection succeeds', async () => {
		vi.useFakeTimers();
		try {
			const ok = new Response('{"type":"data","nodes":[]}', {
				headers: { 'content-type': 'application/json' },
			});
			const fetcher = initializeFetch();
			stubReportFetch();
			const url =
				'https://transit.test/lines/24/__data.json?provider=stm&x-sveltekit-invalidated=01';

			// Hover or tap preload fails twice while the connection is waking up.
			fetcher
				.mockRejectedValueOnce(new TypeError('Failed to fetch'))
				.mockRejectedValueOnce(new TypeError('Failed to fetch'))
				.mockRejectedValueOnce(new TypeError('Failed to fetch'))
				.mockResolvedValueOnce(ok);
			await expect(window.fetch(url)).rejects.toThrow(TypeError);
			expect(fetcher).toHaveBeenCalledTimes(2);

			// Two seconds later the visitor clicks; the first try fails once more and the re-ask succeeds.
			await vi.advanceTimersByTimeAsync(2_000);
			expect(await window.fetch(url)).toBe(ok);
			expect(fetcher).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not ask again for an aborted request', async () => {
		const controller = new AbortController();
		controller.abort();
		const fetcher = initializeFetch();
		fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await expect(
			window.fetch('https://transit.test/lines/24/__data.json', { signal: controller.signal }),
		).rejects.toThrow(TypeError);
		expect(fetcher).toHaveBeenCalledOnce();

		const abortError = new DOMException('The operation was aborted.', 'AbortError');
		fetcher.mockClear().mockRejectedValueOnce(abortError);
		await expect(window.fetch('https://transit.test/lines/24/__data.json')).rejects.toBe(
			abortError,
		);
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('gives the second failure to the caller', async () => {
		const first = new TypeError('connection reset');
		const second = new TypeError('still offline');
		const fetcher = initializeFetch();
		fetcher.mockRejectedValueOnce(first).mockRejectedValueOnce(second);

		await expect(window.fetch('https://transit.test/lines/24/__data.json')).rejects.toBe(second);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('does not ask again for non-GET, cross-origin or non-data failures', async () => {
		const failure = new TypeError('Failed to fetch');
		const fetcher = initializeFetch();
		for (const [url, options] of [
			['https://transit.test/lines/24/__data.json', { method: 'POST' }],
			['https://other.test/lines/24/__data.json', undefined],
			['https://transit.test/api/example', undefined],
		] as const) {
			fetcher.mockClear().mockRejectedValueOnce(failure);
			await expect(window.fetch(url, options)).rejects.toBe(failure);
			expect(fetcher).toHaveBeenCalledOnce();
		}
	});

	it('leaves a non-data response untouched after init', async () => {
		const response = new Response('not JSON', { headers: { 'content-type': 'application/json' } });
		const fetcher = initializeFetch(response);
		expect(await window.fetch('https://transit.test/api/example')).toBe(response);
		expect(response.bodyUsed).toBe(false);
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('reports a browser error without its message, address, referrer or stack', () => {
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const reportFetch = stubReportFetch();

		const error = new TypeError('address=123 private street');
		error.stack = [
			'TypeError: address=123 private street',
			'    at eval (https://transit.yesid.dev/_app/immutable/nodes/18.CVJZF-DV.js:1:26673)',
			'    at https://transit.yesid.dev/_app/immutable/chunks/batch.js:4:12',
		].join('\n');
		const event = {
			params: { id: '25' },
			route: { id: '/[[lang=locale]]/lines/[id]' as const },
			url: new URL('https://transit.yesid.dev/lines/25?q=123+private+street'),
		};

		expect(handleError({ kind: 'unknown', error, event })).toBeUndefined();
		expect(sendBeacon).not.toHaveBeenCalled();
		expect(reportFetch).toHaveBeenCalledOnce();
		const raw = lastReportCall(reportFetch);
		expect(raw).not.toContain('private');
		expect(raw).not.toContain('transit.yesid.dev');
		expect(raw).not.toContain('batch.js');
		expect(JSON.parse(raw)).toEqual({
			kind: 'unknown',
			status: 500,
			name: 'TypeError',
			route: '/[[lang=locale]]/lines/[id]',
			where: '/_app/immutable/nodes/18.CVJZF-DV.js:1:26673',
			version: '1798141110099',
		});

		// App and framework errors below 500 are expected navigation outcomes and stay quiet.
		reportFetch.mockClear();
		expect(
			handleError({
				kind: 'app',
				error: { status: 404, message: 'Not found' },
				event,
			}),
		).toBeUndefined();
		expect(
			handleError({
				kind: 'framework',
				error: { status: 404, message: 'Not found' },
				event,
			}),
		).toBeUndefined();
		expect(reportFetch).not.toHaveBeenCalled();

		// App 5xx and framework errors report status and error type without message.
		expect(
			handleError({
				kind: 'app',
				error: { status: 503, message: 'private detail' },
				event,
			}),
		).toBeUndefined();
		expect(reportFetch).toHaveBeenCalledOnce();
		const appRaw = lastReportCall(reportFetch);
		expect(appRaw).not.toContain('private');
		expect(JSON.parse(appRaw)).toMatchObject({
			kind: 'app',
			status: 503,
			name: 'object',
			route: '/[[lang=locale]]/lines/[id]',
			where: null,
		});

		// Non-Error throws report only their typeof, never the thrown value.
		reportFetch.mockClear();
		handleError({ kind: 'unknown', error: 'address=123 private street', event });
		const stringRaw = lastReportCall(reportFetch);
		expect(stringRaw).not.toContain('private');
		expect(JSON.parse(stringRaw)).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'string',
			where: null,
		});
	});

	it('drops non-template route values and skips failed preloads', () => {
		const reportFetch = stubReportFetch();

		// A failed tap preload targets another page while navigating.to is null, so no error page draws.
		vi.stubGlobal('window', {
			location: new URL('https://transit.yesid.dev/lines?provider=stm'),
		});
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines/24?provider=stm' as unknown as '/[[lang=locale]]/lines/[id]' },
				url: new URL('https://transit.yesid.dev/lines/24?provider=stm'),
			},
		});
		expect(reportFetch).not.toHaveBeenCalled();

		// A committed navigation with SvelteKit's page-key bug recovers the route template without query text.
		const searchUrl = new URL('https://transit.yesid.dev/search?provider=stm&q=123+Main+Street');
		mocks.navigating.to = {
			url: searchUrl,
			route: { id: '/[[lang=locale]]/search' },
		};
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: {
					id: '/search?provider=stm&q=123+Main+Street' as unknown as '/[[lang=locale]]/search',
				},
				url: searchUrl,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		const committedRaw = lastReportCall(reportFetch);
		expect(committedRaw).not.toContain('Main');
		expect(JSON.parse(committedRaw)).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'TypeError',
			route: '/[[lang=locale]]/search',
		});

		// Without a matching route template (for example an invalidation on the current page
		// or a forged numeric segment after the locale prefix), send null.
		mocks.navigating.to = null;
		for (const [path, rawRoute] of [
			['/search?provider=stm&q=123+Main+Street', '/search?provider=stm&q=123+Main+Street'],
			['/stop/57135', '/stop/57135'],
			['/stop/57135', '/[[lang=locale]]/stop/57135'],
		] as const) {
			reportFetch.mockClear();
			const url = new URL(`https://transit.yesid.dev${path}`);
			vi.stubGlobal('window', { location: url });
			handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch'),
				event: {
					params: {},
					// SvelteKit 3.1.1 passes get_page_key(url) here when load_data throws.
					route: { id: rawRoute as unknown as '/[[lang=locale]]/search' },
					url,
				},
			});
			expect(reportFetch).toHaveBeenCalledOnce();
			const raw = lastReportCall(reportFetch);
			expect(raw).not.toContain('Main');
			expect(raw).not.toContain('57135');
			expect(JSON.parse(raw)).toMatchObject({
				kind: 'unknown',
				status: 500,
				name: 'TypeError',
				route: null,
			});
		}
	});

	it('reports error pages when the current or target page rewrote its own query', () => {
		const reportFetch = stubReportFetch();

		// Back navigation to a shallow-rewritten page: SvelteKit loads the original address
		// while navigating.to and window.location hold the rewritten query.
		const rewritten = new URL('https://transit.yesid.dev/lines?provider=stm&q=sher');
		const loaded = new URL('https://transit.yesid.dev/lines?provider=stm');
		vi.stubGlobal('window', { location: rewritten });
		mocks.navigating.type = 'popstate';
		mocks.navigating.to = {
			url: rewritten,
			route: { id: '/[[lang=locale]]/lines' },
		};
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines?provider=stm' as unknown as '/[[lang=locale]]/lines' },
				url: loaded,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		const backRaw = lastReportCall(reportFetch);
		expect(backRaw).not.toContain('sher');
		expect(backRaw).not.toContain('/lines?');
		expect(JSON.parse(backRaw)).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'TypeError',
			route: '/[[lang=locale]]/lines',
		});

		// While navigating, a stale failure for a different pathname is still skipped.
		reportFetch.mockClear();
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines/24?provider=stm' as unknown as '/[[lang=locale]]/lines/[id]' },
				url: new URL('https://transit.yesid.dev/lines/24?provider=stm'),
			},
		});
		expect(reportFetch).not.toHaveBeenCalled();

		// Refresh failure or drawing crash after a shallow rewrite: navigating.to is null,
		// page.url holds the loaded address, and window.location holds the rewritten address.
		mocks.navigating.to = null;
		mocks.page.url = loaded;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		vi.stubGlobal('window', { location: rewritten });
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines?provider=stm' as unknown as '/[[lang=locale]]/lines' },
				url: loaded,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		const refreshRaw = lastReportCall(reportFetch);
		expect(refreshRaw).not.toContain('sher');
		expect(refreshRaw).not.toContain('/lines?');
		expect(JSON.parse(refreshRaw)).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'TypeError',
			route: '/[[lang=locale]]/lines',
		});
	});

	it('reloads once on a lost page chunk for committed navigations and first loads, never for preloads', async () => {
		const store = new Map<string, string>();
		vi.stubGlobal('sessionStorage', {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => {
				store.set(key, value);
			},
		});
		const assign = vi.fn();
		const reload = vi.fn();
		const pushState = vi.fn();
		const replaceState = vi.fn();
		vi.stubGlobal('history', { pushState, replaceState });
		const reportFetch = stubReportFetch();
		const lineUrl = new URL('https://transit.yesid.dev/lines/24?provider=demo');
		const linesUrl = new URL('https://transit.yesid.dev/lines?provider=demo');

		// Failed tap preload for a lost chunk must not navigate or report.
		mocks.navigating.to = null;
		mocks.page.url = linesUrl;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		vi.stubGlobal('window', {
			location: {
				origin: linesUrl.origin,
				pathname: linesUrl.pathname,
				search: linesUrl.search,
				href: linesUrl.href,
				assign,
				reload,
			},
		});
		expect(
			handleError({
				kind: 'unknown',
				error: new TypeError(
					'Failed to fetch dynamically imported module: https://transit.yesid.dev/_app/immutable/nodes/18.js',
				),
				event: {
					params: { id: '24' },
					route: { id: '/[[lang=locale]]/lines/[id]' },
					url: lineUrl,
				},
			}),
		).toBeUndefined();
		expect(assign).not.toHaveBeenCalled();
		expect(reload).not.toHaveBeenCalled();
		expect(reportFetch).not.toHaveBeenCalled();
		expect(store.size).toBe(0);

		// Committed navigation chunk failure reports under its own name, navigates once, and stays pending.
		mocks.navigating.to = {
			url: lineUrl,
			route: { id: '/[[lang=locale]]/lines/[id]' },
		};
		const pending = handleError({
			kind: 'unknown',
			error: new TypeError(
				'Failed to fetch dynamically imported module: https://transit.yesid.dev/_app/immutable/nodes/18.js',
			),
			event: {
				params: { id: '24' },
				route: { id: '/[[lang=locale]]/lines/[id]' },
				url: lineUrl,
			},
		});
		await expectPending(pending);
		expect(assign).toHaveBeenCalledExactlyOnceWith(lineUrl.href);
		expect(reload).not.toHaveBeenCalled();
		expect(reportFetch).toHaveBeenCalledOnce();
		const reloadRaw = lastReportCall(reportFetch);
		expect(reloadRaw).not.toContain('24');
		expect(reloadRaw).not.toContain('dynamically imported');
		expect(JSON.parse(reloadRaw)).toEqual({
			kind: 'retry',
			name: 'page_chunk_reload',
			route: '/[[lang=locale]]/lines/[id]',
			where: null,
			version: '1798141110099',
		});

		// Second chunk failure for the same address within 60 s must not loop; falls back to error page.
		assign.mockClear();
		reload.mockClear();
		reportFetch.mockClear();
		expect(
			handleError({
				kind: 'unknown',
				error: new TypeError('Importing a module script failed.'),
				event: {
					params: { id: '24' },
					route: { id: '/[[lang=locale]]/lines/[id]' },
					url: lineUrl,
				},
			}),
		).toBeUndefined();
		expect(assign).not.toHaveBeenCalled();
		expect(reload).not.toHaveBeenCalled();
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toEqual({
			kind: 'unknown',
			status: 500,
			name: 'page_chunk_load_failed',
			route: '/[[lang=locale]]/lines/[id]',
			where: null,
			version: '1798141110099',
		});

		// First-load hydration failure on the current page reloads once when outside the 60 s window.
		assign.mockClear();
		reload.mockClear();
		reportFetch.mockClear();
		store.clear();
		mocks.navigating.to = null;
		mocks.page.url = new URL('a:');
		mocks.page.route = { id: null };
		vi.stubGlobal('window', {
			location: {
				origin: lineUrl.origin,
				pathname: lineUrl.pathname,
				search: lineUrl.search,
				href: lineUrl.href,
				assign,
				reload,
			},
		});
		const firstLoadPending = handleError({
			kind: 'unknown',
			error: new TypeError('error loading module'),
			event: {
				params: { id: '24' },
				route: { id: '/[[lang=locale]]/lines/[id]' },
				url: lineUrl,
			},
		});
		await expectPending(firstLoadPending);
		expect(reload).toHaveBeenCalledOnce();
		expect(assign).not.toHaveBeenCalled();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			kind: 'retry',
			name: 'page_chunk_reload',
			route: '/[[lang=locale]]/lines/[id]',
		});

		// Lost route stylesheet (Vite preload helper) is handled the same way as a lost script.
		assign.mockClear();
		reload.mockClear();
		reportFetch.mockClear();
		store.clear();
		mocks.navigating.to = {
			url: lineUrl,
			route: { id: '/[[lang=locale]]/lines/[id]' },
		};
		mocks.page.url = linesUrl;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		vi.stubGlobal('window', {
			location: {
				origin: linesUrl.origin,
				pathname: linesUrl.pathname,
				search: linesUrl.search,
				href: linesUrl.href,
				assign,
				reload,
			},
		});
		const cssPending = handleError({
			kind: 'unknown',
			error: new Error(
				'Unable to preload CSS for https://transit.yesid.dev/_app/immutable/assets/18.css',
			),
			event: {
				params: { id: '24' },
				route: { id: '/[[lang=locale]]/lines/[id]' },
				url: lineUrl,
			},
		});
		await expectPending(cssPending);
		expect(assign).toHaveBeenCalledExactlyOnceWith(lineUrl.href);
		expect(reload).not.toHaveBeenCalled();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			kind: 'retry',
			name: 'page_chunk_reload',
			route: '/[[lang=locale]]/lines/[id]',
		});

		// First load and Back to an address with a #fragment must call reload(), never assign().
		for (const scenario of ['first-load', 'popstate'] as const) {
			assign.mockClear();
			reload.mockClear();
			reportFetch.mockClear();
			store.clear();
			const hashUrl = new URL('https://transit.yesid.dev/lines/24?provider=demo#schedule');
			mocks.page.url = scenario === 'first-load' ? new URL('a:') : linesUrl;
			mocks.page.route = { id: scenario === 'first-load' ? null : '/[[lang=locale]]/lines' };
			mocks.navigating.type = scenario === 'popstate' ? 'popstate' : null;
			mocks.navigating.to =
				scenario === 'popstate'
					? { url: hashUrl, route: { id: '/[[lang=locale]]/lines/[id]' } }
					: null;
			vi.stubGlobal('window', {
				location: {
					origin: hashUrl.origin,
					pathname: hashUrl.pathname,
					search: hashUrl.search,
					href: hashUrl.href,
					assign,
					reload,
				},
			});
			const hashPending = handleError({
				kind: 'unknown',
				error: new TypeError(
					'Failed to fetch dynamically imported module: https://transit.yesid.dev/_app/immutable/nodes/18.js',
				),
				event: {
					params: { id: '24' },
					route: { id: '/[[lang=locale]]/lines/[id]' },
					url: hashUrl,
				},
			});
			await expectPending(hashPending);
			expect(reload).toHaveBeenCalledOnce();
			expect(assign).not.toHaveBeenCalled();
		}

		// When reloadNotice.js has already claimed the cap and started location.reload(), stay pending
		// only for that address, never for a later navigation to another address.
		assign.mockClear();
		reload.mockClear();
		reportFetch.mockClear();
		store.set('transit:load-failed-reload', JSON.stringify({ url: lineUrl.href, at: Date.now() }));
		mocks.navigating.type = null;
		mocks.navigating.to = null;
		mocks.page.url = new URL('a:');
		const docDataset: Record<string, string | undefined> = { reloading: lineUrl.href };
		vi.stubGlobal('document', { documentElement: { dataset: docDataset } });
		vi.stubGlobal('window', {
			location: {
				origin: lineUrl.origin,
				pathname: lineUrl.pathname,
				search: lineUrl.search,
				href: lineUrl.href,
				assign,
				reload,
			},
		});
		const alreadyReloading = handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/a.js'),
			event: {
				params: { id: '24' },
				route: { id: '/[[lang=locale]]/lines/[id]' },
				url: lineUrl,
			},
		});
		await expectPending(alreadyReloading);
		expect(assign).not.toHaveBeenCalled();
		expect(reload).not.toHaveBeenCalled();
		expect(reportFetch).not.toHaveBeenCalled();

		// A later navigation to another address must not wait on the earlier reloading address.
		const otherUrl = new URL('https://transit.yesid.dev/stops?provider=demo');
		mocks.navigating.to = { url: otherUrl, route: { id: '/[[lang=locale]]/stops' } };
		const otherPending = handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/b.js'),
			event: {
				params: {},
				route: { id: '/[[lang=locale]]/stops' },
				url: otherUrl,
			},
		});
		await expectPending(otherPending);
		expect(assign).toHaveBeenCalledExactlyOnceWith(otherUrl.href);
		expect(docDataset.reloading).toBe(otherUrl.href);

		// A second chunk failure for that same reloading address waits without flashing an error.
		assign.mockClear();
		reportFetch.mockClear();
		const duplicatePending = handleError({
			kind: 'unknown',
			error: new Error('Unable to preload CSS for /_app/immutable/assets/b.css'),
			event: {
				params: {},
				route: { id: '/[[lang=locale]]/stops' },
				url: otherUrl,
			},
		});
		await expectPending(duplicatePending);
		expect(assign).not.toHaveBeenCalled();
		expect(reportFetch).not.toHaveBeenCalled();

		// Restoring the page from back-forward cache clears the remembered reloading address.
		const listeners = new Map<string, Set<(event: Event) => void>>();
		vi.stubGlobal('window', {
			fetch: vi.fn(),
			location: {
				origin: otherUrl.origin,
				pathname: otherUrl.pathname,
				search: otherUrl.search,
				href: otherUrl.href,
				assign,
				reload,
			},
			addEventListener: (type: string, listener: (event: Event) => void) => {
				const set = listeners.get(type) ?? new Set();
				set.add(listener);
				listeners.set(type, set);
			},
		});
		init();
		for (const listener of listeners.get('pageshow') ?? []) {
			listener(Object.assign(new Event('pageshow'), { persisted: false }));
		}
		expect(docDataset.reloading).toBe(otherUrl.href);
		for (const listener of listeners.get('pageshow') ?? []) {
			listener(Object.assign(new Event('pageshow'), { persisted: true }));
		}
		expect(docDataset.reloading).toBeUndefined();
		reportFetch.mockClear();
		expect(
			handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/b.js'),
				event: {
					params: {},
					route: { id: '/[[lang=locale]]/stops' },
					url: otherUrl,
				},
			}),
		).toBeUndefined();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'page_chunk_load_failed',
		});
		vi.stubGlobal('document', undefined);
		mocks.navigating.to = null;
		vi.stubGlobal('window', {
			location: {
				origin: lineUrl.origin,
				pathname: lineUrl.pathname,
				search: lineUrl.search,
				href: lineUrl.href,
				assign,
				reload,
			},
		});

		// Blocked sessionStorage (both throwing methods and a throwing property getter) fails closed
		// without throwing and still reports the failure.
		assign.mockClear();
		reload.mockClear();
		reportFetch.mockClear();
		const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
		Object.defineProperty(globalThis, 'sessionStorage', {
			configurable: true,
			get() {
				throw new DOMException('storage disabled', 'SecurityError');
			},
		});
		try {
			expect(
				handleError({
					kind: 'unknown',
					error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/a.js'),
					event: {
						params: { id: '24' },
						route: { id: '/[[lang=locale]]/lines/[id]' },
						url: lineUrl,
					},
				}),
			).toBeUndefined();
			expect(assign).not.toHaveBeenCalled();
			expect(reload).not.toHaveBeenCalled();
			expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
				kind: 'unknown',
				status: 500,
				name: 'page_chunk_load_failed',
			});
		} finally {
			if (originalDescriptor) {
				Object.defineProperty(globalThis, 'sessionStorage', originalDescriptor);
			} else {
				delete (globalThis as Record<string, unknown>).sessionStorage;
			}
		}
	});

	it('bounds the chunk-reload wait to 20 s, clearing the mark and resuming normal error handling', async () => {
		vi.useFakeTimers();
		try {
			const store = new Map<string, string>();
			vi.stubGlobal('sessionStorage', {
				getItem: (key: string) => store.get(key) ?? null,
				setItem: (key: string, value: string) => {
					store.set(key, value);
				},
			});
			const docDataset: Record<string, string | undefined> = {};
			vi.stubGlobal('document', { documentElement: { dataset: docDataset } });
			const assign = vi.fn();
			const reload = vi.fn();
			const reportFetch = stubReportFetch();
			const lineUrl = new URL('https://transit.yesid.dev/lines/24?provider=demo');
			const linesUrl = new URL('https://transit.yesid.dev/lines?provider=demo');
			mocks.page.url = linesUrl;
			mocks.page.route = { id: '/[[lang=locale]]/lines' };
			mocks.navigating.to = { url: lineUrl, route: { id: '/[[lang=locale]]/lines/[id]' } };
			vi.stubGlobal('window', {
				location: {
					origin: linesUrl.origin,
					pathname: linesUrl.pathname,
					search: linesUrl.search,
					href: linesUrl.href,
					assign,
					reload,
				},
			});

			const first = handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/18.js'),
				event: {
					params: { id: '24' },
					route: { id: '/[[lang=locale]]/lines/[id]' },
					url: lineUrl,
				},
			});
			expect(first).toBeInstanceOf(Promise);
			expect(docDataset.reloading).toBe(lineUrl.href);
			expect(assign).toHaveBeenCalledExactlyOnceWith(lineUrl.href);

			// Visitor stops the document load and clicks the same link 5 s later.
			let firstSettled = false;
			let secondSettled = false;
			void (first as Promise<unknown>).then(() => {
				firstSettled = true;
			});
			await vi.advanceTimersByTimeAsync(5_000);
			const second = handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/18.js'),
				event: {
					params: { id: '24' },
					route: { id: '/[[lang=locale]]/lines/[id]' },
					url: lineUrl,
				},
			});
			expect(second).toBeInstanceOf(Promise);
			void (second as Promise<unknown>).then(() => {
				secondSettled = true;
			});

			await vi.advanceTimersByTimeAsync(14_999);
			expect(firstSettled).toBe(false);
			expect(secondSettled).toBe(false);
			expect(docDataset.reloading).toBe(lineUrl.href);

			// At 20 s without a new document, the mark clears and normal error handling resumes.
			reportFetch.mockClear();
			await vi.advanceTimersByTimeAsync(1);
			expect(firstSettled).toBe(true);
			expect(secondSettled).toBe(true);
			expect(docDataset.reloading).toBeUndefined();
			expect(reportFetch).toHaveBeenCalledOnce();
			expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
				kind: 'unknown',
				status: 500,
				name: 'page_chunk_load_failed',
			});

			// A later click does not hang on the cleared mark.
			reportFetch.mockClear();
			expect(
				handleError({
					kind: 'unknown',
					error: new TypeError(
						'Failed to fetch dynamically imported module: /_app/immutable/18.js',
					),
					event: {
						params: { id: '24' },
						route: { id: '/[[lang=locale]]/lines/[id]' },
						url: lineUrl,
					},
				}),
			).toBeUndefined();
			expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
				kind: 'unknown',
				status: 500,
				name: 'page_chunk_load_failed',
			});
		} finally {
			vi.stubGlobal('document', undefined);
			vi.useRealTimers();
		}
	});

	it('classifies all eight seen vs unseen navigation states accurately for reporting and chunk reload', () => {
		const store = new Map<string, string>();
		vi.stubGlobal('sessionStorage', {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => {
				store.set(key, value);
			},
		});
		const assign = vi.fn();
		const reportFetch = stubReportFetch();
		const locationOf = (url: URL) => ({
			origin: url.origin,
			pathname: url.pathname,
			search: url.search,
			href: url.href,
			assign,
			reload: vi.fn(),
		});

		// 1. Failed preload to the same pathname with a different query: unseen (no report, no reload).
		const rankLine = new URL('https://transit.yesid.dev/rankings?kind=line');
		const rankDeparture = new URL('https://transit.yesid.dev/rankings?kind=departure');
		mocks.page.url = rankLine;
		mocks.page.route = { id: '/[[lang=locale]]/rankings' };
		mocks.navigating.to = null;
		mocks.navigating.type = null;
		vi.stubGlobal('window', { location: locationOf(rankLine) });
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/n.js'),
			event: {
				params: {},
				route: { id: '/rankings?kind=departure' as unknown as '/[[lang=locale]]/rankings' },
				url: rankDeparture,
			},
		});
		expect(reportFetch).not.toHaveBeenCalled();
		expect(assign).not.toHaveBeenCalled();

		// 2. Abandoned move to the same pathname with another query: unseen (no report, no reload).
		const rankStop = new URL('https://transit.yesid.dev/rankings?kind=stop');
		mocks.navigating.type = 'link';
		mocks.navigating.to = { url: rankStop, route: { id: '/[[lang=locale]]/rankings' } };
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/n.js'),
			event: {
				params: {},
				route: { id: '/rankings?kind=departure' as unknown as '/[[lang=locale]]/rankings' },
				url: rankDeparture,
			},
		});
		expect(reportFetch).not.toHaveBeenCalled();
		expect(assign).not.toHaveBeenCalled();

		// 3. Current page crashes while a move to another page is in flight: seen (reports current route).
		const currentLines = new URL('https://transit.yesid.dev/lines?provider=demo');
		const nextLine = new URL('https://transit.yesid.dev/lines/24?provider=demo');
		mocks.page.url = currentLines;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		mocks.navigating.type = 'link';
		mocks.navigating.to = { url: nextLine, route: { id: '/[[lang=locale]]/lines/[id]' } };
		vi.stubGlobal('window', { location: locationOf(currentLines) });
		handleError({
			kind: 'unknown',
			error: new TypeError('render crash'),
			event: {
				params: {},
				route: { id: '/lines?provider=demo' as unknown as '/[[lang=locale]]/lines' },
				url: currentLines,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			kind: 'unknown',
			status: 500,
			name: 'TypeError',
			route: '/[[lang=locale]]/lines',
		});

		// 4. Back (popstate) to a self-rewritten list: seen via popstate pathname match.
		reportFetch.mockClear();
		const rewrittenLines = new URL('https://transit.yesid.dev/lines?provider=demo&q=sher');
		mocks.page.url = nextLine;
		mocks.page.route = { id: '/[[lang=locale]]/lines/[id]' };
		mocks.navigating.type = 'popstate';
		mocks.navigating.to = { url: rewrittenLines, route: { id: '/[[lang=locale]]/lines' } };
		vi.stubGlobal('window', { location: locationOf(rewrittenLines) });
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines?provider=demo' as unknown as '/[[lang=locale]]/lines' },
				url: currentLines,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			route: '/[[lang=locale]]/lines',
		});

		// 5. Failed first document: page.url is uninitialized, window.location matches key -> seen.
		reportFetch.mockClear();
		mocks.page.url = new URL('a:');
		mocks.page.route = { id: null };
		mocks.navigating.to = null;
		mocks.navigating.type = null;
		vi.stubGlobal('window', { location: locationOf(nextLine) });
		handleError({
			kind: 'unknown',
			error: new TypeError('hydration failed'),
			event: {
				params: { id: '24' },
				route: { id: '/[[lang=locale]]/lines/[id]' },
				url: nextLine,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			route: '/[[lang=locale]]/lines/[id]',
		});

		// 6. Programmatic goto navigation: navigating.to key matches -> seen.
		reportFetch.mockClear();
		mocks.page.url = currentLines;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		mocks.navigating.type = 'goto';
		mocks.navigating.to = { url: nextLine, route: { id: '/[[lang=locale]]/lines/[id]' } };
		vi.stubGlobal('window', { location: locationOf(currentLines) });
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: { id: '24' },
				route: { id: '/lines/24?provider=demo' as unknown as '/[[lang=locale]]/lines/[id]' },
				url: nextLine,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			route: '/[[lang=locale]]/lines/[id]',
		});

		// 7. Redirect target failure: SvelteKit updates navigating.to to the redirect destination -> seen.
		reportFetch.mockClear();
		const redirected = new URL('https://transit.yesid.dev/vehicle/900?provider=demo');
		mocks.navigating.type = 'link';
		mocks.navigating.to = { url: redirected, route: { id: '/[[lang=locale]]/vehicle/[id]' } };
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: { id: '900' },
				route: { id: '/vehicle/900?provider=demo' as unknown as '/[[lang=locale]]/vehicle/[id]' },
				url: redirected,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			route: '/[[lang=locale]]/vehicle/[id]',
		});

		// 8. Same-page refresh (invalidateAll) after a shallow rewrite: page.url key matches -> seen.
		reportFetch.mockClear();
		mocks.navigating.to = null;
		mocks.navigating.type = null;
		mocks.page.url = currentLines;
		mocks.page.route = { id: '/[[lang=locale]]/lines' };
		vi.stubGlobal('window', { location: locationOf(rewrittenLines) });
		handleError({
			kind: 'unknown',
			error: new TypeError('Failed to fetch'),
			event: {
				params: {},
				route: { id: '/lines?provider=demo' as unknown as '/[[lang=locale]]/lines' },
				url: currentLines,
			},
		});
		expect(reportFetch).toHaveBeenCalledOnce();
		expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
			route: '/[[lang=locale]]/lines',
		});
	});

	it('drops chosen map place params from transit:load-failed-reload and dataset.reloading while keeping guard and Back parity', async () => {
		const store = new Map<string, string>();
		vi.stubGlobal('sessionStorage', {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => {
				store.set(key, value);
			},
		});
		const docDataset: Record<string, string | undefined> = {};
		vi.stubGlobal('document', { documentElement: { dataset: docDataset } });
		const assign = vi.fn();
		const reload = vi.fn();
		const reportFetch = stubReportFetch();
		const linesUrl = new URL('https://transit.yesid.dev/lines?provider=stm');
		const mapWithPlace = new URL(
			'https://transit.yesid.dev/map?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address',
		);
		const mapCleared = new URL('https://transit.yesid.dev/map?provider=stm&route=24');

		try {
			mocks.page.url = linesUrl;
			mocks.page.route = { id: '/[[lang=locale]]/lines' };
			mocks.navigating.to = { url: mapWithPlace, route: { id: '/[[lang=locale]]/map' } };
			vi.stubGlobal('window', {
				location: {
					origin: linesUrl.origin,
					pathname: linesUrl.pathname,
					search: linesUrl.search,
					href: linesUrl.href,
					assign,
					reload,
				},
			});

			const pending = handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/map.js'),
				event: {
					params: {},
					route: { id: '/[[lang=locale]]/map' },
					url: mapWithPlace,
				},
			});
			await expectPending(pending);
			expect(assign).toHaveBeenCalledExactlyOnceWith(mapWithPlace.href);
			expect(JSON.parse(store.get('transit:load-failed-reload') ?? 'null')).toMatchObject({
				url: mapCleared.href,
			});
			expect(docDataset.reloading).toBe(mapCleared.href);

			// Duplicate failure on the same reloading page (with place or without) stays pending.
			assign.mockClear();
			reportFetch.mockClear();
			const duplicate = handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch dynamically imported module: /_app/immutable/map.js'),
				event: {
					params: {},
					route: { id: '/[[lang=locale]]/map' },
					url: mapWithPlace,
				},
			});
			await expectPending(duplicate);
			expect(assign).not.toHaveBeenCalled();
			expect(reportFetch).not.toHaveBeenCalled();

			// After bfcache restore clears dataset.reloading, a cleared-place retry within 60 s hits the cap.
			delete docDataset.reloading;
			mocks.navigating.to = { url: mapCleared, route: { id: '/[[lang=locale]]/map' } };
			expect(
				handleError({
					kind: 'unknown',
					error: new TypeError(
						'Failed to fetch dynamically imported module: /_app/immutable/map.js',
					),
					event: {
						params: {},
						route: { id: '/[[lang=locale]]/map' },
						url: mapCleared,
					},
				}),
			).toBeUndefined();
			expect(assign).not.toHaveBeenCalled();
			expect(JSON.parse(lastReportCall(reportFetch))).toMatchObject({
				kind: 'unknown',
				status: 500,
				name: 'page_chunk_load_failed',
			});
		} finally {
			vi.stubGlobal('document', undefined);
		}
	});
});
