<script lang="ts">
	import { datedProviderAttribution, providerAttribution } from '#lib/i18n/providerAttribution.ts';
	import { liveTimingFor } from '#lib/components/map/liveTiming.ts';
	import { liveReader } from '#lib/v1/adapter/index.ts';
	import { observedSize } from '#lib/utils/observedSize.ts';
	import { provideLiveAbsenceContext } from '#lib/site/absence.ts';
	import { measureMapFocusInset } from './mapFocusInset';
	import { providerHasAlerts } from '#lib/v1/providers.ts';
	import { hasScheduleOnlyLines, lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
	import { flushSync, getContext, onMount, tick, untrack, type Snippet } from 'svelte';
	import {
		mapRecordSourceDateContext,
		mapSourceCreditContext,
	} from '#lib/site/mapRecordSourceDate.ts';
	import { page } from '$app/state';
	import { ChevronToggle, SegmentedChoice, Stamp, StatusDot } from '@yesid/ui/brand';
	import { MapFrame } from '@yesid/ui/map';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '@yesid/ui/tabs';
	import { Card } from '@yesid/ui/card';
	import { Sheet, SheetContent, SheetTitle, type SheetDetent } from '@yesid/ui/sheet';
	import { frameCopy } from '#lib/components/shell/frameControlsState.ts';
	import { sheetCopy } from '#lib/components/shell/sheet.copy.ts';
	import MaximizeIcon from '@lucide/svelte/icons/maximize';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import {
		agencyName,
		alertsNotPublished,
		noNextStopNote,
		tickingLiveStamp,
		recordStamp,
		searchCount,
	} from '#lib/site/presenter.ts';
	import { recordPeriodNoticeReader } from '#lib/site/recordPeriodNoticeContext.ts';
	import { liveStamp, stampText } from '#lib/v1/stamp.ts';
	import RefreshButton from '#lib/components/shell/RefreshButton.svelte';
	import ChartDatumPopover from '#lib/components/dataviz/chart/ChartDatumPopover.svelte';
	import { createChartDatumPopover } from '#lib/components/dataviz/chart/useChartDatumPopover.svelte.ts';
	import { createTouchTapTracker } from '#lib/components/dataviz/chart/tapPointer.ts';
	import { livePause } from '#lib/live/livePause.ts';
	import {
		FrameControlsExtensionContext,
		type RegisterFrameControlsExtension,
	} from '#lib/components/shell/FrameControls.svelte';
	import {
		mapControlsSheetContext,
		type MapControlsSheetContext,
	} from '#lib/components/shell/mapControlsSheet.ts';
	import { colourDimension } from '#lib/components/map/vehicleLayer.ts';
	import MapFrameLegend from './MapFrameLegend.svelte';
	import MapInView from './MapInView.svelte';
	import MapFeedStallBanner from './MapFeedStallBanner.svelte';
	import MapNearMeControl from './MapNearMeControl.svelte';
	import MapNearbyStops from './MapNearbyStops.svelte';
	import { trackEvent } from '#lib/site/analytics.ts';
	import MapNorthControl from './MapNorthControl.svelte';
	import MapHoverPeek from './MapHoverPeek.svelte';
	import { mapLegend, railLegendName, recordLayerTitle } from './mapLegend';
	import {
		peekRepeatsDetail,
		placeMapHoverPeek,
		type MapHoverPoint,
		type RecordHoverPeek,
	} from './mapHoverPeek';
	import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
	import { isReadingsLayer, mapLayerFor } from '#lib/site/mapFrame.ts';
	import MapRecordPanel from './MapRecordPanel.svelte';
	import { recordPeekReading, type RecordMapLayer } from './recordMap';
	import { MAP_RECORD } from '#lib/seo/routeSeo.ts';
	import { goto } from '$app/navigation';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
	import { getLocale, type Locale } from '#lib/i18n/index.ts';
	import { clock, desktop, theme } from '@yesid/ui/state';
	import { getV1Runtime } from '#lib/v1/runtime.ts';
	const dataClock = getV1Runtime().clock;
	import { StateNotice } from '@yesid/ui/feedback';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { Button } from '@yesid/ui/button';
	import { livePresentation } from '#lib/v1/live/livePresentation.ts';
	import { LIVE_FAMILIES, createLiveStore } from '#lib/v1/live/store.svelte.ts';
	import { getV1Context } from '#lib/v1/boot.ts';
	import { getBasemap } from '#lib/v1/repositories/basemap.ts';
	import {
		getRoute,
		getRoutesIndex,
		getStop,
		getStopsIndexSlim,
	} from '#lib/v1/repositories/static.ts';
	import type { SlimStopEntry } from '#lib/v1/index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { createFilterStore, fromSearchParams, toSearchString } from '#lib/filters/index.ts';
	import { matchMapVehicleReading } from '#lib/filters/mapReadings.ts';
	import { nearTargetFromSearchParams } from '#lib/search/mapNear.ts';
	import { MAP_FOCUS_PARAM, parseMapFocus } from '#lib/search/mapFocus.ts';
	import { hasOccupancy, lineLabel } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { MapStage, nearestStops, type WithDistance } from '#lib/components/map/index.ts';
	import { createVehicleMotion } from './vehicleMotion';
	import { getMapRoutes } from '#lib/v1/repositories/scheduleShapes.ts';
	import { motionMode } from '#lib/stores/index.ts';
	import { prefersReducedMotion } from '@yesid/motion/stores/reducedMotion';
	import MapFilters from './MapFilters.svelte';
	import MapReadingFields from './MapReadingFields.svelte';
	import { directionHeadsigns } from '#lib/features/lines/directions.ts';
	import MapLinePicker from './MapLinePicker.svelte';
	import MapMotionControl from './MapMotionControl.svelte';
	import SwitchRow from '#lib/components/shared/SwitchRow.svelte';
	import { detailStopName } from './mapSelectionDetail.logic';
	import { MAP_SELECTION_DETAIL_COPY } from './mapSelectionDetail.copy';
	import MapSelectionSummary from './MapSelectionSummary.svelte';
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
	import {
		buildNearTargetSearch,
		clearNearTargetSearch,
		buildFocusClearSearch,
	} from './mapUrlSync';
	import { nearbyStopDescriptions, nearTargetKey } from './mapNearMe';
	import { createMapNearMeController, type NearMeOrigin } from './mapNearMeController.svelte';
	import { createMapFocusController } from './mapFocusController.svelte';
	import { createMapUrlCoordinator, MAP_URL_REWRITE } from './mapUrlCoordinator';
	import { mapCopy, RECORD_LAYER_KEYS, recordLayerLabels } from './map.copy';
	import { Combobox } from '@yesid/ui/combobox';
	import {
		readLiveMapChoice,
		setLiveMapChoice,
		type LiveMapChoice,
	} from '#lib/search/liveMapChoice.ts';
	import { dedupeBy, foldSearchText } from '#lib/search/normalize.ts';
	import { createMapRuntime, type MapRuntimeFeed } from './mapRuntime.svelte';
	import { createMapSelectionSession, type MapSelection } from './mapSelectionSession.svelte';
	import * as ownerCleanup from './mapOwnerCleanup';
	import { captureMapReportCamera, type MapReportCamera } from './mapReportCamera';
	import { buildMapReportView, mapReportFilterTokens, type MapReportRow } from './mapReports';
	import { buildMapReportLiveViewHref } from './mapReportsLink';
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
	const readRecordNotice = recordPeriodNoticeReader();
	const recordNotice = $derived(readRecordNotice());

	const locale: Locale = getLocale();
	const display = transitDisplay();
	const v1 = getV1Context();
	const manifest = v1.manifest;
	const timeZone = v1.provider?.timezone ?? manifest.tz;
	const city = v1.provider?.labels[locale].city ?? manifest.city ?? manifest.provider;
	const t = mapCopy(locale, city);
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const sourceCredit = getContext<(() => string) | undefined>(mapSourceCreditContext);
	const mapControlsSheet = getContext<MapControlsSheetContext | undefined>(mapControlsSheetContext);
	const controlsSheetOpen = $derived(mapControlsSheet?.open() ?? false);

	const alertsAvailable = providerHasAlerts(v1.provider);
	function readMapFilters(params: URLSearchParams) {
		const state = fromSearchParams(params);
		return alertsAvailable ? state : { ...state, alerts: [] };
	}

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
	const filters = createFilterStore(
		readMapFilters(new URL(currentMapHref()).searchParams),
		urlCoordinator.writeFilters,
	);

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
	$effect(() => {
		const url = new URL(currentMapHref());
		const urlIdentity = `${url.pathname}${url.search}`;
		if (urlIdentity === ingestedUrlIdentity) return;
		ingestedUrlIdentity = urlIdentity;
		filters.replaceFromUrl(readMapFilters(url.searchParams), urlCoordinator.settle(url));
		if (!ingestedViewHint) {
			ingestedViewHint = true;
			pendingViewHint = parseMapViewHint(
				url.searchParams,
				v1.provider?.max_bounds ?? manifest.bbox ?? null,
			);
		}
		if (!alertsAvailable && url.searchParams.has('alert')) {
			const next = new URL(url);
			next.searchParams.delete('alert');
			void urlCoordinator.goto(`${next.pathname}${next.search}`, MAP_URL_REWRITE);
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
		if (!occupancyAvailable && filters.occupancy.length) filters.setOccupancy([]);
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
		get nameSeparators() {
			return v1.provider?.name_separators;
		},
		live,
		repositories: {
			getRoute: (id, ctx) => getRoute(id, { ...ctx, cache: scheduleCache }),
			getStop: (id, ctx) => getStop(id, { ...ctx, cache: scheduleCache }),
			getStopsIndexSlim,
			getRoutesIndex: (ctx) => getRoutesIndex({ ...ctx, cache: scheduleCache }),
		},
		filters,
		locale,
		timeZone,
		staleCutoffS: liveTimingFor(manifest).staleCutoffS,
		serverNow: () => dataClock.serverNow,
		alertsAvailable,
		scheduleOnly: (id, type) => lineIsScheduleOnly(page.data.provider, id, type),
		drawRoutes: () => !isRecordLayer,
		setTripScope: live.setTripScope,
	});
	const mapVehicles = $derived(
		live.vehicles && {
			...live.vehicles,
			vehicles: live.vehicles.vehicles.filter(
				(vehicle) => !vehicle.route || !session.scheduledRouteIds.includes(vehicle.route),
			),
		},
	);
	let liveHoverPoint = $state.raw<MapHoverPoint | null>(null);
	let recordHover = $state.raw<{
		peek: RecordHoverPeek;
		point: MapHoverPoint;
		pinned?: boolean;
	} | null>(null);
	let peekCardWidth = $state(0);
	let peekCardHeight = $state(0);
	const runtime = createMapRuntime({
		selection: session,
		readFeed: readMapFeed,
		onpick: selectPickedFeature,
		onhoverpoint: (point) => (liveHoverPoint = point),
	});
	const map = $derived(runtime.map);
	const recordUrl = $derived(new URL(currentMapHref()));
	const recordLayer = $derived(mapLayerFor(recordUrl.searchParams));
	const isRecordLayer = $derived(recordLayer !== 'live');
	$effect(() => {
		if (!isRecordLayer) recordHover = null;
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
	const liveChoice = $derived(isRecordLayer ? null : readLiveMapChoice(recordUrl.searchParams));
	const chosenLine = $derived(liveChoice?.kind === 'line' ? liveChoice : null);
	const chosenTripVehicle = $derived(
		chosenLine?.trip
			? live.vehicles?.vehicles.find(
					(vehicle) => vehicle.route === chosenLine.id && vehicle.trip === chosenLine.trip,
				)
			: undefined,
	);
	const followedVehicle = $derived(
		liveChoice?.kind === 'vehicle' ? live.index.byVehicleId.get(liveChoice.id) : chosenTripVehicle,
	);
	const mapRouteTypes = $derived(
		new Map(session.routesIndex.map((route) => [route.id, route.type])),
	);
	const lineScopeActive = $derived(
		(!chosenLine && filters.routes.size > 0) ||
			filters.state.mapReadings?.vehicleType !== undefined,
	);
	function matchesMapLine(id: string, type = mapRouteTypes.get(id)): boolean {
		const vehicleType = filters.state.mapReadings?.vehicleType;
		return (
			(chosenLine !== null || !filters.routes.size || filters.routes.has(id)) &&
			(vehicleType === undefined || type === vehicleType)
		);
	}
	const matchesReading = $derived.by(() => {
		const scope = filters.state.mapReadings;
		if (!scope) return undefined;
		const types = mapRouteTypes;
		return matchMapVehicleReading(scope, (id) => types.get(id), timeZone ?? 'America/Toronto');
	});
	const effectiveFilter = $derived.by(() => {
		const state = matchesReading ? { ...filters.state, matchesReading } : filters.state;
		if (!chosenLine) return state;
		return {
			...state,
			routes: new Set([chosenLine.id]),
			...(chosenLine.trip ? { trips: new Set([chosenLine.trip]) } : {}),
		};
	});
	const vehicleMissing = $derived(
		liveChoice?.kind === 'vehicle' &&
			!followedVehicle &&
			live.familyStates.vehicles.phase === 'ready',
	);
	let appliedChoice: string | null = null;
	let followedPosition: { map: MapLibreMap; id: string; lat: number; lon: number } | null = null;

	function chooseOnMap(choice: LiveMapChoice | null): void {
		const url = urlCoordinator.currentUrl();
		const previousSearch = url.search;
		setLiveMapChoice(url.searchParams, choice);
		if (choice) url.searchParams.delete(MAP_FOCUS_PARAM);
		if (previousSearch !== url.search)
			void urlCoordinator.goto(url.pathname + url.search, { ...MAP_URL_REWRITE, shallow: true });
	}

	$effect(() => {
		if (isRecordLayer) return;
		const choice = liveChoice;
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
		const choice = chosenLine;
		const target = map;
		const route = routeLineRoutes.find((entry) => entry.id === choice?.id);
		if (!choice || choice.trip || !target || recovering || !hasFirstIdle || !route) {
			fittedLine = null;
			return;
		}
		if (fittedLine?.map === target && fittedLine.id === choice.id) return;
		if (untrack(() => fitRouteBounds(target, route))) fittedLine = { map: target, id: choice.id };
	});
	let recordSourceDate = $state<string | null>(null);
	let recordDataSettled = $state(false);
	$effect(() => {
		const { phase, lastGoodAt, error } = live.familyStates.vehicles;
		const liveReadingSettled =
			phase === 'ready' || phase === 'failed' || lastGoodAt !== null || Boolean(error);
		oninitialdata?.(isRecordLayer ? session.stopsSettled && recordDataSettled : liveReadingSettled);
	});
	const publishRecordSourceDate = getContext<((date: string | null) => void) | undefined>(
		mapRecordSourceDateContext,
	);
	$effect(() => {
		publishRecordSourceDate?.(isRecordLayer ? recordSourceDate : null);
		return () => publishRecordSourceDate?.(null);
	});
	const recordOptions: { key: Exclude<RecordMapLayer, 'live'>; label: string }[] =
		RECORD_LAYER_KEYS.map((key) => ({ key, label: recordLayerLabels[locale][key] }));
	const recordPeriod = $derived(
		parseAnswerFrameState(
			recordUrl.searchParams,
			frameClock(v1.provider ?? (timeZone ? { timezone: timeZone } : null)),
		).period,
	);
	const mapFilterRoutes = $derived([...filters.routes].sort());
	const recordLine = $derived(
		mapFilterRoutes.length > 1
			? ''
			: (mapFilterRoutes[0] ??
					recordUrl.searchParams.get('recordLine') ??
					(session.selected?.kind === 'route' ? session.selected.id : '')),
	);
	const focusedReadingLine = $derived(
		isRecordLayer ? (!filters.routes.size ? recordLine || undefined : undefined) : chosenLine?.id,
	);
	const readingLineIds = $derived([
		...new Set([...mapFilterRoutes, ...(focusedReadingLine ? [focusedReadingLine] : [])]),
	]);
	const recordDirection = $derived(
		filters.state.mapReadings?.direction !== undefined
			? String(filters.state.mapReadings.direction)
			: (recordUrl.searchParams.get('recordDirection') ??
					(session.selected?.kind === 'route' &&
					session.selected.id === recordLine &&
					session.selected.direction != null
						? String(session.selected.direction)
						: '')),
	);

	function changeRecordLayer(layer: Exclude<RecordMapLayer, 'live'>): void {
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
		const routes = new Set([...state.routes, ...(previousLine ? [previousLine] : []), id]);
		if (choice?.kind === 'line') session.close();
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
		const routes = new Set([...state.routes].filter((route) => route !== id));
		if (removesFocus) session.close();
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
		if (chosenLine) session.close();
		urlCoordinator.writeFilters('', (params) => {
			params.delete('recordLine');
			params.delete('recordDirection');
			if (readLiveMapChoice(params)?.kind === 'line') {
				setLiveMapChoice(params, null);
				params.delete(MAP_FOCUS_PARAM);
			}
		});
	}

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

	function changeReadingDirection(direction: 0 | 1 | undefined): void {
		const url = urlCoordinator.currentUrl();
		if (isRecordLayer && url.searchParams.has('recordDirection')) {
			url.searchParams.delete('recordDirection');
			if (direction === undefined) url.searchParams.delete('mapDirection');
			else url.searchParams.set('mapDirection', String(direction));
			void urlCoordinator.goto(url.pathname + url.search, { ...MAP_URL_REWRITE, shallow: true });
			return;
		}
		filters.setMapReadings({ ...filters.state.mapReadings, direction });
	}

	// One camera capture per settled move or resize. Animation frames never rebuild the list.
	$effect(() => {
		const instance = map;
		if (!instance) {
			reportCamera = null;
			return;
		}
		// Listener registration and projection read the map's own state; only `map` is a dependency.
		return untrack(() => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const capture = () => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				reportCamera = captureMapReportCamera(instance);
			};
			const schedule = () => {
				if (timer === undefined) timer = setTimeout(capture, 150);
			};
			instance.on('moveend', capture);
			instance.on('resize', schedule);
			capture();
			return () => {
				instance.off('moveend', capture);
				instance.off('resize', schedule);
				if (timer !== undefined) clearTimeout(timer);
			};
		});
	});

	let showingLookup = $state(false);
	const detailOpen = $derived(session.detailOpen && !isRecordLayer && !showingLookup);
	let inViewOpen = $state(false);
	let mobilePanel = $state<'list' | 'legend'>('list');
	let mobileControlsScroll = $state<HTMLDivElement>();
	$effect(() => {
		if (mobilePanel !== 'list' && mobileControlsScroll) mobileControlsScroll.scrollTop = 0;
	});
	let peekHeight = $state(48);
	let pendingMobileLookup = $state(false);
	let inViewDetent = $state('half');
	const detents: readonly SheetDetent[] = [
		{ id: 'peek', size: '168px', label: sheetCopy[locale].peek },
		{ id: 'half', size: '50%', label: sheetCopy[locale].half },
		{ id: 'full', size: '90%', label: sheetCopy[locale].full },
	];
	$effect(() => {
		if (isRecordLayer || wide || !hasFirstIdle || !pendingMobileLookup) return;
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
	let detailsScrollMore = $state(false);
	function observeDetailsScroll(node: HTMLElement) {
		const scroller = node.closest<HTMLElement>('[data-slot="map-details"]');
		if (!scroller) {
			detailsScrollMore = false;
			return;
		}
		const update = () => {
			detailsScrollMore = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2;
		};
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(scroller);
		observer?.observe(node);
		scroller.addEventListener('scroll', update, { passive: true });
		update();
		return () => {
			observer?.disconnect();
			scroller.removeEventListener('scroll', update);
			detailsScrollMore = false;
		};
	}
	let returnVehicle = $state<string | null>(null);
	const stopList = $derived(session.stops);
	let mapDirections = $state.raw<ScheduleEdition['route_directions']>();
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
	const readingDirections = $derived.by(() => {
		if (readingLineIds.length !== 1) return [];
		const id = readingLineIds[0]!;
		const stopNames = new Map(stopList.map(({ id, name }) => [id, name]));
		const signs = directionHeadsigns(mapDirections?.[id], stopNames);
		return ([0, 1] as const).flatMap((value) =>
			signs[value] ? [{ value, label: display.directionLabel(value, signs, locale, id) }] : [],
		);
	});
	$effect(() => {
		if (!referenceReady) return;
		const cache = scheduleCache;
		let active = true;
		void import('#lib/v1/adapter/r2.static.ts')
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
	function reportHeadsign(row: MapReportRow): string | null {
		if (!row.routeId || row.directionId == null) return null;
		const names = new Set(
			mapDirections?.[row.routeId]
				?.filter((direction) => direction.dir === row.directionId)
				.map((direction) => direction.headsign)
				.filter(Boolean),
		);
		return names.size === 1 ? (names.values().next().value ?? null) : null;
	}
	const selectedDetail = $derived(session.detail);
	const detailLineId = $derived(
		selectedDetail?.kind === 'vehicle'
			? (selectedDetail.vehicle.route ?? selectedDetail.route?.id ?? null)
			: selectedDetail?.kind === 'route'
				? selectedDetail.id
				: null,
	);
	const liveTripOptions = $derived(
		dedupeBy(
			(live.vehicles?.vehicles ?? []).flatMap((vehicle) => {
				if (vehicle.route !== detailLineId || !vehicle.trip) return [];
				const label = tr(`Vehicle ${vehicle.id}`, `Véhicule ${vehicle.id}`);
				return [
					{
						value: vehicle.trip,
						label,
						sublabel: vehicle.trip,
						search: foldSearchText(`${label} ${vehicle.trip}`),
					},
				];
			}),
			(option) => option.value,
		),
	);
	const selectionCopy = $derived(MAP_SELECTION_DETAIL_COPY[locale]);
	const selectionPresence = $derived(session.presence);
	const selectionSourceHealth = $derived(session.sourceHealth);
	const selectedVehicleAbsence = $derived(session.vehicleAbsence);
	const hoverPeek = $derived(session.hoverPeek);
	const activeHover = $derived.by(() => {
		if (!wide && (inViewOpen || detailOpen || controlsSheetOpen)) return null;
		if (isRecordLayer) return recordHover;
		if (!wide) return null;
		if (hoverPeek && !peekRepeatsDetail(hoverPeek, detailOpen ? session.selected : null)) {
			return { peek: hoverPeek, point: liveHoverPoint, pinned: false };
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
			if (target.closest('[data-slot="map-hover-peek"]')) return;
			const canvas = map?.getCanvas?.();
			if (canvas && (target === canvas || canvas.contains(target))) return;
			recordHover = null;
		};
		document.addEventListener('pointerdown', dismissOnOutsideTap, true);
		return () => document.removeEventListener('pointerdown', dismissOnOutsideTap, true);
	});
	const hoverPeekPosition = $derived.by(() => {
		const point = activeHover?.point;
		const instance = map;
		if (!point || !instance) return null;
		const inset = measureMapFocusInset(instance);
		if (!inset.containerWidth || !inset.containerHeight) return null;
		const safe = {
			left: inset.fitPadding.left,
			top: inset.fitPadding.top,
			right: Math.max(inset.fitPadding.left, inset.containerWidth - inset.fitPadding.right),
			bottom: Math.max(inset.fitPadding.top, inset.containerHeight - inset.fitPadding.bottom),
		};
		return placeMapHoverPeek(
			point,
			{ width: peekCardWidth || 280, height: peekCardHeight || 160 },
			safe,
		);
	});
	const routeList = $derived(session.routeList);
	const railName = $derived(railLegendName(locale, page.data.provider, session.routesIndex));
	const routeLineRoutes = $derived.by(() => {
		const routes = session.routeLineRoutes;
		const direction = filters.state.mapReadings?.direction;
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
		const direction = filters.state.mapReadings?.direction;
		if (!lineScopeActive && direction === undefined) return stopList;
		const scopedLines = Object.entries(mapDirections ?? {}).filter(([line]) =>
			matchesMapLine(line),
		);
		const ids = new Set(
			scopedLines.flatMap(([, directions]) =>
				directions
					.filter((item) => direction === undefined || item.dir === direction)
					.flatMap((item) => item.stops?.map(({ id }) => id) ?? []),
			),
		);
		return stopList.filter((stop) => ids.has(stop.id));
	});
	const selectedRouteLine = $derived(session.selectedRouteLine);
	const selectedVehicleId = $derived(session.selectedVehicleId);
	const selectedStopId = $derived(session.selectedStopId);
	const alertVehicleIds = $derived(session.alertVehicleIds);
	provideLiveAbsenceContext(() => ({
		familyStates: live.familyStates,
		providerId: v1.manifest.provider,
		staleCutoffS: liveTimingFor(manifest).staleCutoffS,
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
		}),
	);
	const liveTime = $derived(
		liveStamp({ ...presentation.stamp, notResponding: presentation.stamp.ageLabel != null }),
	);
	const liveStampLabel = $derived(stampText(liveTime, locale, timeZone));
	const liveStampProps = $derived(
		liveTime.state === 'current' && liveTime.generatedUtc
			? tickingLiveStamp(new Date(liveTime.generatedUtc), locale, { label: liveStampLabel })
			: { kind: 'live' as const, label: liveStampLabel, late: presentation.stamp.isStale },
	);
	const desktopStampText = $derived.by(() => {
		if (!('updatedAt' in liveStampProps) || !liveStampProps.updatedAt || !liveStampProps.agoLabel)
			return liveStampProps.label;
		const age = Math.max(
			0,
			Math.floor((clock.serverNow - liveStampProps.updatedAt.getTime()) / 1000),
		);
		return liveStampProps.agoLabel(age);
	});
	const stampPopover = createChartDatumPopover();
	const stampTapTracker = createTouchTapTracker();

	function handleWideStampTap(event: MouseEvent & { currentTarget: HTMLSpanElement }): void {
		if (!wide) return;
		const { isTouchTap, dismissedKey } = stampTapTracker.consumeClick(event);
		if (!isTouchTap) return;
		const text = liveStampLabel || desktopStampText;
		if (!text) return;
		if (
			dismissedKey === 'live-stamp' ||
			(stampPopover.open && stampPopover.model?.key === 'live-stamp')
		) {
			stampPopover.close(false);
			return;
		}
		stampPopover.openFromTrigger(
			event.currentTarget,
			{
				key: 'live-stamp',
				heading: t.latestReport,
				rows: [{ label: '', value: text }],
			},
			event.currentTarget,
		);
	}

	let mapFiltersOpen = $state(false);
	let reportCamera = $state.raw<MapReportCamera | null>(null);
	let pendingViewHint: MapViewHint | null = null;
	let ingestedViewHint = false;
	let recordCount = $state<number | null>(null);
	let recordApproximate = $state(false);
	const colourBy = $derived(colourDimension(filters.state));
	const legendDetails = $derived(
		mapLegend(locale, { colourBy, staleCutoffS: liveTimingFor(manifest).staleCutoffS }),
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
	const providerName = $derived(
		v1.provider?.labels[locale].operator ?? manifest.city ?? manifest.provider,
	);
	// Whose gap a missing next stop is: when no vehicle in the city's feed carries one, the feed does
	// not give it, and the card says so instead of "Unknown".
	const nextStopFeedGap = $derived.by(() => {
		const vehicles = live.vehicles?.vehicles ?? [];
		if (!vehicles.length || vehicles.some((vehicle) => vehicle.next_stop)) return null;
		return noNextStopNote(agencyName(providerName, v1.provider), locale);
	});
	const reportView = $derived.by(() => {
		const health = live.familyStates.vehicles.health;
		return buildMapReportView({
			source: mapVehicles,
			health: {
				retained: health.retained,
				failing:
					health.state === 'retrying' ||
					health.state === 'failed-no-data' ||
					health.notice === 'refresh-unavailable',
				stale: health.isStale,
			},
			filter: effectiveFilter,
			alertVehicleIds,
			alertPublication: live.alerts,
			alertHealth: {
				loading: live.familyStates.alerts.phase === 'loading',
				retained: live.familyStates.alerts.health.retained,
				failing:
					live.familyStates.alerts.health.state === 'retrying' ||
					live.familyStates.alerts.health.state === 'failed-no-data' ||
					live.familyStates.alerts.health.notice === 'refresh-unavailable',
				stale: live.familyStates.alerts.health.isStale,
			},
			camera: reportCamera,
			serverNow: dataClock.serverNow,
			staleCutoffS: liveTimingFor(manifest).staleCutoffS,
			providerId: manifest.provider,
			providerName,
			locale,
			timeZone,
			attribution:
				datedProviderAttribution(v1.provider, locale, live.sourceDate) ?? manifest.attribution,
			filters: mapReportFilterTokens(effectiveFilter),
		});
	});
	const inViewCount = $derived(
		isRecordLayer ? recordCount : reportView.kind === 'ready' ? reportView.model.inViewCount : null,
	);
	const listTabLabel = $derived(
		isReadingsLayer(recordLayer)
			? tr('Results', 'Résultats')
			: recordLayer === 'corridors'
				? tr('Stretches', 'Tronçons')
				: isRecordLayer || nearMeController.open || nearMeController.origin
					? tr('Stops', 'Arrêts')
					: tr('Vehicles', 'Véhicules'),
	);
	function peekReading(recordHeadline: string | null, compact = false): string {
		const mode = isRecordLayer ? frameCopy[locale].record : tr('Live', 'En direct');
		if (recordLayer !== 'live' && recordHeadline !== null) {
			return mode + ' · ' + recordPeekReading(recordLayer, recordHeadline, locale, compact);
		}
		if (isReadingsLayer(recordLayer)) {
			const label = recordOptions.find(({ key }) => key === recordLayer)?.label ?? listTabLabel;
			return mode + ' · ' + label;
		}
		let reading: string;
		if (!isRecordLayer && (nearMeController.open || nearMeController.origin)) {
			reading = tr('Nearby stops', 'Arrêts à proximité');
		} else if (inViewCount === null) {
			reading = listTabLabel;
		} else {
			const one = inViewCount === 1;
			const noun =
				recordLayer === 'corridors'
					? one
						? tr('stretch', 'tronçon')
						: tr('stretches', 'tronçons')
					: recordLayer === 'stops'
						? one
							? tr('stop', 'arrêt')
							: tr('stops', 'arrêts')
						: one
							? tr('vehicle', 'véhicule')
							: tr('vehicles', 'véhicules');
			reading = searchCount(inViewCount, locale) + ' ' + noun;
			if (!compact) reading += ' ' + tr('in view', 'en vue');
		}
		return mode + ' · ' + reading;
	}

	const liveViewHref = $derived(
		!isRecordLayer
			? buildMapReportLiveViewHref(recordUrl, filters.state, reportCamera, manifest.provider)
			: null,
	);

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
			chooseOnMap(choice);
		} else if (next.kind === 'route') {
			const choice = { kind: 'line', id: next.id } as const;
			appliedChoice = JSON.stringify([choice, null]);
			chooseOnMap(choice);
		} else if (liveChoice) {
			chooseOnMap(null);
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
		if (liveChoice || readLiveMapChoice(urlCoordinator.currentUrl().searchParams))
			chooseOnMap(null);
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
	const nearbyStops = $derived<WithDistance<SlimStopEntry>[]>(
		nearMeController.origin ? nearestStops(nearMeController.origin, stopList, 5, 1_200) : [],
	);
	const nearbyDetails = $derived(
		nearbyStopDescriptions(
			nearbyStops,
			mapDirections,
			(id) => lineLabel(id, session.routesIndex),
			locale,
		),
	);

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
		focusController.consumeOnce(focusSelection);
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
				'[data-map-controls], [data-map-in-view-sheet], [data-slot="surface-rail"], .surface-rail-sheet, .surface-rail-scrim',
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
		vehicleMotion.read(isRecordLayer ? null : mapVehicles, {
			preference: motionMode.current,
			// Paused live updates (WCAG 2.2.2) also stop vehicles gliding between reports.
			reducedMotion: $prefersReducedMotion || livePause.paused,
			ready: hasFirstIdle,
			stale: live.familyStates.vehicles.health.isStale,
			ttlS: manifest.files.live.ttl_s,
			sourceLagS: liveTimingFor(manifest).sourceLagS,
			stops: stopList,
			filter: effectiveFilter,
		}),
	);

	// Read intent before the map exists so Estimated position can prefetch shapes.
	$effect(() => {
		void motionFrame;
	});

	function readMapFeed(): MapRuntimeFeed {
		const filter = effectiveFilter;
		return {
			routes: {
				items: isRecordLayer ? [] : routeLineRoutes,
				selected: selectedRouteLine,
			},
			vehicles: {
				...motionFrame,
				...(isRecordLayer ? { items: [], tickKey: null } : {}),
				filter,
				alertIds: alertVehicleIds,
				selectedId: selectedVehicleId,
			},
			stops: {
				items: isRecordLayer ? [] : scopedStops,
				filter,
				alertIds: session.alertStopIds,
				selectedId: selectedStopId,
				upcomingStops:
					!isRecordLayer && selectedDetail?.kind === 'vehicle'
						? new Set(selectedDetail.nextStops.slice(0, 5).map((stop) => stop.id))
						: undefined,
			},
			nearTarget: {
				target: isRecordLayer ? null : nearMeController.origin,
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
	<Card
		edge="neutral"
		class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
		data-slot="map-detail-overlay"
		data-selection-kind={session.selected?.kind}
	>
		<div class="flex items-baseline justify-between gap-2">
			<h2 class="text-lg font-semibold [min-inline-size:0]">
				<span class="detail-identity" data-slot="detail-identity" data-kind={selectedDetail?.kind}>
					{#if selectedDetail}
						<span class="detail-identity-kind"
							>{selectedDetail.kind === 'vehicle'
								? selectionCopy.vehicle
								: selectedDetail.kind === 'route'
									? selectionCopy.route
									: selectionCopy.stop}</span
						>
						<span class="detail-identity-title"
							>{selectedDetail.kind === 'vehicle'
								? selectedDetail.vehicle.id
								: selectedDetail.kind === 'route'
									? lineLabel(selectedDetail.id, session.routesIndex)
									: detailStopName(selectedDetail.stop, locale)}</span
						>
					{:else}
						<span class="detail-identity-title">{selectionCopy.alertLink}</span>
					{/if}
				</span>
			</h2>
			<Button
				variant="ghost"
				size="sm"
				class="min-h-11"
				data-map-detail-back
				aria-label={tr('Clear selection', 'Effacer la sélection')}
				onclick={closeDetail}
			>
				{tr('Clear', 'Effacer')}
			</Button>
		</div>
		{#if selectedDetail}
			<MapSelectionSummary
				detail={selectedDetail}
				{nextStopFeedGap}
				{locale}
				{timeZone}
				url={recordUrl}
				city={manifest.provider}
				scheduleOnly={selectedDetail.kind === 'route' &&
					lineIsScheduleOnly(
						page.data.provider,
						selectedDetail.id,
						selectedDetail.route.type ?? null,
					)}
				vehiclesInView={reportView.kind === 'ready' && selectedDetail.kind === 'route'
					? reportView.model.rows.filter((row) => row.routeId === selectedDetail?.id).length
					: null}
				notReporting={selectedVehicleAbsence !== null}
			/>
			{#if detailLineId}
				{@const line = detailLineId}
				{#if selectedDetail.kind === 'vehicle' || chosenLine?.trip}
					<Button
						size="sm"
						variant="outline"
						class="min-h-11"
						onclick={() => chooseOnMap({ kind: 'line', id: line })}
					>
						{tr('Show the whole line', 'Voir toute la ligne')}
					</Button>
				{/if}
				{#if liveTripOptions.length}
					<Combobox
						searchable
						fold={foldSearchText}
						label={tr('Trip on this line', 'Trajet sur cette ligne')}
						placeholder={tr('Choose a trip', 'Choisir un trajet')}
						clearLabel={tr('Clear trip', 'Effacer le trajet')}
						emptyLabel={tr('No matching trips', 'Aucun trajet correspondant')}
						options={liveTripOptions}
						value={chosenLine?.trip ??
							(selectedDetail.kind === 'vehicle' ? (selectedDetail.vehicle.trip ?? null) : null)}
						onValueChange={(trip) =>
							chooseOnMap({ kind: 'line', id: line, ...(trip ? { trip } : {}) })}
					/>
				{/if}
			{/if}
		{/if}
	</Card>
{/snippet}

{#snippet readingFilterHeader()}
	<div class="grid min-w-0 grid-cols-1 gap-2">
		<div class="grid gap-1" data-map-reading-line-picker>
			<span class="text-sm font-medium" aria-hidden="true">{tr('Line', 'Ligne')}</span>
			<MapLinePicker
				routes={session.routesIndex.filter(
					(route) =>
						!filters.routes.has(route.id) &&
						route.id !== (isRecordLayer ? recordLine : chosenLine?.id),
				)}
				{locale}
				label={tr('Add a line filter', 'Ajouter une ligne au filtre')}
				placeholder={tr('Add a line', 'Ajouter')}
				additive
				onchange={(value) => {
					if (value) addReadingLine(value);
				}}
			/>
		</div>
		<MapReadingFields
			store={filters}
			routes={session.routesIndex}
			provider={page.data.provider}
			direction={isRecordLayer && recordDirection === '0'
				? 0
				: isRecordLayer && recordDirection === '1'
					? 1
					: undefined}
			directions={readingDirections}
			hasOneLine={readingLineIds.length === 1}
			onDirection={changeReadingDirection}
			{locale}
		/>
		{#if !isRecordLayer}<MapMotionControl {locale} copy={t} />{/if}
	</div>
{/snippet}

{#snippet mapControls()}
	{#if !mapFailure}
		<div class="contents" data-map-controls data-ripple-exempt>
			{#if !isRecordLayer}
				<div class="grid w-full grid-cols-2 gap-2">
					<Button
						variant="outline"
						size="sm"
						class="min-h-11 px-2"
						wrap
						onclick={() => {
							trackEvent('Locate Me');
							showNearbyPanel();
							nearMeController.useLocation();
						}}>{t.nearMe}</Button
					>
					<Button variant="outline" size="sm" class="min-h-11 px-2" wrap onclick={openAddress}>
						{tr('Near an address', 'Près d’une adresse')}
					</Button>
				</div>
			{/if}
			<Collapsible.Root bind:open={mapFiltersOpen} class="w-full" data-map-filter-disclosure>
				<Collapsible.Trigger>
					{#snippet child({ props })}
						<Button
							{...props}
							variant="ghost"
							size="sm"
							class="min-h-11 w-full justify-between"
							data-map-filter-trigger
							wrap
						>
							{tr('Map filters', 'Filtres de la carte')}
							<ChevronToggle open={mapFiltersOpen} size="sm" />
						</Button>
					{/snippet}
				</Collapsible.Trigger>
				<Collapsible.Content>
					<MapFilters
						{occupancyAvailable}
						store={filters}
						{alertsAvailable}
						officialAlertsUrl={v1.provider?.alert_links[locale]}
						alertsUnavailableReason={v1.provider && !alertsAvailable
							? `${tr('No notices to filter:', 'Aucun avis à filtrer\u00a0:')} ${alertsNotPublished(agencyName(providerName, v1.provider), locale, Boolean(v1.provider?.alert_links[locale]))}`
							: undefined}
						{locale}
						routes={session.routesIndex}
						stops={stopList}
						record={isRecordLayer}
						focusedLine={focusedReadingLine}
						onremoveline={removeReadingLine}
						onclear={clearReadingFilters}
						header={readingFilterHeader}
					/>
					{#if !isRecordLayer && legendDetails.note}<p class="text-sm text-muted-foreground">
							{legendDetails.note}
						</p>{/if}
				</Collapsible.Content>
			</Collapsible.Root>
		</div>
	{/if}
{/snippet}

{#snippet layerChoice()}
	{#if recordLayer !== 'live'}
		<SegmentedChoice
			class="record-layer-choice"
			options={recordOptions}
			value={recordLayer}
			label={tr('Layer', 'Couche')}
			onSelect={changeRecordLayer}
			variant="joined-grid"
			style="grid-template-columns: minmax(max-content, 1fr) minmax(max-content, 1fr)"
		/>
		<p class="record-layer-title text-sm text-muted-foreground" data-record-layer-title>
			{recordLayerTitle(recordLayer, locale)}
		</p>
		<SwitchRow
			type="button"
			class="w-full min-h-11 justify-between"
			checked={recordThreeD}
			disabled={!map || recovering}
			onclick={toggleRecordPerspective}
		>
			{tr('3D view', 'Vue 3D')}
		</SwitchRow>
	{/if}
{/snippet}

{#snippet desktopLegend()}
	<MapFrameLegend
		{locale}
		layer={recordLayer}
		threeD={recordThreeD}
		approximate={recordApproximate}
		{colourBy}
		{railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		staleCutoffS={liveTimingFor(manifest).staleCutoffS}
		collapsible
	/>
{/snippet}

{#snippet phoneLegend()}
	<MapFrameLegend
		{locale}
		layer={recordLayer}
		threeD={recordThreeD}
		approximate={recordApproximate}
		{colourBy}
		{railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		staleCutoffS={liveTimingFor(manifest).staleCutoffS}
	/>
{/snippet}

{#snippet liveStampContent()}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<span
		class="inline-flex min-w-0"
		class:map-stamp-chip-wrap={wide}
		data-slot="freshness-stamp"
		data-form="live"
		data-age-seconds={liveTime.ageSeconds ?? undefined}
		data-stale={presentation.stamp.isStale}
		title={wide ? desktopStampText : liveStampLabel}
		onpointerdown={wide ? (event) => stampTapTracker.notePointerDown(event) : undefined}
		onpointerup={wide ? (event) => stampTapTracker.notePointerUp(event) : undefined}
		onpointercancel={wide ? (event) => stampTapTracker.notePointerCancel(event) : undefined}
		onmousedown={wide ? () => stampTapTracker.noteMouseDown() : undefined}
		onmouseup={wide ? () => stampTapTracker.noteMouseUp() : undefined}
		onclick={wide ? handleWideStampTap : undefined}
	>
		{#if wide}
			<time
				class="map-stamp-chip"
				data-slot="stamp"
				data-kind="live"
				data-late={presentation.stamp.isStale}
				datetime={liveTime.generatedUtc ?? undefined}
			>
				<StatusDot color={presentation.stamp.isStale ? 'caution' : 'green'} aria-hidden="true" />
				<span class="map-stamp-label">{desktopStampText}</span>
			</time>
		{:else}
			<time class="min-w-0 whitespace-normal" datetime={liveTime.generatedUtc ?? undefined}>
				<Stamp {...liveStampProps} />
			</time>
		{/if}
	</span>
	{#if wide}
		<ChartDatumPopover
			controller={stampPopover}
			onOutsideDismiss={(key, event) => stampTapTracker.noteOutsideDismiss(key, event)}
		/>
	{/if}
{/snippet}

{#snippet stamp()}
	{#if isRecordLayer && recordPeriod}
		<div data-slot="freshness-stamp" data-form="record">
			<time datetime={recordPeriod.to}
				><Stamp kind="record" label={recordStamp(recordPeriod, locale)} /></time
			>
		</div>
	{:else if !isRecordLayer && presentation.stamp.visible}
		<div class="map-stamp-line">
			{@render liveStampContent()}
			<RefreshButton {locale} fixedTapTarget />
		</div>
	{/if}
{/snippet}

{#snippet titleCard()}
	<div class="grid gap-1">
		<!-- The page heading itself comes before the map in reading order (see mapContent). -->
		<p aria-hidden="true" data-slot="map-title" class="text-xl font-bold">
			{title}
		</p>
		<p class="text-sm text-muted-foreground">{city}</p>
		{#if recordNotice}<p data-slot="record-start-notice">{recordNotice}</p>{/if}
	</div>
{/snippet}

{#snippet inViewPanel(recordContent: Snippet<[Snippet | undefined]> | undefined)}
	<div
		class="grid grid-cols-1 gap-4 [min-inline-size:0] [&>*]:[min-inline-size:0]"
		bind:this={inViewBody}
	>
		{#if isRecordLayer}
			{@render recordContent?.(stamp)}
		{:else if detailOpen && (nearMeController.origin || nearMeController.open)}
			{@render detailPanel()}
		{:else if nearMeController.open}
			<div class="flex items-start justify-between gap-2">
				<h2 class="text-lg font-semibold">
					{tr('Find nearby stops', 'Trouver des arrêts à proximité')}
				</h2>
				<Button
					variant="ghost"
					size="sm"
					class="min-h-11"
					onclick={() => {
						nearMeController.open = false;
						showingLookup = nearMeController.origin !== null;
					}}
				>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			<MapNearMeControl
				bind:query={nearMeController.query}
				{locale}
				copy={t}
				loading={nearMeController.loading}
				error={nearMeController.error}
				onsearch={nearMeController.search}
				onsuggestion={nearMeController.selectSuggestion}
			/>
		{:else if nearMeController.origin}
			<MapNearbyStops
				{locale}
				city={manifest.provider}
				copy={t}
				heading={nearMeController.usingDeviceLocation
					? tr('Stops near you', 'Arrêts près de vous')
					: tr('Stops near', 'Arrêts près de') + ' ' + nearMeController.origin.label}
				stops={nearbyStops}
				details={nearbyDetails}
				onselect={selectNearbyStop}
				onclear={() => {
					nearMeController.clear();
					showingLookup = false;
				}}
			/>
		{:else}
			{#if !wide}<MapFeedStallBanner {presentation} inline />{/if}
			<MapInView
				view={reportView}
				{locale}
				line={(id) => lineLabel(id, session.routesIndex)}
				headsign={reportHeadsign}
				onselect={selectReportVehicle}
				stamp={wide ? stamp : undefined}
				detail={detailOpen ? detailPanel : undefined}
				bind:limit={liveListLimit}
				{liveViewHref}
			/>
		{/if}
	</div>
{/snippet}

{#snippet mapRetry()}
	<Button type="button" size="sm" class="min-h-11" onclick={() => void mapFailure?.retry()}>
		{t.mapRetry}
	</Button>
{/snippet}

{#snippet stage()}
	<div class="map-surface" data-slot="map-surface">
		<MapSurfaceCanvasLayer {mapBody} />
		{#if mapFailure}
			<div class="map-stage-error">
				<StateNotice
					title={t.mapErrorTitle}
					body={t.mapErrorBody}
					glyph="!"
					tone="error"
					presentation="card"
					role="alert"
					action={mapRetry}
				/>
			</div>
		{:else}
			{#if vehicleMissing}
				<div class="map-missing-vehicle" role="status">
					<p>
						{tr(
							'This vehicle is not reporting a position right now.',
							'Ce véhicule ne transmet pas sa position en ce moment.',
						)}
					</p>
					<Button size="sm" variant="ghost" onclick={closeDetail}
						>{tr('Clear selection', 'Effacer la sélection')}</Button
					>
				</div>
			{/if}
			{#if !isRecordLayer && wide}
				<MapFeedStallBanner {presentation} />
			{/if}
			{#if activeHover}
				<div
					class="map-peek"
					data-slot="map-hover-peek"
					data-placed={hoverPeekPosition ? 'cursor' : undefined}
					data-pinned={activeHover.pinned ? 'true' : undefined}
					style={hoverPeekPosition
						? `transform: translate3d(${hoverPeekPosition.x}px, ${hoverPeekPosition.y}px, 0)`
						: undefined}
					{@attach observedSize('clientWidth', (value) => (peekCardWidth = value))}
					{@attach observedSize('clientHeight', (value) => (peekCardHeight = value))}
				>
					<Card edge="neutral" class="p-3"
						><MapHoverPeek
							peek={activeHover.peek}
							{locale}
							feedGap={nextStopFeedGap}
							pinned={Boolean(activeHover.pinned)}
							ondismiss={() => (recordHover = null)}
						/></Card
					>
				</div>
			{/if}
		{/if}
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
		<div
			class="map-details-body grid grid-cols-1 gap-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
			data-details-scroll-more={detailsScrollMore ? 'true' : undefined}
			{@attach observeDetailsScroll}
		>
			{#if isRecordLayer || (!nearMeController.open && !nearMeController.origin)}
				<div class="map-head">{@render titleCard()}</div>
			{/if}
			{@render inViewPanel(recordContent)}
			{#if detailsScrollMore}
				<div class="map-details-scroll-cue" aria-hidden="true">
					<div class="map-details-scroll-fade" data-slot="map-details-scroll-cue">
						<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
							<path
								d="M2.5 4.5 6 8l3.5-3.5"
								fill="none"
								stroke="currentColor"
								stroke-width="1.5"
								stroke-linecap="round"
								stroke-linejoin="round"
							/>
						</svg>
					</div>
				</div>
			{/if}
		</div>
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
					<RefreshButton {locale}>{@render liveStampContent()}</RefreshButton>
				{/if}
				{#if !inViewOpen && !detailOpen && !controlsSheetOpen}
					<MapFeedStallBanner {presentation} inline announcedOnly />
				{/if}
			</div>
		{/if}
		<div
			class="map-camera-actions"
			aria-label={tr('Map navigation', 'Navigation de la carte')}
			role="group"
		>
			{#if wide && !mapFailure}
				<MapNorthControl
					copy={t}
					{...orientation}
					status={northStatus}
					onreset={turnNorth}
					docked
				/>
			{/if}
			<Button
				variant="outline"
				size="icon-tap"
				class="border-foreground bg-card hover:border-foreground hover:bg-card"
				style="width: var(--size-tap-min); height: var(--size-tap-min);"
				aria-label={tr('Zoom in', 'Zoom avant')}
				disabled={!map || recovering}
				onclick={() => {
					camera.interact();
					map?.zoomIn();
				}}>+</Button
			>
			<Button
				variant="outline"
				size="icon-tap"
				class="border-foreground bg-card hover:border-foreground hover:bg-card"
				style="width: var(--size-tap-min); height: var(--size-tap-min);"
				aria-label={tr('Zoom out', 'Zoom arrière')}
				disabled={!map || recovering}
				onclick={() => {
					camera.interact();
					map?.zoomOut();
				}}>−</Button
			>
			<Button
				variant="outline"
				size={wide ? 'sm' : 'icon-tap'}
				wrap
				class="map-whole-network min-h-[var(--size-tap-min)] border-foreground bg-card hover:border-foreground hover:bg-card"
				style={wide ? undefined : 'width: var(--size-tap-min); height: var(--size-tap-min);'}
				aria-label={tr('Whole network', 'Tout le réseau')}
				disabled={!map || recovering}
				onclick={wholeNetwork}
				>{#if wide}{tr('Whole network', 'Tout le réseau')}{:else}<MaximizeIcon
						aria-hidden="true"
					/>{/if}</Button
			>
			{#if !wide && !mapFailure}
				<MapNorthControl
					copy={t}
					{...orientation}
					status={northStatus}
					onreset={turnNorth}
					docked
					reserveSpace={false}
				/>
			{/if}
		</div>
	</MapFrame>
	{#if !wide}
		<div
			class="map-mobile-peek"
			data-slot="map-mobile-peek"
			{@attach observedSize('clientHeight', (value) => (peekHeight = value))}
		>
			<Button
				class="map-in-view-button min-h-11 min-w-0 flex-1 justify-start px-2 text-left"
				variant="ghost"
				size="sm"
				bind:ref={inViewTrigger}
				data-testid="map-list-button"
				aria-haspopup="dialog"
				aria-label={peekReading(recordHeadline)}
				wrap
				onclick={() => showMapPanel('list', inViewTrigger)}
			>
				<span class="peek-handle" aria-hidden="true"></span>
				<span class="min-w-0 tabular-nums" aria-hidden="true">
					<span class="peek-reading-compact">{peekReading(recordHeadline, true)}</span>
					<span class="peek-reading-full">{peekReading(recordHeadline)}</span>
				</span>
			</Button>
			<Button
				variant="ghost"
				size="sm"
				class="min-h-11 min-w-11 shrink-0 gap-1 px-2"
				bind:ref={controlsTrigger}
				aria-label={tr('Open map controls', 'Ouvrir les options de la carte')}
				aria-expanded={controlsSheetOpen}
				aria-haspopup="dialog"
				data-testid="map-controls-button"
				onclick={() => openMapControlsSheet(controlsTrigger)}
			>
				<SlidersHorizontalIcon size={18} aria-hidden="true" />
				<span class="peek-controls-label">{frameCopy[locale].controls}</span>
			</Button>
		</div>
	{/if}
	{#if !wide && controlsVisible}
		<Sheet
			open={inViewOpen || detailOpen}
			onOpenChange={(open) => {
				if (open && mapControlsSheet?.open()) mapControlsSheet.setOpen(false);
				restoreListTrigger = !open && inViewOpen;
				inViewOpen = open;
				if (!open && detailOpen) closeDetail();
			}}
		>
			<SheetContent
				side="bottom"
				closeLabel={tr('Close', 'Fermer')}
				{detents}
				bind:detent={inViewDetent}
				handleLabel={sheetCopy[locale].height}
				class="max-h-dvh overflow-hidden p-4 data-[detent=peek]:py-2"
				data-slot="bottom-sheet"
				data-m6c2-detail-sheet
				data-map-in-view-sheet
				data-map-sheet-mode={detailOpen
					? 'detail'
					: !isRecordLayer && nearMeController.origin
						? 'nearby'
						: 'in-view'}
				onEscapeKeydown={(event) => {
					if (inViewOpen && detailOpen) {
						event.preventDefault();
						closeDetail();
					}
				}}
				data-ripple-exempt
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (restoreListTrigger) (sheetTrigger ?? inViewTrigger)?.focus({ preventScroll: true });
					sheetTrigger = null;
					restoreListTrigger = false;
				}}
			>
				<SheetTitle class="sr-only">{viewLabel}</SheetTitle>
				<Tabs
					value={detailOpen ? 'list' : mobilePanel}
					onValueChange={(panel) => {
						if (panel !== 'list' && detailOpen) closeDetail();
						mobilePanel = panel === 'legend' ? 'legend' : 'list';
					}}
					class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-2"
				>
					<TabsList
						class="grid h-auto w-full grid-flow-col auto-cols-[minmax(max-content,1fr)] overflow-x-auto overscroll-x-contain"
						aria-label={tr('Map panels', 'Panneaux de la carte')}
					>
						<TabsTrigger value="list" class="min-h-11">{listTabLabel}</TabsTrigger>
						<TabsTrigger value="legend" class="min-h-11">{t.legend.title}</TabsTrigger>
					</TabsList>
					<TabsContent value="list" class="grid min-h-0 grid-rows-[minmax(0,1fr)]">
						{@render phoneList()}
					</TabsContent>
					<div
						bind:this={mobileControlsScroll}
						class="min-h-0 min-w-0 overflow-y-auto overscroll-contain touch-pan-y scroll-py-2"
						data-slot="map-left-sheet-scroll"
						hidden={detailOpen || mobilePanel === 'list'}
					>
						<TabsContent value="legend" class="min-w-0">
							{@render phoneLegend()}
						</TabsContent>
					</div>
				</Tabs>
			</SheetContent>
		</Sheet>
	{/if}
{/snippet}

<svelte:window onkeydown={clearDetailOnEscape} />

<div
	class="map-hero"
	data-ripple-exempt
	data-selection-presence={selectionPresence}
	data-selection-source-health={selectionSourceHealth}
	data-motion-stale={live.familyStates.vehicles.health.isStale}
	data-motion-tick-key={runtime.processedMotion?.tickKey}
	data-motion-vehicle-count={runtime.processedMotion?.vehicleCount}
	bind:this={heroEl}
	{@attach observedSize('clientWidth', (value) => (mapWidthPx = value))}
	data-record-layer={recordLayer}
	data-map-wide={wide}
	style:--map-peek-height={`${peekHeight}px`}
>
	<span
		class="map-layout-marker"
		aria-hidden="true"
		{@attach observedSize('clientWidth', (value) => (remWidth = value))}
	></span>
	<MapRecordPanel
		{scheduleCache}
		threeD={recordThreeD}
		onsourcedate={(date) => (recordSourceDate = date)}
		ondata={(settled) => (recordDataSettled = settled)}
		oncount={(count) => (recordCount = count)}
		onapproximate={(shown) => (recordApproximate = shown)}
		pinOnClick={!wide}
		pinnedId={recordHover?.pinned ? recordHover.peek.id : null}
		onhover={(hover) => (recordHover = hover)}
		{reportCamera}
		{map}
		layer={recordLayer}
		line={recordLine}
		lines={mapFilterRoutes}
		readings={filters.state.mapReadings}
		direction={recordDirection}
		city={manifest.provider}
		period={recordPeriod}
		url={recordUrl}
		{locale}
		stops={stopList}
		routes={session.routesIndex}
		routeDirections={mapDirections}
		onlinefilters={showLineFilters}
		children={mapContent}
	/>
</div>

<style>
	/* The desktop rail shows the legend, titled with the same words, right under the choice. */
	:global([data-frame-controls='desktop']) .record-layer-title {
		display: none;
	}
	:global(.record-layer-choice .segmented-choice-segment) {
		padding-inline: 0.625rem;
	}
	:global(.record-layer-choice[data-segment-count='5'] .segmented-choice-segment:last-child) {
		grid-column: 1 / -1;
	}
	:global([data-frame-controls='desktop'] .record-layer-choice) {
		grid-auto-rows: minmax(var(--size-tap-min), auto);
	}
	:global([data-frame-controls='desktop'] .record-layer-choice .segmented-choice-segment) {
		min-height: var(--size-tap-min);
		padding-block: 0.25rem;
	}
	.map-missing-vehicle {
		position: absolute;
		z-index: var(--z-map-detail);
		inset-block-start: 4.25rem;
		inset-inline: 0;
		inline-size: fit-content;
		max-inline-size: min(22rem, calc(100% - 7rem));
		margin-inline: auto;
		padding: 0.75rem;
		border-radius: var(--radius-md);
		background: var(--card);
		color: var(--foreground);
	}
	.detail-identity {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.detail-identity-kind {
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}
	.detail-identity-title {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		color: var(--foreground);
	}
	.detail-identity[data-kind='vehicle'] .detail-identity-title,
	.detail-identity[data-kind='route'] .detail-identity-title {
		font-variant-numeric: tabular-nums;
	}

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
	.map-hero[data-record-layer]:not([data-record-layer='live'])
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
	.map-mobile-peek {
		position: absolute;
		z-index: 2;
		inset-inline: 0.75rem;
		inset-block-end: var(--map-peek-bottom);
		inline-size: max-content;
		max-inline-size: calc(100% - 1.5rem);
		margin-inline: auto;
		display: flex;
		align-items: center;
		min-block-size: 3rem;
		padding-inline: 0.25rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		background: var(--card);
		box-shadow: var(--shadow-card);
	}
	.peek-controls-label,
	.peek-handle,
	.peek-reading-full {
		display: none;
	}
	@media (min-width: 390px) {
		.peek-controls-label,
		.peek-handle,
		.peek-reading-full {
			display: inline;
		}
		.peek-reading-compact {
			display: none;
		}
	}
	.peek-handle {
		inline-size: 1rem;
		block-size: 0.25rem;
		flex: none;
		border-radius: var(--radius-pill);
		background: var(--muted-foreground);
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
	.map-stamp-chip-wrap {
		flex: 1 1 0;
	}
	.map-stamp-chip {
		display: flex;
		align-items: center;
		gap: 0.5em;
		inline-size: 100%;
		min-inline-size: 0;
		min-block-size: var(--size-tap-min);
		padding-inline: 0.5em;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--muted);
		color: var(--muted-foreground);
		font-size: var(--text-caption);
	}
	.map-stamp-label {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.map-camera-actions {
		position: absolute;
		inset-block-start: 0.75rem;
		inset-inline-end: 0.75rem;
		display: grid;
		justify-items: end;
		gap: 0.5rem;
		z-index: 1;
	}
	.map-hero[data-map-wide='false'] .map-camera-actions :global([data-slot='map-north']) {
		position: absolute;
		inset-block-start: calc(100% + 0.5rem);
		inset-inline-end: 0;
	}
	@media (orientation: landscape) and (max-height: 32rem) {
		.map-hero[data-map-wide='false'] .map-camera-actions {
			grid-auto-flow: column;
		}
	}
	.map-peek {
		position: absolute;
		z-index: var(--z-map-detail);
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: var(--map-north-clearance);
		max-width: min(20rem, 38%);
		pointer-events: none;
	}
	.map-hero[data-map-wide='false'] .map-peek {
		max-width: min(20rem, calc(100% - 1.5rem));
	}
	.map-peek[data-pinned='true'] {
		pointer-events: auto;
	}
	.map-peek[data-placed='cursor'] {
		inset-block-start: 0;
		inset-inline-start: 0;
		inset-inline-end: auto;
		inset-block-end: auto;
		will-change: transform;
	}
	.map-stage-error {
		position: absolute;
		z-index: var(--z-map-detail);
		inset: 0;
		display: grid;
		place-items: center;
	}
	.map-hero[data-map-wide='true'] .map-camera-actions {
		grid-auto-flow: column;
		inset-block-start: auto;
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: 0.75rem;
	}
	.map-hero[data-map-wide='true'] {
		--map-frame-top: calc(var(--chrome-offset) - 0.75rem);
		--map-frame-bottom: var(--map-source-clearance, 0px);
		--map-detail-offset: min(20rem, 31%);
		--map-attribution-bottom: calc(
			var(--map-source-clearance, 0px) + var(--size-tap-min) + 1.25rem
		);
	}
	.map-details-scroll-cue {
		position: sticky;
		inset-block-end: -1rem;
		block-size: 0;
		margin-block-start: -0.75rem;
		overflow: visible;
		pointer-events: none;
		z-index: 2;
	}
	.map-details-scroll-fade {
		position: absolute;
		inset-inline: -0.95rem;
		inset-block-end: 0;
		block-size: 2.75rem;
		display: flex;
		align-items: flex-end;
		justify-content: center;
		padding-block-end: 0.25rem;
		background: linear-gradient(to bottom, transparent, var(--surface-2) 82%);
		color: var(--muted-foreground);
	}
</style>
