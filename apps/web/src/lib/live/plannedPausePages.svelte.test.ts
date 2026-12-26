import { cleanup, render, screen } from '@testing-library/svelte';
import { createRawSnippet, tick, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from '$app/state';
import AlertsScreen from '#lib/features/alerts/AlertsScreen.svelte';
import DataHealthLive from '#lib/features/health/DataHealthLive.svelte';
import OverviewLiveCard from '#lib/features/home/OverviewLiveCard.svelte';
import { liveSummary } from '#lib/features/home/liveSummary.ts';
import LineLive from '#lib/features/lines/LineLive.svelte';
import MapInView from '#lib/features/map/MapInView.svelte';
import type { MapReportModel } from '#lib/features/map/mapReports.ts';
import NetworkLive from '#lib/features/network/NetworkLive.svelte';
import StopLive from '#lib/features/stops/StopLive.svelte';
import VehicleFleet from '#lib/features/vehicles/VehicleFleet.svelte';
import VehicleLive from '#lib/features/vehicles/VehicleLive.svelte';
import DeparturePage from '../../routes/[[lang=locale]]/departure/[key]/+page.svelte';
import { fleetView } from '#lib/features/listing/addressState.ts';
import { observePhoneSwitch } from '#lib/features/record/__fixtures__/observePhoneSwitch.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { lineIdSchema, stopIdSchema, tripIdSchema, vehicleIdSchema } from '#lib/schemas/types.ts';
import { pausePlace } from '#lib/site/providerDisplay.ts';
import { healthFrom } from './__fixtures__/feedHealth.ts';
import { livePort } from './adapter/liveTransport.live.ts';
import { storeFeedHealth } from './feedHealth.ts';
import { pauseNotice } from './liveNotice.ts';
import { livePresentation } from './livePresentation.ts';
import { configureV1Runtime } from './runtime.ts';
import type { CaptureFeed, CaptureSnapshot, CaptureTripReport } from './captureSnapshot.ts';

const { createLiveStore, localeState } = vi.hoisted(() => ({
	createLiveStore: vi.fn(),
	localeState: { value: 'en' as 'en' | 'fr' },
}));

vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore,
}));

vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => localeState.value,
}));

vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transitstats.ca/?provider=translink&frameMode=live'),
		data: {
			provider: {
				id: 'translink',
				timezone: 'America/Vancouver',
				inputs: {
					vehicle_positions: true,
					trip_updates: true,
					service_alerts: true,
					stable_vehicle_ids: true,
				},
				labels: {
					en: { city: 'Metro Vancouver', operator: 'TransLink' },
					fr: { city: 'Grand Vancouver', operator: 'TransLink', city_of: 'du Grand Vancouver' },
				},
				download_licence: { source: { en: 'TransLink', fr: 'de TransLink' } },
			},
		},
	},
}));

const CITY = parseCityId('translink');
const LINE = lineIdSchema().parse('99');
const STOP = stopIdSchema().parse('50001');
const VEHICLE = vehicleIdSchema().parse('9101');
const PAUSE = {
	from: '2026-12-26T02:00:00-07:00',
	until: '2026-12-26T04:00:00-07:00',
} as const;
// 2026-12-26 02:14 Vancouver time (BC stays at UTC-7 all year -> 09:14 UTC).
const DURING_PAUSE = Date.parse('2026-12-26T09:14:00Z');
// 2026-12-26 04:05 Vancouver time -> right after the pause ends.
const AFTER_PAUSE = Date.parse('2026-12-26T11:05:00Z');
const BEFORE_PAUSE_CAPTURE = '2026-12-26T08:58:00Z';

const EXPECTED = {
	en: {
		message:
			'Live data for this network pauses from 2 to 4 a.m. Metro Vancouver time. It resumes at 4 a.m.',
		stamp: 'paused until 4 a.m. Metro Vancouver time',
		status: 'Paused until 4 a.m. Metro Vancouver time',
	},
	fr: {
		message:
			'Les données en direct de ce réseau font une pause de 2\u00a0h à 4\u00a0h, heure du Grand Vancouver. Elles reprennent à 4\u00a0h.',
		stamp: 'en pause jusqu’à 4\u00a0h, heure du Grand Vancouver',
		status: 'En pause jusqu’à 4\u00a0h, heure du Grand Vancouver',
	},
} as const;
const VANCOUVER_PLACE = pausePlace(page.data.provider);

