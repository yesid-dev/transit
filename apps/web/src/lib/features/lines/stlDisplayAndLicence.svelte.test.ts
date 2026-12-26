import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import { isoUtc } from '#lib/schemas/types.ts';
import { providerSourceAttribution } from '#lib/i18n/providerAttribution.ts';
import { searchTransit } from '#lib/search/transitSearch.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import { agencyCapabilities } from '#lib/site/providerCapabilities.ts';
import { hasOccupancy } from '#lib/site/transitDisplay.ts';
import MapDetailOverlay from '#lib/features/map/MapDetailOverlay.svelte';
import MapLinePicker from '#lib/features/map/MapLinePicker.svelte';
import MapSelectionSummary from '#lib/features/map/MapSelectionSummary.svelte';
import type { MapSelectionDetail } from '#lib/features/map/mapSelectionSession.svelte.ts';
import LinesScheduleFinder from './LinesScheduleFinder.svelte';

const stlYamlPath = resolve(process.cwd(), '../db/config/providers/stl.yaml');
const rawStl = parse(readFileSync(stlYamlPath, 'utf8')) as {
	id: string;
	name: string;
	stage: string;
	labels: PublicCity['labels'];
	timezone: string;
	default_locale: 'en' | 'fr';
	attribution: { en: string; fr: string };
	download_licence: NonNullable<PublicCity['download_licence']>;
	unpublished_vehicle_fields: string[];
	lines_without_live_data: PublicCity['lines_without_live_data'];
	overrides: { bounds: [number, number, number, number] };
};

const stlProvider = {
	id: rawStl.id,
	name: rawStl.name,
	labels: rawStl.labels,
	timezone: rawStl.timezone,
	default_locale: rawStl.default_locale,
	attribution: rawStl.attribution.en,
	download_licence: rawStl.download_licence,
	inputs: {
		vehicle_positions: true,
		trip_updates: true,
		service_alerts: true,
		occupancy: false,
		stable_vehicle_ids: true,
	},
	unpublished_vehicle_fields: rawStl.unpublished_vehicle_fields,
	lines_without_live_data: rawStl.lines_without_live_data,
	bounds: rawStl.overrides.bounds,
	record_through: null,
} as unknown as PublicCity;

const stlRoutes: RouteIndexEntry[] = [
	{ id: '31N', short: '31', long: 'Auteuil', type: 3 },
	{ id: '31S', short: '31', long: 'Métro Cartier', type: 3 },
	{ id: '222E', short: '222', long: 'Saint-Vincent-De-Paul', type: 3 },
	{ id: '222O', short: '222', long: 'Métro Cartier', type: 3 },
	{ id: '313N', short: '313', long: 'Chomedey', type: 3 },
	{ id: '713N', short: '713', long: 'Station Sainte-Dorothée', type: 3 },
	{ id: '713S', short: '713', long: 'Métro Côte-Vertu', type: 3 },
	{ id: '714N', short: '714', long: 'Sainte-Dorothée', type: 3 },
	{ id: '714S', short: '714', long: 'Métro Côte-Vertu', type: 3 },
	{ id: '331S', short: '331', long: 'Métro Henri-Bourassa', type: 3 },
];

vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transitstats.ca/fr/lines?provider=stl'),
		get data() {
			return { provider: stlProvider };
		},
		state: {},
	},
}));

afterEach(() => cleanup());

const utc = (value: string) => isoUtc().parse(value);

function lineContext(locale: 'en' | 'fr') {
	const directory = createLineDirectory(stlRoutes, {
		line: (id) => routeNameFallback(id, locale),
		locale,
	});
	return new Map<symbol, unknown>([[Symbol.for('transit.line-directory'), () => directory]]);
}

