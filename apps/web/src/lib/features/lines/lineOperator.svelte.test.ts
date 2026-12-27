import { cleanup, render, screen, within } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import { parseCityId } from '#lib/engine/cityId.ts';
import { healthFrom } from '#lib/live/__fixtures__/feedHealth.ts';
import { configureV1Runtime } from '#lib/live/runtime.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { vehicleIdSchema } from '#lib/schemas/types.ts';
import type { RecordAnswer } from '#lib/server/engine.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import { networkOperatorNames } from '#lib/site/providerDisplay.ts';
import LinePage from '../../../routes/[[lang=locale]]/lines/[id]/+page.svelte';
import LineLive from './LineLive.svelte';
import LineRecordReadings from './LineRecordReadings.svelte';
import LinesRecordFinder from './LinesRecordFinder.svelte';
import LinesScheduleFinder from './LinesScheduleFinder.svelte';
import VehiclePage from '../vehicles/VehiclePage.svelte';

const state = vi.hoisted(() => {
	const edmonton = {
		id: 'edmonton',
		labels: {
			en: { city: 'Edmonton', operator: 'ETS' },
			fr: { city: 'Edmonton', operator: 'ETS', city_of: 'd’Edmonton' },
		},
		timezone: 'America/Edmonton',
		alert_links: {},
		inputs: {
			vehicle_positions: true,
			trip_updates: true,
			service_alerts: true,
			occupancy: true,
			stable_vehicle_ids: true,
		},
		download_licence: {
			source: { en: 'ETS', fr: "d'ETS" },
		},
		lines_without_live_data: [{ route_types: [0], route_ids: [] }],
		record_from: '2026-12-05',
		record_through: '2026-12-26',
		bounds: [-114.02, 53.2, -113.12, 53.78],
	} as unknown as PublicCity;
	const stm = {
		id: 'stm',
		labels: {
			en: { city: 'Montréal', operator: 'STM' },
			fr: { city: 'Montréal', operator: 'STM', city_of: 'de Montréal' },
		},
		timezone: 'America/Toronto',
		alert_links: {},
		inputs: {
			vehicle_positions: true,
			trip_updates: true,
			service_alerts: true,
			occupancy: false,
			stable_vehicle_ids: true,
		},
		download_licence: {
			source: { en: 'STM', fr: 'de la STM' },
		},
		lines_without_live_data: [{ route_types: [1], route_ids: [] }],
		record_from: '2026-11-01',
		record_through: '2026-12-26',
		bounds: [-73.98, 45.4, -73.47, 45.7],
	} as unknown as PublicCity;
	return {
		locale: 'en' as 'en' | 'fr',
		provider: edmonton,
		url: new URL('https://transitstats.ca/lines/201?provider=edmonton&frameMode=record'),
		edmonton,
		stm,
		createLiveStore: vi.fn(),
		getStopsIndexSlim: vi.fn(),
		getRoute: vi.fn(),
	};
});

vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => state.locale,
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return state.url;
		},
		get data() {
			return { provider: state.provider };
		},
		state: {},
	},
}));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore: state.createLiveStore,
}));
vi.mock('#lib/providers/repositories/static.ts', () => ({
	getStopsIndexSlim: state.getStopsIndexSlim,
	getRoute: state.getRoute,
}));

const edmontonRoutes: RouteIndexEntry[] = [
	{
		id: '201',
		short: '201',
		long: 'Downtown Edmonton Loop',
		type: 3,
		agency: 'St. Albert Transit',
	},
	{
		id: '610',
		short: '610',
		long: 'O’Leary - Lago Lindo',
		type: 3,
		agency: 'Edmonton Transit Service',
	},
	{
		id: 'F610',
		short: '610',
		long: 'Westpark',
		type: 3,
		agency: 'Fort Saskatchewan Transit',
	},
];
const stmRoutes: RouteIndexEntry[] = [{ id: '24', short: '24', long: 'Sherbrooke', type: 3 }];

const NOW = Date.parse('2026-12-27T18:00:00Z');
let restoreRuntime: () => void;

beforeEach(() => {
	const clock = { serverNow: NOW, noteServerEpochMs: () => {}, subscribe: () => () => {} };
	restoreRuntime = configureV1Runtime({ clock, refresh: { epoch: 0 } });
	state.getStopsIndexSlim.mockResolvedValue({ generated_utc: '2026-12-27T18:00:00Z', stops: [] });
	state.getRoute.mockResolvedValue(null);
});

