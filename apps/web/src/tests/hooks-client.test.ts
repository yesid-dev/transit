import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	clock: { kind: 'clock' },
	refresh: { kind: 'refresh' },
	configureRuntime: vi.fn(),
	configureUi: vi.fn(),
	preciseClock: vi.fn((clock: unknown) => ({ precise: clock })),
}));

vi.mock('@yesid/ui/state', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/state')>()),
	clock: mocks.clock,
}));
vi.mock('#lib/stores/index.ts', () => ({ dataRefresh: mocks.refresh }));
vi.mock('#lib/live/runtime.ts', () => ({ configureV1Runtime: mocks.configureRuntime }));
vi.mock('#lib/ui/configure.ts', () => ({ configureTransitUi: mocks.configureUi }));
vi.mock('#lib/live/preciseClock.ts', () => ({ preciseServerClock: mocks.preciseClock }));

import { init } from '../hooks.client';

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

function initializeFetch(response?: Response) {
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
		fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(response);

		const url = 'https://transit.test/lines/24/__data.json?provider=stm';
		const options: RequestInit = { credentials: 'same-origin' };
		expect(await window.fetch(url, options)).toBe(response);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(fetcher).toHaveBeenNthCalledWith(1, url, options);
		expect(fetcher).toHaveBeenNthCalledWith(2, url, options);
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
});