describe('STL (Laval) licence attribution and directional line display', () => {
	it.each(['en', 'fr'] as const)(
		'credits Société de transport de Laval without the STL official mark (%s)',
		(locale) => {
			expect(rawStl.stage).toBe('public');
			const credit = providerSourceAttribution(stlProvider, locale);
			expect(credit).toContain('Société de transport de Laval');
			expect(credit).not.toContain('(STL)');
			expect(hasOccupancy(stlProvider.inputs.occupancy, [])).toBe(false);
			const crowding = agencyCapabilities(stlProvider, locale).find(
				(item) => item.key === 'occupancy',
			);
			expect(crowding?.state).toBe('not_published');
		},
	);

	it.each(['en', 'fr'] as const)(
		'lists directional pairs 31N and 31S with distinct terminus names (%s)',
		(locale) => {
			const { container } = render(LinesScheduleFinder, {
				props: {
					locale,
					url: new URL(`https://transitstats.ca/${locale === 'fr' ? 'fr/' : ''}lines?provider=stl`),
					routes: stlRoutes,
					provider: stlProvider,
					setQuery: vi.fn(),
				},
				context: lineContext(locale),
			});
			const visible = container.textContent ?? '';
			expect(visible).toContain('Auteuil');
			expect(visible).toContain('Métro Cartier');
			expect(visible).toContain('Saint-Vincent-De-Paul');
			expect(visible).toContain('Station Sainte-Dorothée');
		},
	);

	it('search finds both 31 directions by number and resolves 31N, 31S or destination directly', () => {
		const byNumber = searchTransit(
			{ query: '31', rows: 6 },
			{ routes: stlRoutes, stops: [], locale: 'fr' },
		);
		const numberHits = byNumber.groups.find((group) => group.kind === 'route')?.hits ?? [];
		expect(numberHits.map((hit) => hit.label)).toEqual(
			expect.arrayContaining(['31 · Auteuil', '31 · Métro Cartier']),
		);

		const north = searchTransit(
			{ query: '31N', rows: 4 },
			{ routes: stlRoutes, stops: [], locale: 'fr' },
		);
		expect(north.groups[0]?.hits.map((hit) => [hit.id, hit.label])).toEqual([
			['31N', '31 · Auteuil'],
		]);

		const south = searchTransit(
			{ query: '31S', rows: 4 },
			{ routes: stlRoutes, stops: [], locale: 'fr' },
		);
		expect(south.groups[0]?.hits.map((hit) => [hit.id, hit.label])).toEqual([
			['31S', '31 · Métro Cartier'],
		]);
	});

	it('names directional routes distinctly in map detail and map line picker', () => {
		const routeDetail: MapSelectionDetail = {
			kind: 'route',
			id: '713N',
			title: '713',
			route: {
				id: '713N',
				long: 'Station Sainte-Dorothée',
				type: 3,
				generated_utc: utc('2027-01-09T13:00:00Z'),
			},
			direction: null,
			directions: [],
			vehicles: [],
			alerts: null,
		};
		const { container } = render(MapDetailOverlay, {
			props: {
				detail: routeDetail,
				selectionKind: 'route',
				routesIndex: stlRoutes,
				nextStopFeedGap: null,
				locale: 'fr',
				timeZone: 'America/Toronto',
				url: new URL('https://transitstats.ca/fr/map?provider=stl'),
				city: 'stl',
				provider: stlProvider,
				vehiclesInView: 2,
				notReporting: false,
				detailLineId: '713N',
				chosenTrip: undefined,
				tripOptions: [],
				onclose: vi.fn(),
				onchoose: vi.fn(),
			},
			context: lineContext('fr'),
		});
		expect(container.querySelector('.detail-identity-title')).toHaveTextContent(
			'713 · Station Sainte-Dorothée',
		);
		expect(container.textContent).toContain('Station Sainte-Dorothée');

		const picker = render(MapLinePicker, {
			props: {
				routes: stlRoutes,
				locale: 'fr',
				label: 'Ligne',
				placeholder: 'Choisir une ligne',
				value: '31S',
				onchange: vi.fn(),
			},
			context: lineContext('fr'),
		});
		const input = picker.container.querySelector('input') as HTMLInputElement;
		expect(input.value).toBe('31 · Métro Cartier');
	});

	it('avoids repeating destination on STL vehicle selection and deduplicates shared stop plates', () => {
		const vehicleDetail: MapSelectionDetail = {
			kind: 'vehicle',
			id: '1504',
			title: '1504',
			vehicle: {
				id: '1504',
				label: '1504',
				route: '31N',
				trip: 'T1',
				status: 'on_time',
				delay_min: 0,
				lat: 45.6,
				lon: -73.7,
				updated_utc: utc('2027-01-09T13:10:00Z'),
			},
			trip: null,
			route: {
				id: '31N',
				long: 'Auteuil',
				type: 3,
				generated_utc: utc('2027-01-09T13:00:00Z'),
			},
			routeDirection: { dir: 0, headsign: 'Auteuil', stops: [] },
			routeDirectionVariant: null,
			nextStop: null,
			pastStops: [],
			nextStops: [],
			nextStopsFromTimetable: false,
			nextStopAbsence: 'not-in-schedule',
			alerts: null,
			routeType: 3,
		};
		const { container: vContainer } = render(MapSelectionSummary, {
			props: {
				detail: vehicleDetail,
				locale: 'fr',
				timeZone: 'America/Toronto',
				url: new URL('https://transitstats.ca/fr/map?provider=stl'),
				city: 'stl',
				vehiclesInView: null,
			},
			context: lineContext('fr'),
		});
		expect(vContainer.querySelector('[data-slot="map-selection-destination"]')).toHaveTextContent(
			/^Vers Auteuil$/u,
		);

		const stopDetail: MapSelectionDetail = {
			kind: 'stop',
			id: 'CP40802',
			title: 'Terminus Côte-Vertu Quai: 18',
			stop: {
				id: 'CP40802',
				code: '40802',
				name: 'Terminus Côte-Vertu Quai: 18',
				lat: 45.5136,
				lon: -73.6822,
				routes: ['313N', '713N', '713S', '714N', '714S'],
			},
			departures: [
				{
					route: '713N',
					trip: 'T_N',
					eta_utc: utc('2027-01-09T13:15:00Z'),
					delay_min: 0,
				},
				{
					route: '713S',
					trip: 'T_S',
					eta_utc: utc('2027-01-09T13:20:00Z'),
					delay_min: 1,
				},
			],
			vehicles: [],
			alerts: null,
		};
		const { container: sContainer } = render(MapSelectionSummary, {
			props: {
				detail: stopDetail,
				locale: 'fr',
				timeZone: 'America/Toronto',
				url: new URL('https://transitstats.ca/fr/map?provider=stl'),
				city: 'stl',
				vehiclesInView: null,
			},
			context: lineContext('fr'),
		});
		const platesList = within(sContainer).getByRole('list', { name: 'Lignes à cet arrêt' });
		expect([...platesList.querySelectorAll('li')].map((li) => li.textContent?.trim())).toEqual([
			'313',
			'713',
			'714',
		]);
		const departures = sContainer.querySelector('[data-slot="map-stop-predictions"]')!;
		expect(departures).toHaveTextContent('713 · Station Sainte-Dorothée');
		expect(departures).toHaveTextContent('713 · Métro Côte-Vertu');
	});
});
