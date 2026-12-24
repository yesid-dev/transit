import { expect, it, vi } from 'vitest';
import readyProviders from '../../../e2e/providers.json';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema } from '#lib/schemas/types.ts';
import {
	PublicProviderCatalogSchema,
	resolveProvider,
	providerHref,
	providerHasAlerts,
	routeHasNoLiveData,
} from './providers';

vi.mock('$app/env/public', async () => ({
	...(await import('./../../tests/publicEnv.ts')).PUBLIC_ENV,
}));

const provider = {
	id: 'test',
	labels: {
		en: { city: 'Test City', operator: 'Test Transit' },
		fr: { city: 'Ville Test', operator: 'Transport Test' },
	},
	inputs: { static_schedule: true, trip_updates: true, service_alerts: false },
	alert_links: {},
};
const catalog = {
	schema_version: 1,
	generated_utc: '2026-10-03T00:00:00Z',
	default_provider: 'test',
	providers: [provider],
};

it.each([
	['Ottawa', { lat: 45.42, lon: -75.7 }, 'octranspo'],
	['Montréal', { lat: 45.5, lon: -73.6 }, 'stm'],
	['Toronto', { lat: 43.65, lon: -79.38 }, 'stm'],
	['missing location', null, 'stm'],
] as const)('selects the network for %s with STM as the fallback', (_city, location, expected) => {
	const ready = PublicProviderCatalogSchema.parse(readyProviders);
	const url = new URL('https://transit.test/fr/network?date=2026-11-10');
	const result = resolveProvider(url, ready, location);
	expect(result.provider.id).toBe(expected);
	expect(result.url.pathname + result.url.search).toBe(
		expected === 'stm'
			? '/fr/network?date=2026-11-10'
			: '/fr/network?date=2026-11-10&provider=octranspo',
	);
	expect(url.searchParams.has('provider')).toBe(false);
});

it.each([
	['provider=stm', 'stm'],
	['provider=octranspo', 'octranspo'],
	['provider=unknown', 'stm'],
	['provider=sto', 'stm'],
	['provider=', 'stm'],
	['provider=stm&provider=octranspo', 'stm'],
])('keeps explicit provider policy above location for %s', (query, expected) => {
	const ready = PublicProviderCatalogSchema.parse(readyProviders);
	const result = resolveProvider(new URL(`https://transit.test/map?${query}`), ready, {
		lat: 45.42,
		lon: -75.7,
	});
	expect(result.provider.id).toBe(expected);
});

it('selects only ready providers and resolves overlaps or missing bounds deterministically', () => {
	const ready = PublicProviderCatalogSchema.parse(readyProviders);
	const url = new URL('https://transit.test/');
	const location = { lat: 45.42, lon: -75.7 };
	const stm = ready.providers.find(({ id }) => id === 'stm')!;
	const ottawa = ready.providers.find(({ id }) => id === 'octranspo')!;
	for (const providers of [[stm], [stm, { ...ottawa, fit_bounds: null }]]) {
		expect(resolveProvider(url, { ...ready, providers }, location).provider.id).toBe('stm');
	}
	expect(
		resolveProvider(
			url,
			{ ...ready, providers: [stm, ottawa, { ...ottawa, id: parseCityId('overlap') }] },
			location,
		).provider.id,
	).toBe('octranspo');
	expect(
		resolveProvider(
			url,
			{ ...ready, providers: [stm, { ...ottawa, id: parseCityId('new-provider') }] },
			location,
		).provider.id,
	).toBe('new-provider');
});

