// @vitest-environment happy-dom
import { parse } from 'acorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MAP_NEAR_PARAMS } from '#lib/search/mapNear.ts';
import { reloadNoteUrl } from './appVersion.ts';
import source from './reloadNotice.js?raw';

const ORIGIN = 'https://transit.test';
const CHUNK = `${ORIGIN}/_app/immutable/chunks/Gone.js`;

const failedImport = (message = `Failed to fetch dynamically imported module: ${CHUNK}`) =>
	window.dispatchEvent(
		Object.assign(new Event('unhandledrejection'), { reason: new TypeError(message) }),
	);

/** An element whose load failed, as the browser reports it to a capturing listener. */
function failedElement(element: HTMLElement) {
	document.body.append(element);
	element.dispatchEvent(new Event('error'));
}

type Listener = {
	type: string;
	listener: EventListenerOrEventListenerObject;
	options?: boolean | AddEventListenerOptions;
};
let listeners: Listener[];
let reload: ReturnType<typeof vi.fn>;
let deployed: string;
let chunkStatus: number;
let requests: string[];

/** Removes the listeners the booted scripts added, as a new page would start without them. */
function forget() {
	for (const { type, listener, options } of listeners.splice(0))
		window.removeEventListener(type, listener, options);
}

function boot() {
	document.body.innerHTML = `<div id="app-reload-notice" hidden data-version="1" data-version-url="/_app/version.json">
		<p data-reload-message></p><button type="button"></button></div>`;
	new Function(source)();
	return document.getElementById('app-reload-notice')!;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	sessionStorage.clear();
	delete document.documentElement.dataset.reloading;
	reload = vi.fn();
	deployed = '1';
	chunkStatus = 404;
	requests = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string, init?: RequestInit) => {
			requests.push(`${init?.method ?? 'GET'} ${input}`);
			if (String(input).includes('version.json')) return Response.json({ version: deployed });
			return new Response(null, { status: chunkStatus });
		}),
	);
	Object.defineProperty(window, 'location', {
		configurable: true,
		value: { href: `${ORIGIN}/lines/51?frameMode=live`, origin: ORIGIN, reload },
	});
	listeners = [];
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, 'addEventListener').mockImplementation(((
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | AddEventListenerOptions,
	) => {
		listeners.push({ type, listener, options });
		add(type, listener, options);
	}) as typeof window.addEventListener);
});

