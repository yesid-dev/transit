import type { NameSeparators } from '#lib/schemas/providers.ts';
import { neighbors } from './selectionSession/detailNavigation';
import { untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import type { Locale } from '#lib/i18n/index.ts';
import type { LiveTripScope } from '#lib/live/captureSnapshot.ts';
import type { RouteFile, StopFile } from '#lib/schemas/index.ts';
import type { Alert } from '#lib/schemas/index.ts';
import type { LiveStore } from '#lib/live/store.svelte.ts';
import type { FilterStore, Chip } from '#lib/filters/index.ts';
import type * as StaticRepositories from '#lib/providers/repositories/static.ts';
import {
	getScheduleShapes,
	withScheduleShapes,
} from '#lib/providers/repositories/scheduleShapes.ts';
import type { MapFocus } from '#lib/search/mapFocus.ts';
import { createResource } from '#lib/live/resource.svelte.ts';
import { createMapSelectionController } from './selectionSession/mapSelectionController.svelte';
import {
	resolveMapSelection,
	type MapSelection,
	type MapSelectionDetail as MapSelectionDetailModel,
} from './selectionSession/mapSelection';
import { createSelectionGrace } from './selectionSession/selectionGrace.svelte';
import { isMapFocusReady } from './selectionSession/mapFocusReadiness';
import { vehicleAbsence } from './selectionSession/vehicleAbsence';
import { resolveMapHoverPeek } from './mapHoverPeek';
import { buildAlertEntitySets, vehicleHasAlert } from './mapAlerts';
import * as ownerCleanup from './mapOwnerCleanup';

export interface MapSelectionSessionOptions {
	readonly referenceReady?: () => boolean;
	readonly live: Pick<
		LiveStore,
		'index' | 'vehicles' | 'alerts' | 'familyStates' | 'subscribeFamilies'
	>;
	readonly repositories: Pick<
		typeof StaticRepositories,
		'getRoute' | 'getStop' | 'getStopsIndexSlim' | 'getRoutesIndex'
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

/** Owns a selection and its resources for the lifetime of the calling effect owner. */
export function createMapSelectionSession(options: MapSelectionSessionOptions) {
	const {
		live,
		repositories: { getRoute, getStop, getStopsIndexSlim, getRoutesIndex },
		filters,
		locale,
	} = options;
	const manifest = { tz: options.timeZone };
	const clock = {
		get serverNow() {
			return options.serverNow();
		},
	};
	const alertsAvailable = options.alertsAvailable ?? true;
	const selectionController = createMapSelectionController();
	const selected = $derived(selectionController.selected);
	const hovered = $derived(selectionController.hovered);
	const detailOpen = $derived(selectionController.detailOpen);
	function releaseMapOwner(dispose: () => void) {
		ownerCleanup.releaseWithRetry(dispose, (error) =>
			ownerCleanup.reportCleanupFailure('MapHero cleanup failed', error),
		);
	}
	const stops = createResource((signal) => getStopsIndexSlim({ signal }), {
		enabled: options.referenceReady,
	});
	const routesIndex = createResource((signal) => getRoutesIndex({ signal }), {
		enabled: options.referenceReady,
	});
	const scheduledRouteIds = $derived(
		(routesIndex.data?.routes ?? [])
			.filter((route) => options.scheduleOnly?.(route.id, route.type))
			.map((route) => route.id),
	);
	const selectedRouteIds = $derived(
		[
			...new SvelteSet([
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
			selected?.kind === 'stop' || selected?.kind === 'vehicle'
				? { kind: selected.kind, id: selected.id }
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

	const stopList = $derived(stops.data?.stops ?? []);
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
	const focusedStopId = $derived.by<string | null>(() => {
		if (!selected) return null;
		if (selected.kind === 'stop') return selected.id;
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
	const focusedStop = createResource<StopFile | null>(
		async (signal) => {
			const id = focusedStopId;
			return id ? getStop(id, { signal }) : null;
		},
		{
			key: () => focusedStopId,
			enabled: () => focusedStopId != null,
		},
	);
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
	const contextStopFiles = $derived(focusedStop.data ? [focusedStop.data] : []);
	const availableAlerts = $derived(alertsAvailable ? (live.alerts?.alerts ?? null) : null);
	const alertList = $derived(availableAlerts ?? []);
	const alertEntitySets = $derived(buildAlertEntitySets(alertList));
	const alertVehicleIds = $derived.by(() => {
		const ids = new SvelteSet<string>();
		for (const vehicle of live.vehicles?.vehicles ?? []) {
			if (vehicleHasAlert(vehicle, alertEntitySets)) ids.add(vehicle.id);
		}
		return ids;
	});
	const selectedVehicleId = $derived(selected?.kind === 'vehicle' ? selected.id : null);
	const selectedStopId = $derived(selected?.kind === 'stop' ? selected.id : null);
	const departuresAvailable = $derived(live.familyStates.departures.health.retained);
	const resolvedSelectedDetail = $derived(
		resolveMapSelection(selected, {
			locale,
			nameSeparators: options.nameSeparators,
			timeZone: manifest.tz,
			index: live.index,
			stops: stopList,
			routes: contextRoutes,
			stopFiles: contextStopFiles,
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
			routesIndex: routesIndex.data?.routes ?? [],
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
		vehicleAbsence(selectedDetail, clock.serverNow, options.staleCutoffS),
	);
	const detailSurfaceKey = $derived(
		selectedDetail ? `${selectedDetail.kind}:${selectedDetail.id}` : 'empty',
	);
	const SELECTION_WRITE = { authority: 'selection', ownership: 'claim-new' } as const;

	/**
	 * A pick opens detail only. Selection never adds a vehicle or route restriction: the map keeps
	 * showing every vehicle the reader's own filters admit, and a camera move stays explicit.
	 */
	function commitPickedSelection(next: MapSelection): void {
		selectionController.selectPicked(next);
	}

	function closeDetail(): void {
		filters.clearSelectionOwned();
		selectionController.close();
	}

	let stopContext = $state<readonly MapSelection[]>([]);
	function selectFromDetail(next: MapSelection): void {
		if (next.kind === 'stop') {
			if (selectedDetail?.kind === 'route')
				stopContext =
					selectedDetail.directions
						.find((d) => d.stops.some((s) => s.id === next.id))
						?.stops.map((s) => ({ kind: 'stop' as const, id: s.id })) ?? [];
			else if (selectedDetail?.kind === 'vehicle')
				stopContext = [...selectedDetail.pastStops, ...selectedDetail.nextStops].map((s) => ({
					kind: 'stop' as const,
					id: s.id,
				}));
		}
		selectionController.selectFromDetail(next);
	}

	function goBackDetail(): void {
		selectionController.goBack();
	}

	function applyDetailFilter(chip: Chip): void {
		switch (chip.kind) {
			case 'route':
				filters.addRoute(chip.value);
				break;
			case 'stop':
				filters.addStop(chip.value);
				break;
			case 'trip':
				filters.addTrip(chip.value);
				break;
			case 'vehicle':
				filters.addVehicle(chip.value);
				break;
			case 'status':
				filters.toggleStatus(chip.value);
				break;
			case 'occupancy':
				filters.toggleOccupancy(chip.value);
				break;
			case 'entity':
				filters.toggleEntity(chip.value);
				break;
			case 'alert':
				filters.toggleAlert(chip.value);
				break;
			case 'grain':
				filters.setGrain(undefined);
				break;
			case 'window':
				filters.setWindow(undefined);
				break;
		}
	}

	function selectAlertRelated(alert: Alert): void {
		const chips: Chip[] = [{ kind: 'alert', value: 'has_alert' }];
		for (const value of alert.routes ?? []) chips.push({ kind: 'route', value });
		for (const value of alert.stops ?? []) chips.push({ kind: 'stop', value });
		filters.applyChips(chips, SELECTION_WRITE);
		const firstStop = alert.stops?.[0];
		const firstRoute = alert.routes?.[0];
		if (firstStop) {
			selectFromDetail({ kind: 'stop', id: firstStop });
		} else if (firstRoute) {
			selectFromDetail({ kind: 'route', id: firstRoute });
		}
	}

	function waitingForSelectedDetail(): boolean {
		if (!selected) return false;
		if (selected.kind === 'route' && focusedRouteId === selected.id) {
			return focusedRoute.loading || !focusedRoute.settled;
		}
		if (selected.kind === 'stop') {
			return stops.loading || !stops.settled;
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
		return isMapFocusReady(focus, {
			stopsSettled: stops.settled,
			vehiclesPhase: live.familyStates.vehicles.phase,
			selectedRouteIds,
			selectedRoutesSettled:
				selectedRoutes.settled && (options.drawRoutes?.() === false || shapes.settled),
			focusedRouteId,
			focusedRouteSettled: focusedRoute.settled,
		});
	}
	return {
		get stopsSettled() {
			return stops.settled;
		},
		get selected() {
			return selected;
		},
		get hovered() {
			return hovered;
		},
		get stack() {
			return selectionController.stack;
		},
		get detailOpen() {
			return detailOpen;
		},
		set detailOpen(next: boolean) {
			if (next) selectionController.detailOpen = true;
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
			return routesIndex.data?.routes ?? [];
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
		select(next: MapSelection, source: 'pick' | 'detail') {
			if (source === 'pick') commitPickedSelection(next);
			else selectFromDetail(next);
		},
		back: goBackDetail,
		forward: selectionController.goForward,
		get canGoForward() {
			return selectionController.canGoForward;
		},
		get adjacent() {
			const vehicle = selected?.kind === 'vehicle' ? live.index.byVehicleId.get(selected.id) : null;
			const items: MapSelection[] = vehicle?.route
				? (live.vehicles?.vehicles ?? [])
						.filter((v) => v.route === vehicle.route)
						.sort((a, b) => a.id.localeCompare(b.id))
						.map((v) => ({ kind: 'vehicle', id: v.id }))
				: [...stopContext];
			return neighbors(selected, items);
		},
		close: closeDetail,
		setHovered: selectionController.setHovered,
		applyFilter: applyDetailFilter,
		selectAlert: selectAlertRelated,
		focusReady,
	};
}

export type MapSelectionSession = ReturnType<typeof createMapSelectionSession>;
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