it('connects Canadian visitors to the closest network, resolves overlapping regions, and defaults visitors outside Canada to Montreal', () => {
	const mk = (
		id: string,
		cityEn: string,
		cityFr: string,
		geocode_context: string,
		fit_bounds: [number, number, number, number],
		operator = id.toUpperCase(),
	) => ({
		id,
		labels: {
			en: { city: cityEn, operator },
			fr: { city: cityFr, operator },
		},
		fit_bounds,
		geocode_context,
		inputs: { static_schedule: true, trip_updates: true, service_alerts: false },
		alert_links: {},
	});
	const panCanadian = PublicProviderCatalogSchema.parse({
		...catalog,
		default_provider: 'stm',
		providers: [
			mk(
				'stm',
				'Montréal',
				'Montréal',
				'Montréal, Québec',
				[-73.9757, 45.4022, -73.4764, 45.7028],
				'STM',
			),
			mk(
				'rtl',
				'Longueuil',
				'Longueuil',
				'Longueuil, Québec',
				[-73.58, 45.38, -73.31, 45.64],
				'RTL',
			),
			mk('stl', 'Laval', 'Laval', 'Laval, Québec', [-73.92, 45.51, -73.53, 45.7], 'STL'),
			mk(
				'exo',
				'Greater Montréal',
				'Grand Montréal',
				'Grand Montréal, Québec',
				[-74.15, 45.35, -73.17, 45.78],
				'exo',
			),
			mk(
				'exo_lrrs',
				'Le Richelain & Roussillon',
				'Le Richelain et Roussillon',
				'Le Richelain et Roussillon, Québec',
				[-73.66, 45.33, -73.37, 45.56],
				'exo',
			),
			mk(
				'exo_citso',
				'Sud-Ouest',
				'Sud-Ouest',
				'Sud-Ouest, Québec',
				[-74.15, 45.22, -73.55, 45.51],
				'exo',
			),
			mk(
				'exo_mrclm',
				'Terrebonne-Mascouche',
				'Terrebonne-Mascouche',
				'Terrebonne-Mascouche, Québec',
				[-73.86, 45.54, -73.48, 45.82],
				'exo',
			),
			mk('sts', 'Sherbrooke', 'Sherbrooke', 'Sherbrooke, Québec', [-72.08, 45.31, -71.81, 45.48]),
			mk('octranspo', 'Ottawa', 'Ottawa', 'Ottawa, Ontario', [-75.95, 45.2, -75.43, 45.55]),
			mk('sto', 'Gatineau', 'Gatineau', 'Gatineau, Québec', [-75.8903, 45.3813, -75.3909, 45.5929]),
			mk('ttc', 'Toronto', 'Toronto', 'Toronto, Ontario', [-79.65, 43.59, -79.12, 43.91]),
			mk(
				'gotransit',
				'Greater Toronto',
				'Grand Toronto',
				'Greater Toronto, Ontario',
				[-80.98, 42.97, -78.28, 44.38],
			),
			mk('upexpress', 'Toronto', 'Toronto', 'Toronto, Ontario', [-79.63, 43.63, -79.37, 43.72]),
			mk(
				'miway',
				'Mississauga',
				'Mississauga',
				'Mississauga, Ontario',
				[-79.7978, 43.4693, -79.5129, 43.8381],
			),
			mk(
				'brampton',
				'Brampton',
				'Brampton',
				'Brampton, Ontario',
				[-79.8645, 43.5478, -79.5279, 43.8928],
			),
			mk('london', 'London', 'London', 'London, Ontario', [-81.3631, 42.9052, -81.1321, 43.0512]),
			mk(
				'kingston',
				'Kingston',
				'Kingston',
				'Kingston, Ontario',
				[-76.6674, 44.2179, -76.4391, 44.279],
			),
			mk(
				'rouynnoranda',
				'Rouyn-Noranda',
				'Rouyn-Noranda',
				'Rouyn-Noranda, Québec',
				[-79.1289, 48.1932, -78.9864, 48.2941],
			),
			mk(
				'halifax',
				'Halifax',
				'Halifax',
				'Halifax, Nova Scotia',
				[-63.8582, 44.5651, -63.2832, 44.8863],
			),
			mk(
				'fraservalley',
				'Central Fraser Valley',
				'Vallée du Fraser centrale',
				'Abbotsford, British Columbia',
				[-122.48, 48.99, -121.88, 49.22],
			),
			mk(
				'ontarionorthland',
				'Northern Ontario',
				'Nord de l’Ontario',
				'Northern Ontario',
				[-95.15, 43.84, -76.37, 50.59],
			),
		],
	});
	const url = new URL('https://transit.test/');
	const cases = [
		[
			'Lac-Mégantic (rural QC)',
			{ lat: 45.5784, lon: -70.8842, country: 'CA', regionCode: 'QC', city: 'Lac-Mégantic' },
			'sts',
		],
		[
			'Québec City (uncovered QC)',
			{ lat: 46.8139, lon: -71.208, country: 'CA', regionCode: 'QC', city: 'Quebec' },
			'sts',
		],
		[
			'Évain (QC inside Ontario Northland box)',
			{ lat: 48.23, lon: -79.13, country: 'CA', regionCode: 'QC', city: 'Évain' },
			'rouynnoranda',
		],
		[
			'Val-d’Or (QC inside Ontario Northland box)',
			{ lat: 48.1, lon: -77.78, country: 'CA', regionCode: 'QC', city: 'Val-d’Or' },
			'rouynnoranda',
		],
		[
			'Napanee (ON inside Ontario Northland box)',
			{ lat: 44.25, lon: -76.95, country: 'CA', regionCode: 'ON', city: 'Napanee' },
			'kingston',
		],
		[
			'Gananoque (ON just east of Ontario Northland box)',
			{ lat: 44.33, lon: -76.16, country: 'CA', regionCode: 'ON', city: 'Gananoque' },
			'kingston',
		],
		[
			'Moncton (uncovered NB)',
			{ lat: 46.0878, lon: -64.7782, country: 'CA', regionCode: 'NB', city: 'Moncton' },
			'halifax',
		],
		[
			'Windsor (uncovered ON)',
			{ lat: 42.3149, lon: -83.0364, country: 'CA', regionCode: 'ON', city: 'Windsor' },
			'london',
		],
		[
			'Ottawa overlap',
			{ lat: 45.4215, lon: -75.6972, country: 'CA', regionCode: 'ON', city: 'Ottawa' },
			'octranspo',
		],
		[
			'Gatineau overlap',
			{ lat: 45.4287, lon: -75.7134, country: 'CA', regionCode: 'QC', city: 'Gatineau' },
			'sto',
		],
		[
			'Downtown Montréal overlap',
			{ lat: 45.5017, lon: -73.5673, country: 'CA', regionCode: 'QC', city: 'Montreal' },
			'stm',
		],
		[
			'West Island Montréal overlap',
			{ lat: 45.4487, lon: -73.8169, country: 'CA', regionCode: 'QC', city: 'Pointe-Claire' },
			'stm',
		],
		[
			'Brossard overlap',
			{ lat: 45.4584, lon: -73.4679, country: 'CA', regionCode: 'QC', city: 'Brossard' },
			'rtl',
		],
		[
			'Longueuil overlap',
			{ lat: 45.5312, lon: -73.5181, country: 'CA', regionCode: 'QC', city: 'Longueuil' },
			'rtl',
		],
		[
			'Laval overlap',
			{ lat: 45.5758, lon: -73.7531, country: 'CA', regionCode: 'QC', city: 'Laval' },
			'stl',
		],
		[
			'Terrebonne compound sector',
			{ lat: 45.7, lon: -73.6333, country: 'CA', regionCode: 'QC', city: 'Terrebonne' },
			'exo_mrclm',
		],
		[
			'Downtown Toronto with GO + UP',
			{ lat: 43.6532, lon: -79.3832, country: 'CA', regionCode: 'ON', city: 'Toronto' },
			'ttc',
		],
		[
			'Downtown Toronto without city',
			{ lat: 43.6532, lon: -79.3832, country: 'CA', regionCode: 'ON' },
			'ttc',
		],
		[
			'Mississauga overlap',
			{ lat: 43.5933, lon: -79.6425, country: 'CA', regionCode: 'ON', city: 'Mississauga' },
			'miway',
		],
		[
			'Brampton overlap',
			{ lat: 43.6858, lon: -79.7599, country: 'CA', regionCode: 'ON', city: 'Brampton' },
			'brampton',
		],
		[
			'US border inside Canadian bbox (Bellingham)',
			{ lat: 48.995, lon: -122.45, country: 'US', regionCode: 'WA', city: 'Bellingham' },
			'stm',
		],
		[
			'US visitor (New York)',
			{ lat: 40.7128, lon: -74.006, country: 'US', regionCode: 'NY', city: 'New York' },
			'stm',
		],
		[
			'European visitor (Paris)',
			{ lat: 48.8566, lon: 2.3522, country: 'FR', city: 'Paris' },
			'stm',
		],
		['Tor exit (T1)', { lat: 43.6532, lon: -79.3832, country: 'T1' }, 'stm'],
	] as const;
	for (const [label, location, expected] of cases) {
		expect(resolveProvider(url, panCanadian, location).provider.id, label).toBe(expected);
	}
});