const manifest = ManifestSchema.parse({
	provider: 'translink',
	display_name: 'TransLink',
	bbox: [-123.55, 48.95, -122.2, 49.55],
	attribution: '',
	dataset_version: 'test',
	labels: {},
	surfaces: [],
	capabilities: { live_map: 'enabled' },
	files: { live: { generated_utc: BEFORE_PAUSE_CAPTURE, ttl_s: 30 } },
});

function pausedFeed(
	family: CaptureFeed['family'],
	withPause = true,
	capturedAt: string | null = BEFORE_PAUSE_CAPTURE,
): CaptureFeed {
	return {
		family,
		captured_at: capturedAt,
		source_at: capturedAt,
		fresh_for_seconds: 450,
		source_lag_seconds: 60,
		read_failed: false,
		expected_every_seconds: family === 'alerts' ? 1200 : family === 'trip_updates' ? 300 : 150,
		...(withPause ? { paused: PAUSE } : {}),
	};
}

function pausedSnapshotWithoutReadings(): CaptureSnapshot {
	return {
		version: 2,
		city: CITY,
		published_at: new Date(DURING_PAUSE - 5_000).toISOString(),
		stable_vehicle_ids: true,
		feeds: {
			vehicle_positions: pausedFeed('vehicle_positions', true, null),
			trip_updates: pausedFeed('trip_updates', true, null),
			service_alerts: pausedFeed('alerts', true, null),
		},
		vehicle_positions: null,
		alerts: null,
		scheduled_now: null,
		non_responding: null,
		cancelled_now: null,
		non_responding_by_route: null,
		silent_trips: null,
		by_route_type: null,
		schedule: null,
	};
}

function pausedTripReportWithoutReadings(): CaptureTripReport {
	return {
		version: 2,
		city: CITY,
		feed: pausedFeed('trip_updates', true, null),
		trip_updates: [],
	};
}

function pausedSnapshot(withPause = true): CaptureSnapshot {
	return {
		version: 2,
		city: CITY,
		published_at: new Date(DURING_PAUSE - 5_000).toISOString(),
		stable_vehicle_ids: true,
		feeds: {
			vehicle_positions: pausedFeed('vehicle_positions', withPause),
			trip_updates: pausedFeed('trip_updates', withPause),
			service_alerts: pausedFeed('alerts', withPause),
		},
		vehicle_positions: [
			{
				id: vehicleIdSchema().parse('v1'),
				vehicle_id: VEHICLE,
				trip_id: tripIdSchema().parse('T1'),
				start_date: '20261226',
				start_time: '01:45:00',
				route_id: LINE,
				direction_id: 0,
				latitude: 49.26,
				longitude: -123.12,
				bearing: null,
				speed_mps: null,
				stop_id: STOP,
				stop_sequence: 1,
				status: null,
				occupancy: null,
				occupancy_percentage: null,
				observed_at: BEFORE_PAUSE_CAPTURE,
				delay: 60,
				route_type: 3,
			},
		],
		alerts: [],
		scheduled_now: null,
		non_responding: null,
		cancelled_now: null,
		non_responding_by_route: null,
		silent_trips: null,
		by_route_type: null,
		schedule: null,
	};
}

function pausedTripReport(withPause = true): CaptureTripReport {
	return {
		version: 2,
		city: CITY,
		feed: pausedFeed('trip_updates', withPause),
		trip_updates: [],
	};
}

const heading = createRawSnippet(() => ({ render: () => '<h1>Heading</h1>' }));

let nowMs = DURING_PAUSE;
let restoreRuntime: (() => void) | null = null;

beforeEach(() => {
	nowMs = DURING_PAUSE;
	localeState.value = 'en';
	vi.useFakeTimers();
	vi.setSystemTime(DURING_PAUSE);
	restoreRuntime = configureV1Runtime({
		clock: {
			get serverNow() {
				return nowMs;
			},
			noteServerEpochMs: () => {},
			subscribe: () => () => {},
		},
	});
});

afterEach(() => {
	cleanup();
	restoreRuntime?.();
	restoreRuntime = null;
	vi.useRealTimers();
});

