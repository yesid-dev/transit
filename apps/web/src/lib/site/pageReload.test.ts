import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reloadPage } from './pageReload.ts';

const { refreshAll } = vi.hoisted(() => ({ refreshAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', () => ({ refreshAll }));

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

it.each([
	['a missing page', page([{ type: 'data' }, { type: 'error', error: { status: 404 } }])],
	['a page that moved', JSON.stringify({ type: 'redirect', location: '/lines/24' })],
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