it('preserves provider-specific entities when automatic location selection chooses the network', () => {
	const result = resolveProvider(
		new URL('https://transit.test/fr/stop/123?lat=45.5&lon=-73.6'),
		PublicProviderCatalogSchema.parse(readyProviders),
		{ lat: 45.42, lon: -75.7 },
	);
	expect(result.url.pathname + result.url.search).toBe(
		'/fr/stop/123?lat=45.5&lon=-73.6&provider=octranspo',
	);
});

it('only disables alerts when both input families are explicitly unavailable', () => {
	expect(providerHasAlerts(undefined)).toBe(true);
	expect(providerHasAlerts({ ...provider, inputs: {} })).toBe(true);
	expect(
		providerHasAlerts({ ...provider, inputs: { i3_alerts: false, service_alerts: false } }),
	).toBe(false);
	expect(
		providerHasAlerts({ ...provider, inputs: { i3_alerts: true, service_alerts: false } }),
	).toBe(true);
});

it('selects any ready provider and normalizes unknown or duplicate choices to the catalog default', () => {
	const ready = PublicProviderCatalogSchema.parse({
		...catalog,
		providers: [provider, { ...provider, id: 'stm' }, { ...provider, id: 'octranspo' }],
	});
	expect(
		resolveProvider(new URL('https://transit.test/fr/map?provider=octranspo'), ready).provider.id,
	).toBe('octranspo');
	for (const query of ['provider=unknown', 'provider=stm&provider=octranspo']) {
		const selected = resolveProvider(new URL(`https://transit.test/fr/lines/42?${query}`), ready);
		expect(selected.provider.id).toBe('test');
		expect(selected.url.pathname + selected.url.search).toBe('/fr/lines/42?provider=test');
	}
	expect(
		providerHref(
			new URL('https://transit.test/fr/map?route=42&lat=45&provider=stm#stop'),
			'octranspo',
		),
	).toBe('/fr/map?provider=octranspo');
	expect(
		providerHref(
			new URL(
				'https://transit.test/lines?provider=stm&frameMode=record&day_type=weekday&route_type=1&vehicleType=1',
			),
			'octranspo',
		),
	).toBe('/lines?provider=octranspo&frameMode=record&day_type=weekday');
});

