import type { NameSeparators } from '#lib/schemas/providers.ts';
import { untrack } from 'svelte';
import type { Locale } from '#lib/i18n/index.ts';
import { validStopId, validVehicleId } from '../../../../../../contracts/v2.ts';
import type { LiveTripScope } from '#lib/live/captureSnapshot.ts';
import type { RouteFile, RouteIndexEntry } from '#lib/schemas/index.ts';
import type { LiveStore } from '#lib/live/store.svelte.ts';
import { feedRetained } from '#lib/live/feedHealth.ts';
import type { FilterStore } from '#lib/filters/index.ts';
import type * as StaticRepositories from '#lib/providers/repositories/static.ts';
import {
	getScheduleShapes,
	withScheduleShapes,
} from '#lib/providers/repositories/scheduleShapes.ts';
import type { MapFocus } from '#lib/search/mapFocus.ts';
import { createResource } from '#lib/live/resource.svelte.ts';
import {
	resolveMapSelection,
	sameNullableSelection,
	type MapSelection,
	type MapSelectionDetail as MapSelectionDetailModel,
} from './selectionSession/mapSelection';
import { createSelectionGrace } from './selectionSession/selectionGrace.svelte';
import { resolveMapHoverPeek } from './mapHoverPeek';
import { buildAlertEntitySets, vehicleHasAlert } from './mapAlerts';
import * as ownerCleanup from './mapOwnerCleanup';
import { createMapReferenceData, type MapReferenceData } from './mapReferenceData.svelte';
import { notReporting } from './vehicleMotion';

export interface MapSelectionSessionOptions {
	/** Shared city reference data peer; created internally when omitted in standalone tests. */
	readonly referenceData?: MapReferenceData;
	readonly referenceReady?: () => boolean;
	/** Route entries already loaded on SSR so short names render before the lazy index resolves. */
	readonly initialRoutes?: () => readonly RouteIndexEntry[];
	readonly live: Pick<
		LiveStore,
		'index' | 'vehicles' | 'alerts' | 'familyStates' | 'subscribeFamilies'
	>;
	readonly repositories: Pick<
		typeof StaticRepositories,
		'getRoute' | 'getStopsIndexSlim' | 'getRoutesIndex'
	>;
	readonly filters: FilterStore;
	readonly locale: Locale;
	readonly nameSeparators?: NameSeparators;
	readonly timeZone?: string;
	readonly staleCutoffS?: number;
	readonly serverNow: () => number;
	readonly alertsAvailable?: boolean;
	readonly scheduleOnly?: (id: string, type: number | null) => boolean;
	readonly drawRoutes?: () => boolean;
	readonly setTripScope?: (scope: LiveTripScope | null) => void;
}

