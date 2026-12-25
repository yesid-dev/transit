import { SvelteURL } from 'svelte/reactivity';
import { colourDimension } from '#lib/components/map/vehicleLayer.ts';
import { directionHeadsigns } from '#lib/features/lines/directions.ts';
import {
	createFilterStore,
	fromSearchParams,
	toSearchString,
	visibleEntityKinds,
	type Chip,
	type FilterState,
	type FilterStore,
} from '#lib/filters/index.ts';
import { mapPanelReadingCount, matchMapVehicleReading } from '#lib/filters/mapReadings.ts';
import type { Locale } from '#lib/i18n/index.ts';
import {
	readLiveMapChoice,
	setLiveMapChoice,
	type LiveMapChoice,
} from '#lib/search/liveMapChoice.ts';
import { MAP_FOCUS_PARAM, parseMapFocus } from '#lib/search/mapFocus.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { mapLayerFor } from '#lib/site/mapFrame.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { RouteFile, RouteIndexEntry, Vehicle } from '#lib/schemas/index.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import { RECORD_LAYER_KEYS, recordLayerLabels } from './map.copy';
import { mapLegend } from './mapLegend';
import type { MapSelection } from './mapSelectionSession.svelte';
import {
	MAP_URL_REWRITE,
	type MapUrlCoordinator,
	type MapUrlSettlement,
} from './mapUrlCoordinator';
import type { RecordMapLayer } from './recordMap';

export type MapRecordLayerChoice = Exclude<RecordMapLayer, 'live'>;
export type MapChosenLine = Extract<LiveMapChoice, { kind: 'line' }>;
export type EffectiveMapFilter = FilterState & {
	readonly matchesReading?: (vehicle: Vehicle) => boolean;
};

export interface MapReadingDirectionOption {
	readonly value: 0 | 1;
	readonly label: string;
}

export interface MapFilterSelectionSource {
	readonly routesIndex: readonly RouteIndexEntry[];
	readonly stops: readonly SlimStopEntry[];
	readonly routeLineRoutes: readonly RouteFile[];
	readonly selected: MapSelection | null;
	close(): void;
}

export interface MapFilterControllerDependencies {
	readonly currentHref: () => string;
	readonly urlCoordinator: MapUrlCoordinator;
	readonly alertsAvailable: boolean;
	readonly locale: Locale;
	readonly timeZone: string | null | undefined;
	readonly provider: PublicCity | null | undefined;
	readonly selection: () => MapFilterSelectionSource;
	readonly routeDirections: () => ScheduleEdition['route_directions'] | undefined;
	readonly directionLabel: (
		direction: 0 | 1,
		headsigns: Readonly<Record<number, string>>,
		locale: Locale,
		lineId: string,
	) => string;
	readonly onUserLiveChoice?: (choice: LiveMapChoice | null) => void;
}

export interface MapFilterController {
	readonly store: FilterStore;
	readonly alertsAvailable: boolean;
	readonly recordUrl: URL;
	readonly recordLayer: RecordMapLayer;
	readonly isRecordLayer: boolean;
	readonly recordOptions: readonly { readonly key: MapRecordLayerChoice; readonly label: string }[];
	readonly recordPeriod: ReturnType<typeof parseAnswerFrameState>['period'];
	readonly liveChoice: LiveMapChoice | null;
	readonly chosenLine: MapChosenLine | null;
	readonly mapRouteTypes: ReadonlyMap<string, number | null | undefined>;
	readonly lineScopeActive: boolean;
	readonly effectiveFilter: EffectiveMapFilter;
	readonly mapFilterRoutes: readonly string[];
	readonly recordLine: string;
	readonly focusedReadingLine: string | undefined;
	readonly readingLineIds: readonly string[];
	readonly recordDirection: string;
	readonly readingDirections: readonly MapReadingDirectionOption[];
	readonly availableLineOptions: readonly RouteIndexEntry[];
	readonly routeLineRoutes: readonly RouteFile[];
	readonly scopedStops: readonly SlimStopEntry[];
	readonly colourBy: ReturnType<typeof colourDimension>;
	readonly legendDetails: ReturnType<typeof mapLegend>;
	readonly chips: readonly Chip[];
	readonly activeReadingFilterCount: number;
	readonly activeFilterCount: number;

	readMapFilters(params: URLSearchParams): FilterState;
	matchesMapLine(id: string, type?: number | null): boolean;
	syncFromUrl(url: URL, settlement: MapUrlSettlement): void;
	syncOccupancyAvailability(available: boolean): void;
	chooseOnMap(choice: LiveMapChoice | null): void;
	changeRecordLayer(layer: MapRecordLayerChoice): void;
	addReadingLine(id: string): void;
	removeReadingLine(id: string): void;
	clearReadingFilters(): void;
	changeReadingDirection(direction: 0 | 1 | undefined): void;
}