afterEach(() => {
	cleanup();
	restoreRuntime();
	vi.clearAllMocks();
});

function directoryContext(
	routes: RouteIndexEntry[],
	provider: PublicCity,
	locale: 'en' | 'fr',
	patterns?: Record<string, { ends?: [string, string]; termini: Record<string, string> }>,
) {
	const directory = createLineDirectory(routes, {
		line: (id) => routeNameFallback(id, locale),
		locale,
		patterns,
		networkOperators: networkOperatorNames(provider),
	});
	return new Map<symbol, unknown>([[Symbol.for('transit.line-directory'), () => directory]]);
}

describe('multi-agency line operator across the five web surfaces', () => {
	it.each(['en', 'fr'] as const)(
		'1. names the partner company in the line page header subtitle without altering ETS or STM (%s)',
		(locale) => {
			state.locale = locale;
			state.provider = state.edmonton;
			state.url = new URL(
				`https://transitstats.ca/${locale === 'fr' ? 'fr/' : ''}lines/201?provider=edmonton&frameMode=record`,
			);

			const patterns = {
				'201': { ends: ['St. Albert Centre', 'Downtown'] as [string, string], termini: {} },
				'610': { ends: ['O’Leary', 'Lago Lindo'] as [string, string], termini: {} },
			};
			const baseData = (id: string, name: string, provider: PublicCity) =>
				({
					lang: locale,
					providerId: provider.id,
					provider,
					schedule: {
						date: '2026-12-26',
						routes: provider.id === 'edmonton' ? edmontonRoutes : stmRoutes,
						stops: [],
					},
					seed: { id, name },
					outsideCurrentTimetable: false,
					frameLive: false,
					scheduleOnly: false,
					realTime: true,
					hasAlerts: true,
					mainStops: [],
					mapPicture: null,
					stopNames: {},
					stopCodes: {},
					directionHeadsigns: {},
					predictionHeadsigns: {},
					record: null,
					trips: null,
					capture: null,
				}) as unknown as ComponentProps<typeof LinePage>['data'];

			const partner = render(LinePage, {
				props: { data: baseData('201', '201 · Downtown Edmonton Loop', state.edmonton) },
				context: directoryContext(edmontonRoutes, state.edmonton, locale, patterns),
			});
			expect(partner.container.querySelector('.screen-subtitle')).toHaveTextContent(
				locale === 'fr'
					? 'St. Albert Transit · de St. Albert Centre à Downtown'
					: 'St. Albert Transit · St. Albert Centre to Downtown',
			);
			partner.unmount();

			const ets = render(LinePage, {
				props: { data: baseData('610', '610 · O’Leary - Lago Lindo', state.edmonton) },
				context: directoryContext(edmontonRoutes, state.edmonton, locale, patterns),
			});
			expect(ets.container.querySelector('.screen-subtitle')).not.toHaveTextContent(
				/Edmonton Transit Service|ETS/u,
			);
			ets.unmount();

			state.provider = state.stm;
			const single = render(LinePage, {
				props: { data: baseData('24', '24 · Sherbrooke', state.stm) },
				context: directoryContext(stmRoutes, state.stm, locale),
			});
			expect(single.container.querySelector('.screen-subtitle')).toBeNull();
		},
	);

	it.each(['en', 'fr'] as const)(
		'2. puts the partner company first in record and schedule line rows and filters by it (%s)',
		(locale) => {
			state.locale = locale;
			state.provider = state.edmonton;
			const prefix = locale === 'fr' ? '/fr' : '';
			const patterns = {
				'201': { ends: ['St. Albert Centre', 'Downtown'] as [string, string], termini: {} },
			};
			const ctx = directoryContext(edmontonRoutes, state.edmonton, locale, patterns);

			const dates = {
				start_date: '2026-12-20',
				end_date: '2026-12-26',
				days_included: ['2026-12-26'],
				days_measured: ['2026-12-26'],
				days_not_measured: [],
			};
			const cell = (line: string) => ({
				key: { line },
				state: 'measured' as const,
				state_text: { en: 'Measured', fr: 'Mesuré' },
				value: { on_time: 0.85, late: 0.1, trips_run_share: 0.98 },
				evidence: {
					...dates,
					counts: {
						classified: 300,
						on_time: 255,
						late: 30,
						observed_trips: 50,
						ran: 49,
						scheduled: 50,
					},
				},
			});
			const series = {
				kind: 'answer' as const,
				answer: {
					form: 'series' as const,
					state: 'measured' as const,
					state_text: { en: 'Measured', fr: 'Mesuré' },
					value: {},
					coverage_note: null,
					info: [
						{ id: 'on_time', minimum_sample: 30, ranking_floors: { line: { classified: 100 } } },
					],
					evidence: { ...dates, counts: {} },
					cells: ['201', '610', 'F610'].map(cell),
				},
			};

			state.url = new URL(`https://transitstats.ca${prefix}/lines?provider=edmonton`);
			const recordList = render(LinesRecordFinder, {
				props: {
					locale,
					url: state.url,
					routes: edmontonRoutes,
					provider: state.edmonton,
					sort: { key: 'line', direction: 'asc' },
					setSort: vi.fn(),
					setQuery: vi.fn(),
					record: {
						city: parseCityId('edmonton'),
						period: { from: '2026-12-20', to: '2026-12-26', grain: 'week', preset: '7d' },
						punctuality: series,
						trips: series,
					} as unknown as ComponentProps<typeof LinesRecordFinder>['record'],
				},
				context: ctx,
			});
			expect(recordList.container.querySelector('.screen-subtitle')?.textContent).toContain('ETS');
			expect(recordList.container).toHaveTextContent('St. Albert Transit');
			expect(recordList.container).toHaveTextContent('Fort Saskatchewan Transit');
			expect(recordList.container).not.toHaveTextContent('Edmonton Transit Service');
			recordList.unmount();

			// Schedule (Day 1) list and filtering by company name.
			const filteredUrl = new URL(
				`https://transitstats.ca${prefix}/lines?provider=edmonton&q=St.+Albert`,
			);
			const scheduleList = render(LinesScheduleFinder, {
				props: {
					locale,
					url: filteredUrl,
					routes: edmontonRoutes,
					provider: state.edmonton,
					setQuery: vi.fn(),
				},
				context: ctx,
			});
			const links = [
				...scheduleList.container.querySelectorAll<HTMLAnchorElement>('a[href*="/lines/"]'),
			].map((link) => link.getAttribute('href'));
			expect([...new Set(links)]).toEqual([`${prefix}/lines/201?provider=edmonton&frameMode=live`]);
			expect(scheduleList.container).toHaveTextContent('St. Albert Transit');
			expect(scheduleList.container).not.toHaveTextContent('Edmonton Transit Service');
			scheduleList.unmount();

			// Single-agency network stays untouched.
			state.provider = state.stm;
			const stmList = render(LinesScheduleFinder, {
				props: {
					locale,
					url: new URL(`https://transitstats.ca${prefix}/lines?provider=stm`),
					routes: stmRoutes,
					provider: state.stm,
					setQuery: vi.fn(),
				},
				context: directoryContext(stmRoutes, state.stm, locale),
			});
			expect(stmList.container).not.toHaveTextContent('Société de transport de Montréal');
		},
	);

	it.each(['en', 'fr'] as const)(
		'3. names the partner company only in the cancelled-trips sentence, keeping ETS on feed notices (%s)',
		(locale) => {
			state.locale = locale;
			state.provider = state.edmonton;
			const deliveryAnswer = {
				form: 'series',
				state: 'measured',
				state_text: { en: 'Measured', fr: 'Mesuré' },
				value: {},
				coverage_note: null,
				info: [],
				evidence: {
					start_date: '2026-12-20',
					end_date: '2026-12-26',
					days_included: ['2026-12-26'],
					days_measured: ['2026-12-26'],
					days_not_measured: [],
					counts: {},
				},
				cells: [
					{
						key: { departure: '08:00:00', direction: 0 },
						state: 'measured',
						state_text: { en: 'Measured', fr: 'Mesuré' },
						value: {},
						evidence: {
							counts: {
								scheduled: 40,
								ran: 34,
								cancelled: 4,
								missing: 2,
								eligible: 40,
								unconfirmed: 0,
							},
						},
					},
				],
			} as unknown as RecordAnswer;
			const ctx = directoryContext(edmontonRoutes, state.edmonton, locale);

			const partner = render(LineRecordReadings, {
				props: {
					answer: deliveryAnswer,
					section: 'delivery',
					locale,
					title: 'Delivery',
					headsigns: { 0: 'Downtown' },
					url: new URL('https://transitstats.ca/lines/201?provider=edmonton'),
					line: '201',
					city: 'edmonton',
					stopNames: {},
					operator: 'ETS',
				},
				context: ctx,
			});
			expect(partner.container).toHaveTextContent(
				locale === 'fr' ? '4 annulés par St. Albert Transit' : '4 cancelled by St. Albert Transit',
			);
			partner.unmount();

			const ets = render(LineRecordReadings, {
				props: {
					answer: deliveryAnswer,
					section: 'delivery',
					locale,
					title: 'Delivery',
					headsigns: { 0: 'North' },
					url: new URL('https://transitstats.ca/lines/610?provider=edmonton'),
					line: '610',
					city: 'edmonton',
					stopNames: {},
					operator: 'ETS',
				},
				context: ctx,
			});
			expect(ets.container).toHaveTextContent(
				locale === 'fr' ? '4 annulés par ETS' : '4 cancelled by ETS',
			);
			expect(ets.container).not.toHaveTextContent('Edmonton Transit Service');
			ets.unmount();

			// Single-agency network keeps its declared French form ("par la STM").
			state.provider = state.stm;
			const stmDelivery = render(LineRecordReadings, {
				props: {
					answer: deliveryAnswer,
					section: 'delivery',
					locale,
					title: 'Delivery',
					headsigns: { 0: 'Est' },
					url: new URL('https://transitstats.ca/lines/24?provider=stm'),
					line: '24',
					city: 'stm',
					stopNames: {},
					operator: 'STM',
				},
				context: directoryContext(stmRoutes, state.stm, locale),
			});
			expect(stmDelivery.container).toHaveTextContent(
				locale === 'fr' ? '4 annulés par la STM' : '4 cancelled by STM',
			);
			stmDelivery.unmount();
			state.provider = state.edmonton;

			// Alerts notice still names the feed publisher (ETS), not St. Albert Transit.
			const alertsAnswer = {
				form: 'measure',
				state: 'not_tracked',
				state_text: { en: 'Not tracked', fr: 'Non suivi' },
				value: {},
				coverage_note: null,
				info: [],
				evidence: {
					start_date: '2026-12-20',
					end_date: '2026-12-26',
					days_included: ['2026-12-26'],
					days_measured: ['2026-12-26'],
					days_not_measured: [],
					counts: {},
				},
			} as unknown as RecordAnswer;
			const alerts = render(LineRecordReadings, {
				props: {
					answer: alertsAnswer,
					section: 'alerts',
					locale,
					title: 'Alerts',
					headsigns: {},
					url: new URL('https://transitstats.ca/lines/201?provider=edmonton'),
					line: '201',
					city: 'edmonton',
					stopNames: {},
					operator: 'ETS',
				},
				context: ctx,
			});
			expect(alerts.container).toHaveTextContent('ETS');
			expect(alerts.container).not.toHaveTextContent('St. Albert Transit');
		},
	);

	it.each(['en', 'fr'] as const)(
		'4. shows the line’s company in the vehicle page subtitle in both live and record views (%s)',
		async (locale) => {
			state.locale = locale;
			state.provider = state.edmonton;
			const prefix = locale === 'fr' ? '/fr' : '';
			const generated = '2026-12-27T17:59:50Z';
			const manifest = ManifestSchema.parse({
				provider: 'edmonton',
				display_name: 'ETS',
				bbox: [],
				attribution: '',
				dataset_version: 'edmonton',
				labels: {},
				surfaces: [],
				capabilities: { live_map: 'enabled' },
				files: { live: { generated_utc: generated, ttl_s: 30 } },
			});
			const ctx = directoryContext(edmontonRoutes, state.edmonton, locale);

			// Live view: vehicle running on St. Albert Transit line 201.
			const reported = new Date(NOW - 5_000).toISOString();
			const vehicle = {
				id: '9001',
				route: '201',
				trip: 'T1',
				direction_id: 0,
				lat: 53.54,
				lon: -113.49,
				bearing: null,
				speed_kmh: null,
				status: 'on_time' as const,
				delay_min: 0,
				occupancy: null,
				next_stop: null,
				updated_utc: reported,
				reported_utc: reported,
			};
			state.createLiveStore.mockReturnValue({
				start: vi.fn(),
				stop: vi.fn(),
				setTripScope: vi.fn(),
				familyStates: {
					vehicles: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
					trips: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
				},
				vehicles: { generated_utc: reported, vehicles: [vehicle] },
				trips: null,
				index: {
					byVehicleId: new Map([['9001', vehicle]]),
					byTripId: new Map([['T1', { id: 'T1', route: '201', stops: [] }]]),
				},
			});
			state.url = new URL(
				`https://transitstats.ca${prefix}/vehicle/9001?provider=edmonton&frameMode=live`,
			);
			const liveView = render(VehiclePage, {
				props: {
					data: {
						city: parseCityId('edmonton'),
						id: vehicleIdSchema().parse('9001'),
						mode: 'live',
						period: { from: '2026-12-20', to: '2026-12-26', grain: 'week', preset: '7d' },
						sections: [],
						v1: { manifest },
						provider: state.edmonton,
						seoTitle: 'Vehicle 9001',
					} as unknown as ComponentProps<typeof VehiclePage>['data'],
				},
				context: ctx,
			});
			await vi.waitFor(() =>
				expect(liveView.container.querySelector('.screen-subtitle')).toHaveTextContent(
					locale === 'fr'
						? 'St. Albert Transit, sur la ligne 201 en ce moment'
						: 'St. Albert Transit, on line 201 now',
				),
			);
			liveView.unmount();

			// Record view: vehicle mostly on line 201 vs mostly on ETS line 610.
			const recordData = (lineId: string) =>
				({
					city: parseCityId('edmonton'),
					id: vehicleIdSchema().parse('9001'),
					mode: 'record',
					period: { from: '2026-12-20', to: '2026-12-26', grain: 'week', preset: '7d' },
					sections: [
						{
							section: 'service',
							answer: Promise.resolve({ kind: 'unconfigured' }),
						},
						{
							section: 'lines',
							answer: Promise.resolve({
								kind: 'answer',
								answer: {
									form: 'series',
									state: 'measured',
									state_text: { en: 'Measured', fr: 'Mesuré' },
									value: {},
									coverage_note: null,
									info: [],
									evidence: {
										start_date: '2026-12-20',
										end_date: '2026-12-26',
										days_included: ['2026-12-26'],
										days_measured: ['2026-12-26'],
										days_not_measured: [],
										counts: {},
									},
									cells: [
										{
											key: { line: lineId },
											state: 'measured',
											state_text: { en: 'Measured', fr: 'Mesuré' },
											value: { vehicle_trips_run: 14 },
											evidence: { counts: { trips_run: 14 } },
										},
									],
								},
							}),
						},
					],
					v1: null,
					provider: state.edmonton,
					seoTitle: 'Vehicle 9001',
				}) as unknown as ComponentProps<typeof VehiclePage>['data'];

			state.url = new URL(
				`https://transitstats.ca${prefix}/vehicle/9001?provider=edmonton&frameMode=record`,
			);
			const partnerRecord = render(VehiclePage, {
				props: { data: recordData('201') },
				context: ctx,
			});
			await vi.waitFor(() =>
				expect(partnerRecord.container.querySelector('.screen-subtitle')).toHaveTextContent(
					locale === 'fr'
						? 'St. Albert Transit, surtout sur la ligne 201 Downtown Edmonton Loop'
						: 'St. Albert Transit, mostly on line 201 Downtown Edmonton Loop',
				),
			);
			partnerRecord.unmount();

			const etsRecord = render(VehiclePage, {
				props: { data: recordData('610') },
				context: ctx,
			});
			await vi.waitFor(() =>
				expect(etsRecord.container.querySelector('.screen-subtitle')).toHaveTextContent(
					locale === 'fr'
						? 'ETS, surtout sur la ligne 610 O’Leary - Lago Lindo'
						: 'ETS, mostly on line 610 O’Leary - Lago Lindo',
				),
			);
			expect(etsRecord.container.querySelector('.screen-subtitle')).not.toHaveTextContent(
				'Edmonton Transit Service',
			);
		},
	);

	it.each(['en', 'fr'] as const)(
		'5. names the partner company with the line in the live citation while keeping ETS as the source (%s)',
		async (locale) => {
			state.locale = locale;
			state.provider = state.edmonton;
			const prefix = locale === 'fr' ? '/fr' : '';
			const at = new Date(NOW - 10_000).toISOString();
			const capture = {
				version: 2,
				city: 'edmonton',
				published_at: at,
				stable_vehicle_ids: true,
				feeds: {
					vehicle_positions: {
						family: 'vehicle_positions',
						captured_at: at,
						source_at: at,
						fresh_for_seconds: 60,
						source_lag_seconds: 0,
						read_failed: false,
					},
				},
				vehicle_positions: [],
				alerts: [],
			};
			const heading = createRawSnippet(() => ({ render: () => '<h1>Line 201</h1>' }));
			const ctx = directoryContext(edmontonRoutes, state.edmonton, locale);

			const view = render(LineLive, {
				props: {
					heading,
					line: '201' as ComponentProps<typeof LineLive>['line'],
					name: '201 · Downtown Edmonton Loop',
					city: parseCityId('edmonton'),
					locale,
					url: new URL(
						`https://transitstats.ca${prefix}/lines/201?provider=edmonton&frameMode=live`,
					),
					operator: 'ETS',
					timeZone: 'America/Edmonton',
					scheduleOnly: false,
					tracksVehicles: true,
					hasAlerts: true,
					mainStops: [],
					realTime: true,
					mapPicture: null,
					capture: capture as unknown as ComponentProps<typeof LineLive>['capture'],
					trips: null,
					record: null,
					stopNames: {},
					headsigns: {},
					predictionHeadsigns: {},
				},
				context: ctx,
			});

			// Open the Cite sheet to inspect the citation text rendered for the reader.
			const citeButton = screen.getByRole('button', {
				name: locale === 'fr' ? /Citer/u : /Cite/u,
			});
			citeButton.click();
			await tick();
			const dialog = screen.getByRole('dialog');
			expect(within(dialog).getByText(/St\. Albert Transit/u)).toBeVisible();
			expect(dialog).toHaveTextContent(
				locale === 'fr'
					? '201 · Downtown Edmonton Loop (St. Albert Transit) · Positions des véhicules · Source : ETS'
					: '201 · Downtown Edmonton Loop (St. Albert Transit) · Vehicle positions · Source: ETS',
			);
			// The About live figures card still credits ETS as the feed publisher.
			expect(view.container).toHaveTextContent(
				locale === 'fr'
					? 'Flux GTFS-Realtime publiés par ETS.'
					: 'GTFS-Realtime feeds published by ETS.',
			);
			view.unmount();

			// ETS line keeps the existing citation format without duplicating the source.
			render(LineLive, {
				props: {
					heading,
					line: '610' as ComponentProps<typeof LineLive>['line'],
					name: '610 · O’Leary - Lago Lindo',
					city: parseCityId('edmonton'),
					locale,
					url: new URL(
						`https://transitstats.ca${prefix}/lines/610?provider=edmonton&frameMode=live`,
					),
					operator: 'ETS',
					timeZone: 'America/Edmonton',
					scheduleOnly: false,
					tracksVehicles: true,
					hasAlerts: true,
					mainStops: [],
					realTime: true,
					mapPicture: null,
					capture: capture as unknown as ComponentProps<typeof LineLive>['capture'],
					trips: null,
					record: null,
					stopNames: {},
					headsigns: {},
					predictionHeadsigns: {},
				},
				context: ctx,
			});
			screen.getByRole('button', { name: locale === 'fr' ? /Citer/u : /Cite/u }).click();
			await tick();
			const etsDialog = screen.getByRole('dialog');
			expect(etsDialog).toHaveTextContent(
				locale === 'fr'
					? '610 · O’Leary - Lago Lindo · Positions des véhicules · ETS'
					: '610 · O’Leary - Lago Lindo · Vehicle positions · ETS',
			);
			expect(etsDialog).not.toHaveTextContent(/Edmonton Transit Service|Source/u);
		},
	);
});
