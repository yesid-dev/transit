import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { Duplex } from 'node:stream';
import { delocalizePath } from '#lib/i18n/routing.ts';
import { DEFAULT_SITE_ORIGIN } from '#lib/site/address.ts';
import { handle, handleError } from '../hooks.server';
import { getRequestEvent } from '$app/server';
import { timeQuestion } from '#lib/server/questionTiming.ts';

vi.mock('$app/env', async (importOriginal) => ({
	...(await importOriginal<typeof import('$app/env')>()),
	version: 'build-7',
}));
const workers = vi.hoisted(() => ({ waitUntil: vi.fn() }));
vi.mock('cloudflare:workers', () => workers);

const publicEnv = vi.hoisted(() => ({ PUBLIC_INDEXING: 'true', PUBLIC_SITE_ORIGIN: '' }));
vi.mock('$app/env/public', async () => ({
	...(await import('./publicEnv.ts')).PUBLIC_ENV,
	get PUBLIC_INDEXING() {
		return publicEnv.PUBLIC_INDEXING;
	},
	get PUBLIC_SITE_ORIGIN() {
		return publicEnv.PUBLIC_SITE_ORIGIN;
	},
}));
afterEach(() => {
	vi.restoreAllMocks();
	publicEnv.PUBLIC_INDEXING = 'true';
	publicEnv.PUBLIC_SITE_ORIGIN = '';
	vi.unstubAllGlobals();
});

it('logs unexpected server failures without personal request or error details', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
	handleError({
		kind: 'unknown',
		error: new Error('address=123 private street'),
		event: {
			...event(`${DEFAULT_SITE_ORIGIN}/api/geocode?q=123+private+street`),
			route: { id: '/api/geocode' },
		},
	});
	expect(log.mock.calls).toEqual([
		[
			{
				event: 'server_error',
				route: '/api/geocode',
				kind: 'unknown',
				status: 500,
				name: 'Error',
			},
		],
	]);
	expect(JSON.stringify(log.mock.calls)).not.toContain('private');
});

it('keeps expected client errors quiet but reports deliberate server failures', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
	const requestEvent: Parameters<typeof handle>[0]['event'] = {
		...event(),
		route: { id: '/[[lang=locale]]' },
	};
	handleError({
		kind: 'framework',
		error: { status: 404, message: 'Not found' },
		event: requestEvent,
	});
	handleError({ kind: 'app', error: { status: 400, message: 'Bad request' }, event: requestEvent });
	expect(log).not.toHaveBeenCalled();
	handleError({
		kind: 'app',
		error: { status: 503, message: 'private detail' },
		event: requestEvent,
	});
	expect(log.mock.calls).toEqual([
		[{ event: 'server_error', route: '/[[lang=locale]]', kind: 'app', status: 503 }],
	]);
	expect(JSON.stringify(log.mock.calls)).not.toContain('private');
});

interface CacheHarness {
	readonly defaultMatch: ReturnType<typeof vi.fn>;
	readonly defaultPut: ReturnType<typeof vi.fn>;
	readonly match: ReturnType<typeof vi.fn>;
	readonly put: ReturnType<typeof vi.fn>;
	readonly open: ReturnType<typeof vi.fn>;
	readonly waitUntil: ReturnType<typeof vi.fn<(promise: Promise<unknown>) => void>>;
	readonly writes: Promise<unknown>[];
}

function cacheHarness(hit?: Response): CacheHarness {
	const writes: Promise<unknown>[] = [];
	const match = vi.fn(async () => hit);
	const put = vi.fn(async () => undefined);
	const defaultMatch = vi.fn();
	const defaultPut = vi.fn();
	return {
		defaultMatch,
		defaultPut,
		match,
		put,
		open: vi.fn(async () => ({ match, put })),
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			writes.push(promise);
		}),
		writes,
	};
}

function event(
	url = `${DEFAULT_SITE_ORIGIN}/`,
	options: {
		readonly method?: string;
		readonly headers?: HeadersInit;
		readonly cache?: CacheHarness;
		readonly cf?: unknown;
		readonly routeId?: string;
	} = {},
): Parameters<typeof handle>[0]['event'] {
	const cache = options.cache;
	vi.stubGlobal(
		'caches',
		cache
			? { default: { match: cache.defaultMatch, put: cache.defaultPut }, open: cache.open }
			: undefined,
	);
	workers.waitUntil.mockImplementation((promise: Promise<unknown>) => {
		cache?.waitUntil(promise);
	});
	const request = new Request(url, {
		method: options.method ?? 'GET',
		headers: options.headers,
	});
	Object.defineProperty(request, 'cf', { value: options.cf });
	const requestUrl = new URL(url);
	const path = delocalizePath(requestUrl.pathname);
	return {
		url: requestUrl,
		request,
		locals: {},
		route: { id: options.routeId ?? `/[[lang=locale]]${path === '/' ? '' : path}` },
	} as Parameters<typeof handle>[0]['event'];
}

function html(body = 'fresh', init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers);
	headers.set('content-type', 'text/html; charset=utf-8');
	return new Response(body, { ...init, headers });
}

const KIT_CSP = "script-src 'self' 'sha256-kit'";
const BROWSER_CACHE = 'public, max-age=0, must-revalidate';