describe.each(['en', 'fr'] as const)('Planned nightly pause across live screens (%s)', (locale) => {
	const expected = EXPECTED[locale];
	const snapshot = pausedSnapshot(true);
	const report = pausedTripReport(true);

	it('Line live says live data pauses and shows no late/unavailable fault', () => {
		render(LineLive, {
			props: {
				heading,
				line: LINE,
				name: '99 B-Line',
				city: CITY,
				locale,
				url: new URL('https://transitstats.ca/lines/99?provider=translink&frameMode=live'),
				operator: 'TransLink',
				timeZone: 'America/Vancouver',
				scheduleOnly: false,
				tracksVehicles: true,
				hasAlerts: true,
				mainStops: [{ id: STOP, name: 'Commercial-Broadway', code: '50001' }],
				realTime: true,
				mapPicture: null,
				capture: snapshot,
				trips: report,
				record: null,
				stopNames: { [STOP]: 'Commercial-Broadway' },
				headsigns: {},
				predictionHeadsigns: {},
			},
		});
		expect(
			screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
		).toBeGreaterThan(0);
		expect(document.body.textContent).not.toMatch(
			/Live data is late|Les données en direct sont en retard/iu,
		);
		expect(document.body.textContent).not.toMatch(
			/could not get current service alerts|n’a pas pu obtenir les avis/iu,
		);
	});

	it('Stop live says live data pauses instead of late or unavailable', () => {
		render(StopLive, {
			props: {
				heading,
				id: STOP,
				code: '50001',
				lines: [LINE],
				realTime: true,
				mapPicture: null,
				name: 'Commercial-Broadway',
				operator: 'TransLink',
				locale,
				city: CITY,
				url: new URL('https://transitstats.ca/stop/50001?provider=translink&frameMode=live'),
				timeZone: 'America/Vancouver',
				capture: snapshot,
				trips: report,
				scheduleOnly: false,
				tripUpdatesPublished: true,
				hasAlerts: true,
			},
		});
		expect(
			screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
		).toBeGreaterThan(0);
		expect(document.body.textContent).not.toMatch(
			/Live data is late|Les données en direct sont en retard/iu,
		);
	});

	it('Departure live says live data pauses instead of no live data today', () => {
		Object.assign(page, {
			url: new URL('https://transitstats.ca/departure/99-0-0215?provider=translink&frameMode=live'),
		});
		render(DeparturePage, {
			props: {
				data: {
					confirming: undefined,
					identity: { line: LINE, direction: 0, departure: '02:15:00' },
					seoTitle: 'Line 99, 02:15 departure',
					lineMissing: false,
					realTime: true,
					lang: locale,
					city: CITY,
					period: null,
					day: '2026-12-26',
					fallbackDay: '2026-12-26',
					mode: 'live',
					mapPicture: null,
					headsigns: {},
					stopNames: {},
					stopCodes: {},
					sections: [],
					livePauseFeed: {
						feed: snapshot.feeds.vehicle_positions!,
						publishedAt: snapshot.published_at,
					},
					liveTrips: { trips: [], selected: null },
					v1: null,
					provider: page.data.provider,
				} as unknown as ComponentProps<typeof DeparturePage>['data'],
			},
		});
		expect(
			screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
		).toBeGreaterThan(0);
		expect(document.body.textContent).not.toMatch(
			/No live data for this departure today|Aucune donnée en direct pour ce départ/iu,
		);
	});

	it('Network live says live data pauses without counting stale vehicles', () => {
		render(NetworkLive, {
			props: {
				capture: snapshot,
				subject: 'TransLink, Metro Vancouver',
				operator: 'TransLink',
				healthLink: '/status?provider=translink&frameMode=live',
				locale,
				city: CITY,
				schedule: null,
				url: new URL('https://transitstats.ca/network?provider=translink&frameMode=live'),
			},
		});
		expect(
			screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
		).toBeGreaterThan(0);
		expect(document.body.textContent).not.toMatch(/reporting now|transmettent leur position/iu);
		expect(document.body.textContent).not.toMatch(
			/Live data is late|Les données en direct sont en retard/iu,
		);
	});

	it('Status live says feeds are paused until local resume time instead of Late', () => {
		render(DataHealthLive, {
			props: {
				city: CITY,
				capture: snapshot,
				subject: 'TransLink, Metro Vancouver',
				operator: 'TransLink',
				locale,
			},
		});
		expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
		expect(
			screen.getAllByText(expected.status, { collapseWhitespace: false }).length,
		).toBeGreaterThanOrEqual(3);
		expect(document.body.textContent).not.toMatch(/Late:|En retard\u00a0:/iu);
	});

	it('Alerts live says live data pauses instead of could not get service alerts', () => {
		render(AlertsScreen, {
			props: {
				locale,
				data: {
					mode: 'live',
					period: null,
					downloadPeriod: null,
					tracked: true,
					city: CITY,
					timeZone: 'America/Vancouver',
					cityName: 'Metro Vancouver',
					operator: 'TransLink',
					operatorOf: 'de TransLink',
					capture: snapshot,
					sections: [],
				},
			},
		});
		expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
		expect(document.body.textContent).not.toMatch(
			/could not get current service alerts|n’a pas pu obtenir les avis/iu,
		);
	});

	it('Map in-view panel shows the pause message without counting stale vehicles', () => {
		const paused = pauseNotice(
			[healthFrom({ state: 'paused', pause: PAUSE })],
			locale,
			VANCOUVER_PLACE,
		);
		render(MapInView, {
			props: {
				view: {
					kind: 'ready',
					model: {
						providerId: 'translink',
						providerName: 'TransLink',
						rows: [],
						inViewCount: 0,
						sourceHealth: null,
					} as unknown as MapReportModel,
				},
				locale,
				line: (id: string) => id,
				headsign: () => null,
				onselect: () => {},
				pauseNotice: paused,
			},
		});
		expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
		expect(document.querySelector('[data-slot="map-in-view-count"]')).toBeNull();
	});

	it('Vehicle detail and fleet live say live data pauses without counting stale vehicles', async () => {
		observePhoneSwitch(1024);
		localeState.value = locale;
		const pausedHealth = healthFrom({ state: 'paused', ageSeconds: 960, pause: PAUSE });
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			setTripScope: vi.fn(),
			familyStates: {
				vehicles: { phase: 'ready', health: pausedHealth },
				trips: { phase: 'ready', health: pausedHealth },
			},
			vehicles: { generated_utc: BEFORE_PAUSE_CAPTURE, vehicles: [] },
			trips: null,
			index: { byVehicleId: new Map(), byTripId: new Map() },
		});
		const detail = render(VehicleLive, {
			props: {
				manifest,
				timeZone: 'America/Vancouver',
				id: VEHICLE,
				locale,
				url: new URL('https://transitstats.ca/vehicle/9101?provider=translink&frameMode=live'),
				city: CITY,
				operator: 'TransLink',
			},
		});
		await tick();
		expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
		expect(document.body.textContent).not.toMatch(
			/Not reporting now|Ne se signale pas en ce moment/iu,
		);
		detail.unmount();

		Object.assign(page, {
			url: new URL('https://transitstats.ca/vehicles?provider=translink&frameMode=live'),
		});
		render(VehicleFleet, {
			props: {
				data: {
					city: CITY,
					mode: 'live',
					seoTitle: 'Vehicles',
					view: fleetView(new URLSearchParams()),
					v1: { manifest },
					provider: page.data.provider,
				} as unknown as ComponentProps<typeof VehicleFleet>['data'],
			},
		});
		await tick();
		expect(
			screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
		).toBeGreaterThan(0);
		expect(document.body.textContent).not.toMatch(/reporting now|transmettent leur position/iu);
	});
});

