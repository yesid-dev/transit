import { createResource } from '#lib/live/resource.svelte.ts';
import type * as StaticRepositories from '#lib/providers/repositories/static.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { RouteIndexEntry } from '#lib/schemas/index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

export interface MapReferenceDataOptions {
	readonly enabled?: () => boolean;
	/** Route entries already loaded on SSR so short names render before the lazy index resolves. */
	readonly initialRoutes?: () => readonly RouteIndexEntry[];
	readonly getStopsIndexSlim: typeof StaticRepositories.getStopsIndexSlim;
	readonly getRoutesIndex: typeof StaticRepositories.getRoutesIndex;
	readonly getMapRouteDirections?: () => Promise<ScheduleEdition['route_directions'] | undefined>;
	/** Reactive cache token whose change triggers a fresh route-directions lookup. */
	readonly directionsEpoch?: () => unknown;
	readonly scheduleOnly?: (id: string, type: number | null) => boolean;
}

export interface MapReferenceData {
	readonly stops: readonly SlimStopEntry[];
	readonly stopsSettled: boolean;
	readonly stopsLoading: boolean;
	readonly routesIndex: readonly RouteIndexEntry[];
	readonly routeTypes: ReadonlyMap<string, number | null>;
	readonly scheduledRouteIds: readonly string[];
	readonly routeDirections: ScheduleEdition['route_directions'] | undefined;
}

/**
 * Single owner for static city reference data shared across map filters, selection, reports,
 * and Record screens (stops index, routes index, lines without live data, route directions).
 */
export function createMapReferenceData(options: MapReferenceDataOptions): MapReferenceData {
	const stopsResource = createResource((signal) => options.getStopsIndexSlim({ signal }), {
		enabled: options.enabled,
	});
	const routesResource = createResource((signal) => options.getRoutesIndex({ signal }), {
		enabled: options.enabled,
	});

	let routeDirections = $state.raw<ScheduleEdition['route_directions']>();
	$effect(() => {
		const loadDirections = options.getMapRouteDirections;
		if (!loadDirections) return;
		if (options.enabled && !options.enabled()) return;
		void options.directionsEpoch?.();
		let active = true;
		void loadDirections().then(
			(directions) => {
				if (active) routeDirections = directions;
			},
			() => {},
		);
		return () => {
			active = false;
		};
	});

	const stops = $derived(stopsResource.data?.stops ?? []);
	const routesIndex = $derived(routesResource.data?.routes ?? options.initialRoutes?.() ?? []);
	const routeTypes = $derived(
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable lookup map rebuilt by $derived
		new Map<string, number | null>(routesIndex.map(({ id, type }) => [id, type ?? null])),
	);
	// Keep schedule-only route/shape fetches gated behind `enabled` (via `routesResource.data`).
	const scheduledRouteIds = $derived(
		(routesResource.data?.routes ?? [])
			.filter((route) => options.scheduleOnly?.(route.id, route.type))
			.map((route) => route.id),
	);

	return {
		get stops() {
			return stops;
		},
		get stopsSettled() {
			return stopsResource.settled;
		},
		get stopsLoading() {
			return stopsResource.loading;
		},
		get routesIndex() {
			return routesIndex;
		},
		get routeTypes() {
			return routeTypes;
		},
		get scheduledRouteIds() {
			return scheduledRouteIds;
		},
		get routeDirections() {
			return routeDirections;
		},
	};
}