describe('retired site address', () => {
	const OLD = 'https://transit.yesid.dev';
	const NEW = 'https://transitstats.ca';

	async function ask(url: string, options: Parameters<typeof event>[1] & { data?: boolean } = {}) {
		const cache = cacheHarness(html('cached'));
		const resolve = vi.fn(async () => html('served'));
		const request = { ...event(url, { cache, ...options }), isDataRequest: options.data ?? false };
		const response = await handle({ event: request, resolve });
		const redirected = response.status === 301;
		if (redirected) {
			expect(resolve).not.toHaveBeenCalled();
			expect(cache.open).not.toHaveBeenCalled();
		} else {
			expect(response.status).toBe(200);
			expect(response.headers.get('location')).toBeNull();
		}
		return { response, redirected };
	}

	it.each([
		'/',
		'/fr',
		'/?ref=linkedin_press',
		'/fr?ref=r_udem',
		'/map?provider=stm&ref=r_test',
		'/map?provider=octranspo&frameMode=live&period=28-days&recordFrom=2026-11-13&recordTo=2026-12-10&selectedVehicle=4832',
		'/lines/14?provider=octranspo&ref=blog_not_a_trip_planner',
		'/fr/lines/139?provider=stm&ref=blog_silent_buses',
		'/stop/A%20B%2FC?provider=stm',
		'/search?q=c%C3%B4te+des+neiges&provider=stm',
		'/route/10?provider=stm',
		'/lines/10/record.csv?provider=stm',
		'/sitemap.xml',
		'/sitemaps/stm.xml',
		'/robots.txt',
		'/llms.txt',
		// Pages that only start like an excluded path.
		'/healthy',
		'/apiary',
		// A path that would name another host if it were used as an address by itself.
		'//evil.example/lines',
		'//evil.example',
	])('sends %s to the same path and query on the main address', async (path) => {
		const { response, redirected } = await ask(OLD + path);
		expect(redirected).toBe(true);
		const location = response.headers.get('location')!;
		expect(location).toBe(NEW + path);
		expect(new URL(location).origin).toBe(NEW);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('strict-transport-security')).toBe(
			(await ask(NEW + '/')).response.headers.get('strict-transport-security'),
		);
		expect(response.headers.get('strict-transport-security')).toMatch(/^max-age=\d+/);
		expect(response.headers.get('x-robots-tag')).toBeNull();
	});

	it('moves a plain HTTP request and a HEAD request too', async () => {
		const http = await ask('http://transit.yesid.dev/lines?provider=sts');
		expect(http.response.headers.get('location')).toBe(`${NEW}/lines?provider=sts`);
		expect(http.response.headers.get('cache-control')).toBe('no-store');
		expect(http.response.headers.get('strict-transport-security')).toBeNull();
		const head = await ask(`${OLD}/status`, { method: 'HEAD' });
		expect(head.redirected).toBe(true);
		expect(head.response.headers.get('location')).toBe(`${NEW}/status`);
		expect(head.response.headers.get('cache-control')).toBe('no-store');
		expect(head.response.headers.get('strict-transport-security')).toMatch(/^max-age=\d+/);
		expect(await head.response.text()).toBe('');
	});

	it.each([
		['a POST', '/lines', { method: 'POST' }],
		['a page-data request', '/lines?provider=stm', { data: true }],
		['an API read', '/api/geocode?q=bank', {}],
		['a browser error report', '/api/client-error', { method: 'POST' }],
		['an analytics event', '/relay/e', { method: 'POST' }],
		['a read of the relay', '/relay/e', {}],
		['the health check', '/health', {}],
	])('still answers %s from a tab opened on the old address', async (_name, path, options) => {
		expect((await ask(OLD + path, options)).redirected).toBe(false);
	});

	it.each([
		`${NEW}/lines?provider=stm`,
		'https://transit1.yesid.dev/lines?provider=stm',
		'https://pr-7-transit-web-staging.example.workers.dev/lines?provider=stm',
		'http://localhost:5173/lines?provider=stm',
		'http://127.0.0.1:4317/lines?provider=stm',
	])('never redirects %s', async (url) => {
		for (const origin of ['', NEW]) {
			publicEnv.PUBLIC_SITE_ORIGIN = origin;
			expect((await ask(url)).redirected).toBe(false);
		}
	});

	it('does nothing while the configured address is still the old one', async () => {
		publicEnv.PUBLIC_SITE_ORIGIN = OLD;
		expect((await ask(`${OLD}/lines?provider=stm`)).redirected).toBe(false);
	});
});

