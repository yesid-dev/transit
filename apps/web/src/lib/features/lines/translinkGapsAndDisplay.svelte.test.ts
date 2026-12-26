import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createRawSnippet } from 'svelte';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import type { CityId, LineId } from '#lib/live/captureSnapshot.ts';
import { providerSourceAttribution } from '#lib/i18n/providerAttribution.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import {
	agencyCapabilities,
	lineIsScheduleOnly,
	liveModeUnavailableNotice,
} from '#lib/site/providerCapabilities.ts';
import { hasOccupancy, lineLabel } from '#lib/site/transitDisplay.ts';
import { vehicleFrame } from '#lib/features/map/mapVehicleFrame.ts';
import OverviewLiveCard from '#lib/features/home/OverviewLiveCard.svelte';
import LineLive from './LineLive.svelte';
import LinesScheduleFinder from './LinesScheduleFinder.svelte';

const translinkYamlPath = resolve(process.cwd(), '../db/config/providers/translink.yaml');
const rawTranslink = parse(readFileSync(translinkYamlPath, 'utf8')) as {
	id: string;
	name: string;
	labels: PublicCity['labels'];
	timezone: string;
	default_locale: 'en' | 'fr';
	attribution: { en: string; fr: string };
	download_licence: NonNullable<PublicCity['download_licence']>;
	unpublished_vehicle_fields: string[];
	lines_without_live_data: PublicCity['lines_without_live_data'];
	overrides: { bounds: [number, number, number, number] };
};

const translinkProvider = {
	id: rawTranslink.id,
	name: rawTranslink.name,
	labels: rawTranslink.labels,
	timezone: rawTranslink.timezone,
	default_locale: rawTranslink.default_locale,
	attribution: rawTranslink.attribution.en,
	download_licence: rawTranslink.download_licence,
	inputs: {
		vehicle_positions: true,
		trip_updates: true,
		service_alerts: true,
		occupancy: false,
		stable_vehicle_ids: true,
	},
	unpublished_vehicle_fields: rawTranslink.unpublished_vehicle_fields,
	lines_without_live_data: rawTranslink.lines_without_live_data,
	bounds: rawTranslink.overrides.bounds,
	record_through: null,
} as unknown as PublicCity;

const translinkRoutes: RouteIndexEntry[] = [
	{ id: '10232', short: '002', long: 'Macdonald/Burrard Station', type: 3 },
	{ id: '30053', short: '', long: 'Expo Line', type: 1 },
	{ id: '30052', short: '', long: 'Millennium Line', type: 1 },
	{ id: '13686', short: '', long: 'Canada Line', type: 1 },
	{ id: '6771', short: '', long: 'SeaBus', type: 4 },
	{ id: '6770', short: 'WCE', long: 'West Coast Express', type: 2 },
	{ id: 'HD', short: 'HD', long: 'HandyDART', type: 715 },
];

vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transitstats.ca/lines?provider=translink'),
		get data() {
			return { provider: translinkProvider };
		},
		state: {},
	},
}));

const LIVE_NOTICE =
	'Some of the data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.';
const STATIC_NOTICE =
	'Route and arrival data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.';