afterEach(() => {
	forget();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('reloads once when one of the app’s own scripts is really gone', async () => {
	const notice = boot();
	failedImport();
	await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
	expect(requests).toEqual(['GET /_app/version.json', `HEAD ${CHUNK}`]);
	expect(notice.hidden).toBe(true);
});

it('reloads once for a newer deploy when the browser names no file', async () => {
	deployed = '2';
	boot();
	failedImport('Importing a module script failed.');
	await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('does not reload for a load aborted because the reader is leaving the page', async () => {
	boot();
	window.dispatchEvent(new Event('pagehide'));
	failedImport();
	const preload = Object.assign(document.createElement('link'), {
		rel: 'modulepreload',
		href: CHUNK,
	});
	failedElement(preload);
	await settle();
	expect(requests).toEqual([]);
	expect(reload).not.toHaveBeenCalled();
});

it('does not reload when the reader leaves while the failure is being checked', async () => {
	boot();
	failedImport();
	window.dispatchEvent(new Event('beforeunload'));
	await settle();
	await settle();
	expect(reload).not.toHaveBeenCalled();
});

it('ignores failures that are not the app’s own content-named files', async () => {
	const notice = boot();
	for (const src of ['https://plausible.io/js/script.js', `${ORIGIN}/favicon.svg`])
		failedElement(Object.assign(document.createElement('script'), { src }));
	failedElement(Object.assign(document.createElement('img'), { src: `${ORIGIN}/poster.png` }));
	window.dispatchEvent(
		Object.assign(new Event('unhandledrejection'), { reason: new Error('Request aborted') }),
	);
	await settle();
	expect(requests).toEqual([]);
	expect(reload).not.toHaveBeenCalled();
	expect(notice.hidden).toBe(true);
});

it('says the page could not load, without reloading, when the file is still there', async () => {
	chunkStatus = 200;
	const notice = boot();
	failedImport();
	await vi.waitFor(() => expect(notice.hidden).toBe(false));
	expect(reload).not.toHaveBeenCalled();
	expect(notice.querySelector('[data-reload-message]')!.textContent).toBe(
		'This page could not load.',
	);
});

it('offers the button instead of reloading again within a minute', async () => {
	boot();
	failedImport();
	await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
	// The reloaded page fails too: it says so and waits for the reader.
	forget();
	delete document.documentElement.dataset.reloading;
	const notice = boot();
	failedImport();
	await vi.waitFor(() => expect(notice.hidden).toBe(false));
	expect(reload).toHaveBeenCalledOnce();
	expect(document.documentElement.dataset.reloading).toBeUndefined();
});

it('records the reloading address and clears it when restored from back-forward cache', async () => {
	const notice = boot();
	failedImport();
	await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
	expect(document.documentElement.dataset.reloading).toBe(`${ORIGIN}/lines/51?frameMode=live`);

	// A non-persisted pageshow keeps the flag intact.
	window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
	expect(document.documentElement.dataset.reloading).toBe(`${ORIGIN}/lines/51?frameMode=live`);

	// Returning from back-forward cache clears the flag and resets leaving so failures are seen again.
	window.dispatchEvent(new Event('pagehide'));
	window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
	expect(document.documentElement.dataset.reloading).toBeUndefined();
	failedImport();
	await vi.waitFor(() => expect(notice.hidden).toBe(false));
});

it('drops chosen map place params from transit:load-failed-reload and still guards after clearing the place', async () => {
	const reduced = `${ORIGIN}/map?provider=stm&route=24#panel`;
	const withPlace = `${ORIGIN}/map?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address#panel`;
	Object.defineProperty(window, 'location', {
		configurable: true,
		value: { href: withPlace, origin: ORIGIN, reload },
	});
	boot();
	failedImport();
	await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());

	const raw = sessionStorage.getItem('transit:load-failed-reload') ?? '';
	expect(raw).not.toContain('45.525686');
	expect(raw).not.toContain('123');
	expect(raw).not.toContain('near');
	expect(JSON.parse(raw)).toMatchObject({ url: reduced });
	expect(document.documentElement.dataset.reloading).toBe(reduced);

	// After clearing the place within a minute, a repeated load failure shows the notice instead of looping.
	forget();
	delete document.documentElement.dataset.reloading;
	Object.defineProperty(window, 'location', {
		configurable: true,
		value: { href: reduced, origin: ORIGIN, reload },
	});
	const notice = boot();
	failedImport();
	await vi.waitFor(() => expect(notice.hidden).toBe(false));
	expect(reload).toHaveBeenCalledOnce();
	expect(notice.querySelector('[data-reload-message]')!.textContent).toBe(
		'This page could not load.',
	);
});

it('stays consistent with mapNear MAP_NEAR_PARAMS and appVersion reloadNoteUrl', async () => {
	const ast = parse(source, { ecmaVersion: 'latest' });
	let extracted: string[] | null = null;
	const walk = (node: unknown): void => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		const record = node as Record<string, unknown>;
		if (
			record.type === 'VariableDeclarator' &&
			(record.id as { type?: string; name?: string } | undefined)?.name === 'PLACE_PARAMS' &&
			(record.init as { type?: string } | undefined)?.type === 'ArrayExpression'
		) {
			const elements = (record.init as { elements: Array<{ type?: string; value?: unknown }> })
				.elements;
			extracted = elements.map((element) => {
				expect(element.type).toBe('Literal');
				expect(typeof element.value).toBe('string');
				return element.value as string;
			});
		}
		for (const value of Object.values(record)) walk(value);
	};
	walk(ast);
	expect(extracted).toEqual([...MAP_NEAR_PARAMS]);

	const allPlaceParams = new URL(`${ORIGIN}/map?provider=stm&q=hello%20world&focus=stop:123#panel`);
	for (const param of MAP_NEAR_PARAMS) allPlaceParams.searchParams.set(param, `value-${param}`);
	const placeOnly = new URL(`${ORIGIN}/map`);
	for (const param of MAP_NEAR_PARAMS) placeOnly.searchParams.set(param, `only-${param}`);

	for (const href of [
		allPlaceParams.href,
		placeOnly.href,
		`${ORIGIN}/map?provider=stm&q=hello%20world`,
		`${ORIGIN}/lines/51?frameMode=live#schedule`,
	]) {
		forget();
		sessionStorage.clear();
		delete document.documentElement.dataset.reloading;
		reload.mockClear();
		Object.defineProperty(window, 'location', {
			configurable: true,
			value: { href, origin: ORIGIN, reload },
		});
		boot();
		failedImport();
		await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());

		const expected = reloadNoteUrl(href);
		expect(
			JSON.parse(sessionStorage.getItem('transit:load-failed-reload') ?? 'null'),
		).toMatchObject({ url: expected });
		expect(document.documentElement.dataset.reloading).toBe(expected);
	}
});