describe('server request locale', () => {
	it('sets the non-indexing header only when public indexing is off', async () => {
		for (const indexing of [false, true]) {
			publicEnv.PUBLIC_INDEXING = String(indexing);
			const response = await handle({
				event: event(),
				resolve: vi.fn(async () => html()),
			});
			expect(response.headers.get('x-robots-tag')).toBe(indexing ? null : 'noindex, nofollow');
		}
	});

	it('never lets a workers.dev version or preview URL be indexed', async () => {
		const response = await handle({
			event: event('https://pr-7-transit-web.example.workers.dev/'),
			resolve: vi.fn(async () => html()),
		});
		expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
	});

	it('keeps the review alias out of the index while canonical indexing is enabled', async () => {
		const response = await handle({
			event: event('https://transit1.yesid.dev/'),
			resolve: vi.fn(async () => html()),
		});
		expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
	});

	it('stores the path locale for error layouts that have no route params', async () => {
		const request = event(`${DEFAULT_SITE_ORIGIN}/fr/missing-route`);
		const resolve = vi.fn(async () => new Response('ok'));

		await handle({ event: request, resolve });

		expect(request.locals.locale).toBe('fr');
	});

	it('preloads JavaScript, CSS and only the latin fonts while preserving the locale transform', async () => {
		const request = event(`${DEFAULT_SITE_ORIGIN}/fr/status`);
		const resolve = vi.fn(async (_event, options) => {
			expect(options?.preload?.({ type: 'css', path: '/_app/app.css' })).toBe(true);
			const font = (name: string) =>
				options?.preload?.({ type: 'font', path: `/_app/immutable/assets/${name}.woff2` });
			expect(font('inter-latin-wght-normal.Dk3f9a')).toBe(true);
			expect(font('jetbrains-mono-latin-wght-normal.Dk3f9a')).toBe(true);
			expect(font('inter-latin-ext-wght-normal.Dk3f9a')).toBe(false);
			expect(options?.preload?.({ type: 'asset', path: '/brand.svg' })).toBe(true);
			expect(options?.preload?.({ type: 'js', path: '/_app/start.js' })).toBe(true);
			const transformed = options?.transformPageChunk?.({
				html: '<html lang="%lang%">status</html>',
				done: true,
			});
			return html(transformed);
		});

		const response = await handle({ event: request, resolve });

		expect(await response.text()).toBe('<html lang="fr">status</html>');
	});

	it('labels an installed app with its short name in the page template', async () => {
		const template = readFileSync(new URL('../app.html', import.meta.url), 'utf8');
		const resolve = vi.fn(async (_event, options) =>
			html(options?.transformPageChunk?.({ html: template, done: true })),
		);
		const response = await handle({ event: event('https://transitstats.ca/status'), resolve });
		expect(await response.text()).toContain(
			'<meta name="apple-mobile-web-app-title" content="transitstats" />',
		);
	});
});

