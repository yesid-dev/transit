<script lang="ts">
	import { providerAttribution } from '#lib/i18n/providerAttribution.ts';
	import { liveTimingFor } from '#lib/components/map/liveTiming.ts';
	import { liveReader } from '#lib/live/adapter/index.ts';
	import { observedSize } from '#lib/utils/observedSize.ts';
	import { provideLiveAbsenceContext } from '#lib/site/absence.ts';
	import { measureMapFocusInset } from './mapFocusInset';
	import { providerHasAlerts } from '#lib/providers/providers.ts';
	import {
		hasScheduleOnlyLines,
		lineIsScheduleOnly,
		liveModeUnavailableNotice,
	} from '#lib/site/providerCapabilities.ts';
	import { resolveCityRouteType } from '#lib/site/frameState.ts';
	import { flushSync, getContext, onMount, tick, untrack, type Snippet } from 'svelte';
	import {
		mapRecordSourceDateContext,
		mapSourceCreditContext,
	} from '#lib/site/mapRecordSourceDate.ts';
	import { page } from '$app/state';
	import { Stamp } from '@yesid/ui/brand';
	import { MapFrame, MapMobileDock } from '#lib/components/map/chrome/index.ts';
	import type { SheetDetent } from '@yesid/ui/sheet';
	import { frameCopy } from '#lib/components/shell/frameControlsState.ts';
	import { sheetCopy } from '#lib/components/shell/sheet.copy.ts';
	import { cityAgency, recordStamp } from '#lib/site/presenter.ts';
	import { recordPeriodNoticeReader } from '#lib/site/recordPeriodNoticeContext.ts';
	import RefreshButton from '#lib/components/shell/RefreshButton.svelte';
	import { livePause } from '#lib/live/livePause.ts';
	import {
		FrameControlsExtensionContext,
		type RegisterFrameControlsExtension,
	} from '#lib/components/shell/FrameControls.svelte';
	import {
		mapControlsSheetContext,
		type MapControlsSheetContext,
	} from '#lib/components/shell/mapControlsSheet.ts';
	import MapFrameLegend from './MapFrameLegend.svelte';
	import MapFeedStallBanner from './MapFeedStallBanner.svelte';
	import { trackEvent } from '#lib/site/analytics.ts';
	import { railLegendName } from './mapLegend';
	import { peekRepeatsDetail, type MapHoverPoint, type RecordHoverPeek } from './mapHoverPeek';
	import { isReadingsLayer } from '#lib/site/mapFrame.ts';
	import { MAP_RECORD } from '#lib/seo/routeSeo.ts';
	import { goto } from '$app/navigation';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
	import { getLocale, type Locale } from '#lib/i18n/index.ts';
	import { clock, desktop, theme } from '@yesid/ui/state';
	import { getV1Runtime } from '#lib/live/runtime.ts';
	import { livePresentation } from '#lib/live/livePresentation.ts';
	import { LIVE_FAMILIES, createLiveStore } from '#lib/live/store.svelte.ts';
	import { feedIsStale } from '#lib/live/feedHealth.ts';
	import { getV1Context } from '#lib/live/boot.ts';
	import { getBasemap } from '#lib/providers/repositories/basemap.ts';
	import {
		getRoute,
		getRoutesIndex,
		getStopsIndexSlim,
	} from '#lib/providers/repositories/static.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { nearTargetFromSearchParams } from '#lib/search/mapNear.ts';
	import { parseMapFocus } from '#lib/search/mapFocus.ts';
	import { hasOccupancy } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { MapStage, type WithDistance } from '#lib/components/map/index.ts';
	import { createVehicleMotion } from './vehicleMotion';
	import { getMapRoutes } from '#lib/providers/repositories/scheduleShapes.ts';
	import { motionMode } from '#lib/stores/index.ts';
	import { prefersReducedMotion } from '@yesid/motion/stores/reducedMotion';
	import MapCameraActions from './MapCameraActions.svelte';
	import MapDesktopDetails from './MapDesktopDetails.svelte';
	import MapDetailOverlay from './MapDetailOverlay.svelte';
	import MapFilterControls from './MapFilterControls.svelte';
	import MapInViewPanel from './MapInViewPanel.svelte';
	import MapLiveStamp from './MapLiveStamp.svelte';
	import MapRecordLayerChoice from './MapRecordLayerChoice.svelte';
	import MapStageOverlay from './MapStageOverlay.svelte';
	import MapSurfaceCanvasLayer from './MapSurfaceCanvasLayer.svelte';
	import { zoomForNearMePrecision } from './mapGeo';
	import {
		focusCoordinate,
		fitRouteBounds,
		initialCamera,
		createMapCamera,
		resetNorth,
		setRecordPerspective,
	} from './mapCamera';
	import { vehicleFrame } from './mapVehicleFrame';
	import { nearTargetKey } from './mapNearMe';
	import { createMapNearMeController, type NearMeOrigin } from './mapNearMeController.svelte';
	import { createMapFocusController } from './mapFocusController.svelte';
	import {
		buildFocusClearSearch,
		buildNearTargetSearch,
		clearNearTargetSearch,
		createMapUrlCoordinator,
		MAP_URL_REWRITE,
	} from './mapUrlCoordinator';
	import { createMapFilterController } from './mapFilterController.svelte';
	import { createMapReportState } from './mapReportState.svelte';
	import { mapCopy } from './map.copy';
	import { createMapRuntime, type MapRuntimeFeed } from './mapRuntime.svelte';
	import { createMapSelectionSession, type MapSelection } from './mapSelectionSession.svelte';
	import * as ownerCleanup from './mapOwnerCleanup';
	import { parseMapViewHint, mapViewHintWithinRuntime, type MapViewHint } from './mapViewHint';

	interface Props {
		onready?: () => void;
		onidle?: () => void;
		oninitialdata?: (settled: boolean) => void;
		controlsVisible?: boolean;
		onrecovering?: () => void;
		onfailure?: (failure: MapStageFailure | null) => void;
	}

	let {
		onready,
		onidle,
		oninitialdata,
		controlsVisible = true,
		onrecovering,
		onfailure,
	}: Props = $props();

	const dataClock = getV1Runtime().clock;
	const readRecordNotice = recordPeriodNoticeReader();
	const recordNotice = $derived(readRecordNotice());

	const locale: Locale = getLocale();
	const display = transitDisplay();
	const v1 = getV1Context();
	const manifest = v1.manifest;
	const timeZone = v1.provider?.timezone ?? manifest.tz;
	const staleCutoffS = liveTimingFor(manifest).staleCutoffS;
	const city = v1.provider?.labels[locale].city ?? manifest.city ?? manifest.provider;
	const providerName = v1.provider?.labels[locale].operator ?? manifest.city ?? manifest.provider;
	const t = mapCopy(locale, city);
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const sourceCredit = getContext<(() => string) | undefined>(mapSourceCreditContext);
	const mapControlsSheet = getContext<MapControlsSheetContext | undefined>(mapControlsSheetContext);
	const controlsSheetOpen = $derived(mapControlsSheet?.open() ?? false);
	const alertsAvailable = providerHasAlerts(v1.provider);

	// Seeded from the window before the first render, so the first painted layout is the final one:
	// an assumed 1280 px drew the desktop panel at 844 px, then swapped it for the compact launcher
	// when the resize observer reported, detaching what a reader was about to click. Neither read
	// lays out the page; the observers below keep both exact from then on.
	let mapWidthPx = $state(typeof window === 'undefined' ? 1280 : window.innerWidth);
	let remWidth = $state(
		typeof window === 'undefined'
			? 16
			: Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
	);
	const wide = $derived(
		mapWidthPx > 0 && remWidth > 0 ? mapWidthPx >= 64 * remWidth : desktop.current,
	);

	let heroEl = $state<HTMLDivElement | null>(null);
	const framing = $derived(initialCamera(v1, mapWidthPx, wide));
	const currentMapHref = () => (page.shallow?.url ?? page.url).href;
	const urlCoordinator = createMapUrlCoordinator(new URL(currentMapHref()), goto);

	let mapDirections = $state.raw<ScheduleEdition['route_directions']>();
	const filterController = createMapFilterController({
		currentHref: currentMapHref,
		urlCoordinator,
		alertsAvailable,
		locale,
		timeZone,
		staleCutoffS,
		provider: v1.provider,
		selection: () => session,
		routeDirections: () => mapDirections,
		directionLabel: (direction, headsigns, lang, lineId) =>
			display.directionLabel(direction, headsigns, lang, lineId),
	});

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
		focusOrigin: focusNearMeOrigin,
		onOrigin: () => {
			nearMeController.open = false;
			showNearbyPanel();
			void tick().then(() =>
				inViewBody
					?.querySelector<HTMLElement>('[data-slot="map-nearby-stops"] h2')
					?.focus({ preventScroll: true }),
			);
		},
		fetch: (input, init) => globalThis.fetch(input, init),
		getGeolocation: () => (typeof navigator === 'undefined' ? null : navigator['geolocation']),
		isSecureContext: () => typeof window === 'undefined' || window.isSecureContext,
		translations: t,
	});
	const focusController = createMapFocusController({
		readFocus: parseMapFocus,
		clearFocus: () => {
			const url = urlCoordinator.currentUrl();
			void urlCoordinator.goto(
				buildFocusClearSearch(url.searchParams, url.pathname),
				MAP_URL_REWRITE,
			);
		},
	});

	let recovering = $state(false);
	let orientation = $state({ bearing: 0, pitch: 0 });
	let recordThreeD = $state(false);
	let northPending = false;
	let northStatus = $state('');
	function onMapOrientation(next: { bearing: number; pitch: number }): void {
		orientation = next;
		if (next.bearing !== 0 || next.pitch !== 0) northStatus = '';
		if (northPending && next.bearing === 0 && next.pitch === 0) {
			northPending = false;
			northStatus = t.northStatus;
		}
	}
	function turnNorth(): void {
		if (!map || recovering) return;
		recordThreeD = false;
		northStatus = '';
		northPending = true;
		resetNorth(map);
		map.getCanvas().focus({ preventScroll: true });
	}
	const camera = createMapCamera<MapSelection>();
	const cameraIntents = camera.intents;
	let recoveryFocusTarget: HTMLElement | null = null;

	let ingestedUrlIdentity = '';
	let addressIntentRead = false;
	let pendingViewHint: MapViewHint | null = null;
	let ingestedViewHint = false;
	$effect(() => {
		const url = new URL(currentMapHref());
		const urlIdentity = `${url.pathname}${url.search}`;
		if (urlIdentity === ingestedUrlIdentity) return;
		ingestedUrlIdentity = urlIdentity;
		filterController.syncFromUrl(url, urlCoordinator.settle(url));
		if (!ingestedViewHint) {
			ingestedViewHint = true;
			pendingViewHint = parseMapViewHint(
				url.searchParams,
				v1.provider?.max_bounds ?? manifest.bbox ?? null,
			);
		}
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
		if (recovering && focusController.pending !== previousFocus) {
			if (focusController.pending) cameraIntents.state({ kind: 'url' });
			else if (cameraIntents.pending?.kind === 'url') cameraIntents.state(null);
		}
	});

	const live = createLiveStore(manifest, liveReader, {
		families: alertsAvailable ? ['vehicles', 'alerts'] : ['vehicles'],
	});
	const occupancyAvailable = $derived(
		hasOccupancy(v1.provider?.inputs.occupancy, live.vehicles?.vehicles ?? []),
	);
	$effect(() => {
		filterController.syncOccupancyAvailability(occupancyAvailable);
	});
	function reportMapCleanupFailure(error: unknown): void {
		ownerCleanup.reportCleanupFailure('MapHero cleanup failed', error);
	}
	function releaseMapOwner(dispose: () => void): void {
		ownerCleanup.releaseWithRetry(dispose, reportMapCleanupFailure);
	}
	$effect(() => () => {
		releaseMapOwner(nearMeController.dispose);
		releaseMapOwner(urlCoordinator.dispose);
	});
	onMount(() => {
		live.start();
		return () => releaseMapOwner(() => live.stop());
	});
	$effect(() => {
		const unsubscribe = clock.subscribe();
		return () => releaseMapOwner(unsubscribe);
	});

	let mapFailure = $state<MapStageFailure | null>(null);
	let hasFirstIdle = $state(false);
	const scheduleCache = $derived.by(() => {
		void getV1Runtime().refresh.epoch;
		return new Map<string, unknown>();
	});
	const vehicleMotion = createVehicleMotion((ids) => getMapRoutes(ids, { cache: scheduleCache }), {
		now: () => untrack(() => clock.serverNow),
		continuous: () => untrack(() => clock.serverNowContinuousMs()),
	});
	let referenceReady = $state(false);
	const session = createMapSelectionSession({
		referenceReady: () => referenceReady,
		initialRoutes: () => page.data.schedule?.routes ?? [],
		get nameSeparators() {
			return v1.provider?.name_separators;
		},
		live,
		repositories: {
			getRoute: (id, ctx) => getRoute(id, { ...ctx, cache: scheduleCache }),
			getStopsIndexSlim,
			getRoutesIndex: (ctx) => getRoutesIndex({ ...ctx, cache: scheduleCache }),
		},
		filters: filterController.store,
		locale,
		timeZone,
		staleCutoffS,
		serverNow: () => dataClock.serverNow,
		alertsAvailable,
		scheduleOnly: (id, type) => lineIsScheduleOnly(page.data.provider, id, type),
		drawRoutes: () => !filterController.isRecordLayer,
		setTripScope: live.setTripScope,
	});

	const reportState = createMapReportState({
		locale,
		providerId: manifest.provider,
		providerName,
		provider: v1.provider,
		attribution: manifest.attribution,
		timeZone,
		staleCutoffS,
		serverNow: () => dataClock.serverNow,
		live,
		filters: filterController,
		selection: session,
		nearMe: nearMeController,
		routeDirections: () => mapDirections,
	});

	let liveHoverPoint = $state.raw<MapHoverPoint | null>(null);
	let recordHover = $state.raw<{
		peek: RecordHoverPeek;
		point: MapHoverPoint;
		pinned?: boolean;
	} | null>(null);
	let recordSelectedId = $state<string | null>(null);
	let recordClearNonce = $state(0);
	let recordFocusedStop = $state<{ readonly id: string; readonly nonce: number } | null>(null);
	const runtime = createMapRuntime({
		selection: session,
		readFeed: readMapFeed,
		onpick: selectPickedFeature,
		onhoverpoint: (point) => (liveHoverPoint = point),
	});
	const map = $derived(runtime.map);
	const recordLayer = $derived(filterController.recordLayer);
	const isRecordLayer = $derived(filterController.isRecordLayer);
	// The rail's Mode on Live: a type the agency publishes no positions for gets a notice in the
	// in-view list, while its lines and stops stay drawn from the schedule.
	const liveModeNotice = $derived(
		isRecordLayer
			? undefined
			: liveModeUnavailableNotice(
					page.data.provider,
					resolveCityRouteType(
						filterController.store.state.mapReadings?.vehicleType,
						page.data.routeTypes,
					),
					locale,
				),
	);
	$effect(() => {
		if (!isRecordLayer) {
			recordHover = null;
			recordSelectedId = null;
			recordFocusedStop = null;
		}
	});
	let previousRecordView: boolean | undefined;
	$effect.pre(() => {
		const record = isRecordLayer;
		// Changing views keeps the current camera through the new layer and panel layout.
		if (previousRecordView !== undefined && previousRecordView !== record) camera.interact();
		previousRecordView = record;
	});
	function toggleRecordPerspective(): void {
		if (!map || recovering) return;
		recordThreeD = !recordThreeD;
		camera.interact();
		setRecordPerspective(map, recordThreeD, $prefersReducedMotion);
	}
	$effect(() => {
		if (isRecordLayer || !recordThreeD) return;
		recordThreeD = false;
		const instance = map;
		if (instance) untrack(() => setRecordPerspective(instance, false, true));
	});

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
	let appliedChoice: string | null = null;
	let followedPosition: { map: MapLibreMap; id: string; lat: number; lon: number } | null = null;

	$effect(() => {
		if (isRecordLayer) return;
		const choice = filterController.liveChoice;
		const tripVehicle = chosenTripVehicle;
		if (choice && (!map || !hasFirstIdle)) return;
		if (choice?.kind === 'vehicle' && !followedVehicle) return;
		const identity = choice ? JSON.stringify([choice, tripVehicle?.id]) : null;
		if (identity === appliedChoice) return;
		appliedChoice = identity;
		untrack(() => {
			if (choice) {
				session.select(
					choice.kind === 'vehicle'
						? { kind: 'vehicle', id: choice.id }
						: tripVehicle
							? { kind: 'vehicle', id: tripVehicle.id }
							: { kind: 'route', id: choice.id },
					'pick',
				);
			} else {
				followedPosition = null;
			}
		});
	});

	$effect(() => {
		const vehicle = followedVehicle;
		const target = map;
		if (!vehicle || !target || recovering || !hasFirstIdle) return;
		const previous = followedPosition;
		const { id, lat, lon } = vehicle;
		if (
			previous?.map === target &&
			previous.id === id &&
			previous.lat === lat &&
			previous.lon === lon
		)
			return;
		followedPosition = { map: target, id, lat, lon };
		untrack(() => {
			camera.interact();
			if (previous?.map !== target || previous.id !== id) focusCoordinate(target, [lon, lat], 16);
			else target.jumpTo({ center: [lon, lat] });
		});
	});

	let fittedLine: { map: MapLibreMap; id: string } | null = null;
	$effect(() => {
		if (isRecordLayer) return;
		const choice = filterController.chosenLine;
		const target = map;
		const route = filterController.routeLineRoutes.find((entry) => entry.id === choice?.id);
		if (!choice || choice.trip || !target || recovering || !hasFirstIdle || !route) {
			fittedLine = null;
			return;
		}
		if (fittedLine?.map === target && fittedLine.id === choice.id) return;
		if (untrack(() => fitRouteBounds(target, route))) fittedLine = { map: target, id: choice.id };
	});

	$effect(() => {
		const { phase, lastGoodAt, error } = live.familyStates.vehicles;
		const liveReadingSettled =
			phase === 'ready' || phase === 'failed' || lastGoodAt !== null || Boolean(error);
		oninitialdata?.(
			isRecordLayer ? session.stopsSettled && reportState.recordDataSettled : liveReadingSettled,
		);
	});
	const publishRecordSourceDate = getContext<((date: string | null) => void) | undefined>(
		mapRecordSourceDateContext,
	);
	$effect(() => {
		publishRecordSourceDate?.(isRecordLayer ? reportState.recordSourceDate : null);
		return () => publishRecordSourceDate?.(null);
	});

	let mapFiltersOpen = $state(false);
	function showLineFilters(): void {
		mapFiltersOpen = true;
		if (!wide) openMapControlsSheet();
		void tick()
			.then(() => tick())
			.then(() => {
				if (!wide && !controlsSheetOpen) return;
				document.querySelector<HTMLElement>('[data-map-reading-line-picker] button')?.focus();
			});
	}

	// One camera capture per settled move or resize. Animation frames never rebuild the list.
	$effect(() => reportState.attachMap(map));

	let showingLookup = $state(false);
	const detailOpen = $derived(session.detailOpen && !isRecordLayer && !showingLookup);
	let inViewOpen = $state(false);
	let mobilePanel = $state<'list' | 'legend'>('list');
	let peekHeight = $state(48);
	let pendingMobileLookup = $state(false);
	let inViewDetent = $state('half');
	const detents: readonly SheetDetent[] = [
		{ id: 'peek', size: '168px', label: sheetCopy[locale].peek },
		{ id: 'half', size: '50%', label: sheetCopy[locale].half },
		{ id: 'full', size: '90%', label: sheetCopy[locale].full },
	];
	$effect(() => {
		if (wide || !hasFirstIdle || !pendingMobileLookup) return;
		pendingMobileLookup = false;
		if (nearMeController.open || nearMeController.origin) showMapPanel('list');
	});
	let liveListLimit = $state(12);
	let mobileScrollTop = 0;
	let listScrollBeforeSelection: number | null = null;
	let restoreListTrigger = false;
	let inViewTrigger = $state<HTMLButtonElement | null>(null);
	let controlsTrigger = $state<HTMLButtonElement | null>(null);
	let sheetTrigger: HTMLButtonElement | null = null;
	let inViewBody = $state<HTMLDivElement | null>(null);
	let returnVehicle = $state<string | null>(null);
	const stopList = $derived(session.stops);
	const fitFraming = $derived.by(() => {
		if (v1.provider?.fit_bounds || !stopList.length) return framing;
		const routeTypes = new Map(session.routesIndex.map(({ id, type }) => [id, type ?? null]));
		return initialCamera(
			{
				...v1,
				stops: stopList,
				routeDirections: mapDirections,
				hasLiveLine: (id) => !lineIsScheduleOnly(v1.provider, id, routeTypes.get(id) ?? null),
			},
			mapWidthPx,
			wide,
		);
	});
	// The first live view frames where the vehicles are (S1), decided once from the first vehicle
	// set so a refresh never moves the map; "Whole network" returns to the service area for good.
	let vehicleBounds = $state.raw<[number, number, number, number] | null>(null);
	let vehicleFrameDecided = false;
	$effect(() => {
		if (vehicleFrameDecided || isRecordLayer) return;
		const base = fitFraming;
		const vehicles = live.vehicles?.vehicles;
		if (!base || !vehicles?.length) return;
		vehicleFrameDecided = true;
		vehicleBounds = vehicleFrame(vehicles, base.bounds);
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
	$effect(() => {
		if (!referenceReady) return;
		const cache = scheduleCache;
		let active = true;
		void import('#lib/live/adapter/liveTransport.static.ts')
			.then(({ getMapRouteDirections }) =>
				getMapRouteDirections({ providerId: manifest.provider, cache }),
			)
			.then(
				(directions) => {
					if (active) mapDirections = directions;
				},
				() => {},
			);
		return () => {
			active = false;
		};
	});

	const activeHover = $derived.by(() => {
		if (!wide && (inViewOpen || detailOpen || controlsSheetOpen)) return null;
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
			session.hoverPeek &&
			!peekRepeatsDetail(session.hoverPeek, detailOpen ? session.selected : null)
		) {
			return { peek: session.hoverPeek, point: liveHoverPoint, pinned: false };
		}
		return null;
	});
	$effect(() => {
		if (!wide && (inViewOpen || detailOpen || controlsSheetOpen)) {
			recordHover = null;
			session.setHovered(null);
			liveHoverPoint = null;
		}
	});
	$effect(() => {
		if ((detailOpen || wide) && mapControlsSheet?.open()) {
			mapControlsSheet.setOpen(false);
		}
	});
	$effect(() => {
		if (!recordHover?.pinned) return;
		const dismissOnOutsideTap = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) {
				recordHover = null;
				return;
			}
			if (target.closest('[data-slot="map-hover-card"]')) return;
			const canvas = map?.getCanvas?.();
			if (canvas && (target === canvas || canvas.contains(target))) return;
			recordHover = null;
		};
		document.addEventListener('pointerdown', dismissOnOutsideTap, true);
		return () => document.removeEventListener('pointerdown', dismissOnOutsideTap, true);
	});
	const hoverActive = $derived(Boolean(activeHover?.point));
	const hoverPeekBounds = $derived.by(() => {
		const instance = map;
		// Measure only on hover activation or layout/panel transitions, never on every mousemove pixel.
		void wide;
		void mapWidthPx;
		void remWidth;
		void peekHeight;
		void detailOpen;
		void inViewOpen;
		void controlsSheetOpen;
		void mapFiltersOpen;
		void nearMeController.open;
		void nearMeController.origin;
		void isRecordLayer;
		void reportState.camera?.width;
		void reportState.camera?.height;
		if (!hoverActive || !instance) return null;
		const inset = measureMapFocusInset(instance);
		if (!inset.containerWidth || !inset.containerHeight) return null;
		const left = inset.fitPadding.left;
		const top = inset.fitPadding.top;
		const right = Math.max(left, inset.containerWidth - inset.fitPadding.right);
		const bottom = Math.max(top, inset.containerHeight - inset.fitPadding.bottom);
		return { x: left, y: top, width: right - left, height: bottom - top };
	});
	type MapRecordPanelComponent = typeof import('./MapRecordPanel.svelte').default;
	let RecordPanel = $state.raw<MapRecordPanelComponent | null>(null);
	let recordContent = $state.raw<Snippet<[Snippet | undefined]> | undefined>(undefined);
	let recordHeadline = $state<string | null>(null);
	$effect(() => {
		if (!isRecordLayer) {
			recordContent = undefined;
			recordHeadline = null;
			recordHover = null;
			recordSelectedId = null;
			reportState.recordCount = null;
			reportState.recordApproximate = false;
			reportState.recordSourceDate = null;
			reportState.recordDataSettled = false;
			return;
		}
		if (RecordPanel) return;
		let active = true;
		void import('./MapRecordPanel.svelte').then((module) => {
			if (active) RecordPanel = module.default;
		});
		return () => {
			active = false;
		};
	});
	const routeList = $derived(session.routeList);
	const railName = $derived(railLegendName(locale, page.data.provider, session.routesIndex));
	provideLiveAbsenceContext(() => ({
		familyStates: live.familyStates,
		providerId: v1.manifest.provider,
		staleCutoffS,
	}));
	const presentation = $derived(
		livePresentation({
			familyStates: live.familyStates,
			families: LIVE_FAMILIES,
			timeZone,
			locale,
			page: 'map',
			selection: session.selected,
			vehicleCount: live.vehicles?.vehicles.length ?? null,
			agency: cityAgency(page.data.provider),
		}),
	);

	const title = $derived(
		isRecordLayer ? MAP_RECORD.title[locale] : tr('Live map', 'Carte en direct'),
	);
	const viewLabel = $derived(
		isReadingsLayer(recordLayer)
			? tr('Record results', 'Résultats du bilan')
			: tr('What is in view', 'Ce qui est en vue'),
	);
	// The map region is named for what it draws: vehicles live, the record of stops otherwise.
	const regionLabel = $derived(isRecordLayer ? t.recordMapLabel : t.mapLabel);

	function selectReportVehicle(id: string): void {
		camera.interact();
		returnVehicle = id;
		const scroller = inViewScroller();
		listScrollBeforeSelection = scroller?.scrollTop ?? null;
		commitPickedSelection({ kind: 'vehicle', id });
		void tick().then(() => {
			if (wide && scroller) scroller.scrollTop = 0;
		});
	}
	function inViewScroller(): HTMLElement | null {
		return (
			inViewBody?.closest('[data-slot="map-details"], [data-slot="bottom-sheet-body"]') ?? null
		);
	}
	function restoreInViewScroll(node: HTMLDivElement): void {
		node.scrollTop = mobileScrollTop;
	}
	$effect(() => {
		const routes = session.loadedRoutes;
		untrack(() => {
			for (const route of routes) {
				if (route?.directions?.some((direction) => direction.shape)) vehicleMotion.remember(route);
			}
		});
	});
	function commitPickedSelection(next: MapSelection) {
		showingLookup = false;
		session.select(next, 'pick');
		if (next.kind === 'vehicle') {
			const choice = { kind: 'vehicle', id: next.id } as const;
			const vehicle = live.index.byVehicleId.get(next.id);
			if (map && vehicle)
				followedPosition = { map, id: next.id, lat: vehicle.lat, lon: vehicle.lon };
			appliedChoice = JSON.stringify([choice, null]);
			filterController.chooseOnMap(choice);
		} else if (next.kind === 'route') {
			const choice = { kind: 'line', id: next.id } as const;
			appliedChoice = JSON.stringify([choice, null]);
			filterController.chooseOnMap(choice);
		} else if (filterController.liveChoice) {
			filterController.chooseOnMap(null);
		}
	}
	function selectPickedFeature(next: MapSelection) {
		if (isRecordLayer) return;
		if (next.kind === 'vehicle') camera.interact();
		commitPickedSelection(next);
		// A vehicle pick opens its detail in place; only route and stop picks move the camera.
		if (next.kind !== 'vehicle') focusSelection(next);
	}
	function closeDetail() {
		session.close();
		filterController.chooseOnMap(null);
		showingLookup = Boolean(nearMeController.origin || nearMeController.open);
		const id = returnVehicle;
		returnVehicle = null;
		if (!id) return;
		const scroll = listScrollBeforeSelection;
		listScrollBeforeSelection = null;
		void tick().then(() => {
			const scroller = inViewScroller();
			if (scroller && scroll !== null) scroller.scrollTop = scroll;
			const row = inViewBody?.querySelector<HTMLElement>(
				`[data-in-view-vehicle="${CSS.escape(id)}"]`,
			);
			const heading = inViewBody?.querySelector<HTMLElement>('[data-map-in-view-title]');
			(row ?? heading)?.focus({ preventScroll: Boolean(row) });
		});
	}
	function clearDetailOnEscape(event: KeyboardEvent) {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if (recordHover) {
			event.preventDefault();
			recordHover = null;
			return;
		}
		if (isRecordLayer && recordSelectedId) {
			if (!(event.target instanceof HTMLElement) || !ownsMapFocus(event.target)) return;
			event.preventDefault();
			recordClearNonce += 1;
			return;
		}
		if (session.hovered && !detailOpen) {
			event.preventDefault();
			session.setHovered(null);
			liveHoverPoint = null;
			return;
		}
		if (!detailOpen && !vehicleMissing) return;
		if (!(event.target instanceof HTMLElement) || !ownsMapFocus(event.target)) return;
		event.preventDefault();
		closeDetail();
	}

	function showMapPanel(panel: 'list' | 'legend', trigger: HTMLButtonElement | null = null) {
		if (detailOpen) closeDetail();
		if (wide) return;
		if (mapControlsSheet?.open()) mapControlsSheet.setOpen(false);
		if (trigger || !inViewOpen) sheetTrigger = trigger;
		mobilePanel = panel;
		if (!inViewOpen) inViewDetent = 'half';
		inViewOpen = true;
	}

	function openMapControlsSheet(trigger: HTMLButtonElement | null = controlsTrigger) {
		if (detailOpen) closeDetail();
		if (wide) return;
		if (inViewOpen) {
			restoreListTrigger = false;
			sheetTrigger = null;
			flushSync(() => {
				inViewOpen = false;
			});
		}
		if (trigger && document.activeElement !== trigger) {
			trigger.focus({ preventScroll: true });
		}
		mapControlsSheet?.setOpen(true);
	}

	function openAddress() {
		nearMeController.open = true;
		showNearbyPanel();
	}

	function showNearbyPanel() {
		showingLookup = true;
		if (wide || !hasFirstIdle) pendingMobileLookup = true;
		else showMapPanel('list');
	}

	function focusSelection(selection: MapSelection, target: MapLibreMap | null = map): boolean {
		if (recovering) {
			cameraIntents.state({ kind: 'selection', selection });
			return true;
		}
		if (selection.kind === 'stop') return focusStop(selection.id, target);
		if (selection.kind === 'vehicle') return focusVehicle(selection.id, target);
		return focusRoute(selection.id, target);
	}

	function focusStop(id: string, target: MapLibreMap | null = map): boolean {
		const stop = stopList.find((s) => s.id === id);
		if (!stop) return false;
		return focusCoordinate(target, [stop.lon, stop.lat], 16);
	}

	function focusVehicle(id: string, target: MapLibreMap | null = map): boolean {
		const vehicle = (live.vehicles?.vehicles ?? []).find((v) => v.id === id);
		if (!vehicle) return false;
		return focusCoordinate(target, [vehicle.lon, vehicle.lat], 16);
	}

	function focusRoute(id: string, target: MapLibreMap | null = map): boolean {
		const route = routeList.find((r) => r.id === id);
		if (!route) return false;
		return fitRouteBounds(target, route);
	}

	$effect(() => {
		const pending = focusController.pending;
		if (recovering || !map || !pending) return;
		if (!session.focusReady(pending)) return;
		focusController.consumeOnce((focus) => {
			focusSelection(focus);
			if (isRecordLayer && focus.kind === 'stop') {
				recordFocusedStop = { id: focus.id, nonce: (recordFocusedStop?.nonce ?? 0) + 1 };
				if (!wide) showMapPanel('list');
			}
		});
	});

	function focusNearMeOrigin(origin: NearMeOrigin): void {
		const coord: [number, number] = [origin.lon, origin.lat];
		const minZoom = zoomForNearMePrecision(origin.precision);
		if (recovering) cameraIntents.state({ kind: 'point', coord, minZoom });
		else focusCoordinate(map, coord, minZoom);
	}

	function selectNearbyStop(stop: WithDistance<SlimStopEntry>): void {
		commitPickedSelection({ kind: 'stop', id: stop.id });
		if (recovering)
			cameraIntents.state({ kind: 'point', coord: [stop.lon, stop.lat], minZoom: 15 });
		else focusCoordinate(map, [stop.lon, stop.lat], 15);
	}

	function onMapReady(m: MapLibreMap, reportSetupFailure?: () => void): void {
		const wasRecovering = recovering;
		hasFirstIdle = false;
		runtime.ready(m, reportSetupFailure);
		referenceReady = true;
		if (wasRecovering) {
			recovering = false;
			cameraIntents.replay((intent) => {
				if (focusController.pending) focusController.consumeOnce(() => {});
				if (intent.kind === 'point') focusCoordinate(m, intent.coord, intent.minZoom);
				else focusSelection(intent.selection, m);
			});
		} else {
			const hint = pendingViewHint;
			pendingViewHint = null;
			// An explicit focus or near-me search is this page's own intent and outranks the link.
			if (
				hint &&
				framing &&
				!focusController.pending &&
				!nearMeController.origin &&
				mapViewHintWithinRuntime(hint, m)
			) {
				const canvas = m.getCanvas();
				const inputs = {
					...framing,
					size: { width: canvas.clientWidth, height: canvas.clientHeight },
					fitPadding: measureMapFocusInset(m).fitPadding,
				};
				// Restore constraints around the copied view before setting its centre.
				// A different initial title height must not clamp the link to the new fit.
				camera.attach(m, inputs, {
					...camera.capture(m, inputs),
					center: [hint.center[0], hint.center[1]],
					zoom: hint.zoom,
					bearing: hint.bearing,
					pitch: hint.pitch,
					owner: 'user',
				});
			}
			nearMeController.refocus();
		}
		onready?.();
	}

	function onMapRecovering(): void {
		const focused = document.activeElement;
		const ownedFocus = focused instanceof HTMLElement && ownsMapFocus(focused) ? focused : null;
		recoveryFocusTarget =
			ownedFocus && !ownedFocus.closest('[data-map-runtime]') ? ownedFocus : null;
		ownedFocus?.blur();
		recovering = true;
		cameraIntents.state(focusController.pending ? { kind: 'url' } : null);
		onrecovering?.();
	}

	function ownsMapFocus(element: HTMLElement): boolean {
		return Boolean(
			heroEl?.contains(element) ||
			element.closest(
				'[data-map-controls], [data-slot="map-mobile-sheet"], [data-slot="surface-rail"], .surface-rail-sheet, .surface-rail-scrim',
			),
		);
	}

	function onMapIdle(): void {
		hasFirstIdle = true;
		const focused = recoveryFocusTarget;
		recoveryFocusTarget = null;
		onidle?.();
		if (focused) {
			void tick().then(() => {
				if (
					!recovering &&
					focused.isConnected &&
					ownsMapFocus(focused) &&
					document.activeElement === document.body &&
					!focused.closest('[inert]')
				) {
					focused.focus({ preventScroll: true });
				}
			});
		}
	}

	function onMapFailure(failure: MapStageFailure | null): void {
		mapFailure = failure;
		onfailure?.(failure);
	}

	const motionFrame = $derived(
		vehicleMotion.read(isRecordLayer ? null : reportState.mapVehicles, {
			preference: motionMode.current,
			// Paused live updates (WCAG 2.2.2) also stop vehicles gliding between reports.
			reducedMotion: $prefersReducedMotion || livePause.paused,
			ready: hasFirstIdle,
			stale: feedIsStale(live.familyStates.vehicles.health),
			ttlS: manifest.files.live.ttl_s,
			sourceLagS: liveTimingFor(manifest).sourceLagS,
			stops: stopList,
			filter: filterController.effectiveFilter,
		}),
	);

	// Read intent before the map exists so Estimated position can prefetch shapes.
	$effect(() => {
		void motionFrame;
	});

	function readMapFeed(): MapRuntimeFeed {
		const filter = filterController.effectiveFilter;
		return {
			routes: {
				items: isRecordLayer ? [] : filterController.routeLineRoutes,
				selected: session.selectedRouteLine,
			},
			vehicles: {
				...motionFrame,
				...(isRecordLayer ? { items: [], tickKey: null } : {}),
				filter,
				alertIds: session.alertVehicleIds,
				selectedId: session.selectedVehicleId,
			},
			stops: {
				items: isRecordLayer ? [] : filterController.scopedStops,
				filter,
				alertIds: session.alertStopIds,
				selectedId: session.selectedStopId,
				upcomingStops:
					!isRecordLayer && session.detail?.kind === 'vehicle'
						? new Set(session.detail.nextStops.slice(0, 5).map((stop) => stop.id))
						: undefined,
			},
			nearTarget: {
				target: nearMeController.origin,
			},
		};
	}

	// Opening/resizing detail surfaces refits only while the camera is fit-owned.
	$effect(() => {
		const instance = map;
		const target = cameraFraming;
		void detailOpen;
		void wide;
		if (!instance) return;
		let disposed = false;
		const update = () => {
			if (disposed) return;
			if (!heroEl) return;
			const inset = measureMapFocusInset(instance);
			if (!inset.containerWidth || !inset.containerHeight) return;
			if (import.meta.env.MODE === 'e2e')
				heroEl.dataset.cameraPadding = JSON.stringify(inset.fitPadding);
			// Without published bounds MapStage constructs no map; never refit a fabricated camera.
			if (!target) return;
			camera.update(instance, {
				...target,
				size: { width: inset.containerWidth, height: inset.containerHeight },
				fitPadding: inset.fitPadding,
			});
		};
		const observer = new ResizeObserver(update);
		void tick().then(() => {
			if (disposed) return;
			if (heroEl) observer.observe(heroEl);
			for (const el of document.querySelectorAll(
				'.map-head, [data-slot="map-details"], [data-frame-controls], [data-slot="surface-rail-mobile"]',
			))
				observer.observe(el);
			update();
		});
		return () => {
			disposed = true;
			observer.disconnect();
		};
	});
	function wholeNetwork(): void {
		if (!map || !fitFraming) return;
		vehicleBounds = null;
		const inset = measureMapFocusInset(map);
		camera.update(
			map,
			{
				...fitFraming,
				size: { width: inset.containerWidth, height: inset.containerHeight },
				fitPadding: inset.fitPadding,
			},
			true,
		);
	}

	const registerControls = getContext<RegisterFrameControlsExtension | undefined>(
		FrameControlsExtensionContext,
	);
	$effect(() =>
		registerControls?.({
			between: layerChoice,
			extra: mapControls,
			after: desktopLegend,
			hideSummary: () => !wide && remWidth >= 24,
		}),
	);
