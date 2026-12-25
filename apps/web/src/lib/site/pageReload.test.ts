import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reloadPage } from './pageReload.ts';

const { refreshAll, preloadCode } = vi.hoisted(() => ({
	refreshAll: vi.fn<() => Promise<void>>(),
	preloadCode: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock('$app/navigation', () => ({ refreshAll, preloadCode }));
vi.mock('$app/paths', () => ({ match: async (url: URL) => ({ id: url.pathname, params: {} }) }));

const href = 'https://transit.test/fr/lines/24?provider=stm&frameMode=record#late';
const address =
	'https://transit.test/fr/lines/24/__data.json?provider=stm&frameMode=record&x-sveltekit-invalidated=11';
const network = vi.fn<typeof fetch>();
const wanted = () => true;
const page = (nodes: unknown[]) => JSON.stringify({ type: 'data', nodes });
const loaded = page([{ type: 'data' }, { type: 'data' }]);
/** What SvelteKit does on a refresh: ask for the data, which throws on anything but a good answer. */
let received: string | undefined;

beforeEach(() => {
	received = undefined;
	preloadCode.mockReset().mockResolvedValue();
	network.mockReset();
	vi.stubGlobal('fetch', network);
	refreshAll.mockReset().mockImplementation(async () => {
		received = await (await fetch(address)).text();
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('hands SvelteKit the answer it has already checked, so nothing is asked twice', async () => {
	const late = JSON.stringify({ type: 'chunk', id: 1, data: [1] });
	network.mockResolvedValueOnce(new Response(`${loaded}\n${late}\n`));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toBe(`${loaded}\n${late}\n`);
	expect(network).toHaveBeenCalledExactlyOnceWith(address, expect.anything());
	expect(globalThis.fetch).toBe(network);
});

it('does not wait for the late readings of the page', async () => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	void writer.write(new TextEncoder().encode(`${loaded}\n`));
	refreshAll.mockResolvedValue();
	network.mockResolvedValueOnce(new Response(readable));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
});

it('lets every other request through while SvelteKit loads the page', async () => {
	network.mockImplementation(async (input) => new Response(input === address ? loaded : 'other'));
	refreshAll.mockImplementation(async () => {
		received = await (await fetch('https://transit.test/api/live')).text();
	});
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toBe('other');
});

it.each([
	['the visitor is offline', () => Promise.reject(new TypeError('Failed to fetch'))],
	['the server answers 502', async () => new Response('<html>', { status: 502 })],
	['the answer is a page, not data', async () => new Response('<!doctype html>')],
	['the answer is cut', async () => new Response(loaded.slice(0, 20))],
	[
		'the page itself failed',
		async () => new Response(page([{ type: 'data' }, { type: 'error', error: { status: 500 } }])),
	],
])('leaves the page alone when %s', async (_, answer) => {
	network.mockImplementationOnce(answer);
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
	expect(globalThis.fetch).toBe(network);
});

it.each([
	['is not data', '<!doctype html>\n', wanted],
	['is no longer wanted', `${loaded}\n`, () => false],
])('stops the download when the answer %s', async (_, start, stillWanted) => {
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start: (controller) => controller.enqueue(new TextEncoder().encode(start)),
		cancel,
	});
	network.mockResolvedValueOnce(new Response(body));
	await expect(reloadPage(href, stillWanted)).resolves.toBe(false);
	await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});

it('asks for the data of an address that ends in .html as SvelteKit does', async () => {
	network.mockResolvedValue(new Response(null, { status: 502 }));
	await reloadPage('https://transit.test/lines/24.html', wanted);
	expect(network).toHaveBeenCalledExactlyOnceWith(
		'https://transit.test/lines/24.html__data.json?x-sveltekit-invalidated=11',
		expect.anything(),
	);
});

it('gives up on a silent server after 20 s', async () => {
	vi.useFakeTimers();
	network.mockImplementationOnce(
		(_input, init) =>
			new Promise((_resolve, reject) =>
				init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
			),
	);
	const reload = reloadPage(href, wanted);
	await vi.advanceTimersByTimeAsync(20_000);
	await expect(reload).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
});

const moved = JSON.stringify({
	type: 'redirect',
	status: 308,
	location: '/fr/lines/25?provider=stm',
});
const target =
	'https://transit.test/fr/lines/25/__data.json?provider=stm&x-sveltekit-invalidated=11';
const answers = (byAddress: Record<string, () => Promise<Response>>) =>
	network.mockImplementation((input) => byAddress[String(input)]!());

it('checks the page a redirect leads to before it moves, and asks for it once', async () => {
	answers({
		[address]: async () => new Response(moved),
		[target]: async () => new Response(loaded),
	});
	const seen: string[] = [];
	refreshAll.mockImplementation(async () => {
		for (const next of [address, target]) seen.push(await (await fetch(next)).text());
	});
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(seen).toEqual([moved, loaded]);
	expect(network).toHaveBeenCalledTimes(2);
	expect(preloadCode).toHaveBeenCalledExactlyOnceWith('/fr/lines/25');
});

it.each([
	['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
	['answers 502', async () => new Response('<html>', { status: 502 })],
	[
		'leads back in a circle',
		async () =>
			new Response(
				JSON.stringify({
					type: 'redirect',
					location: '/fr/lines/24?provider=stm&frameMode=record',
				}),
			),
	],
])('stays on its page when the page it leads to %s', async (_, answer) => {
	answers({ [address]: async () => new Response(moved), [target]: answer });
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
	expect(network).toHaveBeenCalledTimes(2);
	expect(globalThis.fetch).toBe(network);
});

it('stays on its page when the code of the next one cannot be loaded', async () => {
	answers({
		[address]: async () => new Response(moved),
		[target]: async () => new Response(loaded),
	});
	preloadCode.mockRejectedValue(new TypeError('Failed to fetch dynamically imported module'));
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
});

it.each([
	['a missing page', page([{ type: 'data' }, { type: 'error', error: { status: 404 } }])],
	[
		'an address on another site',
		JSON.stringify({ type: 'redirect', location: 'https://elsewhere.test/lines/24' }),
	],
])('still hands over %s, which is an answer', async (_, body) => {
	network.mockResolvedValueOnce(new Response(body));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toBe(body);
});

it('drops the answer when the visitor has moved on', async () => {
	network.mockResolvedValueOnce(new Response(loaded));
	await expect(reloadPage(href, () => false)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
});
