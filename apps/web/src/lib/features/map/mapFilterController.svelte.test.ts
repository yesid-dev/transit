import { describe, expect, it, vi } from 'vitest';
import type { Locale } from '#lib/i18n/index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { RouteFile, RouteIndexEntry, Vehicle } from '#lib/schemas/index.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import { LiveVehicleSchema } from '#lib/schemas/vehicles.ts';
import { RouteFileSchema } from '#lib/schemas/route.ts';
import {
	createMapFilterController,
	type MapFilterSelectionSource,
} from './mapFilterController.svelte';
import type { MapSelection } from './mapSelectionSession.svelte';
import {
	createMapUrlCoordinator,
	MAP_URL_REWRITE,
	type MapUrlRewriteOptions,
} from './mapUrlCoordinator';

const ROUTES_INDEX: RouteIndexEntry[] = [
	{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
	{ id: '80', short: '80', long: 'Avenue du Parc', type: 3 },
	{ id: '1', short: '1', long: 'Green Line', type: 1 },
];

const STOPS: SlimStopEntry[] = [
	{ id: 'stop-24-east', name: 'Sherbrooke / Saint-Denis', lat: 45.51, lon: -73.57 },
	{ id: 'stop-24-west', name: 'Sherbrooke / Peel', lat: 45.5, lon: -73.58 },
	{ id: 'stop-80-north', name: 'Parc / Mont-Royal', lat: 45.52, lon: -73.59 },
	{ id: 'stop-1-metro', name: 'Berri-UQAM', lat: 45.515, lon: -73.56 },
];

const ROUTE_DIRECTIONS: ScheduleEdition['route_directions'] = {
	'24': [
		{ dir: 0, headsign: 'Est', stops: [{ id: 'stop-24-east', seq: 1 }] },
		{ dir: 1, headsign: 'Ouest', stops: [{ id: 'stop-24-west', seq: 1 }] },
	],
	'80': [{ dir: 0, headsign: 'Nord', stops: [{ id: 'stop-80-north', seq: 1 }] }],
	'1': [{ dir: 0, headsign: 'Honoré-Beaugrand', stops: [{ id: 'stop-1-metro', seq: 1 }] }],
};

const ROUTE_FILES: RouteFile[] = [
	RouteFileSchema.parse({
		id: '24',
		generated_utc: '2026-06-20T12:00:00Z',
		short: '24',
		long: 'Sherbrooke',
		type: 3,
		directions: [
			{ dir: 0, headsign: 'Est', stops: [{ id: 'stop-24-east', seq: 1 }] },
			{ dir: 1, headsign: 'Ouest', stops: [{ id: 'stop-24-west', seq: 1 }] },
		],
	}),
	RouteFileSchema.parse({
		id: '1',
		generated_utc: '2026-06-20T12:00:00Z',
		short: '1',
		long: 'Green Line',
		type: 1,
		directions: [{ dir: 0, headsign: 'Honoré-Beaugrand', stops: [{ id: 'stop-1-metro', seq: 1 }] }],
	}),
];

function vehicle(overrides: Record<string, unknown> = {}): Vehicle {
	return LiveVehicleSchema.parse({
		id: 'veh-1',
		lat: 45.51,
		lon: -73.57,
		status: 'on_time',
		updated_utc: '2026-06-22T12:30:00Z', // Monday 08:30 America/Toronto
		route: '24',
		direction_id: 0,
		trip: 'trip-24-1',
		next_stop: 'stop-24-east',
		...overrides,
	});
}

function setup(
	options: {
		initialHref?: string;
		alertsAvailable?: boolean;
		locale?: Locale;
		selected?: MapSelection | null;
		autoCommit?: boolean;
	} = {},
) {
	const initialHref = options.initialHref ?? 'http://localhost/map';
	let href = $state(initialHref);
	let selected = $state<MapSelection | null>(options.selected ?? null);
	let routeDirections = $state<ScheduleEdition['route_directions'] | undefined>(ROUTE_DIRECTIONS);
	const closeSelection = vi.fn(() => {
		selected = null;
	});
	const navigations: Array<{ target: string; options: MapUrlRewriteOptions }> = [];
	const navigate = vi.fn((target: string, navOptions: MapUrlRewriteOptions) => {
		navigations.push({ target, options: navOptions });
		if (options.autoCommit !== false) {
			const next = new URL(target, href);
			href = next.href;
			controller.syncFromUrl(next, urlCoordinator.settle(next));
		}
	});
	const urlCoordinator = createMapUrlCoordinator(new URL(initialHref), navigate);
	const selectionSource: MapFilterSelectionSource = {
		get routesIndex() {
			return ROUTES_INDEX;
		},
		get stops() {
			return STOPS;
		},
		get routeLineRoutes() {
			return ROUTE_FILES;
		},
		get selected() {
			return selected;
		},
		close: closeSelection,
	};
	const controller = createMapFilterController({
		currentHref: () => href,
		urlCoordinator,
		alertsAvailable: options.alertsAvailable ?? true,
		locale: options.locale ?? 'en',
		timeZone: 'America/Toronto',
		provider: null,
		selection: () => selectionSource,
		routeDirections: () => routeDirections,
		directionLabel: (dir, headsigns) => `Dir ${dir}: ${headsigns[dir]}`,
	});

	return {
		controller,
		urlCoordinator,
		navigate,
		navigations,
		closeSelection,
		get href() {
			return href;
		},
		setHref(nextHref: string) {
			href = nextHref;
			const url = new URL(nextHref);
			controller.syncFromUrl(url, urlCoordinator.settle(url));
		},
		setSelected(next: MapSelection | null) {
			selected = next;
		},
		setRouteDirections(next: ScheduleEdition['route_directions'] | undefined) {
			routeDirections = next;
		},
	};
}

describe('mapFilterController', () => {
	it('roundtrips URL filter params with replaceState options and adopts external navigation', () => {
		const h = setup({
			initialHref:
				'http://localhost/map?route=24&status=late&occupancy=full&vehicleType=3&mapDirection=0',
		});

		expect([...h.controller.store.routes]).toEqual(['24']);
		expect(h.controller.store.status).toEqual(['late']);
		expect(h.controller.store.occupancy).toEqual(['full']);
		expect(h.controller.store.state.mapReadings).toEqual({
			vehicleType: 3,
			direction: 0,
		});
		expect(h.controller.colourBy).toBe('status');
		// The vehicle type is the rail's Mode card, so only the direction counts as a panel filter.
		expect(h.controller.activeReadingFilterCount).toBe(1);
		expect(h.controller.activeFilterCount).toBe(4);

		// Clearing status while occupancy stays active switches colourBy to occupancy.
		h.controller.store.toggleStatus('late');
		expect(h.controller.colourBy).toBe('occupancy');
		h.controller.store.toggleStatus('late');

		// Mutating filters rewrites the URL with replace: true, reset: false.
		h.controller.store.toggleStatus('early');
		expect(h.navigate).toHaveBeenCalledWith(
			expect.stringContaining('status=late%2Cearly'),
			MAP_URL_REWRITE,
		);
		expect(new URL(h.href).searchParams.get('status')).toBe('late,early');
		expect(h.controller.store.status).toEqual(['late', 'early']);

		// External navigation is adopted cleanly.
		h.setHref('http://localhost/map?route=80&status=on_time');
		expect([...h.controller.store.routes]).toEqual(['80']);
		expect(h.controller.store.status).toEqual(['on_time']);
		expect(h.controller.store.occupancy).toEqual([]);
		expect(h.controller.colourBy).toBe('status');
	});

	it('strips unsupported alert params and clears unavailable occupancy filters', () => {
		const h = setup({
			initialHref: 'http://localhost/map?alert=has_alert&occupancy=full&status=late',
			alertsAvailable: false,
		});

		expect(h.controller.store.alerts).toEqual([]);
		expect(h.controller.store.occupancy).toEqual(['full']);

		const incoming = new URL('http://localhost/map?alert=has_alert&occupancy=full&status=late');
		h.controller.syncFromUrl(incoming, h.urlCoordinator.settle(incoming));
		expect(new URL(h.href).searchParams.has('alert')).toBe(false);
		expect(new URL(h.href).searchParams.get('status')).toBe('late');

		h.controller.syncOccupancyAvailability(false);
		expect(h.controller.store.occupancy).toEqual([]);
		expect(new URL(h.href).searchParams.has('occupancy')).toBe(false);
		expect(h.controller.store.status).toEqual(['late']);
	});

	it('applies multi-filter predicates across vehicles, route lines, and stops', () => {
		const h = setup({
			initialHref: 'http://localhost/map?route=24&vehicleType=3&mapDirection=0',
		});

		const match = h.controller.effectiveFilter.matchesReading;
		expect(match).toBeTypeOf('function');
		// Matches route 24 (type 3), dir 0
		expect(match?.(vehicle())).toBe(true);
		// Wrong direction
		expect(match?.(vehicle({ direction_id: 1 }))).toBe(false);
		// Wrong route type (subway type 1)
		expect(match?.(vehicle({ route: '1' }))).toBe(false);

		expect(h.controller.lineScopeActive).toBe(true);
		expect(h.controller.matchesMapLine('24')).toBe(true);
		expect(h.controller.matchesMapLine('80')).toBe(false);
		expect(h.controller.matchesMapLine('1')).toBe(false);

		expect(h.controller.routeLineRoutes).toHaveLength(1);
		expect(h.controller.routeLineRoutes[0]?.id).toBe('24');
		expect(h.controller.routeLineRoutes[0]?.directions?.map((d) => d.dir)).toEqual([0]);

		expect(h.controller.scopedStops.map((s) => s.id)).toEqual(['stop-24-east']);

		// Clearing the panel's filters keeps the rail's Mode, written as the canonical route_type.
		h.controller.clearReadingFilters();
		const cleared = new URL(h.href).searchParams;
		expect(cleared.get('route_type')).toBe('3');
		expect(cleared.has('vehicleType')).toBe(false);
		expect(cleared.has('route')).toBe(false);
		expect(cleared.has('mapDirection')).toBe(false);
		expect(h.controller.store.state.mapReadings).toEqual({ vehicleType: 3, direction: undefined });
		expect(h.controller.activeReadingFilterCount).toBe(0);
	});

	it('manages live single-line focus promotion, removal, and clearing', () => {
		const h = setup({ initialHref: 'http://localhost/map?focus=stop:stop-1' });

		// First line in live mode selects via shallow live choice and drops focus param.
		h.controller.addReadingLine('24');
		expect(h.navigations.at(-1)?.options).toEqual({ ...MAP_URL_REWRITE, shallow: true });
		expect(h.controller.chosenLine).toEqual({ kind: 'line', id: '24' });
		expect(new URL(h.href).searchParams.has('focus')).toBe(false);
		expect([...h.controller.effectiveFilter.routes]).toEqual(['24']);
		expect(h.controller.readingDirections).toEqual([
			{ value: 0, label: 'Dir 0: Est' },
			{ value: 1, label: 'Dir 1: Ouest' },
		]);
		expect(h.controller.availableLineOptions.map((r) => r.id)).toEqual(['80', '1']);

		// Choosing a specific trip scopes effectiveFilter.trips.
		h.controller.chooseOnMap({ kind: 'line', id: '24', trip: 'trip-24-1' });
		expect([...h.controller.effectiveFilter.trips]).toEqual(['trip-24-1']);

		// Adding a second line promotes both lines into route params and closes selection.
		h.controller.changeReadingDirection(0);
		h.controller.addReadingLine('80');
		expect(h.closeSelection).toHaveBeenCalledOnce();
		expect(h.controller.chosenLine).toBeNull();
		expect(h.controller.mapFilterRoutes).toEqual(['24', '80']);
		expect(new URL(h.href).searchParams.has('mapDirection')).toBe(false);
		expect(h.controller.readingDirections).toEqual([]);

		// Removing one line leaves the remaining line active.
		h.controller.removeReadingLine('80');
		expect(h.controller.mapFilterRoutes).toEqual(['24']);

		// Clearing filters removes all route and reading params.
		h.controller.clearReadingFilters();
		expect(h.controller.mapFilterRoutes).toEqual([]);
		expect(h.controller.activeFilterCount).toBe(0);
	});

	it('handles record-layer selection, line promotion, direction migration, and layer switches', () => {
		const h = setup({
			initialHref:
				'http://localhost/map?frameMode=record&mapLayer=stops&recordLine=24&recordDirection=1',
		});

		expect(h.controller.isRecordLayer).toBe(true);
		expect(h.controller.recordLayer).toBe('stops');
		expect(h.controller.liveChoice).toBeNull();
		expect(h.controller.recordLine).toBe('24');
		expect(h.controller.focusedReadingLine).toBe('24');
		expect(h.controller.recordDirection).toBe('1');
		expect(h.controller.activeFilterCount).toBe(1);

		// Changing direction on record layer migrates recordDirection to mapDirection via shallow rewrite.
		h.controller.changeReadingDirection(0);
		expect(h.navigations.at(-1)?.options).toEqual({ ...MAP_URL_REWRITE, shallow: true });
		expect(new URL(h.href).searchParams.has('recordDirection')).toBe(false);
		expect(new URL(h.href).searchParams.get('mapDirection')).toBe('0');
		expect(h.controller.recordDirection).toBe('0');

		// Switching record layer updates mapLayer; re-selecting current layer is a no-op.
		const beforeCount = h.navigate.mock.calls.length;
		h.controller.changeRecordLayer('stops');
		expect(h.navigate).toHaveBeenCalledTimes(beforeCount);
		h.controller.changeRecordLayer('corridors');
		expect(h.controller.recordLayer).toBe('corridors');
		expect(new URL(h.href).searchParams.get('mapLayer')).toBe('corridors');

		// Adding a second line merges recordLine into route params and drops direction.
		h.controller.addReadingLine('80');
		expect(h.controller.mapFilterRoutes).toEqual(['24', '80']);
		expect(new URL(h.href).searchParams.has('recordLine')).toBe(false);
		expect(new URL(h.href).searchParams.has('mapDirection')).toBe(false);
		expect(h.controller.recordLine).toBe('');

		// Clearing wipes recordLine/recordDirection and route params.
		h.controller.clearReadingFilters();
		expect(h.controller.mapFilterRoutes).toEqual([]);
		expect(h.controller.activeFilterCount).toBe(0);
	});

	it('skips redundant shallow replaceState when chooseOnMap(null) runs on raw query strings without choice params', () => {
		const h = setup({
			initialHref: 'http://localhost/map?status=late,early&focus=stop:stop-1',
		});

		h.controller.chooseOnMap(null);
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it.each(['constructor', 'toString', '__proto__'] as const)(
		'returns no readingDirections when the route query names an inherited Object property (%s)',
		(protoKey) => {
			const h = setup({
				initialHref: `http://localhost/map?route=${protoKey}`,
			});

			expect(h.controller.readingDirections).toEqual([]);
		},
	);
});