</script>

{#snippet mapBody()}
	<MapStage
		{camera}
		class="map-hero-stage"
		basemapLoader={({ signal }) => getBasemap({ signal })}
		theme={theme.current}
		center={cameraFraming?.center}
		bounds={cameraFraming?.bounds}
		maxBounds={cameraFraming?.maxBounds}
		fitPadding={cameraFraming?.fitPadding}
		onready={onMapReady}
		onorientation={onMapOrientation}
		onrecovering={onMapRecovering}
		onidle={onMapIdle}
		onstyleload={runtime.styleLoad}
		onthemerepaint={runtime.repaint}
		onerror={onMapFailure}
		onbeforeremove={runtime.release}
		customAttribution={!wide && sourceCredit
			? sourceCredit()
			: v1.provider?.download_licence?.source_date_required
				? null
				: providerAttribution(manifest.provider, manifest.attribution, locale)}
		locale={{
			'Map.Title': t.mapCanvasLabel,
			'AttributionControl.ToggleAttribution': t.attributionToggle,
		}}
		label={regionLabel}
		landmark={false}
	/>
{/snippet}

{#snippet detailPanel()}
	<MapDetailOverlay
		detail={session.detail}
		selectionKind={session.selected?.kind}
		routesIndex={session.routesIndex}
		nextStopFeedGap={reportState.nextStopFeedGap}
		{locale}
		{timeZone}
		url={filterController.recordUrl}
		city={manifest.provider}
		provider={page.data.provider}
		vehiclesInView={session.detail?.kind === 'route'
			? reportState.vehiclesInViewForRoute(session.detail.id)
			: null}
		notReporting={session.vehicleAbsence !== null}
		detailLineId={reportState.detailLineId}
		chosenTrip={filterController.chosenLine?.trip}
		tripOptions={reportState.liveTripOptions}
		onclose={closeDetail}
		onchoose={filterController.chooseOnMap}
	/>
{/snippet}

{#snippet mapControls()}
	{#if !mapFailure}
		<MapFilterControls
			filters={filterController}
			bind:open={mapFiltersOpen}
			{locale}
			copy={t}
			{occupancyAvailable}
			v1Provider={v1.provider}
			{providerName}
			routesIndex={session.routesIndex}
			stops={stopList}
			onLocateMe={() => {
				trackEvent('Locate Me');
				showNearbyPanel();
				nearMeController.useLocation();
			}}
			onOpenAddress={openAddress}
		/>
	{/if}
{/snippet}

{#snippet layerChoice()}
	<MapRecordLayerChoice
		layer={recordLayer}
		options={filterController.recordOptions}
		threeD={recordThreeD}
		disabled={!map || recovering}
		{locale}
		onSelectLayer={filterController.changeRecordLayer}
		onToggleThreeD={toggleRecordPerspective}
	/>
{/snippet}

{#snippet desktopLegend()}
	<MapFrameLegend
		{locale}
		layer={recordLayer}
		threeD={recordThreeD}
		approximate={reportState.recordApproximate}
		colourBy={filterController.colourBy}
		{railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		{staleCutoffS}
		collapsible
	/>
{/snippet}

{#snippet phoneLegend()}
	<MapFrameLegend
		{locale}
		layer={recordLayer}
		threeD={recordThreeD}
		approximate={reportState.recordApproximate}
		colourBy={filterController.colourBy}
		{railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		{staleCutoffS}
	/>
{/snippet}

{#snippet stamp()}
	{#if isRecordLayer && filterController.recordPeriod}
		<div data-slot="freshness-stamp" data-form="record">
			<time datetime={filterController.recordPeriod.to}
				><Stamp kind="record" label={recordStamp(filterController.recordPeriod, locale)} /></time
			>
		</div>
	{:else if !isRecordLayer && presentation.stamp.visible}
		<div class="map-stamp-line">
			<MapLiveStamp
				stamp={presentation.stamp}
				{locale}
				{timeZone}
				{wide}
				latestReportLabel={t.latestReport}
			/>
			<RefreshButton {locale} fixedTapTarget />
		</div>
	{/if}
{/snippet}

{#snippet inViewPanel(recordContent: Snippet<[Snippet | undefined]> | undefined)}
	<MapInViewPanel
		bind:bodyEl={inViewBody}
		bind:limit={liveListLimit}
		{isRecordLayer}
		{wide}
		{detailOpen}
		{locale}
		city={manifest.provider}
		copy={t}
		{presentation}
		{nearMeController}
		{reportState}
		routesIndex={session.routesIndex}
		modeNotice={liveModeNotice}
		{recordContent}
		{stamp}
		{detailPanel}
		onCloseLookup={() => {
			nearMeController.open = false;
			showingLookup = nearMeController.origin !== null;
		}}
		onClearNearby={() => {
			nearMeController.clear();
			showingLookup = false;
		}}
		onSelectNearbyStop={selectNearbyStop}
		onSelectReportVehicle={selectReportVehicle}
	/>
{/snippet}

{#snippet stage()}
	<div class="map-surface" data-slot="map-surface">
		<MapSurfaceCanvasLayer {mapBody} />
		<MapStageOverlay
			{mapFailure}
			{vehicleMissing}
			{isRecordLayer}
			{wide}
			{locale}
			copy={t}
			{presentation}
			{activeHover}
			{hoverPeekBounds}
			feedGap={reportState.nextStopFeedGap}
			onCloseDetail={closeDetail}
			onDismissHover={() => (recordHover = null)}
			onOpenRecordDetail={() => {
				recordHover = null;
				showMapPanel('list');
			}}
		/>
	</div>
{/snippet}

{#snippet mapContent(
	recordContent: Snippet<[Snippet | undefined]> | undefined,
	recordHeadline: string | null,
)}
	{#snippet phoneList()}
		<div
			data-slot="bottom-sheet-body"
			class="min-h-0 overflow-y-auto overscroll-contain touch-pan-y"
			use:restoreInViewScroll
			onscroll={(event) => (mobileScrollTop = event.currentTarget.scrollTop)}
		>
			{@render inViewPanel(recordContent)}
			{#if sourceCredit}<p class="mt-3 text-xs text-muted-foreground">
					{sourceCredit()}
				</p>{/if}
		</div>
	{/snippet}
	{#snippet desktopPanel()}
		<MapDesktopDetails
			showHead={!nearMeController.open && !nearMeController.origin}
			{title}
			{city}
			{recordNotice}
		>
			{#snippet content()}
				{@render inViewPanel(recordContent)}
			{/snippet}
		</MapDesktopDetails>
	{/snippet}
	<!-- First in reading order (WCAG 1.3.2): the visible title sits in the panel over the map. -->
	<h1 class="sr-only" data-slot="map-heading">{title}</h1>
	<MapFrame
		label={regionLabel}
		class="map-hero-frame absolute inset-x-0"
		style="top: var(--map-frame-top); bottom: var(--map-frame-bottom)"
		details={wide ? { label: viewLabel, content: desktopPanel } : undefined}
	>
		{@render stage()}
		{#if !wide && !isRecordLayer}
			<div class="map-live-chip map-head" data-slot="map-live-chip">
				{#if presentation.stamp.visible || presentation.bannerState !== 'idle'}
					<RefreshButton {locale}
						><MapLiveStamp
							stamp={presentation.stamp}
							{locale}
							{timeZone}
							{wide}
							latestReportLabel={t.latestReport}
						/></RefreshButton
					>
				{/if}
				{#if !inViewOpen && !detailOpen && !controlsSheetOpen}
					<MapFeedStallBanner {presentation} inline announcedOnly />
				{/if}
			</div>
		{/if}
		<MapCameraActions
			{wide}
			hasFailure={Boolean(mapFailure)}
			disabled={!map || recovering}
			{locale}
			copy={t}
			bearing={orientation.bearing}
			pitch={orientation.pitch}
			{northStatus}
			onZoomIn={() => {
				camera.interact();
				map?.zoomIn();
			}}
			onZoomOut={() => {
				camera.interact();
				map?.zoomOut();
			}}
			onWholeNetwork={wholeNetwork}
			onResetNorth={turnNorth}
		/>
	</MapFrame>
	{#if !wide}
		<MapMobileDock
			sheetVisible={controlsVisible}
			open={inViewOpen || detailOpen}
			activePanel={mobilePanel === 'legend' ? 'secondary' : 'primary'}
			lockPrimary={detailOpen}
			controlsExpanded={controlsSheetOpen}
			{detents}
			bind:detent={inViewDetent}
			bind:primaryTrigger={inViewTrigger}
			bind:controlsTrigger
			sheetTitle={viewLabel}
			listTabLabel={reportState.listTabLabel}
			secondaryTabLabel={t.legend.title}
			controlsButtonLabel={frameCopy[locale].controls}
			controlsAriaLabel={tr('Open map controls', 'Ouvrir les options de la carte')}
			panelAriaLabel={tr('Map panels', 'Panneaux de la carte')}
			closeLabel={tr('Close', 'Fermer')}
			handleLabel={sheetCopy[locale].height}
			peekLabelFull={reportState.peekReading(recordHeadline)}
			peekLabelCompact={reportState.peekReading(recordHeadline, true)}
			sheetMode={detailOpen ? 'detail' : nearMeController.origin ? 'nearby' : 'in-view'}
			primaryPanel={phoneList}
			secondaryPanel={phoneLegend}
			onPeekHeight={(value) => (peekHeight = value)}
			onOpenPrimary={() => showMapPanel('list', inViewTrigger)}
			onOpenControls={() => openMapControlsSheet(controlsTrigger)}
			onOpenChange={(open) => {
				if (open && mapControlsSheet?.open()) mapControlsSheet.setOpen(false);
				restoreListTrigger = !open && inViewOpen;
				inViewOpen = open;
				if (!open && detailOpen) closeDetail();
			}}
			onPanelChange={(panel) => {
				if (panel !== 'primary' && detailOpen) closeDetail();
				mobilePanel = panel === 'secondary' ? 'legend' : 'list';
			}}
			onEscapeKeydown={(event) => {
				if (inViewOpen && detailOpen) {
					event.preventDefault();
					closeDetail();
				}
			}}
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				if (restoreListTrigger) (sheetTrigger ?? inViewTrigger)?.focus({ preventScroll: true });
				sheetTrigger = null;
				restoreListTrigger = false;
			}}
		/>
	{/if}
{/snippet}

<svelte:window onkeydown={clearDetailOnEscape} />

<div
	class="map-hero"
	data-ripple-exempt
	data-selection-presence={session.presence}
	data-selection-source-health={session.sourceHealth}
	data-motion-stale={feedIsStale(live.familyStates.vehicles.health)}
	data-motion-tick-key={runtime.processedMotion?.tickKey}
	data-motion-vehicle-count={runtime.processedMotion?.vehicleCount}
	bind:this={heroEl}
	{@attach observedSize('clientWidth', (value) => (mapWidthPx = value))}
	data-record-layer={recordLayer}
	data-has-near-target={nearMeController.origin ? 'true' : undefined}
	data-map-wide={wide}
	style:--map-peek-height={`${peekHeight}px`}
>
	<span
		class="map-layout-marker"
		aria-hidden="true"
		{@attach observedSize('clientWidth', (value) => (remWidth = value))}
	></span>
	{@render mapContent(recordContent, recordHeadline)}
	{#if isRecordLayer && RecordPanel}
		<RecordPanel
			{scheduleCache}
			threeD={recordThreeD}
			pitch={orientation.pitch}
			onsourcedate={(date) => (reportState.recordSourceDate = date)}
			ondata={(settled) => (reportState.recordDataSettled = settled)}
			oncount={(count) => (reportState.recordCount = count)}
			onapproximate={(shown) => (reportState.recordApproximate = shown)}
			pinOnClick={!wide}
			pinnedId={recordHover?.pinned ? recordHover.peek.id : null}
			onhover={(hover) => (recordHover = hover)}
			onselectionchange={(id) => (recordSelectedId = id)}
			clearSelectionNonce={recordClearNonce}
			focusedStopRequest={recordFocusedStop}
			nearOrigin={nearMeController.origin}
			usingDeviceLocation={nearMeController.usingDeviceLocation}
			nearbyStops={reportState.nearbyStops}
			nearbyDetails={reportState.nearbyDetails}
			nearMeClearLabel={t.nearMeClear}
			nearMeNoResultsLabel={t.nearMeNoResults}
			onClearNearby={() => {
				nearMeController.clear();
				showingLookup = false;
			}}
			reportCamera={reportState.camera}
			{map}
			layer={recordLayer}
			line={filterController.recordLine}
			lines={filterController.mapFilterRoutes}
			readings={filterController.store.state.mapReadings}
			direction={filterController.recordDirection}
			city={manifest.provider}
			period={filterController.recordPeriod}
			url={filterController.recordUrl}
			{locale}
			stops={stopList}
			routes={session.routesIndex}
			routeDirections={mapDirections}
			onlinefilters={showLineFilters}
			onpanel={(content, headline) => {
				recordContent = content;
				recordHeadline = headline;
			}}
		/>
	{/if}
</div>

<style>
	.map-hero {
		position: relative;
		width: 100%;
		height: 100%;
		background: var(--background);
		--map-frame-top: var(--chrome-offset);
		--map-frame-bottom: 0px;
		--map-mobile-control-bottom: calc(var(--map-touch-row-bottom) + var(--size-tap-min) + 0.5rem);
		--map-north-clearance: calc(var(--map-mobile-control-bottom) + 10.25rem);
		--map-controls-width: 0px;
		--z-map-canvas: 1;
		--z-map-overlay: 2;
		--z-map-banner-content: 2;
		--z-map-detail: 3;
	}
	.map-hero[data-map-wide='false'] {
		--map-peek-bottom: max(0.75rem, env(safe-area-inset-bottom));
		--map-attribution-bottom: calc(var(--map-peek-bottom) + var(--map-peek-height) + 0.75rem);
	}
	.map-surface {
		position: absolute;
		/* The frame keeps its panels above the credit. The canvas keeps its original viewport. */
		inset: calc(0px - var(--map-frame-top)) 0 calc(0px - var(--map-frame-bottom));
		overflow: hidden;
	}
	.map-hero[data-record-layer]:not([data-record-layer='live']):not([data-has-near-target='true'])
		:global([data-slot='vehicle-overlay']) {
		visibility: hidden;
	}
	.map-layout-marker {
		position: absolute;
		display: block;
		width: 1rem;
		height: 0;
	}
	.map-live-chip {
		position: absolute;
		inset: 0 0.75rem auto;
		inline-size: max-content;
		max-inline-size: calc(100% - var(--size-tap-min) - 2rem);
		z-index: 1;
	}
	.map-live-chip :global([data-slot='refresh-control']) {
		max-inline-size: 100%;
	}
	.map-live-chip :global([data-slot='stamp']) {
		white-space: normal;
		overflow-wrap: normal;
		text-align: start;
	}
	:global(.map-hero-frame [data-slot='map-stage']) {
		min-block-size: 0;
	}
	.map-stamp-line {
		display: flex;
		align-items: center;
		gap: var(--spacing);
		min-width: 0;
		font-variant-numeric: tabular-nums;
	}
	.map-hero[data-map-wide='true'] {
		--map-frame-top: calc(var(--chrome-offset) - 0.75rem);
		--map-frame-bottom: var(--map-source-clearance, 0px);
		--map-detail-offset: min(20rem, 31%);
		--map-attribution-bottom: calc(
			var(--map-source-clearance, 0px) + var(--size-tap-min) + 1.25rem
		);
	}
</style>