/** Owns map selection, hover, detail grace, and selected route/shape resources. */
export function createMapSelectionSession(options: MapSelectionSessionOptions) {
	const {
		live,
		repositories: { getRoute, getStopsIndexSlim, getRoutesIndex },
		filters,
		locale,
	} = options;
	const clock = {
		get serverNow() {
			return options.serverNow();
		},
	};
	const alertsAvailable = options.alertsAvailable ?? true;

	let selected = $state<MapSelection | null>(null);
	let hovered = $state<MapSelection | null>(null);
	let detailOpen = $state(false);

	function releaseMapOwner(dispose: () => void) {
		ownerCleanup.releaseWithRetry(dispose, (error) =>
			ownerCleanup.reportCleanupFailure('MapHero cleanup failed', error),
		);
	}

	const reference =
		options.referenceData ??
		createMapReferenceData({
			enabled: options.referenceReady,
			initialRoutes: options.initialRoutes,
			getStopsIndexSlim,
			getRoutesIndex,
			scheduleOnly: options.scheduleOnly,
		});

	const stopList = $derived(reference.stops);
	const routeIndexEntries = $derived(reference.routesIndex);
	const scheduledRouteIds = $derived(reference.scheduledRouteIds);

	const selectedRouteIds = $derived(
		[
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local dedup set inside $derived
			...new Set([
				...filters.routes,
				...scheduledRouteIds.filter((id) => !filters.routes.size || filters.routes.has(id)),
			]),
		].sort(),
	);
	const selectedRoutes = createResource<RouteFile[]>(
		async (signal) => {
			const ids = selectedRouteIds;
			const routes = await Promise.all(ids.map((id) => getRoute(id, { signal })));
			return routes
				.filter((route): route is RouteFile => route != null)
				.map((route) =>
					scheduledRouteIds.includes(route.id) ? { ...route, schedule_only: true } : route,
				);
		},
		{
			key: () => selectedRouteIds.join('\u0000'),
			enabled: () => selectedRouteIds.length > 0,
		},
	);

	$effect(() => {
		options.setTripScope?.(
			selected?.kind === 'stop' && validStopId(selected.id)
				? { kind: 'stop', id: selected.id }
				: selected?.kind === 'vehicle' && validVehicleId(selected.id)
					? { kind: 'vehicle', id: selected.id }
					: null,
		);
		const release =
			selected?.kind === 'vehicle'
				? live.subscribeFamilies(['trips'])
				: selected?.kind === 'stop'
					? live.subscribeFamilies(['departures'])
					: null;
		if (!release) return;
		return () => releaseMapOwner(release);
	});

	const selectedVehicle = $derived(
		selected?.kind === 'vehicle' ? live.index.byVehicleId.get(selected.id) : null,
	);
	const selectedVehicleRouteId = $derived(
		selectedVehicle?.route ??
			(selectedVehicle?.trip ? live.index.byTripId.get(selectedVehicle.trip)?.route : null) ??
			null,
	);
	const focusedRouteId = $derived.by<string | null>(() => {
		if (!selected) return null;
		if (selected.kind === 'route') return selected.id;
		if (selected.kind === 'vehicle') return selectedVehicleRouteId;
		return null;
	});
	const focusedRoute = createResource<RouteFile | null>(
		async (signal) => {
			const id = focusedRouteId;
			return id ? getRoute(id, { signal }) : null;
		},
		{
			key: () => focusedRouteId,
			enabled: () => focusedRouteId != null,
		},
	);
	const shapeIds = $derived(
		focusedRouteId && !selectedRouteIds.includes(focusedRouteId)
			? [...selectedRouteIds, focusedRouteId].sort()
			: selectedRouteIds,
	);
	const shapeKey = $derived(shapeIds.join('\u0000'));
	const shapes = createResource(() => getScheduleShapes(untrack(() => shapeIds)), {
		key: () => shapeKey,
		enabled: () => shapeKey !== '' && options.drawRoutes?.() !== false,
	});
	const routeList = $derived(
		selectedRouteIds.length === 0
			? []
			: (selectedRoutes.data ?? [])
					.filter((route) => selectedRouteIds.includes(route.id))
					.map((route) => withScheduleShapes(route, shapes.data ?? [])),
	);
	const selectedRouteLineId = $derived.by<string | null>(() => {
		if (selected?.kind === 'route') return selected.id;
		if (selected?.kind === 'vehicle') return selectedVehicleRouteId;
		return null;
	});
	const selectedMapRoute = $derived.by<RouteFile | null>(() => {
		const focus = focusedRoute.data;
		return focus && focus.id === selectedRouteLineId
			? withScheduleShapes(focus, shapes.data ?? [])
			: null;
	});
	const routeLineRoutes = $derived.by<RouteFile[]>(() => {
		const out = [...routeList];
		if (selectedMapRoute && !out.some((route) => route.id === selectedMapRoute?.id)) {
			out.push(selectedMapRoute);
		}
		return out;
	});
	const contextRoutes = $derived.by<RouteFile[]>(() => {
		const out = [...routeList];
		const focus = selectedMapRoute ?? focusedRoute.data;
		if (focus && !out.some((route) => route.id === focus.id)) {
			const scheduleOnly = options.scheduleOnly?.(focus.id, focus.type ?? null);
			out.push(scheduleOnly ? { ...focus, schedule_only: true } : focus);
		}
		return out;
	});
	const availableAlerts = $derived(alertsAvailable ? (live.alerts?.alerts ?? null) : null);
	const alertList = $derived(availableAlerts ?? []);
	const alertEntitySets = $derived(buildAlertEntitySets(alertList));
	const alertVehicleIds = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable snapshot set returned from $derived
		const ids = new Set<string>();
		for (const vehicle of live.vehicles?.vehicles ?? []) {
			if (vehicleHasAlert(vehicle, alertEntitySets)) ids.add(vehicle.id);
		}
		return ids;
	});
	const selectedVehicleId = $derived(selected?.kind === 'vehicle' ? selected.id : null);
	const selectedStopId = $derived(selected?.kind === 'stop' ? selected.id : null);
	const departuresAvailable = $derived(feedRetained(live.familyStates.departures.health));
	const resolvedSelectedDetail = $derived(
		resolveMapSelection(selected, {
			locale,
			nameSeparators: options.nameSeparators,
			index: live.index,
			stops: stopList,
			routes: contextRoutes,
			alerts: availableAlerts,
			departuresAvailable,
		}),
	);
	const selectedRouteLine = $derived.by(() => {
		if (!selected || !selectedRouteLineId) return null;
		if (selected.kind === 'route')
			return {
				id: selected.id,
				direction: selected.direction ?? null,
				variantKey: selected.variantKey ?? null,
			};
		const detail = resolvedSelectedDetail?.kind === 'vehicle' ? resolvedSelectedDetail : null;
		return {
			id: selectedRouteLineId,
			direction: detail?.routeDirectionVariant?.dir ?? detail?.vehicle.direction_id ?? null,
			variantKey: detail?.routeDirectionVariant?.key ?? null,
		};
	});
	const hoverPeek = $derived(
		resolveMapHoverPeek(hovered, {
			staleCutoffS: options.staleCutoffS,
			locale,
			nameSeparators: options.nameSeparators,
			index: live.index,
			stops: stopList,
			routesIndex: routeIndexEntries,
			clock,
			alerts: availableAlerts,
			departuresAvailable,
			hoverRoute:
				hovered?.kind === 'route' && focusedRoute.data?.id === hovered.id
					? focusedRoute.data
					: null,
		}),
	);
	const vehicleSelectionGrace = createSelectionGrace<MapSelectionDetailModel>();
	const vehicleGraceState = $derived.by(() =>
		vehicleSelectionGrace.update({
			selection: selected?.kind === 'vehicle' ? { kind: 'vehicle', id: selected.id } : null,
			resolvedDetail: resolvedSelectedDetail?.kind === 'vehicle' ? resolvedSelectedDetail : null,
			vehicles: live.familyStates.vehicles,
		}),
	);
	const selectedDetail = $derived(
		selected?.kind === 'vehicle' ? vehicleGraceState.detail : resolvedSelectedDetail,
	);
	const selectionPresence = $derived(
		selected?.kind === 'vehicle'
			? vehicleGraceState.presence
			: selectedDetail
				? 'present'
				: selected
					? 'loading'
					: 'gone',
	);
	const selectionSourceHealth = $derived(
		selected?.kind === 'vehicle' ? vehicleGraceState.sourceHealth : 'ok',
	);
	const selectedVehicleAbsence = $derived(
		selectedDetail?.kind === 'vehicle'
			? notReporting(selectedDetail.vehicle, clock.serverNow, options.staleCutoffS)
			: null,
	);
	const detailSurfaceKey = $derived(
		selectedDetail ? `${selectedDetail.kind}:${selectedDetail.id}` : 'empty',
	);

	/**
	 * A pick opens detail only. Selection never adds a vehicle or route restriction: the map keeps
	 * showing every vehicle the reader's own filters admit, and a camera move stays explicit.
	 */
	function select(next: MapSelection): void {
		selected = next;
		detailOpen = true;
	}

	function setHovered(next: MapSelection | null): boolean {
		if (sameNullableSelection(hovered, next)) return false;
		hovered = next;
		return true;
	}

	function closeDetail(): void {
		detailOpen = false;
		selected = null;
	}

	function waitingForSelectedDetail(): boolean {
		if (!selected) return false;
		if (selected.kind === 'route' && focusedRouteId === selected.id) {
			return focusedRoute.loading || !focusedRoute.settled;
		}
		if (selected.kind === 'stop') {
			return reference.stopsLoading || !reference.stopsSettled;
		}
		return false;
	}

	$effect(() => {
		if (!detailOpen) return;
		if (selected && !selectedDetail) {
			if (selected.kind === 'vehicle' && vehicleGraceState.presence !== 'gone') return;
			if (waitingForSelectedDetail()) return;
			closeDetail();
		}
	});

	function focusReady(focus: MapFocus): boolean {
		if (focus.kind === 'stop') return reference.stopsSettled;
		if (focus.kind === 'vehicle') {
			const phase = live.familyStates.vehicles.phase;
			return phase === 'ready' || phase === 'failed';
		}
		if (selectedRouteIds.includes(focus.id)) {
			return selectedRoutes.settled && (options.drawRoutes?.() === false || shapes.settled);
		}
		if (focusedRouteId === focus.id) return focusedRoute.settled;
		return true;
	}

	return {
		get stopsSettled() {
			return reference.stopsSettled;
		},
		get selected() {
			return selected;
		},
		get hovered() {
			return hovered;
		},
		get detailOpen() {
			return detailOpen;
		},
		set detailOpen(next: boolean) {
			if (next) detailOpen = true;
			else closeDetail();
		},
		get detail() {
			return selectedDetail;
		},
		get presence() {
			return selectionPresence;
		},
		get sourceHealth() {
			return selectionSourceHealth;
		},
		get vehicleAbsence() {
			return selectedVehicleAbsence;
		},
		get surfaceKey() {
			return detailSurfaceKey;
		},
		get hoverPeek() {
			return hoverPeek;
		},
		get stops() {
			return stopList;
		},
		get routesIndex() {
			return routeIndexEntries;
		},
		get routeList() {
			return routeList;
		},
		get routeLineRoutes() {
			return routeLineRoutes;
		},
		get scheduledRouteIds() {
			return scheduledRouteIds;
		},
		get loadedRoutes() {
			return [...routeList, focusedRoute.data];
		},
		get selectedRouteLine() {
			return selectedRouteLine;
		},
		get selectedVehicleId() {
			return selectedVehicleId;
		},
		get selectedStopId() {
			return selectedStopId;
		},
		get alertVehicleIds() {
			return alertVehicleIds;
		},
		get alertStopIds() {
			return alertEntitySets.stops;
		},
		select,
		close: closeDetail,
		setHovered,
		focusReady,
	};
}

export type {
	MapSelection,
	MapSelectionDetail,
	MapStopRef,
	RouteMapDetail,
	StopMapDetail,
	VehicleMapDetail,
} from './selectionSession/mapSelection';
export type {
	SelectionPresence,
	SelectionSourceHealth,
} from './selectionSession/selectionGrace.svelte';