describe('TransLink notices, gaps, crowding, line names and (0, 0) positions', () => {
	it.each(['en', 'fr'] as const)(
		'surfaces both exact TransLink notices without a click (%s)',
		(locale) => {
			const credit = providerSourceAttribution(translinkProvider, locale);
			expect(credit).toContain(LIVE_NOTICE);
			expect(credit).toContain(STATIC_NOTICE);
			expect(credit).toBe(`${LIVE_NOTICE} ${STATIC_NOTICE}`);
		},
	);

	it.each(['en', 'fr'] as const)(
		'explains schedule-only SkyTrain and SeaBus lines without 0% or failure wording (%s)',
		(locale) => {
			for (const route of [translinkRoutes[1]!, translinkRoutes[4]!]) {
				expect(lineIsScheduleOnly(translinkProvider, route.id, route.type ?? null)).toBe(true);
				const heading = createRawSnippet(() => ({
					render: () => `<h1>${route.long}</h1>`,
				}));
				const { container, unmount } = render(LineLive, {
					props: {
						heading,
						line: route.id as LineId,
						name: route.long ?? route.id,
						city: 'translink' as CityId,
						locale,
						url: new URL(
							`https://transitstats.ca/${locale === 'fr' ? 'fr/' : ''}lines/${route.id}?provider=translink&frameMode=live`,
						),
						operator: 'TransLink',
						timeZone: 'America/Vancouver',
						scheduleOnly: true,
						tracksVehicles: true,
						hasAlerts: true,
						mainStops: [],
						realTime: false,
						mapPicture: null,
						capture: null,
						trips: null,
						record: null,
						stopNames: {},
						headsigns: {},
						predictionHeadsigns: {},
					},
					context: new Map([
						[
							Symbol.for('transit.line-directory'),
							() =>
								createLineDirectory(translinkRoutes, {
									line: (id) => routeNameFallback(id, locale),
									locale,
								}),
						],
					]),
				});

				const text = container.textContent ?? '';
				expect(text).toContain(
					locale === 'fr'
						? 'Aucune donnée en direct pour cette ligne'
						: 'No live data for this line',
				);
				expect(text).toContain(
					locale === 'fr'
						? 'TransLink ne publie pas de flux en temps réel pour cette ligne.'
						: 'TransLink publishes no real-time feed for this line.',
				);
				expect(text).not.toMatch(/0\s*%/u);
				expect(text).not.toMatch(/no vehicle is reporting|no vehicles are reporting/iu);
				expect(text).not.toMatch(/aucun véhicule ne transmet sa position/iu);
				expect(text).not.toContain(route.id);
				unmount();
			}
		},
	);

	it.each([
		[1, 'SkyTrain'],
		[4, 'SeaBus'],
		[2, 'West Coast Express'],
	] as const)(
		'shows Overview live mode notice for non-bus mode %i (%s) in both languages',
		(routeType, label) => {
			for (const locale of ['en', 'fr'] as const) {
				const modeNotice = liveModeUnavailableNotice(translinkProvider, routeType, locale);
				expect(modeNotice).toBeDefined();
				expect(modeNotice?.short).toContain(label);

				const { container, unmount } = render(OverviewLiveCard, {
					props: {
						locale,
						manifest: null,
						alertsAvailable: true,
						operator: 'TransLink',
						operatorOf: 'de TransLink',
						link: (path: string) => path,
						routeType,
						modeNotice,
					},
				});

				const text = container.textContent ?? '';
				expect(text).toContain(modeNotice!.short);
				expect(text).toContain(modeNotice!.long);
				expect(text).not.toMatch(/0\s*%/u);
				expect(text).not.toMatch(/no vehicle|aucun véhicule/iu);
				unmount();
			}
		},
	);

	it('marks crowding as not published so no crowding figure can appear', () => {
		expect(hasOccupancy(translinkProvider.inputs.occupancy, [])).toBe(false);
		for (const locale of ['en', 'fr'] as const) {
			const caps = agencyCapabilities(translinkProvider, locale);
			const crowding = caps.find((item) => item.key === 'occupancy');
			expect(crowding?.state).toBe('not_published');
			expect(lineIsScheduleOnly(translinkProvider, '10232', 3)).toBe(false);
			expect(lineIsScheduleOnly(translinkProvider, '6770', 2)).toBe(true);
			expect(lineIsScheduleOnly(translinkProvider, 'HD', 715)).toBe(true);
		}
	});

	it.each(['en', 'fr'] as const)(
		'shows public line short names and line names without exposing internal IDs (%s)',
		(locale) => {
			expect(lineLabel('10232', translinkRoutes)).toBe('002');
			expect(lineLabel('30053', translinkRoutes)).toBe('Expo Line');
			expect(lineLabel('6771', translinkRoutes)).toBe('SeaBus');
			expect(lineLabel('6770', translinkRoutes)).toBe('WCE');

			const { container, unmount } = render(LinesScheduleFinder, {
				props: {
					locale,
					url: new URL(
						`https://transitstats.ca/${locale === 'fr' ? 'fr/' : ''}lines?provider=translink`,
					),
					routes: translinkRoutes,
					provider: translinkProvider,
					setQuery: vi.fn(),
				},
				context: new Map([
					[
						Symbol.for('transit.line-directory'),
						() =>
							createLineDirectory(translinkRoutes, {
								line: (id) => routeNameFallback(id, locale),
								locale,
							}),
					],
				]),
			});

			const visible = container.textContent ?? '';
			expect(visible).toContain('002');
			expect(visible).toContain('Macdonald/Burrard Station');
			expect(visible).toContain('Expo Line');
			expect(visible).toContain('Millennium Line');
			expect(visible).toContain('Canada Line');
			expect(visible).toContain('SeaBus');
			expect(visible).toContain('WCE');
			expect(visible).not.toContain('10232');
			expect(visible).not.toContain('30053');
			expect(visible).not.toContain('30052');
			expect(visible).not.toContain('13686');
			expect(visible).not.toContain('6771');
			expect(visible).not.toContain('6770');
			expect(screen.getAllByText('Expo Line').length).toBeGreaterThan(0);
			unmount();
		},
	);

	it('ignores (0, 0) positions when framing the Vancouver live map', () => {
		const bounds = rawTranslink.overrides.bounds;
		const vancouverBuses = Array.from({ length: 25 }, (_, i) => ({
			lon: -123.15 + i * 0.005,
			lat: 49.22 + i * 0.002,
		}));
		const onlyNullIsland = Array.from({ length: 30 }, () => ({ lon: 0, lat: 0 }));
		expect(vehicleFrame(onlyNullIsland, bounds)).toBeNull();

		const cleanFrame = vehicleFrame(vancouverBuses, bounds);
		const mixedFrame = vehicleFrame([...vancouverBuses, ...onlyNullIsland], bounds);
		expect(cleanFrame).not.toBeNull();
		expect(mixedFrame).toEqual(cleanFrame);
		expect(mixedFrame![0]).toBeGreaterThanOrEqual(bounds[0]);
		expect(mixedFrame![2]).toBeLessThanOrEqual(bounds[2]);
	});
});
