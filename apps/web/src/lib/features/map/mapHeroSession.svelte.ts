import { untrack } from 'svelte';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { liveTimingFor } from '#lib/components/map/liveTiming.ts';
import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
import type { WithDistance } from '#lib/components/map/index.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { feedIsStale } from '#lib/live/feedHealth.ts';
import { livePresentation } from '#lib/live/livePresentation.ts';
import { LIVE_FAMILIES, createLiveStore } from '#lib/live/store.svelte.ts';
import { livePause } from '#lib/live/livePause.ts';
import { liveReader } from '#lib/live/adapter/index.ts';
import { getBasemap } from '#lib/providers/repositories/basemap.ts';
import { getMapRoutes } from '#lib/providers/repositories/scheduleShapes.ts';
import { getRoute, getRoutesIndex, getStopsIndexSlim } from '#lib/providers/repositories/static.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { Manifest, RouteIndexEntry } from '#lib/schemas/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { setLiveMapChoice, type LiveMapChoice } from '#lib/search/liveMapChoice.ts';
import { parseMapFocus } from '#lib/search/mapFocus.ts';
import { nearTargetFromSearchParams } from '#lib/search/mapNear.ts';
import { resolveCityRouteType } from '#lib/site/frameState.ts';
import { cityAgency } from '#lib/site/presenter.ts';
import { pausePlace } from '#lib/site/providerDisplay.ts';
import { lineIsScheduleOnly, liveModeUnavailableNotice } from '#lib/site/providerCapabilities.ts';
import { hasOccupancy } from '#lib/site/transitDisplay.ts';
import { motionMode } from '#lib/stores/index.ts';
import { clock } from '@yesid/ui/state';
import { initialCamera } from './mapCamera';
import { createMapFilterController } from './mapFilterController.svelte';
import { createMapFocusController } from './mapFocusController.svelte';
import { zoomForNearMePrecision } from './mapGeo';
import { peekRepeatsDetail, type MapHoverPoint, type RecordHoverPeek } from './mapHoverPeek';
import { railLegendName } from './mapLegend';
import { nearTargetKey } from './mapNearMe';
import { createMapNearMeController, type NearMeOrigin } from './mapNearMeController.svelte';
import { createMapReferenceData } from './mapReferenceData.svelte';
import { createMapReportState } from './mapReportState.svelte';
import { createMapSelectionSession, type MapSelection } from './mapSelectionSession.svelte';
import {
	createMapSession,
	releaseSessionOwners,
	type MapSessionFeed,
	type MapSessionLivePort,
	type MapSessionMapPort,
	type MapSessionStateSnapshot,
} from './mapSession';
import {
	buildFocusClearSearch,
	buildNearTargetSearch,
	clearNearTargetSearch,
	createMapUrlCoordinator,
	MAP_URL_REWRITE,
	type MapUrlNavigate,
} from './mapUrlCoordinator';
import { parseMapViewHint } from './mapViewHint';
import type { MapCopy } from './map.copy';
import { createVehicleMotion } from './vehicleMotion';

export interface MapHeroSessionOptions {
	readonly locale: Locale;
	readonly manifest: Manifest;
	readonly provider: PublicCity | null | undefined;
	readonly timeZone: string | undefined;
	readonly providerName: string;
	readonly alertsAvailable: boolean;
	readonly translations: MapCopy;
	readonly currentHref: () => string;
	readonly goto: MapUrlNavigate;
	readonly refreshEpoch: () => number;
	readonly dataServerNow: () => number;
	readonly wide: () => boolean;
	readonly mapWidthPx: () => number;
	readonly reducedMotion: () => boolean;
	readonly controlsVisible?: () => boolean;
	readonly controlsSheetOpen: () => boolean;
	readonly closeControlsSheet: () => void;
	readonly pageProvider: () => PublicCity | null | undefined;
	readonly pageRouteTypes: () => readonly number[] | undefined;
	readonly initialRoutes: () => readonly RouteIndexEntry[];
	readonly directionLabel: (
		direction: 0 | 1,
		headsigns: Readonly<Record<number, string>>,
		locale: Locale,
		lineId: string,
	) => string;
	readonly callbacks: {
		readonly onready?: () => void;
		readonly onidle?: () => void;
		readonly oninitialdata?: (settled: boolean) => void;
		readonly onrecovering?: () => void;
		readonly onfailure?: (failure: MapStageFailure | null) => void;
		readonly onNearMeOriginFocus?: () => void;
		readonly onOpenMobilePanel?: (
			panel: 'list' | 'legend',
			options?: { readonly auto?: boolean },
		) => void;
		readonly onBeforeRecovery?: () => void;
		readonly onAfterIdle?: () => void;
	};
	readonly mapPort?: MapSessionMapPort;
	readonly livePort?: Partial<MapSessionLivePort>;
}