it('keeps today’s late wording when a feed fails right after the pause ends', () => {
	nowMs = AFTER_PAUSE;
	vi.setSystemTime(AFTER_PAUSE);
	const staleAfterPause = pausedSnapshot(true);
	render(NetworkLive, {
		props: {
			capture: staleAfterPause,
			subject: 'TransLink, Metro Vancouver',
			operator: 'TransLink',
			healthLink: '/status?provider=translink&frameMode=live',
			locale: 'en',
			city: CITY,
			schedule: null,
			url: new URL('https://transitstats.ca/network?provider=translink&frameMode=live'),
		},
	});
	expect(document.body.textContent).toMatch(/Live data is late/i);
	expect(document.body.textContent).not.toMatch(/pauses from 2 to 4 a\.m\./i);
});

describe.each(['en', 'fr'] as const)(
	'Planned nightly pause without any prior readings across every live screen (%s)',
	(locale) => {
		const expected = EXPECTED[locale];
		const emptySnapshot = pausedSnapshotWithoutReadings();
		const emptyReport = pausedTripReportWithoutReadings();

		it('projects Overview, Map, and Vehicle live stores cleanly and renders pause words on every screen', async () => {
			observePhoneSwitch(1024);
			localeState.value = locale;
			const captureFetch = vi.fn(async () => Response.json(emptySnapshot));
			const vehiclesPayload = await livePort.vehicles({ manifest, captureFetch });
			const tripsPayload = await livePort.trips({
				manifest,
				captureFetch,
				tripScope: { kind: 'vehicle', id: VEHICLE },
			});
			const alertsPayload = await livePort.alerts({ manifest, captureFetch });
			const summary = liveSummary(emptySnapshot, DURING_PAUSE);

			expect(vehiclesPayload.vehicles).toEqual([]);
			expect(tripsPayload.trips).toEqual({});
			expect(alertsPayload.alerts).toEqual([]);
			expect(summary.network.vehicles_in_service).toBe(0);

			const familyHealth = (
				payload: {
					generated_utc?: string | null;
					captureFeed?: CaptureFeed;
					capturePublishedAt?: string | null;
				} | null,
			) =>
				storeFeedHealth({
					payload,
					legacyCaptureLimitS: null,
					phase: 'ready',
					consecutiveFailures: 0,
					now: DURING_PAUSE,
					ttlS: 30,
					proxyCacheS: 5,
					staleTtlMultiplier: 3,
				});

			const vehiclesHealth = familyHealth(vehiclesPayload);
			const tripsHealth = familyHealth(tripsPayload);
			const networkHealth = familyHealth(summary.network);
			const alertsHealth = familyHealth(summary.alerts);
			expect(vehiclesHealth.state).toBe('paused');
			expect(tripsHealth.state).toBe('paused');
			expect(networkHealth.state).toBe('paused');
			expect(alertsHealth.state).toBe('paused');

			// 1. Overview
			createLiveStore.mockReturnValue({
				start: vi.fn(),
				stop: vi.fn(),
				familyStates: {
					network: { phase: 'ready', health: networkHealth },
					alerts: { phase: 'ready', health: alertsHealth },
				},
				network: summary.network,
				alerts: summary.alerts,
			});
			const overview = render(OverviewLiveCard, {
				props: {
					locale,
					manifest,
					alertsAvailable: true,
					operator: 'TransLink',
					link: (path: string) => path,
				},
			});
			await tick();
			expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
			expect(screen.getByText(expected.status, { collapseWhitespace: false })).toBeVisible();
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible|late|retard/iu);
			overview.unmount();

			// 2. Map presentation + in-view panel
			const mapPres = livePresentation({
				page: 'map',
				locale,
				place: VANCOUVER_PLACE,
				families: ['vehicles', 'alerts'],
				familyStates: {
					vehicles: { active: true, retainedGeneration: null, health: vehiclesHealth },
					alerts: { active: true, retainedGeneration: null, health: alertsHealth },
				},
			});
			expect(mapPres.bannerState).toBe('paused');
			expect(mapPres.notice.message).toBe(expected.message);
			expect(mapPres.stamp.paused).toBe(true);
			expect(mapPres.stamp.ageLabel).toBe(expected.stamp);
			const mapInView = render(MapInView, {
				props: {
					view: { kind: 'loading' },
					locale,
					line: (id: string) => id,
					headsign: () => null,
					onselect: () => {},
					pauseNotice: pauseNotice([vehiclesHealth], locale, VANCOUVER_PLACE),
				},
			});
			expect(screen.getByText(expected.message, { collapseWhitespace: false })).toBeVisible();
			mapInView.unmount();

			// 3. Line live
			const lineView = render(LineLive, {
				props: {
					heading,
					line: LINE,
					name: '99 B-Line',
					city: CITY,
					locale,
					url: new URL('https://transitstats.ca/lines/99?provider=translink&frameMode=live'),
					operator: 'TransLink',
					timeZone: 'America/Vancouver',
					scheduleOnly: false,
					tracksVehicles: true,
					hasAlerts: true,
					mainStops: [{ id: STOP, name: 'Commercial-Broadway', code: '50001' }],
					realTime: true,
					mapPicture: null,
					capture: emptySnapshot,
					trips: emptyReport,
					record: null,
					stopNames: { [STOP]: 'Commercial-Broadway' },
					headsigns: {},
					predictionHeadsigns: {},
				},
			});
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
			lineView.unmount();

			// 4. Stop live (both with empty paused trip report and when trips is null)
			for (const tripInput of [emptyReport, null] as const) {
				const stopView = render(StopLive, {
					props: {
						heading,
						id: STOP,
						code: '50001',
						lines: [LINE],
						realTime: true,
						mapPicture: null,
						name: 'Commercial-Broadway',
						operator: 'TransLink',
						locale,
						city: CITY,
						url: new URL('https://transitstats.ca/stop/50001?provider=translink&frameMode=live'),
						timeZone: 'America/Vancouver',
						capture: emptySnapshot,
						trips: tripInput,
						scheduleOnly: false,
						tripUpdatesPublished: true,
						hasAlerts: true,
					},
				});
				expect(
					screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
				).toBeGreaterThan(0);
				expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
				stopView.unmount();
			}

			// 5. Departure live
			Object.assign(page, {
				url: new URL(
					'https://transitstats.ca/departure/99-0-0215?provider=translink&frameMode=live',
				),
			});
			const depView = render(DeparturePage, {
				props: {
					data: {
						confirming: undefined,
						identity: { line: LINE, direction: 0, departure: '02:15:00' },
						seoTitle: 'Line 99, 02:15 departure',
						lineMissing: false,
						realTime: true,
						lang: locale,
						city: CITY,
						period: null,
						day: '2026-12-26',
						fallbackDay: '2026-12-26',
						mode: 'live',
						mapPicture: null,
						headsigns: {},
						stopNames: {},
						stopCodes: {},
						sections: [],
						livePauseFeed: {
							feed: summary.network.captureFeed!,
							publishedAt: summary.network.capturePublishedAt ?? null,
						},
						liveTrips: { trips: [], selected: null },
						v1: null,
						provider: page.data.provider,
					} as unknown as ComponentProps<typeof DeparturePage>['data'],
				},
			});
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(
				/unavailable|indisponible|no live data|aucune donnée en direct/iu,
			);
			depView.unmount();

			// 6. Vehicle detail and fleet live
			createLiveStore.mockReturnValue({
				start: vi.fn(),
				stop: vi.fn(),
				setTripScope: vi.fn(),
				familyStates: {
					vehicles: { phase: 'ready', health: vehiclesHealth },
					trips: { phase: 'ready', health: tripsHealth },
				},
				vehicles: vehiclesPayload,
				trips: tripsPayload,
				index: { byVehicleId: new Map(), byTripId: new Map() },
			});
			const detail = render(VehicleLive, {
				props: {
					manifest,
					timeZone: 'America/Vancouver',
					id: VEHICLE,
					locale,
					url: new URL('https://transitstats.ca/vehicle/9101?provider=translink&frameMode=live'),
					city: CITY,
					operator: 'TransLink',
				},
			});
			await tick();
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
			detail.unmount();

			Object.assign(page, {
				url: new URL('https://transitstats.ca/vehicles?provider=translink&frameMode=live'),
			});
			const fleet = render(VehicleFleet, {
				props: {
					data: {
						city: CITY,
						mode: 'live',
						seoTitle: 'Vehicles',
						view: fleetView(new URLSearchParams()),
						v1: { manifest },
						provider: page.data.provider,
					} as unknown as ComponentProps<typeof VehicleFleet>['data'],
				},
			});
			await tick();
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
			fleet.unmount();

			// 7. Network live
			const netView = render(NetworkLive, {
				props: {
					capture: emptySnapshot,
					subject: 'TransLink, Metro Vancouver',
					operator: 'TransLink',
					healthLink: '/status?provider=translink&frameMode=live',
					locale,
					city: CITY,
					schedule: null,
					url: new URL('https://transitstats.ca/network?provider=translink&frameMode=live'),
				},
			});
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
			netView.unmount();

			// 8. Status live
			const statusView = render(DataHealthLive, {
				props: {
					city: CITY,
					capture: emptySnapshot,
					subject: 'TransLink, Metro Vancouver',
					operator: 'TransLink',
					locale,
				},
			});
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(
				screen.getAllByText(expected.status, { collapseWhitespace: false }).length,
			).toBeGreaterThanOrEqual(3);
			expect(document.body.textContent).not.toMatch(
				/unavailable|indisponible|no live data|aucune donnée en direct/iu,
			);
			statusView.unmount();

			// 9. Alerts live
			const alertsView = render(AlertsScreen, {
				props: {
					locale,
					data: {
						mode: 'live',
						period: null,
						downloadPeriod: null,
						tracked: true,
						city: CITY,
						timeZone: 'America/Vancouver',
						cityName: 'Metro Vancouver',
						operator: 'TransLink',
						operatorOf: 'de TransLink',
						capture: emptySnapshot,
						sections: [],
					},
				},
			});
			expect(
				screen.getAllByText(expected.message, { collapseWhitespace: false }).length,
			).toBeGreaterThan(0);
			expect(document.body.textContent).not.toMatch(/unavailable|indisponible/iu);
			alertsView.unmount();
		});
	},
);
