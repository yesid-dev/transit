import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pageDataFetch } from './pageDataFetch.ts';
import { reloadPage } from './pageReload.ts';

const { refreshAll, preloadCode, navigateDocument } = vi.hoisted(() => ({
	refreshAll: vi.fn<() => Promise<void>>(),
	preloadCode: vi.fn<(id: string) => Promise<void>>(),
	navigateDocument: vi.fn<(href: string, mode: string) => void>(),
}));
vi.mock('$app/env', () => ({ version: 'this-version' }));
vi.mock('$app/navigation', () => ({ refreshAll, preloadCode }));
vi.mock('$app/paths', () => ({ match: async (url: URL) => ({ id: url.pathname, params: {} }) }));
vi.mock('#lib/pwa/appVersion.ts', async (original) => ({
	...(await original<typeof import('#lib/pwa/appVersion.ts')>()),
	navigateDocument,
}));

const site = 'https://transit.test';
const href = `${site}/fr/lines/24?provider=stm&frameMode=record#late`;
const address = `${site}/fr/lines/24/__data.json?provider=stm&frameMode=record&x-sveltekit-invalidated=11`;
const target = `${site}/fr/lines/25/__data.json?provider=stm&x-sveltekit-invalidated=11`;
const wanted = () => true;
const page = (nodes: unknown[]) => JSON.stringify({ type: 'data', nodes });
const loaded = page([{ type: 'data' }, { type: 'data' }]);
const redirect = (location?: unknown) =>
	JSON.stringify({ type: 'redirect', status: 308, location });
const moved = redirect('/fr/lines/25?provider=stm');
const version = (served: string) => ({ headers: { 'x-sveltekit-version': served } });

const network = vi.fn<typeof fetch>();
/** The one wrapper the app installs at start. Nothing may ever take its place. */
let wrapper: typeof fetch;
const answers = (byAddress: Record<string, () => Response | Promise<Response>>) =>
	network.mockImplementation(async (input) => byAddress[String(input)]!());
const asked = () => network.mock.calls.map(([input]) => String(input));
/** What SvelteKit does on a refresh: ask for the data, as it asks for each page it is sent to. */
let received: string[] = [];
const sveltekitAsks =
	(...addresses: string[]) =>
	async () => {
		for (const next of addresses) received.push(await (await fetch(next, {})).text());
	};

/** The tab's storage. The Node of .nvmrc has none, so the test brings its own. */
const stored = new Map<string, string>();
const storage = {
	getItem: (key: string) => stored.get(key) ?? null,
	setItem: (key: string, value: string) => void stored.set(key, value),
};

