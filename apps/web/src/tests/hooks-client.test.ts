import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	clock: { kind: 'clock' },
	refresh: { kind: 'refresh' },
	configureRuntime: vi.fn(),
	configureUi: vi.fn(),
	preciseClock: vi.fn((clock: unknown) => ({ precise: clock })),
}));

vi.mock('$app/env', () => ({ version: '1798141110099' }));
vi.mock('@yesid/ui/state', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/state')>()),
	clock: mocks.clock,
}));
vi.mock('#lib/stores/index.ts', () => ({ dataRefresh: mocks.refresh }));
vi.mock('#lib/live/runtime.ts', () => ({ configureV1Runtime: mocks.configureRuntime }));
vi.mock('#lib/ui/configure.ts', () => ({ configureTransitUi: mocks.configureUi }));
vi.mock('#lib/live/preciseClock.ts', () => ({ preciseServerClock: mocks.preciseClock }));

import { handleError, init } from '../hooks.client';

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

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
			await expect(window.fetch(`https://transit.test${dataPath}`)).rejects.toThrow(SyntaxError);
			expect(fetcher).toHaveBeenCalledTimes(2);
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
			name: 'page_data_retry',
			route: null,
			where: null,
			version: '1798141110099',
		});
	});

	it.each([500, 503, 404])('does not ask again for an answered request (%i)', async (status) => {
		const response = new Response('{"message":"failed"}', {
			status,
			headers: { 'content-type': 'application/json' },
		});
		const fetcher = initializeFetch(response);

		expect(await window.fetch('https://transit.test/lines/24/__data.json')).toBe(response);
		expect(fetcher).toHaveBeenCalledOnce();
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

		// App errors below 500 are expected navigation outcomes and stay quiet.
		reportFetch.mockClear();
		expect(
			handleError({
				kind: 'app',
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

	it('drops non-template route values such as SvelteKit page-data navigation keys', () => {
		const reportFetch = stubReportFetch();

		for (const rawRoute of ['/search?provider=stm&q=123+Main+Street', '/stop/57135']) {
			reportFetch.mockClear();
			handleError({
				kind: 'unknown',
				error: new TypeError('Failed to fetch'),
				event: {
					params: {},
					// SvelteKit 3.1.1 passes get_page_key(url) here when load_data throws.
					route: { id: rawRoute as unknown as '/[[lang=locale]]/search' },
					url: new URL(`https://transit.yesid.dev${rawRoute}`),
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
});
