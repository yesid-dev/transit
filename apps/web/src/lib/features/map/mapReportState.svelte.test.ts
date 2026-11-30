import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyFilterState, type FilterState } from '#lib/filters/index.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { AlertsFile, RouteIndexEntry, Vehicle, VehiclesFile } from '#lib/schemas/index.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { LiveFamilyState } from '#lib/live/store.svelte.ts';
import { LiveVehicleSchema } from '#lib/schemas/vehicles.ts';
import { RECORD_LAYER_KEYS, recordLayerLabels } from './map.copy';
import type { NearMeOrigin } from './mapNearMeController.svelte';
import type { MapReportCamera } from './mapReportCamera';
import { MAP_REPORT_CSV_COLUMNS } from './mapReportsCsv';
import {
	createMapReportState,
	type MapReportCameraTarget,
	type MapReportFilterSource,
	type MapReportLiveSource,
	type MapReportNearMeSource,
	type MapReportSelectionSource,
} from './mapReportState.svelte';
import type { MapSelectionDetail } from './mapSelectionSession.svelte';
import type { RecordMapLayer } from './recordMap';

const NOW = Date.parse('2026-11-16T21:00:00Z');

const ROUTES_INDEX: RouteIndexEntry[] = [
	{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
	{ id: '80', short: '80', long: 'Avenue du Parc', type: 3 },
	{ id: '1', short: '1', long: 'Green Line', type: 1 },
];

const STOPS: SlimStopEntry[] = [
	{ id: 'stop-1', name: 'Sherbrooke / Saint-Denis', lat: 45.51, lon: -73.57 },
	{ id: 'stop-2', name: 'Sherbrooke / Berri', lat: 45.512, lon: -73.568 },
	{ id: 'stop-far', name: 'Airport', lat: 45.45, lon: -73.75 },
];

const ROUTE_DIRECTIONS: ScheduleEdition['route_directions'] = {
	'24': [
		{ dir: 0, headsign: 'Est', stops: [{ id: 'stop-1', seq: 1 }] },
		{ dir: 1, headsign: 'Ouest', stops: [{ id: 'stop-2', seq: 1 }] },
	],
	'80': [
		{ dir: 0, headsign: 'Nord A', stops: [{ id: 'stop-1', seq: 1 }] },
		{ dir: 0, headsign: 'Nord B', stops: [{ id: 'stop-2', seq: 1 }] },
	],
};

/** Pixel projection: x = (lon + 74) * 1000, y = (46 - lat) * 1000 on 1000x1000 canvas. */
const CAMERA: MapReportCamera = {
	center: [-73.57, 45.51],
	zoom: 12,
	bearing: 0,
	pitch: 0,
	width: 1000,
	height: 1000,
	bbox: { west: -74, south: 45, east: -73, north: 46 },
	project: ([lon, lat]) => ({ x: (lon + 74) * 1000, y: (46 - lat) * 1000 }),
};

function makeVehicle(overrides: Record<string, unknown> = {}): Vehicle {
	return LiveVehicleSchema.parse({
		id: 'veh-1',
		lat: 45.51,
		lon: -73.57,
		status: 'on_time',
		updated_utc: '2026-11-16T20:59:30Z',
		reported_utc: '2026-11-16T20:59:20Z',
		route: '24',
		direction_id: 0,
		trip: 'trip-24-1',
		next_stop: 'stop-1',
		delay_min: 0,
		...overrides,
	});
}

function makeVehiclesFile(vehicles: Vehicle[]): VehiclesFile {
	return {
		generated_utc: '2026-11-16T20:59:40Z',
		publish_generation_id: 'gen-1',
		methodology_version: 'm1',
		vehicles,
	} as unknown as VehiclesFile;
}

function liveHealth(overrides: Partial<LiveFamilyState['health']> = {}): LiveFamilyState['health'] {
	return {
		ageSource: null,
		ageTimestamp: null,
		state: 'live',
		ageSeconds: 20,
		isStale: false,
		retained: true,
		notice: null,
		...overrides,
	};
}

function setup(
	options: {
		locale?: Locale;
		vehicles?: Vehicle[] | null;
		alerts?: AlertsFile | null;
		scheduledRouteIds?: string[];
		alertVehicleIds?: Set<string>;
		filter?: FilterState;
		recordLayer?: RecordMapLayer;
		nearMeOpen?: boolean;
		nearMeOrigin?: NearMeOrigin | null;
		detail?: MapSelectionDetail | null;
		camera?: MapReportCamera | null;
	} = {},
) {
	const locale = options.locale ?? 'en';
	let vehiclesFile = $state<VehiclesFile | null>(
		options.vehicles === null ? null : makeVehiclesFile(options.vehicles ?? [makeVehicle()]),
	);
	let vehiclesHealth = $state<LiveFamilyState['health']>(liveHealth());
	const alertsFile = $state<AlertsFile | null>(options.alerts ?? null);
	const alertsPhase = $state<LiveFamilyState['phase']>('ready');
	const alertsHealth = $state<LiveFamilyState['health']>(liveHealth());
	let filter = $state<FilterState>(options.filter ?? emptyFilterState());
	let recordLayer = $state<RecordMapLayer>(options.recordLayer ?? 'live');
	const recordUrl = $state(new URL('http://localhost/map'));
	const scheduledRouteIds = $state<readonly string[]>(options.scheduledRouteIds ?? []);
	const alertVehicleIds = $state<ReadonlySet<string>>(options.alertVehicleIds ?? new Set());
	let detail = $state<MapSelectionDetail | null>(options.detail ?? null);
	let nearMeOpen = $state(options.nearMeOpen ?? false);
	let nearMeOrigin = $state<NearMeOrigin | null>(options.nearMeOrigin ?? null);

	const live: MapReportLiveSource = {
		get vehicles() {
			return vehiclesFile;
		},
		get alerts() {
			return alertsFile;
		},
		get sourceDate() {
			return '2026-11-16';
		},
		familyStates: {
			vehicles: {
				get health() {
					return vehiclesHealth;
				},
			},
			alerts: {
				get phase() {
					return alertsPhase;
				},
				get health() {
					return alertsHealth;
				},
			},
		},
	};
	const filters: MapReportFilterSource = {
		get effectiveFilter() {
			return filter;
		},
		store: {
			get state() {
				return filter;
			},
		},
		get recordUrl() {
			return recordUrl;
		},
		get recordLayer() {
			return recordLayer;
		},
		get isRecordLayer() {
			return recordLayer !== 'live';
		},
		recordOptions: RECORD_LAYER_KEYS.map((key) => ({
			key,
			label: recordLayerLabels[locale][key],
		})),
	};
	const selection: MapReportSelectionSource = {
		get scheduledRouteIds() {
			return scheduledRouteIds;
		},
		get alertVehicleIds() {
			return alertVehicleIds;
		},
		get stops() {
			return STOPS;
		},
		get routesIndex() {
			return ROUTES_INDEX;
		},
		get detail() {
			return detail;
		},
	};
	const nearMe: MapReportNearMeSource = {
		get open() {
			return nearMeOpen;
		},
		get origin() {
			return nearMeOrigin;
		},
	};

	const state = createMapReportState({
		locale,
		providerId: 'stm',
		providerName: 'STM',
		provider: null,
		attribution: 'STM Open Data',
		timeZone: 'America/Toronto',
		staleCutoffS: 150,
		serverNow: () => NOW,
		live,
		filters,
		selection,
		nearMe,
		routeDirections: () => ROUTE_DIRECTIONS,
	});

	if (options.camera !== undefined) {
		state.setCamera(options.camera);
	} else {
		state.setCamera(CAMERA);
	}

	return {
		state,
		setVehicles(next: Vehicle[] | null) {
			vehiclesFile = next === null ? null : makeVehiclesFile(next);
		},
		setVehiclesHealth(next: LiveFamilyState['health']) {
			vehiclesHealth = next;
		},
		setFilter(next: FilterState) {
			filter = next;
		},
		setRecordLayer(next: RecordMapLayer) {
			recordLayer = next;
		},
		setNearMe(open: boolean, origin: NearMeOrigin | null) {
			nearMeOpen = open;
			nearMeOrigin = origin;
		},
		setDetail(next: MapSelectionDetail | null) {
			detail = next;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('mapReportState', () => {
	it('derives in-view rows, excludes schedule-only lines, sorts deterministically, and filters rows', () => {
		const h = setup({
			scheduledRouteIds: ['1'],
			vehicles: [
				makeVehicle({ id: 'veh-ontime-b', status: 'on_time', delay_min: 0 }),
				makeVehicle({ id: 'veh-ontime-a', status: 'on_time', delay_min: 1 }),
				makeVehicle({ id: 'veh-late-low', status: 'late', delay_min: 3, route: '80' }),
				makeVehicle({
					id: 'veh-late-high',
					status: 'late',
					delay_min: 9,
					updated_utc: '2026-11-16T20:55:00Z',
					reported_utc: null,
				}),
				makeVehicle({ id: 'veh-early', status: 'early', delay_min: -2 }),
				makeVehicle({ id: 'veh-unknown', status: 'unknown', delay_min: null }),
				// Excluded because route 1 is schedule-only
				makeVehicle({ id: 'veh-metro', route: '1' }),
				// Excluded because coordinate projects outside 1000x1000 canvas
				makeVehicle({ id: 'veh-offscreen', lon: -75.0, lat: 45.51 }),
			],
		});

		expect(h.state.reportView.kind).toBe('ready');
		expect(h.state.inViewCount).toBe(6);
		expect(h.state.sortedRows.map((row) => row.vehicleId)).toEqual([
			'veh-late-high',
			'veh-late-low',
			'veh-early',
			'veh-ontime-a',
			'veh-ontime-b',
			'veh-unknown',
		]);
		expect(h.state.statusCounts).toEqual({
			late: 2,
			early: 1,
			on_time: 2,
			unknown: 1,
		});
		expect(h.state.vehiclesInViewForRoute('24')).toBe(5);
		expect(h.state.vehiclesInViewForRoute('80')).toBe(1);
		expect(h.state.vehiclesInViewForRoute('1')).toBe(0);

		expect(h.state.filterRows({ status: ['late'] }).map((r) => r.vehicleId)).toEqual([
			'veh-late-high',
			'veh-late-low',
		]);
		expect(h.state.filterRows({ routeId: '80' }).map((r) => r.vehicleId)).toEqual(['veh-late-low']);
		expect(h.state.filterRows({ onlyNoRecentPosition: true }).map((r) => r.vehicleId)).toEqual([
			'veh-late-high',
		]);
	});

	it('resolves unique direction headsigns and returns null when missing or ambiguous', () => {
		const h = setup();

		expect(h.state.headsign({ routeId: '24', directionId: 0 })).toBe('Est');
		expect(h.state.headsign({ routeId: '24', directionId: 1 })).toBe('Ouest');
		expect(h.state.headsign({ routeId: '80', directionId: 0 })).toBeNull();
		expect(h.state.headsign({ routeId: '24', directionId: null })).toBeNull();
		expect(h.state.headsign({ routeId: null, directionId: 0 })).toBeNull();
		expect(h.state.headsign({ routeId: '999', directionId: 0 })).toBeNull();
	});

	it('generates CSV export rows, header, href, and localized filename from ready report view', () => {
		const filter: FilterState = {
			...emptyFilterState(),
			routes: new Set(['24']),
			status: ['late'],
		};
		const h = setup({
			locale: 'fr',
			filter,
			vehicles: [
				makeVehicle({ id: '=V1', route: '24', status: 'late', delay_min: 6 }),
				makeVehicle({ id: 'veh-ignored', route: '80', status: 'on_time' }),
			],
		});

		const exported = h.state.exportCsv();
		expect(exported).not.toBeNull();
		expect(exported?.filename).toBe('map-reports-stm-fr.csv');
		expect(exported?.href.startsWith('data:text/csv;charset=utf-8,')).toBe(true);

		const lines = exported!.csv.split('\r\n');
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe(MAP_REPORT_CSV_COLUMNS.map((col) => `"${col}"`).join(','));
		// Spreadsheet-formula vehicle id is escaped with leading apostrophe and filters are serialized.
		expect(lines[1]).toContain(`"'=V1"`);
		expect(lines[1]).toContain(`"[""route:24"",""status:late""]"`);

		// When camera is unavailable, CSV export returns null.
		h.state.setCamera(null);
		expect(h.state.exportCsv()).toBeNull();
	});

	it('attaches to MapLibre moveend and debounced resize events and cleans up on detach', () => {
		vi.useFakeTimers();
		const h = setup({ camera: null });
		let centerLng = -73.57;
		const listeners = new Map<string, Set<() => void>>();
		const mapTarget: MapReportCameraTarget = {
			project: ([lon, lat]) => ({ x: (lon + 74) * 1000, y: (46 - lat) * 1000 }),
			_camera: {
				transform: {
					clone: () => ({
						locationToScreenPoint: ({ lng, lat }) => ({
							x: (lng + 74) * 1000,
							y: (46 - lat) * 1000,
						}),
					}),
				},
			},
			getCenter: () => ({ lng: centerLng, lat: 45.51 }),
			getZoom: () => 12,
			getBearing: () => 0,
			getPitch: () => 0,
			getCanvas: () => ({ clientWidth: 1000, clientHeight: 1000 }),
			getBounds: () => ({
				getWest: () => -74,
				getSouth: () => 45,
				getEast: () => -73,
				getNorth: () => 46,
			}),
			on(type, listener) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(listener);
			},
			off(type, listener) {
				listeners.get(type)?.delete(listener);
			},
		};

		const detach = h.state.attachMap(mapTarget);
		expect(h.state.camera?.center).toEqual([-73.57, 45.51]);

		centerLng = -73.61;
		for (const fn of listeners.get('resize') ?? []) fn();
		expect(h.state.camera?.center).toEqual([-73.57, 45.51]);
		vi.advanceTimersByTime(150);
		expect(h.state.camera?.center).toEqual([-73.61, 45.51]);

		centerLng = -73.65;
		for (const fn of listeners.get('moveend') ?? []) fn();
		expect(h.state.camera?.center).toEqual([-73.65, 45.51]);

		detach();
		expect(listeners.get('moveend')?.size).toBe(0);
		expect(listeners.get('resize')?.size).toBe(0);

		h.state.attachMap(null);
		expect(h.state.camera).toBeNull();
	});

	it('computes peek readings, liveViewHref, nextStopFeedGap, nearby stops, and trip options', () => {
		const h = setup({
			locale: 'en',
			vehicles: [
				makeVehicle({ id: 'veh-1', route: '24', trip: 'trip-A', next_stop: null }),
				makeVehicle({ id: 'veh-2', route: '24', trip: 'trip-A', next_stop: null }),
				makeVehicle({ id: 'veh-3', route: '24', trip: 'trip-B', next_stop: null }),
			],
		});

		expect(h.state.listTabLabel).toBe('Vehicles');
		expect(h.state.peekReading(null)).toBe('Live · 3 vehicles in view');
		expect(h.state.peekReading(null, true)).toBe('Live · 3 vehicles');
		expect(h.state.liveViewHref).toContain('provider=stm');
		expect(h.state.liveViewHref).toContain('view=');
		expect(h.state.nextStopFeedGap).toContain('STM');

		// Selected route exposes deduplicated live trip options.
		h.setDetail({
			kind: 'route',
			id: '24',
		} as unknown as MapSelectionDetail);
		expect(h.state.detailLineId).toBe('24');
		expect(h.state.liveTripOptions.map((option) => option.value)).toEqual(['trip-A', 'trip-B']);

		// Near-me origin computes nearby stops and route descriptions.
		h.setNearMe(false, {
			lat: 45.5105,
			lon: -73.57,
			label: 'Downtown',
			precision: 'address',
		});
		expect(h.state.listTabLabel).toBe('Stops');
		expect(h.state.peekReading(null)).toBe('Live · Nearby stops');
		expect(h.state.nearbyStops.map((stop) => stop.id)).toEqual(['stop-1', 'stop-2']);
		expect(h.state.nearbyDetails.get('stop-1')).toContain('Lines');

		// Near-me origin in Record mode keeps Nearby stops reading and Stops tab label.
		h.setRecordLayer('corridors');
		expect(h.state.listTabLabel).toBe('Stops');
		expect(h.state.peekReading('0.7 min')).toBe('Record · Nearby stops');

		// Record layer switches peek reading, tab label, and disables liveViewHref once cleared.
		h.setNearMe(false, null);
		h.setRecordLayer('corridors');
		h.state.recordCount = 1;
		expect(h.state.listTabLabel).toBe('Stretches');
		expect(h.state.inViewCount).toBe(1);
		expect(h.state.peekReading(null)).toBe('Record · 1 stretch in view');
		expect(h.state.peekReading('14 km/h')).toContain('Record ·');
		expect(h.state.liveViewHref).toBeNull();
	});
});