beforeEach(() => {
	received = [];
	stored.clear();
	vi.stubGlobal('sessionStorage', storage);
	network.mockReset();
	navigateDocument.mockReset();
	preloadCode.mockReset().mockResolvedValue();
	refreshAll.mockReset().mockImplementation(sveltekitAsks(address));
	wrapper = pageDataFetch(network, site);
	vi.stubGlobal('fetch', wrapper);
});
afterEach(() => {
	expect(globalThis.fetch).toBe(wrapper);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('hands SvelteKit the answer it has already checked, so nothing is asked twice', async () => {
	const late = JSON.stringify({ type: 'chunk', id: 1, data: [1] });
	answers({ [address]: () => new Response(`${loaded}\n${late}\n`) });
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toEqual([`${loaded}\n${late}\n`]);
	expect(asked()).toEqual([address]);
});

it('does not wait for the late readings of the page', async () => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	void writable.getWriter().write(new TextEncoder().encode(`${loaded}\n`));
	refreshAll.mockResolvedValue();
	answers({ [address]: () => new Response(readable) });
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
});

it('lets every other request through while SvelteKit loads the page', async () => {
	const live = `${site}/api/live`;
	answers({ [address]: () => new Response(loaded), [live]: () => new Response('other') });
	refreshAll.mockImplementation(sveltekitAsks(live));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toEqual(['other']);
});

it.each([
	['trailing slash', '/?provider=stm', '/__data.json?provider=stm&x-sveltekit-trailing-slash=1&'],
	['French home', '/fr/', '/fr/__data.json?x-sveltekit-trailing-slash=1&'],
	['.html', '/lines/24.html', '/lines/24.html__data.json?'],
	['fragment', '/lines/24#schedule', '/lines/24/__data.json?'],
])('asks for the same address as SvelteKit: %s', async (_, from, data) => {
	const expected = `${site}${data}x-sveltekit-invalidated=11`;
	answers({ [expected]: () => new Response(loaded) });
	refreshAll.mockImplementation(sveltekitAsks(expected));
	await expect(reloadPage(site + from, wanted)).resolves.toBe(true);
	expect(asked()).toEqual([expected]);
});

it('only leads to pages with one root layout, which is what it asks for', () => {
	const files = Object.keys(import.meta.glob('/src/routes/**/+*.{ts,svelte}'));
	const layouts = files.filter((file) => file.includes('/+layout'));
	expect(layouts.map((file) => file.slice(0, file.lastIndexOf('/')))).toEqual(
		layouts.map(() => '/src/routes'),
	);
	expect(layouts).toContain('/src/routes/+layout.server.ts');
	for (const route of [
		'',
		'/lines/[id]',
		'/stop/[id]',
		'/departure/[key]',
		'/vehicle/[id]',
		'/trip/[id]',
	])
		expect(files).toContain(`/src/routes/[[lang=locale]]${route}/+page.server.ts`);
	const source = (file: string) => readFileSync(`.${file}`, 'utf8');
	const waiting = files.filter(
		(file) => file.endsWith('/+page.svelte') && source(file).includes('<ConfirmSubject'),
	);
	expect(waiting).not.toHaveLength(0);
	for (const file of waiting)
		expect(source(file.replace('.svelte', '.server.ts')), file).toContain('export const load');
});

const invalidBytes = new Uint8Array([
	...new TextEncoder().encode('{"type":"data","nodes":["'),
	0xff,
]);
it.each<[string, () => Response | Promise<Response>]>([
	['the visitor is offline', () => Promise.reject(new TypeError('Failed to fetch'))],
	['the server answers 502', () => new Response('<html>', { status: 502 })],
	['the answer is a page, not data', () => new Response('<!doctype html>')],
	['the answer is cut', () => new Response(loaded.slice(0, 20))],
	[
		'the page itself failed',
		() => new Response(page([{ type: 'data' }, { type: 'error', error: { status: 500 } }])),
	],
	['the answer is not UTF-8', () => new Response(new Blob([invalidBytes, '"]}\n']))],
	['a redirect says no address', () => new Response(redirect())],
	['a redirect leads to an address that is none', () => new Response(redirect('http://['))],
])('leaves the page alone when %s', async (_, answer) => {
	answers({ [address]: answer });
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
});

it.each<[string, (string | Uint8Array)[], () => boolean]>([
	['is not data', ['<!doctype html>\n'], wanted],
	['is not UTF-8', [invalidBytes], wanted],
	['is no longer wanted', [`${loaded}\n`], vi.fn(() => false).mockReturnValueOnce(true)],
])('stops the download when the answer %s', async (_, chunks, stillWanted) => {
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks)
				controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
		},
		cancel,
	});
	answers({ [address]: () => new Response(body) });
	await expect(reloadPage(href, stillWanted)).resolves.toBe(false);
	await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
	expect(refreshAll).not.toHaveBeenCalled();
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
	['an address on another site', redirect('https://elsewhere.test/lines/24')],
])('still hands over %s, which is an answer', async (_, body) => {
	answers({ [address]: () => new Response(body) });
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toEqual([body]);
});