/**
 * Owns map URL filter parsing/writing, live and record layer filter scope, route/stop scoping
 * predicates, derived active filter metadata, and URL-synchronized filter mutations.
 */
export function createMapFilterController(
	dependencies: MapFilterControllerDependencies,
): MapFilterController {
	const { urlCoordinator, alertsAvailable, locale, timeZone, provider } = dependencies;

	function readMapFilters(params: URLSearchParams): FilterState {
		const state = fromSearchParams(params);
		return alertsAvailable ? state : { ...state, alerts: [] };
	}

	const store = createFilterStore(
		readMapFilters(new SvelteURL(dependencies.currentHref()).searchParams),
		urlCoordinator.writeFilters,
	);

	const recordOptions: readonly { readonly key: MapRecordLayerChoice; readonly label: string }[] =
		RECORD_LAYER_KEYS.map((key) => ({ key, label: recordLayerLabels[locale][key] }));

	const recordUrl = $derived(new SvelteURL(dependencies.currentHref()));
	const recordLayer = $derived(mapLayerFor(recordUrl.searchParams));
	const isRecordLayer = $derived(recordLayer !== 'live');
	const recordPeriod = $derived(
		parseAnswerFrameState(
			recordUrl.searchParams,
			frameClock(provider ?? (timeZone ? { timezone: timeZone } : null)),
		).period,
	);

	// While the address asks for a stop, a line or vehicle beside it is not applied: the stop wins.
	const liveChoice = $derived(
		isRecordLayer || parseMapFocus(recordUrl.searchParams)?.kind === 'stop'
			? null
			: readLiveMapChoice(recordUrl.searchParams),
	);
	const chosenLine = $derived(liveChoice?.kind === 'line' ? liveChoice : null);

	const mapRouteTypes = $derived(
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable lookup map rebuilt by $derived
		new Map(dependencies.selection().routesIndex.map((route) => [route.id, route.type])),
	);
	const lineScopeActive = $derived(
		(!chosenLine && store.routes.size > 0) || store.state.mapReadings?.vehicleType !== undefined,
	);

	function matchesMapLine(id: string, type = mapRouteTypes.get(id)): boolean {
		const vehicleType = store.state.mapReadings?.vehicleType;
		return (
			(chosenLine !== null || !store.routes.size || store.routes.has(id)) &&
			(vehicleType === undefined || type === vehicleType)
		);
	}

	const matchesReading = $derived.by(() => {
		const scope = store.state.mapReadings;
		if (!scope) return undefined;
		const types = mapRouteTypes;
		return matchMapVehicleReading(scope, (id) => types.get(id));
	});

	const effectiveFilter = $derived.by<EffectiveMapFilter>(() => {
		const state = matchesReading ? { ...store.state, matchesReading } : store.state;
		if (!chosenLine) return state;
		return {
			...state,
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable filter snapshot inside $derived
			routes: new Set([chosenLine.id]),
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable filter snapshot inside $derived
			...(chosenLine.trip ? { trips: new Set([chosenLine.trip]) } : {}),
		};
	});

	const mapFilterRoutes = $derived([...store.routes].sort());
	const recordLine = $derived.by(() => {
		if (mapFilterRoutes.length > 1) return '';
		const selected = dependencies.selection().selected;
		return (
			mapFilterRoutes[0] ??
			recordUrl.searchParams.get('recordLine') ??
			(selected?.kind === 'route' ? selected.id : '')
		);
	});
	const focusedReadingLine = $derived(
		isRecordLayer ? (!store.routes.size ? recordLine || undefined : undefined) : chosenLine?.id,
	);
	const readingLineIds = $derived([
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local dedup set inside $derived
		...new Set([...mapFilterRoutes, ...(focusedReadingLine ? [focusedReadingLine] : [])]),
	]);
	const recordDirection = $derived.by(() => {
		if (store.state.mapReadings?.direction !== undefined) {
			return String(store.state.mapReadings.direction);
		}
		const fromUrl = recordUrl.searchParams.get('recordDirection');
		if (fromUrl !== null) return fromUrl;
		const selected = dependencies.selection().selected;
		return selected?.kind === 'route' && selected.id === recordLine && selected.direction != null
			? String(selected.direction)
			: '';
	});
	const readingDirections = $derived.by<readonly MapReadingDirectionOption[]>(() => {
		const [id] = readingLineIds;
		if (readingLineIds.length !== 1 || id === undefined) return [];
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local lookup map inside $derived
		const stopNames = new Map(
			dependencies.selection().stops.map(({ id: stopId, name }) => [stopId, name]),
		);
		const routeDirections = dependencies.routeDirections();
		const signs = directionHeadsigns(
			routeDirections && Object.hasOwn(routeDirections, id) ? routeDirections[id] : undefined,
			stopNames,
		);
		return ([0, 1] as const).flatMap((value) =>
			signs[value] ? [{ value, label: dependencies.directionLabel(value, signs, locale, id) }] : [],
		);
	});
	const availableLineOptions = $derived(
		dependencies
			.selection()
			.routesIndex.filter(
				(route) =>
					!store.routes.has(route.id) && route.id !== (isRecordLayer ? recordLine : chosenLine?.id),
			),
	);

	const routeLineRoutes = $derived.by(() => {
		const routes = dependencies.selection().routeLineRoutes;
		const direction = store.state.mapReadings?.direction;
		const scoped = lineScopeActive
			? routes.filter((route) => matchesMapLine(route.id, route.type ?? undefined))
			: routes;
		return direction === undefined
			? scoped
			: scoped.map((route) => ({
					...route,
					directions: route.directions?.filter((item) => item.dir === direction) ?? [],
				}));
	});

	const scopedStops = $derived.by(() => {
		const stops = dependencies.selection().stops;
		const direction = store.state.mapReadings?.direction;
		if (!lineScopeActive && direction === undefined) return stops;
		const scopedLines = Object.entries(dependencies.routeDirections() ?? {}).filter(([line]) =>
			matchesMapLine(line),
		);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local membership set inside $derived
		const ids = new Set(
			scopedLines.flatMap(([, directions]) =>
				directions
					.filter((item) => direction === undefined || item.dir === direction)
					.flatMap((item) => item.stops?.map(({ id }) => id) ?? []),
			),
		);
		return stops.filter((stop) => ids.has(stop.id));
	});

	const colourBy = $derived(colourDimension(store.state));
	const legendDetails = $derived(mapLegend(locale, { colourBy }));

	const chips = $derived(store.chips);
	const activeReadingFilterCount = $derived(mapPanelReadingCount(store.state.mapReadings));
	const activeFilterCount = $derived.by(() => {
		const visibleMarkers = visibleEntityKinds(store.state);
		return (
			activeReadingFilterCount +
			(isRecordLayer
				? readingLineIds.length
				: readingLineIds.length +
					store.chips.length -
					store.routes.size +
					Number(Boolean(store.state.showOutOfService)) +
					Number(visibleMarkers.length === 0))
		);
	});

	function syncFromUrl(url: URL, settlement: MapUrlSettlement): void {
		store.replaceFromUrl(readMapFilters(url.searchParams), settlement);
		if (!alertsAvailable && url.searchParams.has('alert')) {
			const next = new SvelteURL(url.href);
			next.searchParams.delete('alert');
			void urlCoordinator.goto(`${next.pathname}${next.search}`, MAP_URL_REWRITE);
		}
	}

	function syncOccupancyAvailability(available: boolean): void {
		if (!available && store.occupancy.length) store.setOccupancy([]);
	}

	function chooseOnMap(choice: LiveMapChoice | null): void {
		dependencies.onUserLiveChoice?.(choice);
		const url = urlCoordinator.currentUrl();
		if (
			!choice &&
			!url.searchParams.has('selectedVehicle') &&
			!url.searchParams.has('line') &&
			!url.searchParams.has('lineTrip')
		) {
			return;
		}
		const previousSearch = url.search;
		setLiveMapChoice(url.searchParams, choice);
		if (choice) url.searchParams.delete(MAP_FOCUS_PARAM);
		if (previousSearch !== url.search) {
			void urlCoordinator.goto(url.pathname + url.search, { ...MAP_URL_REWRITE, shallow: true });
		}
	}

	function changeRecordLayer(layer: MapRecordLayerChoice): void {
		if (layer === recordLayer) return;
		const url = urlCoordinator.currentUrl();
		url.searchParams.set('mapLayer', layer);
		void urlCoordinator.goto(url.pathname + url.search, MAP_URL_REWRITE);
	}

	function addReadingLine(id: string): void {
		const url = urlCoordinator.currentUrl();
		const state = readMapFilters(url.searchParams);
		const choice = isRecordLayer ? null : readLiveMapChoice(url.searchParams);
		if (!isRecordLayer && !state.routes.size && choice?.kind !== 'line') {
			chooseOnMap({ kind: 'line', id });
			return;
		}
		const previousLine = isRecordLayer
			? url.searchParams.get('recordLine')
			: choice?.kind === 'line'
				? choice.id
				: null;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- one-shot URL serialization input
		const routes = new Set([...state.routes, ...(previousLine ? [previousLine] : []), id]);
		if (choice?.kind === 'line') dependencies.selection().close();
		urlCoordinator.writeFilters(toSearchString({ ...state, routes }), (params) => {
			if (isRecordLayer) params.delete('recordLine');
			if (routes.size !== 1) {
				params.delete('mapDirection');
				params.delete('recordDirection');
			}
			if (choice?.kind === 'line') {
				setLiveMapChoice(params, null);
				params.delete(MAP_FOCUS_PARAM);
			}
		});
	}

	function removeReadingLine(id: string): void {
		const url = urlCoordinator.currentUrl();
		const state = readMapFilters(url.searchParams);
		const choice = isRecordLayer ? null : readLiveMapChoice(url.searchParams);
		const removesFocus = choice?.kind === 'line' && choice.id === id;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- one-shot URL serialization input
		const routes = new Set([...state.routes].filter((route) => route !== id));
		if (removesFocus) dependencies.selection().close();
		urlCoordinator.writeFilters(toSearchString({ ...state, routes }), (params) => {
			if (isRecordLayer && params.get('recordLine') === id) {
				params.delete('recordLine');
				params.delete('recordDirection');
			}
			if (readingLineIds.filter((route) => route !== id).length !== 1) {
				params.delete('mapDirection');
				params.delete('recordDirection');
			}
			if (removesFocus) {
				setLiveMapChoice(params, null);
				params.delete(MAP_FOCUS_PARAM);
			}
		});
	}

	function clearReadingFilters(): void {
		if (chosenLine) dependencies.selection().close();
		// The vehicle type is the rail's Mode, not one of the panel's filters: clearing keeps it.
		const vehicleType = store.state.mapReadings?.vehicleType;
		urlCoordinator.writeFilters('', (params) => {
			if (vehicleType !== undefined) params.set('route_type', String(vehicleType));
			params.delete('recordLine');
			params.delete('recordDirection');
			if (readLiveMapChoice(params)?.kind === 'line') {
				setLiveMapChoice(params, null);
				params.delete(MAP_FOCUS_PARAM);
			}
		});
	}

	function changeReadingDirection(direction: 0 | 1 | undefined): void {
		const url = urlCoordinator.currentUrl();
		if (isRecordLayer && url.searchParams.has('recordDirection')) {
			url.searchParams.delete('recordDirection');
			if (direction === undefined) url.searchParams.delete('mapDirection');
			else url.searchParams.set('mapDirection', String(direction));
			void urlCoordinator.goto(url.pathname + url.search, { ...MAP_URL_REWRITE, shallow: true });
			return;
		}
		store.setMapReadings({ ...store.state.mapReadings, direction });
	}

	return {
		store,
		alertsAvailable,
		get recordUrl() {
			return recordUrl;
		},
		get recordLayer() {
			return recordLayer;
		},
		get isRecordLayer() {
			return isRecordLayer;
		},
		recordOptions,
		get recordPeriod() {
			return recordPeriod;
		},
		get liveChoice() {
			return liveChoice;
		},
		get chosenLine() {
			return chosenLine;
		},
		get mapRouteTypes() {
			return mapRouteTypes;
		},
		get lineScopeActive() {
			return lineScopeActive;
		},
		get effectiveFilter() {
			return effectiveFilter;
		},
		get mapFilterRoutes() {
			return mapFilterRoutes;
		},
		get recordLine() {
			return recordLine;
		},
		get focusedReadingLine() {
			return focusedReadingLine;
		},
		get readingLineIds() {
			return readingLineIds;
		},
		get recordDirection() {
			return recordDirection;
		},
		get readingDirections() {
			return readingDirections;
		},
		get availableLineOptions() {
			return availableLineOptions;
		},
		get routeLineRoutes() {
			return routeLineRoutes;
		},
		get scopedStops() {
			return scopedStops;
		},
		get colourBy() {
			return colourBy;
		},
		get legendDetails() {
			return legendDetails;
		},
		get chips() {
			return chips;
		},
		get activeReadingFilterCount() {
			return activeReadingFilterCount;
		},
		get activeFilterCount() {
			return activeFilterCount;
		},
		readMapFilters,
		matchesMapLine,
		syncFromUrl,
		syncOccupancyAvailability,
		chooseOnMap,
		changeRecordLayer,
		addReadingLine,
		removeReadingLine,
		clearReadingFilters,
		changeReadingDirection,
	};
}