export function createMapHeroSession(options: MapHeroSessionOptions) {
	const { locale, manifest, provider, timeZone, providerName, alertsAvailable, translations } =
		options;
	const staleCutoffS = liveTimingFor(manifest).staleCutoffS;

	const scheduleCache = $derived.by(() => {
		void options.refreshEpoch();
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive fetch cache reset per refresh epoch
		return new Map<string, unknown>();
	});

	const live =
		options.livePort?.live ??
		createLiveStore(manifest, liveReader, {
			families: alertsAvailable ? ['vehicles', 'alerts'] : ['vehicles'],
		});
	const clockPort = options.livePort?.clock ?? clock;
	const repositories = {
		getRoute:
			options.livePort?.repositories?.getRoute ??
			((id: string, ctx?: { signal?: AbortSignal }) =>
				getRoute(id, { ...ctx, cache: scheduleCache })),
		getStopsIndexSlim:
			options.livePort?.repositories?.getStopsIndexSlim ??
			((ctx?: { signal?: AbortSignal }) => getStopsIndexSlim(ctx)),
		getRoutesIndex:
			options.livePort?.repositories?.getRoutesIndex ??
			((ctx?: { signal?: AbortSignal }) => getRoutesIndex({ ...ctx, cache: scheduleCache })),
		getMapRoutes:
			options.livePort?.repositories?.getMapRoutes ??
			((ids: readonly string[]) => getMapRoutes(ids, { cache: scheduleCache })),
		getMapRouteDirections:
			options.livePort?.repositories?.getMapRouteDirections ??
			(async () => {
				const { getMapRouteDirections } = await import('#lib/live/adapter/liveTransport.static.ts');
				return getMapRouteDirections({ providerId: manifest.provider, cache: scheduleCache });
			}),
		getBasemap:
			options.livePort?.repositories?.getBasemap ??
			(({ signal }: { signal: AbortSignal }) => getBasemap({ signal })),
	};

	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- initial URL snapshot for coordinator
	const urlCoordinator = createMapUrlCoordinator(new URL(options.currentHref()), options.goto);

	const initialRuntime: MapSessionStateSnapshot = {
		map: null,
		recovering: false,
		hasFirstIdle: false,
		referenceReady: false,
		processedMotion: null,
		layerRevision: 0,
		orientation: { bearing: 0, pitch: 0 },
		threeD: false,
		northStatus: '',
		vehicleBounds: null,
	};
	let runtime = $state.raw<MapSessionStateSnapshot>(initialRuntime);
	// Svelte 5 memoizes $derived with Object.is so per-frame orientation updates never re-trigger map/revision effects.
	const map = $derived(runtime.map);
	const recovering = $derived(runtime.recovering);
	const hasFirstIdle = $derived(runtime.hasFirstIdle);
	const referenceReady = $derived(runtime.referenceReady);
	const processedMotion = $derived(runtime.processedMotion);
	const layerRevision = $derived(runtime.layerRevision);
	const orientation = $derived(runtime.orientation);
	const threeD = $derived(runtime.threeD);
	const northStatus = $derived(runtime.northStatus);
	const vehicleBounds = $derived(runtime.vehicleBounds);
	let mapFailure = $state<MapStageFailure | null>(null);

	const referenceData = createMapReferenceData({
		enabled: () => referenceReady,
		initialRoutes: options.initialRoutes,
		getStopsIndexSlim: repositories.getStopsIndexSlim,
		getRoutesIndex: repositories.getRoutesIndex,
		getMapRouteDirections: repositories.getMapRouteDirections,
		directionsEpoch: () => scheduleCache,
		scheduleOnly: (id, type) => lineIsScheduleOnly(options.pageProvider(), id, type),
	});

	let userLiveChoice: LiveMapChoice | null = null;
	const filterController = createMapFilterController({
		currentHref: options.currentHref,
		urlCoordinator,
		alertsAvailable,
		locale,
		timeZone,
		provider,
		selection: () => ({
			routesIndex: referenceData.routesIndex,
			stops: referenceData.stops,
			routeLineRoutes: selectionSession.routeLineRoutes,
			selected: selectionSession.selected,
			close: selectionSession.close,
		}),
		routeDirections: () => referenceData.routeDirections,
		directionLabel: options.directionLabel,
		onUserLiveChoice: (choice) => {
			userLiveChoice = choice;
		},
	});

	let filtersOpen = $state(false);
	let showingLookup = $state(false);
	let inViewOpen = $state(false);
	let mobileTab = $state<'list' | 'legend'>('list');
	let pendingMobileLookup = $state(false);
	let pendingCompactStopRefocus = $state.raw<[number, number] | null>(null);
	let liveHoverPoint = $state.raw<MapHoverPoint | null>(null);
	let recordHover = $state.raw<{
		peek: RecordHoverPeek;
		point: MapHoverPoint;
		pinned?: boolean;
	} | null>(null);
	let recordSelectedId = $state<string | null>(null);
	let recordFocusDetail = $state(false);
	let recordClearNonce = $state(0);
	let recordFocusedStop = $state<{ readonly id: string; readonly nonce: number } | null>(null);

	function showNearbyPanel(): void {
		showingLookup = true;
		if (options.wide() || !runtime.hasFirstIdle) pendingMobileLookup = true;
		else options.callbacks.onOpenMobilePanel?.('list');
	}

	function openAddress(): void {
		nearMeController.open = true;
		showNearbyPanel();
	}

	const panels = {
		get filtersOpen() {
			return filtersOpen;
		},
		set filtersOpen(value: boolean) {
			filtersOpen = value;
		},
		get inViewOpen() {
			return inViewOpen;
		},
		set inViewOpen(value: boolean) {
			inViewOpen = value;
		},
		get mobileTab() {
			return mobileTab;
		},
		set mobileTab(value: 'list' | 'legend') {
			mobileTab = value;
		},
		get showingLookup() {
			return showingLookup;
		},
		set showingLookup(value: boolean) {
			showingLookup = value;
		},
		openNearby: showNearbyPanel,
		openAddress,
		closeLookup() {
			nearMeController.open = false;
			showingLookup = nearMeController.origin !== null;
		},
		clearNearby() {
			nearMeController.clear();
			showingLookup = false;
		},
	};

	const nearMeController = createMapNearMeController({
		providerId: manifest.provider,
		bbox: manifest.bbox,
		locale,
		goto: urlCoordinator.goto,
		currentUrl: urlCoordinator.currentUrl,
		readTarget: (params) => nearTargetFromSearchParams(params, manifest.bbox),
		targetKey: nearTargetKey,
		buildTargetSearch: buildNearTargetSearch,
		clearTargetSearch: clearNearTargetSearch,
		focusOrigin: (origin: NearMeOrigin) => {
			core.focusPoint([origin.lon, origin.lat], zoomForNearMePrecision(origin.precision));
		},
		onOrigin: () => {
			nearMeController.open = false;
			showNearbyPanel();
			options.callbacks.onNearMeOriginFocus?.();
		},
		fetch: (input, init) => globalThis.fetch(input, init),
		getGeolocation: () => (typeof navigator === 'undefined' ? null : navigator['geolocation']),
		isSecureContext: () => typeof window === 'undefined' || window.isSecureContext,
		translations,
	});

	const hasStop = (id: string) => stopList.some((stop) => stop.id === id);

	const focusController = createMapFocusController({
		readFocus: parseMapFocus,
		clearFocus: () => {
			const url = urlCoordinator.currentUrl();
			const focus = parseMapFocus(url.searchParams);
			// In Live the stop replaces a line or vehicle beside it, in this one rewrite.
			if (focus?.kind === 'stop' && hasStop(focus.id) && !isRecordLayer)
				setLiveMapChoice(url.searchParams, null);
			void urlCoordinator.goto(
				buildFocusClearSearch(url.searchParams, url.pathname),
				MAP_URL_REWRITE,
			);
		},
	});

	const vehicleMotion = createVehicleMotion((ids) => repositories.getMapRoutes(ids), {
		now: () => untrack(() => clockPort.serverNow),
		continuous: () => untrack(() => clockPort.serverNowContinuousMs()),
	});

	const selectionSession = createMapSelectionSession({
		referenceData,
		get nameSeparators() {
			return provider?.name_separators;
		},
		live,
		repositories: {
			getRoute: repositories.getRoute,
			getStopsIndexSlim: repositories.getStopsIndexSlim,
			getRoutesIndex: repositories.getRoutesIndex,
		},
		filters: filterController.store,
		locale,
		timeZone,
		staleCutoffS,
		serverNow: options.dataServerNow,
		alertsAvailable,
		scheduleOnly: (id, type) => lineIsScheduleOnly(options.pageProvider(), id, type),
		drawRoutes: () => !filterController.isRecordLayer,
		setTripScope: live.setTripScope,
	});

	const reportState = createMapReportState({
		locale,
		providerId: manifest.provider,
		providerName,
		provider,
		attribution: manifest.attribution,
		timeZone,
		staleCutoffS,
		serverNow: options.dataServerNow,
		live,
		filters: filterController,
		selection: selectionSession,
		nearMe: nearMeController,
		routeDirections: () => referenceData.routeDirections,
	});

	const core = createMapSession({
		selection: selectionSession,
		readFeed: readMapFeed,
		onpick: selectPickedFeature,
		onclearpick: () => {
			if (!isRecordLayer && selectionSession.selected) closeDetail();
		},
		onhoverpoint: (point) => (liveHoverPoint = point),
		mapPort: options.mapPort,
		onStateChange: (next) => {
			runtime = next;
		},
	});

	const recordLayer = $derived(filterController.recordLayer);
	const isRecordLayer = $derived(filterController.isRecordLayer);
	const detailOpen = $derived(selectionSession.detailOpen && !isRecordLayer && !showingLookup);
	const stopList = $derived(referenceData.stops);
	const routeList = $derived(selectionSession.routeList);

	const framing = $derived(
		initialCamera({ manifest, provider }, options.mapWidthPx(), options.wide()),
	);
	const fitFraming = $derived.by(() => {
		if (provider?.fit_bounds || !stopList.length) return framing;
		const routeTypes = referenceData.routeTypes;
		return initialCamera(
			{
				manifest,
				provider,
				stops: stopList,
				routeDirections: referenceData.routeDirections,
				hasLiveLine: (id) => !lineIsScheduleOnly(provider, id, routeTypes.get(id) ?? null),
			},
			options.mapWidthPx(),
			options.wide(),
		);
	});
	const cameraFraming = $derived(
		fitFraming && vehicleBounds && !isRecordLayer
			? {
					...fitFraming,
					bounds: vehicleBounds,
					center: [
						(vehicleBounds[0] + vehicleBounds[2]) / 2,
						(vehicleBounds[1] + vehicleBounds[3]) / 2,
					] as [number, number],
				}
			: fitFraming,
	);

	const occupancyAvailable = $derived(
		hasOccupancy(provider?.inputs.occupancy, live.vehicles?.vehicles ?? []),
	);
	const liveModeNotice = $derived(
		isRecordLayer
			? undefined
			: liveModeUnavailableNotice(
					options.pageProvider(),
					resolveCityRouteType(
						filterController.store.state.mapReadings?.vehicleType,
						options.pageRouteTypes(),
					),
					locale,
				),
	);
	const railName = $derived(
		railLegendName(locale, options.pageProvider(), referenceData.routesIndex),
	);
	const presentation = $derived(
		livePresentation({
			familyStates: live.familyStates,
			families: LIVE_FAMILIES,
			timeZone,
			locale,
			page: 'map',
			selection: selectionSession.selected,
			vehicleCount: live.vehicles?.vehicles.length ?? null,
			agency: cityAgency(options.pageProvider()),
			place: pausePlace(options.pageProvider()),
		}),
	);

	const chosenTripVehicle = $derived(
		filterController.chosenLine?.trip
			? live.vehicles?.vehicles.find(
					(vehicle) =>
						vehicle.route === filterController.chosenLine?.id &&
						vehicle.trip === filterController.chosenLine?.trip,
				)
			: undefined,
	);
	const followedVehicle = $derived(
		filterController.liveChoice?.kind === 'vehicle'
			? live.index.byVehicleId.get(filterController.liveChoice.id)
			: chosenTripVehicle,
	);
	const vehicleMissing = $derived(
		filterController.liveChoice?.kind === 'vehicle' &&
			!followedVehicle &&
			live.familyStates.vehicles.phase === 'ready',
	);

	const motionFrame = $derived(
		vehicleMotion.read(isRecordLayer ? null : reportState.mapVehicles, {
			preference: motionMode.current,
			// Paused live updates (WCAG 2.2.2) also stop vehicles gliding between reports.
			reducedMotion: options.reducedMotion() || livePause.paused,
			ready: hasFirstIdle,
			stale: feedIsStale(live.familyStates.vehicles.health),
			ttlS: manifest.files.live.ttl_s,
			sourceLagS: liveTimingFor(manifest).sourceLagS,
			stops: stopList,
			filter: filterController.effectiveFilter,
		}),
	);

	const activeHover = $derived.by(() => {
		const wide = options.wide();
		if (!wide && (inViewOpen || options.controlsSheetOpen())) return null;
		if (isRecordLayer) {
			if (
				wide &&
				recordHover &&
				!recordHover.pinned &&
				recordSelectedId !== null &&
				recordHover.peek.id === recordSelectedId
			) {
				return null;
			}
			return recordHover;
		}
		if (!wide) return null;
		if (
			selectionSession.hoverPeek &&
			!peekRepeatsDetail(selectionSession.hoverPeek, detailOpen ? selectionSession.selected : null)
		) {
			return { peek: selectionSession.hoverPeek, point: liveHoverPoint, pinned: false };
		}
		return null;
	});

	function resolveTargets() {
		return {
			stops: stopList,
			vehicles: live.vehicles?.vehicles ?? [],
			routes: routeList,
		};
	}

	function readMapFeed(): MapSessionFeed {
		const filter = filterController.effectiveFilter;
		return {
			routes: {
				items: filterController.routeLineRoutes,
				selected: selectionSession.selectedRouteLine,
				hidden: isRecordLayer,
			},
			vehicles: {
				...motionFrame,
				...(isRecordLayer ? { items: [], tickKey: null } : {}),
				filter,
				alertIds: selectionSession.alertVehicleIds,
				selectedId: selectionSession.selectedVehicleId,
			},
			stops: {
				items: filterController.scopedStops,
				filter,
				alertIds: selectionSession.alertStopIds,
				selectedId: selectionSession.selectedStopId,
				hidden: isRecordLayer,
				upcomingStops:
					!isRecordLayer && selectionSession.detail?.kind === 'vehicle'
						? // eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral snapshot set for map feed
							new Set(selectionSession.detail.nextStops.slice(0, 5).map((stop) => stop.id))
						: undefined,
			},
			nearTarget: {
				target: nearMeController.origin,
			},
		};
	}

	function commitPickedSelection(next: MapSelection): void {
		showingLookup = false;
		selectionSession.select(next);
		if (next.kind === 'vehicle') {
			const choice = { kind: 'vehicle', id: next.id } as const;
			core.markPickedVehicle(next.id, live.index.byVehicleId.get(next.id));
			filterController.chooseOnMap(choice);
		} else if (next.kind === 'route') {
			const choice = { kind: 'line', id: next.id } as const;
			core.markPickedRoute(next.id);
			filterController.chooseOnMap(choice);
		} else if (filterController.liveChoice) {
			filterController.chooseOnMap(null);
		}
		userLiveChoice = null;
	}

	function selectPickedFeature(next: MapSelection): void {
		if (isRecordLayer) return;
		pendingCompactStopRefocus = null;
		if (next.kind === 'vehicle') core.camera.interact();
		commitPickedSelection(next);
		if (!options.wide()) options.callbacks.onOpenMobilePanel?.('list');
		// A vehicle pick opens its detail in place; only route and stop picks move the camera.
		if (next.kind !== 'vehicle') core.focusSelection(next, resolveTargets());
	}

	function selectNearbyStop(stop: WithDistance<SlimStopEntry>): void {
		pendingCompactStopRefocus = null;
		commitPickedSelection({ kind: 'stop', id: stop.id });
		if (!options.wide()) options.callbacks.onOpenMobilePanel?.('list');
		core.focusPoint([stop.lon, stop.lat], 15);
	}

	function closeDetail(): void {
		pendingCompactStopRefocus = null;
		selectionSession.close();
		filterController.chooseOnMap(null);
		showingLookup = Boolean(nearMeController.origin || nearMeController.open);
	}

	function resetRecordState(): void {
		pendingCompactStopRefocus = null;
		recordHover = null;
		recordSelectedId = null;
		recordFocusDetail = false;
		recordFocusedStop = null;
		reportState.recordCount = null;
		reportState.recordApproximate = false;
		reportState.recordSourceDate = null;
		reportState.recordDataSettled = false;
	}

	// URL ingestion
	let ingestedUrlIdentity = '';
	let addressIntentRead = false;
	$effect(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- one-shot parsed URL inside ingestion effect
		const url = new URL(options.currentHref());
		const urlIdentity = `${url.pathname}${url.search}`;
		if (urlIdentity === ingestedUrlIdentity) return;
		ingestedUrlIdentity = urlIdentity;
		filterController.syncFromUrl(url, urlCoordinator.settle(url));
		core.ingestViewHintOnce(
			parseMapViewHint(url.searchParams, provider?.max_bounds ?? manifest.bbox ?? null),
		);
		const hadOrigin = nearMeController.origin !== null;
		nearMeController.syncFromUrl(url.searchParams);
		if (hadOrigin && !nearMeController.origin && !nearMeController.open) showingLookup = false;
		if (
			!addressIntentRead &&
			url.searchParams.get('lookup') === 'address' &&
			!nearMeController.origin
		) {
			addressIntentRead = true;
			openAddress();
		}
		const previousFocus = focusController.pending;
		focusController.syncFromUrl(url.searchParams);
		core.syncUrlFocusDuringRecovery(previousFocus, focusController.pending);
	});

	// Reactive controller synchronization and teardown ownership
	$effect(() => {
		filterController.syncOccupancyAvailability(occupancyAvailable);
	});
	$effect(() => () => {
		releaseSessionOwners([nearMeController.dispose, urlCoordinator.dispose]);
		untrack(() => core.disposeRuntime());
	});
	$effect(() => {
		const unsubscribe = clockPort.subscribe();
		return () => releaseSessionOwners([unsubscribe]);
	});
	$effect(() => {
		const m = map;
		void layerRevision;
		if (m) core.syncFeed();
		else if (untrack(() => processedMotion !== null)) core.syncFeed();
	});
	$effect(() => {
		const m = map;
		void selectionSession.selected;
		void selectionSession.hovered;
		if (m) untrack(() => core.syncEmphasis());
	});
	$effect(() => {
		if (!isRecordLayer) {
			recordHover = null;
			recordSelectedId = null;
			recordFocusDetail = false;
			recordFocusedStop = null;
		}
	});
	$effect.pre(() => {
		core.syncRecordLayerChange(isRecordLayer);
	});
	$effect(() => {
		const record = isRecordLayer;
		const choice = filterController.liveChoice;
		const tripVehicle = chosenTripVehicle;
		const followed = followedVehicle;
		void map;
		void hasFirstIdle;
		untrack(() =>
			core.syncLiveChoice({
				isRecordLayer: record,
				choice,
				tripVehicle,
				followedVehicle: followed,
				select: (next) => {
					const fromUser =
						userLiveChoice !== null &&
						choice !== null &&
						userLiveChoice.kind === choice.kind &&
						userLiveChoice.id === choice.id &&
						(userLiveChoice.kind !== 'line' ||
							choice.kind !== 'line' ||
							userLiveChoice.trip === choice.trip);
					userLiveChoice = null;
					selectionSession.select(next);
					if (!options.wide()) {
						options.callbacks.onOpenMobilePanel?.('list', fromUser ? undefined : { auto: true });
					}
				},
			}),
		);
	});
	$effect(() => {
		const vehicle = followedVehicle;
		void map;
		void recovering;
		void hasFirstIdle;
		untrack(() => core.syncFollowedVehicle(vehicle));
	});
	$effect(() => {
		const record = isRecordLayer;
		const choice = filterController.chosenLine;
		const route = filterController.routeLineRoutes.find((entry) => entry.id === choice?.id);
		void map;
		void recovering;
		void hasFirstIdle;
		untrack(() => core.syncFittedLine({ isRecordLayer: record, chosenLine: choice, route }));
	});
	$effect(() => {
		const pending = focusController.pending;
		void recovering;
		void map;
		if (!pending) return;
		if (!selectionSession.focusReady(pending)) return;
		const compactStop = pending.kind === 'stop' && !options.wide();
		const deferSheetOffset = compactStop && !(options.controlsVisible?.() ?? true);
		untrack(() =>
			core.consumeUrlFocusIfReady({
				pending,
				isFocusReady: selectionSession.focusReady,
				consumeOnce: focusController.consumeOnce,
				resolveTargets,
				animate: compactStop ? false : undefined,
				// While the poster still hides the map, jump immediately with zero inset so the
				// camera is already at zoom 16 before oninitialdata removes the poster.
				insets: deferSheetOffset ? 0 : undefined,
				onFocusedStop: (stopId) => {
					const stop = stopList.find((entry) => entry.id === stopId);
					if (!stop) return;
					if (isRecordLayer) {
						recordFocusedStop = { id: stopId, nonce: (recordFocusedStop?.nonce ?? 0) + 1 };
						recordFocusDetail = true;
						recordSelectedId = stopId;
					} else commitPickedSelection({ kind: 'stop', id: stopId });
					if (!options.wide()) {
						// Move to the stop behind the poster first; once the phone sheet can mount,
						// adjust only the vertical offset so it clears the sheet with no zoom-out.
						if (deferSheetOffset) pendingCompactStopRefocus = [stop.lon, stop.lat];
						options.callbacks.onOpenMobilePanel?.('list', { auto: true });
					}
				},
			}),
		);
	});
	$effect(() => {
		const { phase, lastGoodAt, error } = live.familyStates.vehicles;
		const liveReadingSettled =
			phase === 'ready' || phase === 'failed' || lastGoodAt !== null || Boolean(error);
		const waitStopsForCompactFocus =
			!options.wide() && focusController.pending?.kind === 'stop' && !referenceData.stopsSettled;
		options.callbacks.oninitialdata?.(
			isRecordLayer
				? referenceData.stopsSettled && reportState.recordDataSettled
				: liveReadingSettled && !waitStopsForCompactFocus,
		);
	});
	$effect(() => reportState.attachMap(map));
	$effect(() => {
		if (options.wide() || !hasFirstIdle || !pendingMobileLookup) return;
		pendingMobileLookup = false;
		if (nearMeController.open || nearMeController.origin) {
			options.callbacks.onOpenMobilePanel?.('list', { auto: true });
		}
	});
	$effect(() => {
		const record = isRecordLayer;
		const base = fitFraming;
		const vehicles = live.vehicles?.vehicles;
		untrack(() =>
			core.decideVehicleFrame({
				isRecordLayer: record,
				baseBounds: base?.bounds,
				vehicles,
			}),
		);
	});
	$effect(() => {
		if (!options.wide() && (inViewOpen || options.controlsSheetOpen())) {
			recordHover = null;
			selectionSession.setHovered(null);
			liveHoverPoint = null;
		}
	});
	$effect(() => {
		if (options.wide() && options.controlsSheetOpen()) {
			options.closeControlsSheet();
		}
	});
	$effect(() => {
		const routes = selectionSession.loadedRoutes;
		untrack(() => {
			for (const route of routes) {
				if (route?.directions?.some((direction) => direction.shape)) vehicleMotion.remember(route);
			}
		});
	});
	$effect(() => {
		const coord = pendingCompactStopRefocus;
		if (!coord) return;
		if (options.wide() || !inViewOpen) {
			pendingCompactStopRefocus = null;
			return;
		}
		if (!(options.controlsVisible?.() ?? true) || recovering || !map) return;
		pendingCompactStopRefocus = null;
		untrack(() => core.focusPoint(coord, 16, { animate: false }));
	});
	// Read intent before the map exists so Estimated position can prefetch shapes.
	$effect(() => {
		void motionFrame;
	});

	return {
		core,
		camera: core.camera,
		live,
		panels,
		filterController,
		nearMeController,
		focusController,
		referenceData,
		selection: selectionSession,
		reportState,
		staleCutoffS,
		get scheduleCache() {
			return scheduleCache;
		},
		get mapDirections() {
			return referenceData.routeDirections;
		},
		get map() {
			return map;
		},
		get recovering() {
			return recovering;
		},
		get hasFirstIdle() {
			return hasFirstIdle;
		},
		get processedMotion() {
			return processedMotion;
		},
		get orientation() {
			return orientation;
		},
		get threeD() {
			return threeD;
		},
		get northStatus() {
			return northStatus;
		},
		get mapFailure() {
			return mapFailure;
		},
		get recordLayer() {
			return recordLayer;
		},
		get isRecordLayer() {
			return isRecordLayer;
		},
		get detailOpen() {
			return detailOpen;
		},
		get recordHover() {
			return recordHover;
		},
		set recordHover(value) {
			recordHover = value;
		},
		get recordSelectedId() {
			return recordSelectedId;
		},
		set recordSelectedId(value: string | null) {
			recordSelectedId = value;
		},
		get recordFocusDetail() {
			return recordFocusDetail;
		},
		set recordFocusDetail(value: boolean) {
			recordFocusDetail = value;
		},
		get recordClearNonce() {
			return recordClearNonce;
		},
		get recordFocusedStop() {
			return recordFocusedStop;
		},
		get activeHover() {
			return activeHover;
		},
		get stopList() {
			return stopList;
		},
		get cameraFraming() {
			return cameraFraming;
		},
		get occupancyAvailable() {
			return occupancyAvailable;
		},
		get liveModeNotice() {
			return liveModeNotice;
		},
		get railName() {
			return railName;
		},
		get presentation() {
			return presentation;
		},
		get vehicleMissing() {
			return vehicleMissing;
		},
		mountLive() {
			live.start();
			return () => releaseSessionOwners([() => live.stop()]);
		},
		loadBasemap: repositories.getBasemap,
		onMapReady(m: MapLibreMap, reportSetupFailure?: () => void) {
			core.completeReady(m, {
				reportSetupFailure,
				framing,
				hasPendingUrlFocus: focusController.pending !== null,
				nearMeOrigin: nearMeController.origin,
				consumeSupersededUrlFocus: () => {
					focusController.consumeOnce(() => {});
				},
				refocusNearMe: () => nearMeController.refocus(),
				resolveTargets,
			});
			options.callbacks.onready?.();
		},
		onMapRecovering() {
			options.callbacks.onBeforeRecovery?.();
			core.beginRecovery(focusController.pending !== null);
			options.callbacks.onrecovering?.();
		},
		onMapIdle() {
			core.markIdle();
			options.callbacks.onidle?.();
			options.callbacks.onAfterIdle?.();
		},
		onMapOrientation(next: { bearing: number; pitch: number }) {
			core.handleOrientation(next, translations.northStatus);
		},
		onMapFailure(failure: MapStageFailure | null) {
			mapFailure = failure;
			options.callbacks.onfailure?.(failure);
		},
		onStyleLoad: core.styleLoad,
		onThemeRepaint: core.repaint,
		onBeforeRemove: core.release,
		commitPickedSelection,
		selectPickedFeature,
		selectNearbyStop,
		closeDetail,
		resetRecordState,
		clearLiveHover() {
			selectionSession.setHovered(null);
			liveHoverPoint = null;
		},
		incrementRecordClearNonce() {
			recordClearNonce += 1;
		},
		turnNorth() {
			return core.turnNorth();
		},
		toggleThreeD() {
			core.toggleThreeD(options.reducedMotion());
		},
		wholeNetwork() {
			core.wholeNetwork(fitFraming);
		},
	};
}