it('checks the page a redirect leads to before it moves, and asks for it once', async () => {
	answers({ [address]: () => new Response(moved), [target]: () => new Response(loaded) });
	refreshAll.mockImplementation(sveltekitAsks(address, target));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toEqual([moved, loaded]);
	expect(asked()).toEqual([address, target]);
});

it('loads the code of the last page only', async () => {
	const last = `${site}/fr/stop/S1/__data.json?x-sveltekit-invalidated=11`;
	answers({
		[address]: () => new Response(moved),
		[target]: () => new Response(redirect('/fr/stop/S1')),
		[last]: () => new Response(loaded),
	});
	refreshAll.mockImplementation(sveltekitAsks(address, target, last));
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(preloadCode).toHaveBeenCalledExactlyOnceWith('/fr/stop/S1');
	expect(asked()).toHaveLength(3);
});

it.each<[string, () => Response | Promise<Response>]>([
	['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
	['answers 502', () => new Response('<html>', { status: 502 })],
	[
		'leads back in a circle',
		() => new Response(redirect('/fr/lines/24?provider=stm&frameMode=record')),
	],
])('stays on its page when the page it leads to %s', async (_, answer) => {
	answers({ [address]: () => new Response(moved), [target]: answer });
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
	// Neither checked answer is left for a later request.
	answers({ [address]: () => new Response('asked again') });
	await expect((await fetch(address, {})).text()).resolves.toBe('asked again');
});

it('stays on its page when the code of the next one cannot be loaded', async () => {
	answers({ [address]: () => new Response(moved), [target]: () => new Response(loaded) });
	preloadCode.mockRejectedValue(new TypeError('Failed to fetch dynamically imported module'));
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(refreshAll).not.toHaveBeenCalled();
});

it('gives the code of the next page what is left of the 20 s', async () => {
	vi.useFakeTimers();
	answers({ [address]: () => new Response(moved), [target]: () => new Response(loaded) });
	preloadCode.mockReturnValue(new Promise(() => {}));
	const done = vi.fn();
	void reloadPage(href, wanted).then(done);
	await vi.advanceTimersByTimeAsync(19_999);
	expect(preloadCode).toHaveBeenCalledOnce();
	expect(done).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(done).toHaveBeenCalledExactlyOnceWith(false);
	expect(refreshAll).not.toHaveBeenCalled();
});

it('asks for no further page once the visitor has left', async () => {
	let left = false;
	answers({
		[address]: () => {
			left = true;
			return new Response(moved);
		},
	});
	await expect(reloadPage(href, () => !left)).resolves.toBe(false);
	expect(asked()).toEqual([address]);
	expect(refreshAll).not.toHaveBeenCalled();
});

it('lets a second reload overtake the first, and leaves nothing of either behind', async () => {
	let served = 0;
	answers({ [address]: () => new Response(`${loaded}\n${(served += 1)}`) });
	const first = Promise.withResolvers<void>();
	// SvelteKit gives the first refresh up without having asked for its data.
	refreshAll.mockImplementationOnce(() => first.promise);
	const overtaken = reloadPage(href, wanted);
	await vi.waitFor(() => expect(refreshAll).toHaveBeenCalledOnce());

	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(received).toEqual([`${loaded}\n2`]);
	first.resolve();
	await overtaken;
	// A later request is a new question: no answer of a finished reload may serve it.
	await sveltekitAsks(address)();
	expect(received).toEqual([`${loaded}\n2`, `${loaded}\n3`]);
});

it('keeps working when a refresh never ends', async () => {
	answers({ [address]: () => new Response(loaded), [target]: () => new Response(loaded) });
	refreshAll.mockReturnValueOnce(new Promise(() => {}));
	void reloadPage(href, wanted);
	await vi.waitFor(() => expect(refreshAll).toHaveBeenCalledOnce());
	expect(globalThis.fetch).toBe(wrapper);
	refreshAll.mockImplementation(sveltekitAsks(target));
	await expect(reloadPage(`${site}/fr/lines/25?provider=stm`, wanted)).resolves.toBe(true);
	expect(received).toEqual([loaded]);
});

it('opens the checked page as a document when a newer version answers, once a minute', async () => {
	vi.useFakeTimers();
	answers({
		[address]: () => new Response(redirect('/fr/lines/25?provider=stm#schedule'), version('newer')),
		[target]: () => new Response(loaded, version('newer')),
	});
	const done = vi.fn();
	void reloadPage(href, wanted).then(done);
	await vi.advanceTimersByTimeAsync(1);
	expect(navigateDocument).toHaveBeenCalledExactlyOnceWith(
		`${site}/fr/lines/25?provider=stm#schedule`,
		'replace',
	);
	// The old tab neither draws the new version's data nor asks for code that may be gone.
	expect(refreshAll).not.toHaveBeenCalled();
	expect(preloadCode).not.toHaveBeenCalled();
	// A document that never arrives does not leave the visitor waiting for ever.
	await vi.advanceTimersByTimeAsync(20_000);
	expect(done).toHaveBeenCalledExactlyOnceWith(false);
});

it.each([
	[
		'the page was opened again within the minute',
		() =>
			storage.setItem(
				'transit:version-reload',
				JSON.stringify({ url: `${site}/fr/lines/25?provider=stm`, at: Date.now() }),
			),
	],
	[
		'the browser blocks storage',
		() => {
			vi.spyOn(storage, 'getItem').mockImplementation(() => {
				throw new DOMException('denied', 'SecurityError');
			});
		},
	],
])('never draws a newer version here, and leaves it to the visitor when %s', async (_, refuse) => {
	vi.useFakeTimers();
	refuse();
	answers({
		[address]: () => new Response(moved, version('newer')),
		[target]: () => new Response(loaded, version('newer')),
	});
	await expect(reloadPage(href, wanted)).resolves.toBe(false);
	expect(navigateDocument).not.toHaveBeenCalled();
	expect(refreshAll).not.toHaveBeenCalled();
	// Its answers are gone: the next request is a new question.
	await sveltekitAsks(address)();
	expect(asked()).toEqual([address, target, address]);

	// A press cannot go round in a circle, so it needs no permission.
	void reloadPage(href, wanted, true);
	await vi.advanceTimersByTimeAsync(1);
	expect(navigateDocument).toHaveBeenCalledExactlyOnceWith(
		`${site}/fr/lines/25?provider=stm`,
		'replace',
	);
	expect(refreshAll).not.toHaveBeenCalled();
});

it('treats its own version as nothing new', async () => {
	answers({ [address]: () => new Response(loaded, version('this-version')) });
	await expect(reloadPage(href, wanted)).resolves.toBe(true);
	expect(navigateDocument).not.toHaveBeenCalled();
});

it('drops chosen map place params from transit:version-reload while opening the full address', async () => {
	vi.useFakeTimers();
	const withPlace = `${site}/fr/map?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address`;
	const withPlaceData = `${site}/fr/map/__data.json?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address&x-sveltekit-invalidated=11`;
	const cleared = `${site}/fr/map?provider=stm&route=24`;
	const clearedData = `${site}/fr/map/__data.json?provider=stm&route=24&x-sveltekit-invalidated=11`;
	answers({
		[withPlaceData]: () => new Response(loaded, version('newer')),
		[clearedData]: () => new Response(loaded, version('newer')),
	});
	void reloadPage(withPlace, wanted);
	await vi.advanceTimersByTimeAsync(1);
	expect(navigateDocument).toHaveBeenCalledExactlyOnceWith(withPlace, 'replace');
	expect(JSON.parse(stored.get('transit:version-reload') ?? 'null')).toMatchObject({
		url: cleared,
	});

	// Within the minute after clearing the chosen place, an automatic reload still hits the guard.
	navigateDocument.mockClear();
	await expect(reloadPage(cleared, wanted)).resolves.toBe(false);
	expect(navigateDocument).not.toHaveBeenCalled();
});
