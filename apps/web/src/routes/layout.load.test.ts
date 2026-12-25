import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ env: {}, waitUntil: vi.fn() }));

const harness = vi.hoisted(() => ({
	bootProvider: vi.fn(),
	getScheduleEdition: vi.fn(),
}));

vi.mock('#lib/live/boot.ts', () => ({
	bootProvider: (...args: unknown[]) => harness.bootProvider(...args),
}));

import { load as loadServerLayout } from './+layout.server';
vi.mock('#lib/server/timetable.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/timetable.ts')>()),
	readTimetable: ({ visitorIp }: { visitorIp: string | null }) => ({
		loadCatalog: async () => {},
		loadEdition: (city: string) => harness.getScheduleEdition(city, visitorIp),
	}),
}));
import { layoutScheduleEdition } from '#lib/server/timetable.ts';
import { load as loadUniversalLayout } from './+layout';
import { directionHeadsigns } from '#lib/features/lines/directions.ts';
import { normalizeRoutePath } from '#lib/site/frameRoutes.ts';

const manifest = {
	provider: 'stm',
	generated_utc: '2026-07-15T12:00:00Z',
	labels: {},
};

function v1(lang: 'en' | 'fr', version: string) {
	return { manifest: { ...manifest, version }, labels: {}, lang };
}

function selection(context: ReturnType<typeof v1> | null) {
	return {
		providerId: 'stm',
		provider: null,
		providers: [],
		discoveryError: false,
		redirectHref: null,
		v1: context,
	};
}

const city = {
	id: 'stm',
	labels: {
		en: { city: 'Montréal', operator: 'Transit' },
		fr: { city: 'Montréal', operator: 'Transport' },
	},
	timezone: 'America/Toronto',
	bounds: [-74, 45, -73, 46],
	inputs: { vehicle_positions: true },
	alert_links: {},
	lines_without_live_data: [],
	record_through: '2026-11-20',
};
// A city on its first capture day: no complete day yet.
const dayOneCity = { ...city, record_through: null, record_from: '2026-12-05' };

function serverUrl(pathname: string): URL {
	const url = new URL(`https://transit.yesid.dev${pathname}`);
	// Server load addresses forbid reading `hash` (`url_hash_unavailable`).
	Object.defineProperty(url, 'hash', {
		get() {
			throw new Error('url_hash_unavailable');
		},
	});
	return url;
}

/**
 * A server load address that records what it is asked, as SvelteKit's does: single search params
 * by name, and `whole` when anything reads the full address.
 */