it.each([
	{ ...catalog, schema_version: 2 },
	{ ...catalog, providers: [] },
	{ ...catalog, default_provider: 'absent' },
	{ ...catalog, providers: [provider, provider] },
	{ ...catalog, providers: [{ ...provider, id: '../stm' }] },
	{ ...catalog, providers: [{ ...provider, fit_bounds: [21, 11, 20, 10] }] },
])('rejects corrupt discovery instead of declaring a different selected provider', (value) => {
	expect(PublicProviderCatalogSchema.safeParse(value).success).toBe(false);
});

it('uses the canonical version default when the catalog omits it', () => {
	const { schema_version: _version, ...unversioned } = catalog;
	expect(PublicProviderCatalogSchema.parse(unversioned).schema_version).toBe(1);
});

it.each([
	['stm', 1, true],
	['stm', 0, false],
	['stm', 3, false],
	['octranspo', 0, true],
	['octranspo', 1, false],
	['octranspo', 3, false],
	['unknown', 0, false],
	['constructor', 0, false],
	['__proto__', 1, false],
	[undefined, 1, false],
	['stm', null, false],
] as const)(
	'classifies provider %s route type %s without crossing providers',
	(provider, type, expected) => {
		expect(routeHasNoLiveData(provider, type)).toBe(expected);
	},
);
it.each([
	['stm', 1, 'metro_realtime'],
	['octranspo', 0, 'otrain_realtime'],
] as const)('uses published gaps when available for %s', (provider, type, gap) => {
	expect(routeHasNoLiveData(provider, type, [gap])).toBe(true);
	expect(routeHasNoLiveData(provider, type, [])).toBe(false);
	expect(routeHasNoLiveData(provider, type, ['unrelated'])).toBe(false);
});

it('prefers lines_without_live_data from the catalog city entry when passed', () => {
	const city = {
		id: parseCityId('custom-city'),
		lines_without_live_data: [{ route_types: [2], route_ids: [lineIdSchema().parse('L9')] }],
	};
	expect(routeHasNoLiveData(city, 2)).toBe(true);
	expect(routeHasNoLiveData(city, 3)).toBe(false);
	expect(routeHasNoLiveData(city, 3, null, 'L9')).toBe(true);
	expect(routeHasNoLiveData({ id: parseCityId('stm'), lines_without_live_data: [] }, 1)).toBe(
		false,
	);
});