describe('server HTML edge cache', () => {
	it.each(['/sitemap.xml', '/sitemaps/stm.xml', '/api/stops/slim'])(
		'preserves %s caching when location is irrelevant',
		async (path) => {
			const cacheControl = 'public, max-age=300, s-maxage=3600';
			const response = await handle({
				event: event(`${DEFAULT_SITE_ORIGIN}${path}`, {
					routeId: path,
					cf: { latitude: '45.42', longitude: '-75.70' },
				}),
				resolve: vi.fn(
					async () =>
						new Response('data', {
							headers: { 'content-type': 'application/json', 'cache-control': cacheControl },
						}),
				),
			});
			expect(response.headers.get('cache-control')).toBe(cacheControl);
		},
	);

	it.each([
		['Ottawa', { latitude: '45.42', longitude: '-75.70' }],
		['Montréal', { latitude: '45.50', longitude: '-73.60' }],
		['outside the supported areas', { latitude: '43.65', longitude: '-79.38' }],
	])('does not reuse or store location-dependent HTML for %s', async (_city, cf) => {
		const cache = cacheHarness(html('cached for another city'));
		const request = event(`${DEFAULT_SITE_ORIGIN}/fr/network?frameMode=live`, { cache, cf });
		const resolve = vi.fn(async () => html('selected for this visitor'));
		const response = await handle({ event: request, resolve });
		expect(await response.text()).toBe('selected for this visitor');
		expect(resolve).toHaveBeenCalledOnce();
		expect(cache.match).not.toHaveBeenCalled();
		expect(cache.put).not.toHaveBeenCalled();
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('keeps explicit network pages cacheable regardless of visitor location', async () => {
		const cache = cacheHarness(html('Montréal'));
		const request = event(`${DEFAULT_SITE_ORIGIN}/network?provider=stm&frameMode=live`, {
			cache,
			cf: { latitude: '45.42', longitude: '-75.70' },
		});
		const resolve = vi.fn(async () => html('Ottawa'));
		const response = await handle({ event: request, resolve });
		expect(await response.text()).toBe('Montréal');
		expect(resolve).not.toHaveBeenCalled();
		expect(response.headers.get('x-transit-edge-cache')).toBe('HIT');
	});

	it('keeps automatic redirects private even when the edge cache is unavailable', async () => {
		const response = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/fr/`, {
				cf: { latitude: '45.42', longitude: '-75.70' },
			}),
			resolve: vi.fn(
				async () =>
					new Response(null, {
						status: 307,
						headers: { location: '/fr/?provider=octranspo' },
					}),
			),
		});
		expect(response.status).toBe(307);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('keeps location-dependent page data private and passes the location to the layout', async () => {
		const request = {
			...event(`${DEFAULT_SITE_ORIGIN}/fr/network?frameMode=live`, {
				cf: {
					latitude: '45.42',
					longitude: '-75.70',
					country: 'CA',
					regionCode: 'ON',
					city: 'Ottawa',
				},
			}),
			isDataRequest: true,
		};
		const response = await handle({
			event: request,
			resolve: vi.fn(async (event) => {
				expect(event.locals.approximateLocation).toEqual({
					lat: 45.42,
					lon: -75.7,
					country: 'CA',
					regionCode: 'ON',
					city: 'Ottawa',
				});
				return new Response('{}', { headers: { 'content-type': 'application/json' } });
			}),
		});
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('serves an exact-URL cache hit without invoking SvelteKit, keeping its CSP and reapplying security headers', async () => {
		const cache = cacheHarness(html('cached', { headers: { 'content-security-policy': KIT_CSP } }));
		const request = event(`${DEFAULT_SITE_ORIGIN}/fr/metrics/archive?grain=week`, { cache });
		const resolve = vi.fn(async () => html('fresh'));

		const response = await handle({ event: request, resolve });

		expect(await response.text()).toBe('cached');
		// The build's own version, so another build's pages are never served.
		expect(cache.open).toHaveBeenCalledWith('transit-html-v1-build-7');
		expect(cache.defaultMatch).not.toHaveBeenCalled();
		expect(cache.defaultPut).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
		expect(cache.match).toHaveBeenCalledTimes(1);
		const key = cache.match.mock.calls[0]?.[0] as Request;
		expect(key.method).toBe('GET');
		expect(key.url).toBe(`${DEFAULT_SITE_ORIGIN}/fr/metrics/archive?grain=week`);
		expect(response.headers.get('x-transit-edge-cache')).toBe('HIT');
		expect(response.headers.get('cache-control')).toBe(BROWSER_CACHE);
		expect(response.headers.get('content-security-policy')).toBe(KIT_CSP);
		expect(response.headers.get('x-content-type-options')).toBeTruthy();
		expect(cache.put).not.toHaveBeenCalled();
	});

	it('bypasses cached HTML for a server-data request with the same normalized URL', async () => {
		const cache = cacheHarness(html('<h1>cached document</h1>'));
		const request = {
			...event(`${DEFAULT_SITE_ORIGIN}/fr/metrics/archive/__data.json`, { cache }),
			url: new URL(`${DEFAULT_SITE_ORIGIN}/fr/metrics/archive`),
			isDataRequest: true,
		};
		const payload = { type: 'data', nodes: [] };
		const resolve = vi.fn(
			async () =>
				new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } }),
		);

		const response = await handle({ event: request, resolve });

		expect(resolve).toHaveBeenCalledOnce();
		expect(cache.match).not.toHaveBeenCalled();
		expect(cache.put).not.toHaveBeenCalled();
		expect(request.locals.locale).toBe('fr');
		expect(response.headers.get('x-transit-edge-cache')).toBe('BYPASS');
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(response.headers.get('link')).toBeNull();
		expect(await response.json()).toEqual(payload);
	});

	it('stores a safe anonymous HTML miss for 120 seconds and lets browsers keep it only to revalidate', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/lines/24?tab=detail`, { cache });
		const resolve = vi.fn(async () =>
			html('fresh', { headers: { 'content-security-policy': KIT_CSP } }),
		);

		const response = await handle({ event: request, resolve });
		await Promise.all(cache.writes);

		expect(await response.text()).toBe('fresh');
		expect(response.headers.get('x-transit-edge-cache')).toBe('MISS');
		expect(response.headers.get('cache-control')).toBe(BROWSER_CACHE);
		expect(cache.put).toHaveBeenCalledTimes(1);
		expect(cache.waitUntil).toHaveBeenCalledTimes(1);
		const [key, stored] = cache.put.mock.calls[0] as [Request, Response];
		expect(key.url).toBe(`${DEFAULT_SITE_ORIGIN}/lines/24?tab=detail`);
		expect(key.method).toBe('GET');
		expect(stored.headers.get('content-security-policy')).toBe(KIT_CSP);
		expect(stored.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=120');
		expect(stored.headers.get('x-transit-edge-cache')).toBeNull();
	});

	it('keeps a 30 second edge TTL for Live pages while non-Live pages use 120 seconds', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/vehicles?frameMode=live`, {
			cache,
			routeId: '/[[lang=locale]]/vehicles',
		});
		const resolve = vi.fn(async () =>
			html('live-fresh', { headers: { 'content-security-policy': KIT_CSP } }),
		);

		const response = await handle({ event: request, resolve });
		await Promise.all(cache.writes);

		expect(response.headers.get('x-transit-edge-cache')).toBe('MISS');
		const [, stored] = cache.put.mock.calls[0] as [Request, Response];
		expect(stored.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=30');
	});

	it('never stores a verified crawler response in the shared HTML edge cache', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/vehicle/42?frameMode=live`, {
			cache,
			routeId: '/[[lang=locale]]/vehicle/[id]',
			cf: { verifiedBotCategory: 'Search Engine Crawler' },
		});
		const resolve = vi.fn(async () =>
			html('crawler-shell', { headers: { 'content-security-policy': KIT_CSP } }),
		);

		const response = await handle({ event: request, resolve });
		await Promise.all(cache.writes);

		expect(await response.text()).toBe('crawler-shell');
		expect(response.headers.get('x-transit-edge-cache')).toBe('BYPASS');
		expect(cache.put).not.toHaveBeenCalled();
	});

	it('says how the page asked its questions, but not in the copy kept for later requests', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/lines/24?tab=detail`, { cache });
		// Load functions see their own copy of the event, with the same request.
		vi.mocked(getRequestEvent).mockReturnValue({ ...request } as ReturnType<
			typeof getRequestEvent
		>);
		try {
			const resolve = vi.fn(async () => {
				timeQuestion('punctuality')(
					new Headers({ 'server-timing': 'src;desc=engine, cache;desc=miss, engine;dur=40' }),
				);
				return html('fresh', { headers: { 'content-security-policy': KIT_CSP } });
			});

			const response = await handle({ event: request, resolve });
			await Promise.all(cache.writes);

			expect(response.headers.get('server-timing')).toMatch(
				/^questions;desc="answered 1 \(engine 1\), waiting 0", engine;dur=40\.0, /,
			);
			const [, stored] = cache.put.mock.calls[0] as [Request, Response];
			expect(stored.headers.get('server-timing')).toBeNull();
		} finally {
			vi.mocked(getRequestEvent).mockReset();
			vi.mocked(getRequestEvent).mockImplementation(() => {
				throw new Error('No page is being served');
			});
		}
	});

	it.each([
		['cookie', { cookie: 'session=private' }],
		['authorization', { authorization: 'Bearer private' }],
		['range', { range: 'bytes=0-99' }],
		['request no-cache', { 'cache-control': 'no-cache' }],
		['request no-store', { 'cache-control': 'no-store' }],
	])('bypasses both cache reads and writes for %s requests', async (_label, headers) => {
		const cache = cacheHarness(html('cached'));
		const request = event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache, headers });
		const resolve = vi.fn(async () => html('fresh'));

		const response = await handle({ event: request, resolve });

		expect(await response.text()).toBe('fresh');
		expect(resolve).toHaveBeenCalledTimes(1);
		expect(cache.match).not.toHaveBeenCalled();
		expect(cache.put).not.toHaveBeenCalled();
		expect(response.headers.get('x-transit-edge-cache')).toBe('BYPASS');
	});

	it.each([
		['POST', html()],
		['GET', html('not found', { status: 404 })],
		['GET', new Response('{}', { headers: { 'content-type': 'application/json' } })],
		['GET', html('private', { headers: { 'cache-control': 'private, no-store' } })],
		['GET', html('cookie', { headers: { 'set-cookie': 'session=secret' } })],
	] as const)('does not store an unsafe %s response variant', async (method, resolved) => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache, method });

		await handle({ event: request, resolve: vi.fn(async () => resolved) });

		expect(cache.put).not.toHaveBeenCalled();
	});

	it('keeps a streamed document that still needs its CSP nonce out of both downstream and edge caches', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache });
		// SvelteKit sets no ETag when load results stream after the headers.
		const resolve = vi.fn(async () =>
			html('<script nonce="test">start()</script>', {
				headers: { 'content-security-policy': "script-src 'self' 'nonce-test'" },
			}),
		);

		const response = await handle({ event: request, resolve });
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('content-security-policy')).toBe("script-src 'self' 'nonce-test'");
		expect(await response.text()).toBe('<script nonce="test">start()</script>');
		expect(cache.put).not.toHaveBeenCalled();
	});

	const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
	const nonceCsp = (nonce: string) =>
		`default-src 'self'; script-src 'self' ${sha256('boot()')} 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'`;

	it('names a whole page’s own scripts by hash, so the edge and browser can keep it', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache });
		const body = [
			'<script>boot()</script>',
			'<script nonce="r4nd0m+/=">kit.start({ a: "<\\u002Fscript>" })</script>',
			'<p>nonce text stays</p>',
			'<script nonce="r4nd0m+/=">\n\tdeferred()\n</script>',
		].join('');
		const resolve = vi.fn(async () =>
			html(body, {
				headers: { 'content-security-policy': nonceCsp('r4nd0m+/='), etag: '"per-render"' },
			}),
		);

		const response = await handle({ event: request, resolve });
		await Promise.all(cache.writes);

		const csp = response.headers.get('content-security-policy');
		expect(csp).toBe(
			`default-src 'self'; script-src 'self' ${sha256('boot()')} ${sha256('kit.start({ a: "<\\u002Fscript>" })')} ${sha256('\n\tdeferred()\n')} 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'`,
		);
		expect(csp).not.toContain('nonce');
		expect(await response.clone().text()).toBe(body.replaceAll(' nonce="r4nd0m+/="', ''));
		expect(response.headers.get('etag')).not.toBe('"per-render"');
		expect(response.headers.get('cache-control')).toBe(BROWSER_CACHE);
		expect(response.headers.get('x-transit-edge-cache')).toBe('MISS');
		const [, stored] = cache.put.mock.calls[0] as [Request, Response];
		expect(stored.headers.get('content-security-policy')).toBe(csp);
		expect(await stored.text()).not.toContain('r4nd0m');
	});

	it('gives the same hashed page the same ETag on every render, so revalidation can answer 304', async () => {
		const render = (nonce: string) =>
			handle({
				event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`),
				resolve: vi.fn(async () =>
					html(`<script nonce="${nonce}">start()</script>`, {
						headers: { 'content-security-policy': nonceCsp(nonce), etag: `"${nonce}"` },
					}),
				),
			});
		const [first, second] = await Promise.all([render('one'), render('two')]);
		expect(first.headers.get('etag')).toBe(second.headers.get('etag'));
		expect(first.headers.get('content-security-policy')).toBe(
			second.headers.get('content-security-policy'),
		);
	});

	it.each([
		[
			'the nonce outside SvelteKit’s scripts',
			'<script nonce="abc">start()</script><i data-n="abc"></i>',
			nonceCsp('abc'),
		],
		[
			'the nonce in a second directive',
			'<script nonce="abc">start()</script>',
			`${nonceCsp('abc')}; style-src-elem 'nonce-abc'`,
		],
		[
			'the nonce in a non-script directive only',
			'<script nonce="abc">start()</script>',
			"default-src 'self'; style-src 'self' 'nonce-abc'",
		],
		['an unclosed script tag carrying the nonce', '<script nonce="abc">start()', nonceCsp('abc')],
	])('keeps the nonce and stays uncached with %s', async (_case, body, csp) => {
		const cache = cacheHarness();
		const response = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache }),
			resolve: vi.fn(async () =>
				html(body, { headers: { 'content-security-policy': csp, etag: '"x"' } }),
			),
		});
		expect(response.headers.get('content-security-policy')).toBe(csp);
		expect(await response.text()).toBe(body);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(cache.put).not.toHaveBeenCalled();
	});

	it('answers 304 Not Modified on matching If-None-Match for both edge cache HIT and hashed SSR MISS', async () => {
		const cache = cacheHarness();
		const pageHtml = '<script nonce="n1">start()</script>';
		const first = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache }),
			resolve: vi.fn(async () =>
				html(pageHtml, {
					headers: { 'content-security-policy': nonceCsp('n1'), etag: '"raw-n1"' },
				}),
			),
		});
		await Promise.all(cache.writes);
		const stableEtag = first.headers.get('etag');
		expect(stableEtag).toBeTruthy();

		// 1. Edge cache HIT with matching weak If-None-Match -> 304 without calling resolve.
		const [, stored] = cache.put.mock.calls[0] as [Request, Response];
		const hitCache = cacheHarness(stored.clone());
		const hitResolve = vi.fn(async () => html('should not run'));
		const hit304 = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, {
				cache: hitCache,
				headers: { 'if-none-match': `W/${stableEtag}` },
			}),
			resolve: hitResolve,
		});
		expect(hit304.status).toBe(304);
		expect(await hit304.text()).toBe('');
		expect(hit304.headers.get('etag')).toBe(stableEtag);
		expect(hit304.headers.get('x-transit-edge-cache')).toBe('HIT');
		expect(hitResolve).not.toHaveBeenCalled();

		// 2. Cold SSR MISS with matching If-None-Match -> populates cache and answers 304.
		const missCache = cacheHarness();
		const miss304 = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, {
				cache: missCache,
				headers: { 'if-none-match': stableEtag! },
			}),
			resolve: vi.fn(async () =>
				html('<script nonce="n2">start()</script>', {
					headers: { 'content-security-policy': nonceCsp('n2'), etag: '"raw-n2"' },
				}),
			),
		});
		await Promise.all(missCache.writes);
		expect(miss304.status).toBe(304);
		expect(await miss304.text()).toBe('');
		expect(miss304.headers.get('etag')).toBe(stableEtag);
		expect(miss304.headers.get('x-transit-edge-cache')).toBe('MISS');
		expect(missCache.put).toHaveBeenCalledTimes(1);
	});

	it('keeps a discovery-failure fallback uncached after hashing its scripts', async () => {
		const cache = cacheHarness();
		const response = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache }),
			resolve: vi.fn(async () =>
				html('<script nonce="abc">start()</script>', {
					headers: {
						'content-security-policy': nonceCsp('abc'),
						etag: '"x"',
						'cache-control': 'no-store',
					},
				}),
			),
		});
		expect(response.headers.get('content-security-policy')).not.toContain('nonce');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('x-transit-edge-cache')).toBe('BYPASS');
		expect(cache.put).not.toHaveBeenCalled();
	});

	it.each([
		[`${DEFAULT_SITE_ORIGIN}/fr?provider=stm`, '/[[lang=locale]]'],
		['https://transit1.yesid.dev/lines/24', '/[[lang=locale]]/lines/[id]'],
		['http://127.0.0.1:4317/lines/24', '/[[lang=locale]]/lines/[id]'],
		['http://127.0.0.1:4317/fr/lines/24?frameMode=record', '/[[lang=locale]]/lines/[id]'],
		['https://transit1.yesid.dev/fr/lines/24?tab=schedule', '/[[lang=locale]]/lines/[id]'],
		['http://127.0.0.1:4317/lines/24?frameMode=live', '/[[lang=locale]]/lines/[id]'],
		['https://transit1.yesid.dev/lines/24?tab=detail', '/[[lang=locale]]/lines/[id]'],
		[
			'https://transit1.yesid.dev/lines/24?frameMode=live&tab=detail',
			'/[[lang=locale]]/lines/[id]',
		],
		[
			'https://transit1.yesid.dev/fr/stop/S1?frameMode=record#waiting',
			'/[[lang=locale]]/stop/[id]',
		],
		['https://transit1.yesid.dev/lines/24?frameMode=record#offered', '/[[lang=locale]]/lines/[id]'],
		['https://transit1.yesid.dev/rankings?kind=stop', '/[[lang=locale]]/rankings'],
		['https://transit1.yesid.dev/fr/rankings?kind=vehicle', '/[[lang=locale]]/rankings'],
		['https://transit1.yesid.dev/fr/metrics', '/[[lang=locale]]/metrics'],
		['https://transit1.yesid.dev/status', '/[[lang=locale]]/status'],
		['https://transit1.yesid.dev/lines', '/[[lang=locale]]/lines'],
		['http://127.0.0.1:4317/fr/stops?frameMode=record', '/[[lang=locale]]/stops'],
		['https://transit1.yesid.dev/fr/receipt', '/[[lang=locale]]/receipt'],
		['https://transit1.yesid.dev/departure/key', '/[[lang=locale]]/departure/[key]'],
	])('delivers the identity variant without caching for %s', async (url, routeId) => {
		const cache = cacheHarness(html('cached'));
		const request = event(url, { cache, routeId });
		const response = await handle({ event: request, resolve: vi.fn(async () => html('streamed')) });

		expect(await response.text()).toBe('streamed');
		expect(response.headers.get('content-encoding')).toBe('identity');
		expect(response.headers.get('vary')).toBe('Accept-Encoding');
		expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
		expect(cache.match).not.toHaveBeenCalled();
		expect(cache.put).not.toHaveBeenCalled();
	});

	it.each([
		['GZip; q=0.5', undefined, 'gzip'],
		['*;q=0.5', undefined, 'gzip'],
		['gzip;q=0, *;q=1', undefined, 'identity'],
		['gzip;q=0.5, identity;q=1', undefined, 'identity'],
		['br, gzip', 'deflate', 'identity'],
		['br, gzip', '', 'identity'],
	])(
		'negotiates %s with original client encoding %s',
		async (header, clientAcceptEncoding, encoding) => {
			const request = event('https://transit1.yesid.dev/stops', {
				routeId: '/[[lang=locale]]/stops',
				headers: { 'accept-encoding': header },
				cf: { clientAcceptEncoding },
			});
			const response = await handle({
				event: request,
				resolve: vi.fn(async () =>
					html('streamed', {
						headers: { vary: 'Origin', 'content-length': '8' },
					}),
				),
			});
			expect(response.headers.get('content-encoding')).toBe(encoding);
			expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding');
			expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
			if (encoding === 'gzip') {
				expect(response.headers.get('content-length')).toBeNull();
				expect(gunzipSync(new Uint8Array(await response.arrayBuffer())).toString()).toBe(
					'streamed',
				);
			} else {
				expect(await response.text()).toBe('streamed');
			}
		},
	);

	it.each([
		['a vehicle that is still waiting', true, 'no-store, no-transform', 'identity'],
		['any other streamed page', undefined, 'no-store', null],
	])('keeps the first byte of %s from being held back', async (_, waiting, control, encoding) => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/vehicle/40067?frameMode=live`, {
			routeId: '/[[lang=locale]]/vehicle/[id]',
			cache,
		});
		const response = await handle({
			event: request,
			resolve: vi.fn(async () => {
				// The page's load says so before the document is rendered.
				if (waiting) request.locals.waiting = waiting;
				return html('<script nonce="test">start()</script>', {
					headers: { 'content-security-policy': "script-src 'self' 'nonce-test'" },
				});
			}),
		});
		expect(response.headers.get('cache-control')).toBe(control);
		expect(response.headers.get('content-encoding')).toBe(encoding);
		expect(cache.put).not.toHaveBeenCalled();
	});

	it('keeps a Live vehicle page that arrives whole at the edge and in the browser', async () => {
		const cache = cacheHarness();
		const request = event(`${DEFAULT_SITE_ORIGIN}/vehicle/40067?frameMode=live`, {
			routeId: '/[[lang=locale]]/vehicle/[id]',
			cache,
		});
		const response = await handle({
			event: request,
			resolve: vi.fn(async () =>
				html('<script nonce="abc">start()</script>', {
					headers: {
						'content-security-policy': "script-src 'self' 'nonce-abc'",
						etag: '"per-render"',
					},
				}),
			),
		});
		await Promise.all(cache.writes);
		expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
		expect(response.headers.get('etag')).toBeTruthy();
		expect(response.headers.get('content-encoding')).toBeNull();
		expect(response.headers.get('x-transit-edge-cache')).toBe('MISS');
		expect(cache.put).toHaveBeenCalledOnce();
	});

	it('delivers each gzip chunk while the next section is still pending', async () => {
		const request = event('https://transit1.yesid.dev/stops', {
			routeId: '/[[lang=locale]]/stops',
			headers: { 'accept-encoding': 'gzip' },
		});
		const source = new TransformStream<Uint8Array, Uint8Array>();
		const response = await handle({
			event: request,
			resolve: vi.fn(
				async () =>
					new Response(source.readable, {
						headers: { 'content-type': 'text/html' },
					}),
			),
		});
		expect(response.headers.get('content-encoding')).toBe('gzip');
		const writer = source.writable.getWriter();
		const reader = response.body!.pipeThrough<Uint8Array>(Duplex.toWeb(createGunzip())).getReader();
		const encoder = new TextEncoder();
		const decoder = new TextDecoder();
		try {
			for (const text of ['shell', 'finished section', 'slow section']) {
				await writer.write(encoder.encode(text));
				let decoded = '';
				while (decoded.length < text.length) {
					const { done, value } = await reader.read();
					expect(done).toBe(false);
					decoded += decoder.decode(value);
				}
				expect(decoded).toBe(text);
			}
			await writer.close();
			expect((await reader.read()).done).toBe(true);
		} finally {
			await reader.cancel();
		}
	});

	it.each([
		['HEAD', 200, 'identity'],
		['GET', 307, null],
		['GET', 500, null],
	])('keeps %s status %s outside compression', async (method, status, encoding) => {
		const response = await handle({
			event: event('https://transit1.yesid.dev/stops', {
				routeId: '/[[lang=locale]]/stops',
				method,
				headers: { 'accept-encoding': 'gzip' },
			}),
			resolve: vi.fn(async () => html('original', { status })),
		});
		expect(response.status).toBe(status);
		expect(response.headers.get('content-encoding')).toBe(encoding);
		expect(await response.text()).toBe(method === 'HEAD' ? '' : 'original');
	});

	it('marks 307 temporary redirects no-store even when provider is explicit', async () => {
		const response = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/?provider=city-b`),
			resolve: vi.fn(
				async () =>
					new Response(null, {
						status: 307,
						headers: { location: '/?provider=city-b&frameMode=live' },
					}),
			),
		});
		expect(response.status).toBe(307);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('uses a cached GET representation for HEAD without returning a body', async () => {
		const cache = cacheHarness(html('cached'));
		const request = event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache, method: 'HEAD' });
		const resolve = vi.fn(async () => html('fresh'));

		const response = await handle({ event: request, resolve });

		expect(resolve).not.toHaveBeenCalled();
		expect(await response.text()).toBe('');
		expect(response.headers.get('content-type')).toContain('text/html');
		expect(response.headers.get('x-transit-edge-cache')).toBe('HIT');
	});

	it('fails open when cache reads or writes reject', async () => {
		const readFailure = cacheHarness();
		readFailure.match.mockRejectedValueOnce(new Error('cache read unavailable'));
		readFailure.put.mockRejectedValueOnce(new Error('cache write unavailable'));
		const resolve = vi.fn(async () => html('fresh'));

		const response = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/metrics/archive`, { cache: readFailure }),
			resolve,
		});
		await expect(Promise.all(readFailure.writes)).resolves.toBeDefined();

		expect(await response.text()).toBe('fresh');
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('strips campaign tracking query params from the HTML edge cache key without altering event.url or merging functional params', async () => {
		const store = new Map<string, Response>();
		const writes: Promise<unknown>[] = [];
		const match = vi.fn(async (key: RequestInfo | URL) => {
			const url = key instanceof Request ? key.url : String(key);
			return store.get(url)?.clone();
		});
		const put = vi.fn(async (key: RequestInfo | URL, response: Response) => {
			const url = key instanceof Request ? key.url : String(key);
			store.set(url, response.clone());
		});
		const keyedCache: CacheHarness = {
			defaultMatch: vi.fn(),
			defaultPut: vi.fn(),
			match,
			put,
			open: vi.fn(async () => ({ match, put })),
			waitUntil: vi.fn((promise: Promise<unknown>) => {
				writes.push(promise);
			}),
			writes,
		};

		const resolve = vi.fn(async (requestEvent) =>
			html(`rendered:${requestEvent.url.search}`, {
				headers: { 'content-security-policy': KIT_CSP },
			}),
		);

		// A cold click with campaign tracking params renders with event.url intact (Plausible sees
		// ?ref= and ?utm_*) and does NOT store tracking-tainted HTML in the shared edge cache.
		const coldCampaignEvent = event(
			`${DEFAULT_SITE_ORIGIN}/network?utm_source=reddit&provider=stm&ref=mtl&frameMode=live&fbclid=fb123&gclid=g456&igshid=ig7&mc_cid=c1&mc_eid=e1&UTM_CAMPAIGN=launch`,
			{ cache: keyedCache },
		);
		const coldCampaign = await handle({ event: coldCampaignEvent, resolve });
		await Promise.all(writes.splice(0));

		expect(coldCampaign.status).toBe(200);
		expect(coldCampaign.headers.get('x-transit-edge-cache')).toBe('BYPASS');
		expect(coldCampaignEvent.url.searchParams.get('ref')).toBe('mtl');
		expect(coldCampaignEvent.url.searchParams.get('utm_source')).toBe('reddit');
		expect(coldCampaignEvent.url.searchParams.get('fbclid')).toBe('fb123');
		expect([...store.keys()]).toEqual([]);

		// A clean canonical request populates the shared edge cache under the normalized key.
		const canonical = await handle({
			event: event(`${DEFAULT_SITE_ORIGIN}/network?provider=stm&frameMode=live`, {
				cache: keyedCache,
			}),
			resolve,
		});
		await Promise.all(writes.splice(0));

		expect(canonical.status).toBe(200);
		expect(canonical.headers.get('x-transit-edge-cache')).toBe('MISS');
		expect(await canonical.text()).toBe('rendered:?provider=stm&frameMode=live');
		expect([...store.keys()]).toEqual([
			`${DEFAULT_SITE_ORIGIN}/network?frameMode=live&provider=stm`,
		]);

		// Subsequent visitors with tracking params or reordered functional params get an edge HIT
		// serving clean canonical HTML (never leaking another visitor's click IDs) while keeping
		// event.url untouched for client analytics.
		for (const variant of [
			`${DEFAULT_SITE_ORIGIN}/network?frameMode=live&provider=stm`,
			`${DEFAULT_SITE_ORIGIN}/network?frameMode=live&provider=stm&ref=linkedin`,
			`${DEFAULT_SITE_ORIGIN}/network?provider=stm&utm_medium=social&utm_term=bus&utm_content=hero&frameMode=live`,
			`${DEFAULT_SITE_ORIGIN}/network?fbclid=other999&provider=stm&frameMode=live`,
		]) {
			const variantEvent = event(variant, { cache: keyedCache });
			const hit = await handle({ event: variantEvent, resolve });
			expect(hit.status).toBe(200);
			expect(hit.headers.get('x-transit-edge-cache')).toBe('HIT');
			expect(await hit.text()).toBe('rendered:?provider=stm&frameMode=live');
			expect(variantEvent.url.href).toBe(variant);
		}
		expect(resolve).toHaveBeenCalledTimes(2);

		// Distinct functional params must never collide in the HTML edge cache.
		for (const distinct of [
			`${DEFAULT_SITE_ORIGIN}/network?provider=ttc&frameMode=live`,
			`${DEFAULT_SITE_ORIGIN}/metrics/archive?provider=stm&grain=week&from=2026-11-01&to=2026-11-07`,
			`${DEFAULT_SITE_ORIGIN}/metrics/archive?provider=stm&grain=day&from=2026-11-01&to=2026-11-07`,
			`${DEFAULT_SITE_ORIGIN}/metrics/archive?provider=stm&line=80&stop=51234&mapLayer=stops`,
			`${DEFAULT_SITE_ORIGIN}/metrics/archive?provider=stm&line=24&stop=51234&mapLayer=stops`,
		]) {
			const miss = await handle({ event: event(distinct, { cache: keyedCache }), resolve });
			await Promise.all(writes.splice(0));
			expect(miss.headers.get('x-transit-edge-cache')).toBe('MISS');
		}
		expect(resolve).toHaveBeenCalledTimes(7);
	});
});