function trackedUrl(pathname: string) {
	const url = new URL(`https://transit.yesid.dev${pathname}`);
	const tracked = new URL(url);
	const params = new Set<string>();
	let whole = false;
	Object.defineProperty(tracked, 'searchParams', {
		value: new Proxy(url.searchParams, {
			get(target, key) {
				if (key === 'get' || key === 'getAll' || key === 'has') {
					return (name: string) => {
						params.add(name);
						return target[key](name);
					};
				}
				whole = true;
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}),
	});
	for (const property of ['href', 'pathname', 'search', 'toString', 'toJSON'] as const) {
		Object.defineProperty(tracked, property, {
			get() {
				whole = true;
				return url[property];
			},
		});
	}
	return { url: tracked, uses: () => ({ whole, params: [...params].sort() }) };
}

/** The SvelteKit route id of a static screen address: `/fr` and `/` are both the root route. */
function routeId(pathname: string): string {
	const path = normalizeRoutePath(new URL(pathname, 'http://localhost').pathname);
	return '/[[lang=locale]]' + (path === '/' ? '' : path);
}

function serverEvent(lang: 'fr' | undefined, pathname: string, binding = true) {
	return {
		params: lang ? { lang } : {},
		url: new URL(`https://transit.yesid.dev${pathname}`),
		fetch: vi.fn(),
		request: new Request(`https://transit.yesid.dev${pathname}`),
		route: { id: routeId(pathname) },
		locals: {},
		platform: binding ? { env: { DATA: { fetch: vi.fn() } } } : undefined,
	} as unknown as Parameters<typeof loadServerLayout>[0];
}

function universalEvent(
	lang: 'en' | 'fr',
	pathname: string,
	serverV1: ReturnType<typeof v1> | null,
	serverBoot: 'succeeded' | 'failed' = serverV1 ? 'succeeded' : 'failed',
) {
	return {
		url: new URL(`https://transit.yesid.dev${pathname}`),
		fetch: vi.fn(),
		data: { ...selection(serverV1), lang, serverBoot },
	} as unknown as Parameters<typeof loadUniversalLayout>[0];
}

beforeEach(() => {
	harness.bootProvider.mockReset();
	harness.bootProvider.mockResolvedValue(selection(null));
	harness.getScheduleEdition.mockReset().mockResolvedValue({ routes: [], stops: [] });
});

describe('root server layout boot', () => {
	it.each([
		['', '/?frameMode=record'],
		['/lines', '/lines'],
		['/lines/[id]', '/lines/24?tab=schedule'],
		['/stop/[id]', '/stop/S1'],
		['/status', '/status'],
		['/status', '/status?frameMode=live'],
		['/network', '/network?frameMode=record'],
		['/network', '/network?frameMode=live'],
		['/alerts', '/alerts?frameMode=record'],
		['/alerts', '/alerts?frameMode=live'],
		['/receipt', '/receipt?date=2026-08-30'],
		['/metrics/archive', '/metrics/archive'],
	])('leaves snapshot transport idle on %s', async (route, path) => {
		const request = serverEvent(undefined, path);
		Object.assign(request.route, { id: '/[[lang=locale]]' + route });
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		await expect(loadServerLayout(request)).resolves.toMatchObject({
			loadSnapshots: false,
			v1: null,
		});
	});
	it('loads the clean edition for the selected city even without snapshot boot', async () => {
		const selected = { ...selection(null), provider: city };
		harness.bootProvider.mockResolvedValue(selected);
		const schedule = {
			date: '2026-11-21',
			routes: [{ id: '1-373', short: '1', type: 1 }],
			stops: [],
		};
		harness.getScheduleEdition.mockResolvedValueOnce(schedule);
		const request = serverEvent(undefined, '/network?frameMode=record');
		await expect(loadServerLayout(request)).resolves.toMatchObject({ schedule, v1: null });
		expect(harness.getScheduleEdition).toHaveBeenCalledExactlyOnceWith('stm', null);
	});
	it('keeps the live Network headsigns and trims the schedule stops', async () => {
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		const headsign = { dir: 0, headsign: 'Terminus' };
		harness.getScheduleEdition.mockResolvedValue({
			date: '2026-11-21',
			routes: [{ id: 'A', short: 'A' }],
			stops: [{ id: 'one', name: 'One', routes: ['A'] }],
			route_directions: { A: [{ ...headsign, stops: [{ id: 'one', seq: 1 }] }] },
		});
		await expect(
			loadServerLayout(serverEvent(undefined, '/network?frameMode=live')),
		).resolves.toMatchObject({
			v1: null,
			schedule: { stops: [], route_directions: { A: [headsign] } },
		});
		expect(harness.getScheduleEdition).toHaveBeenCalledExactlyOnceWith('stm', null);
	});
	it('still names a direction past a short turn once the page copy drops the stops', async () => {
		const pattern = (headsign: string, stops: number) => ({
			dir: 0,
			headsign,
			stops: Array.from({ length: stops }, (_, seq) => ({ id: `s${seq}`, seq })),
		});
		harness.getScheduleEdition.mockResolvedValue({
			date: '2026-11-20',
			routes: [{ id: 'A' }],
			stops: [],
			route_directions: { A: [pattern('Short turn', 3), pattern('Full route', 9)] },
		});
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		const event = serverEvent(undefined, '/lines/A');
		Object.assign(event, { params: { id: 'A' }, route: { id: '/[[lang=locale]]/lines/[id]' } });
		const result = await loadServerLayout(event);
		const kept = result && 'schedule' in result ? result.schedule?.route_directions?.['A'] : [];
		expect(directionHeadsigns(kept)).toEqual({ 0: 'Full route' });
	});

	it('keeps a fixture header out of the production schedule loader', async () => {
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		const event = serverEvent(undefined, '/lines');
		event.request.headers.set('x-transit-fixture-scope', 'named-lines');
		await loadServerLayout(event);
		expect(harness.getScheduleEdition).toHaveBeenCalledExactlyOnceWith('stm', null);
	});
	it.each([
		['/stops', {}, []],
		['/stop/[id]', { id: ' two ' }, ['two']],
		['/lines/[id]', { id: 'A' }, ['one', 'three']],
		['/departure/[key]', { key: '["B",0,"07:15:00"]' }, ['two', 'three']],
		['/rankings', {}, []],
	] as const)('sends only the schedule data needed on %s', async (route, params, ids) => {
		const routes = [
			{ id: 'A', short: 'A' },
			{ id: 'B', short: 'B' },
		];
		const direction = { dir: 0, headsign: 'Terminus' };
		const schedule = {
			date: '2026-11-21',
			routes,
			stops: [
				{ id: 'one', name: 'One', routes: ['A'] },
				{ id: 'two', name: 'Two', routes: ['B'], code: '2' },
				{ id: 'three', name: 'Three', routes: ['A', 'B'] },
			],
			route_directions: {
				A: [{ ...direction, stops: [{ id: 'one', seq: 1 }] }],
				B: [{ ...direction, stops: [{ id: 'two', seq: 1 }] }],
			},
		};
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		harness.getScheduleEdition.mockResolvedValue(schedule);
		const request = serverEvent(undefined, route);
		Object.assign(request.params, params);
		const result = await loadServerLayout(request);
		expect(result?.schedule).toEqual({
			date: schedule.date,
			routes: route === '/stops' ? [] : routes,
			stops: schedule.stops.filter((stop) => (ids as readonly string[]).includes(stop.id)),
			...(route === '/lines/[id]' ? { route_directions: { A: [direction] } } : {}),
			...(route === '/departure/[key]' ? { route_directions: { B: [direction] } } : {}),
		});
		// Page loaders read the whole timetable from the same request, not from the slice.
		expect(layoutScheduleEdition(request.request)).toBe(schedule);
		expect(request.locals).toEqual({});
	});

	it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'] as const)(
		'ignores inherited Object property names (%s) when slicing route directions',
		async (protoKey) => {
			const schedule = {
				date: '2026-11-21',
				routes: [{ id: 'A', short: 'A' }],
				stops: [{ id: 'one', name: 'One', routes: ['A'] }],
				route_directions: { A: [{ dir: 0, headsign: 'Terminus', stops: [{ id: 'one', seq: 1 }] }] },
			};
			harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
			harness.getScheduleEdition.mockResolvedValue(schedule);

			for (const [route, path, params] of [
				['/lines/[id]', `/lines/${protoKey}`, { id: protoKey }],
				['/departure/[key]', `/departure/${protoKey}-0-0815`, { key: `${protoKey}-0-0815` }],
				['/schedule-changes', `/schedule-changes?line=${protoKey}`, {}],
			] as const) {
				const request = serverEvent(undefined, path);
				Object.assign(request.route, { id: '/[[lang=locale]]' + route });
				Object.assign(request.params, params);
				const result = await loadServerLayout(request);
				expect(result?.schedule?.route_directions).toBeUndefined();
			}
		},
	);
	it('passes request-only location to provider selection without returning coordinates', async () => {
		const request = serverEvent('fr', '/network');
		const location = { lat: 45.42, lon: -75.7 };
		Object.assign(request.locals, { approximateLocation: location });
		const result = await loadServerLayout(request);
		expect(harness.bootProvider).toHaveBeenCalledWith(
			request.url,
			expect.any(Function),
			location,
			undefined,
		);
		expect(JSON.stringify(result)).not.toContain('45.42');
	});
	it('prevents caching a successful fallback boot when catalog discovery failed', async () => {
		const request = serverEvent(undefined, '/');
		const setHeaders = vi.fn();
		Object.assign(request, { setHeaders });
		harness.bootProvider.mockResolvedValue({ ...selection(v1('en', 'one')), discoveryError: true });
		await loadServerLayout(request);
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
	});
	it.each([true, false])(
		'builds live context from the city declaration without a snapshot read (binding: %s)',
		async (binding) => {
			const request = serverEvent('fr', '/map?frameMode=live', binding);
			harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
			harness.getScheduleEdition.mockResolvedValue({ date: '2026-11-21', routes: [], stops: [] });

			await expect(loadServerLayout(request)).resolves.toMatchObject({
				lang: 'fr',
				v1: { lang: 'fr', manifest: { provider: 'stm', dataset_version: '2026-11-21' } },
				serverBoot: 'succeeded',
			});
			expect(harness.bootProvider).toHaveBeenCalledWith(
				request.url,
				expect.any(Function),
				request.locals.approximateLocation,
				undefined,
			);
		},
	);

	it('keeps the unprefixed locale fallback when no validated locale param is present', async () => {
		const request = serverEvent(undefined, '/fr/network', false);

		await expect(loadServerLayout(request)).resolves.toMatchObject({
			lang: 'en',
			v1: null,
			serverBoot: 'failed',
		});
	});

	it('uses the request locale when an error render has no validated route param', async () => {
		const request = serverEvent(undefined, '/fr/missing-route', false);
		request.locals.locale = 'fr';

		await expect(loadServerLayout(request)).resolves.toMatchObject({
			lang: 'fr',
			v1: null,
			serverBoot: 'failed',
		});
	});

	it.each([
		['/', '/?provider=sts', '/?provider=sts&frameMode=live'],
		['/network', '/network?provider=sts', '/network?provider=sts&frameMode=live'],
		['/fr', '/fr?provider=sts&period=7-days', '/fr?provider=sts&period=7-days&frameMode=live'],
	])('opens a first-day city on Live now when %s names no view', async (_route, path, href) => {
		const request = serverEvent(undefined, path);
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: dayOneCity });
		await expect(loadServerLayout(request)).rejects.toMatchObject({ status: 307, location: href });
	});

	it.each([
		['an explicit Record view', '/?provider=sts&frameMode=record', dayOneCity],
		['a Record-only screen', '/rankings?provider=sts', dayOneCity],
		['a city with a complete day', '/?provider=stm', city],
		[
			'a city without live feeds',
			'/?provider=sts',
			{ ...dayOneCity, inputs: { vehicle_positions: false, trip_updates: false } },
		],
	])('keeps %s on Record', async (_case, path, provider) => {
		const request = serverEvent(undefined, path);
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider });
		await expect(loadServerLayout(request)).resolves.toMatchObject({ v1: null });
	});

	it('never reads url.hash in the root server load for first-day or recorded-day cities', async () => {
		const { bootProvider: realBootProvider } =
			await vi.importActual<typeof import('#lib/live/boot.ts')>('#lib/live/boot.ts');
		const recorded = { ...city, id: 'city_a' };
		const firstDay = { ...dayOneCity, id: 'city_b' };
		const catalog = {
			default_provider: 'city_a',
			providers: [recorded, firstDay],
		};
		harness.bootProvider.mockImplementation((url: URL) =>
			realBootProvider(url, async () => catalog as never),
		);

		const firstDayRequest = {
			...serverEvent(undefined, '/status?provider=city_b'),
			url: serverUrl('/status?provider=city_b'),
		};
		await expect(loadServerLayout(firstDayRequest)).rejects.toMatchObject({
			status: 307,
			location: '/status?provider=city_b&frameMode=live',
		});

		const recordedRequest = {
			...serverEvent(undefined, '/status?provider=city_a'),
			url: serverUrl('/status?provider=city_a'),
		};
		await expect(loadServerLayout(recordedRequest)).resolves.toMatchObject({
			providerId: 'city_a',
			loadSnapshots: false,
		});
	});

	it.each([
		['/lines', '/lines?provider=city_a&grain=week&q=24', ['provider']],
		[
			'/network',
			'/network?provider=city_a&frameMode=record&day_type=weekday',
			['frameMode', 'provider'],
		],
		[
			'/schedule-changes',
			'/schedule-changes?provider=city_a&line=24&sort=name',
			['line', 'provider'],
		],
	])(
		'reruns on %s only for the address parts that change its data',
		async (route, path, expected) => {
			const { bootProvider: realBootProvider } =
				await vi.importActual<typeof import('#lib/live/boot.ts')>('#lib/live/boot.ts');
			const catalog = { default_provider: 'city_a', providers: [{ ...city, id: 'city_a' }] };
			harness.bootProvider.mockImplementation((url: URL) =>
				realBootProvider(url, async () => catalog as never),
			);
			const address = trackedUrl(path);
			const request = { ...serverEvent(undefined, path), url: address.url };
			Object.assign(request.route, { id: '/[[lang=locale]]' + route });

			await expect(loadServerLayout(request)).resolves.toMatchObject({ providerId: 'city_a' });

			expect(address.uses()).toEqual({ whole: false, params: expected });
		},
	);

	it('sends the other cities without the selected city’s detail', async () => {
		const detailed = {
			...city,
			lines_without_live_data: [{ route_types: [1], route_ids: [] }],
			unpublished_vehicle_fields: ['bearing'],
			download_licence: { attribution: { en: 'Data', fr: 'Données' } },
		};
		harness.bootProvider.mockResolvedValue({
			...selection(null),
			provider: detailed,
			providers: [detailed],
		});
		const result = await loadServerLayout(serverEvent(undefined, '/status'));
		expect(result?.provider).toMatchObject({ timezone: 'America/Toronto' });
		expect(result?.providers).toEqual([
			{
				id: 'stm',
				labels: city.labels,
				alert_links: {},
				inputs: city.inputs,
				download_licence: detailed.download_licence,
			},
		]);
	});

	it('does not redirect unmatched 404 routes for a first-day city', async () => {
		const request = serverEvent(undefined, '/vehicle/123/extra?provider=sts');
		request.route.id = null;
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: dayOneCity });
		await expect(loadServerLayout(request)).resolves.toMatchObject({ v1: null });
	});

	it('records one failed bound boot so the universal loader does not repeat it server-side', async () => {
		const request = serverEvent(undefined, '/network');
		harness.bootProvider.mockResolvedValue(selection(null));

		await expect(loadServerLayout(request)).resolves.toMatchObject({
			lang: 'en',
			v1: null,
			serverBoot: 'failed',
		});
	});
});

describe('root universal layout boot', () => {
	it('uses the locale supplied by the server layout without tracking the pathname', async () => {
		const booted = v1('fr', 'one');
		const request = universalEvent('fr', '/network', booted);

		expect(loadUniversalLayout(request)).toMatchObject({
			lang: 'fr',
			v1: booted,
			v1Error: false,
		});
		expect(harness.bootProvider).not.toHaveBeenCalled();
	});

	it('reloads server provider data on every invocation so invalidateAll stays effective', async () => {
		const request = serverEvent('fr', '/map?frameMode=live', false);
		harness.bootProvider.mockResolvedValue({ ...selection(null), provider: city });
		harness.getScheduleEdition
			.mockResolvedValueOnce({ date: '2026-11-21', routes: [], stops: [] })
			.mockResolvedValueOnce({ date: '2026-11-22', routes: [], stops: [] });
		expect(await loadServerLayout(request)).toMatchObject({
			v1: { manifest: { dataset_version: '2026-11-21' } },
		});
		expect(await loadServerLayout(request)).toMatchObject({
			v1: { manifest: { dataset_version: '2026-11-22' } },
		});
	});

	it('does not repeat a failed bound boot through the universal server path', async () => {
		const request = universalEvent('en', '/network', null, 'failed');

		expect(loadUniversalLayout(request)).toMatchObject({
			lang: 'en',
			v1: null,
			v1Error: true,
		});
		expect(harness.bootProvider).not.toHaveBeenCalled();
	});
});
