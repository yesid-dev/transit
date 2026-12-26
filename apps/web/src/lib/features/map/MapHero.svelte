<script lang="ts">
	import { providerAttribution } from '#lib/i18n/providerAttribution.ts';
	import { observedSize } from '#lib/utils/observedSize.ts';
	import { provideLiveAbsenceContext } from '#lib/site/absence.ts';
	import { measureMapFocusInset } from './mapFocusInset';
	import { providerHasAlerts } from '#lib/providers/providers.ts';
	import { hasScheduleOnlyLines } from '#lib/site/providerCapabilities.ts';
	import { flushSync, getContext, onMount, tick, untrack, type Snippet } from 'svelte';
	import {
		mapRecordSourceDateContext,
		mapSourceCreditContext,
	} from '#lib/site/mapRecordSourceDate.ts';
	import { page } from '$app/state';
	import { Button } from '@yesid/ui/button';
	import { Stamp } from '@yesid/ui/brand';
	import { lineLabel } from '#lib/site/transitDisplay.ts';
	import { MapFrame, MapMobileDock } from '#lib/components/map/chrome/index.ts';
	import type { SheetDetent } from '@yesid/ui/sheet';
	import { frameCopy } from '#lib/components/shell/frameControlsState.ts';
	import { sheetCopy } from '#lib/components/shell/sheet.copy.ts';
	import { recordStamp } from '#lib/site/presenter.ts';
	import { recordPeriodNoticeReader } from '#lib/site/recordPeriodNoticeContext.ts';
	import RefreshButton from '#lib/components/shell/RefreshButton.svelte';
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
	import { isReadingsLayer } from '#lib/site/mapFrame.ts';
	import { MAP_RECORD } from '#lib/seo/routeSeo.ts';
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
	import { getLocale, type Locale } from '#lib/i18n/index.ts';
	import { desktop, theme } from '@yesid/ui/state';
	import { getV1Runtime } from '#lib/live/runtime.ts';
	import { feedIsStale } from '#lib/live/feedHealth.ts';
	import { getV1Context } from '#lib/live/boot.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { MapStage } from '#lib/components/map/index.ts';
	import { prefersReducedMotion } from '@yesid/motion/stores/reducedMotion';
	import MapCameraActions from './MapCameraActions.svelte';
	import MapDesktopDetails from './MapDesktopDetails.svelte';
	import MapDetailOverlay from './MapDetailOverlay.svelte';
	import MapFilters from './MapFilters.svelte';
	import MapInView from './MapInView.svelte';
	import MapLiveStamp from './MapLiveStamp.svelte';
	import MapNearbyStops from './MapNearbyStops.svelte';
	import MapNearMeControl from './MapNearMeControl.svelte';
	import MapRecordLayerChoice from './MapRecordLayerChoice.svelte';
	import MapStageOverlay from './MapStageOverlay.svelte';
	import { mapCopy } from './map.copy';
	import { createMapHeroSession } from './mapHeroSession.svelte';
	import type { MapSessionLivePort, MapSessionMapPort } from './mapSession';

	interface Props {
		onready?: () => void;
		onidle?: () => void;
		oninitialdata?: (settled: boolean) => void;
		controlsVisible?: boolean;
		onrecovering?: () => void;
		onfailure?: (failure: MapStageFailure | null) => void;
		stage?: typeof MapStage;
		mapPort?: MapSessionMapPort;
		livePort?: Partial<MapSessionLivePort>;
	}

	let {
		onready,
		onidle,
		oninitialdata,
		controlsVisible = true,
		onrecovering,
		onfailure,
		stage: StageComponent = MapStage,
		mapPort,
		livePort,
	}: Props = $props();

	const dataClock = getV1Runtime().clock;
	const readRecordNotice = recordPeriodNoticeReader();
	const recordNotice = $derived(readRecordNotice());

	const locale: Locale = getLocale();
	const display = transitDisplay();
	const v1 = getV1Context();
	const manifest = v1.manifest;
	const timeZone = v1.provider?.timezone ?? manifest.tz;
	const city = v1.provider?.labels[locale].city ?? manifest.city ?? manifest.provider;
	const providerName = v1.provider?.labels[locale].operator ?? manifest.city ?? manifest.provider;
	const t = mapCopy(locale, city);
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const sourceCredit = getContext<(() => string) | undefined>(mapSourceCreditContext);
	const mapControlsSheet = getContext<MapControlsSheetContext | undefined>(mapControlsSheetContext);
	const controlsSheetOpen = $derived(mapControlsSheet?.open() ?? false);
	const alertsAvailable = providerHasAlerts(v1.provider);

	// Seeded from the window before the first render, so the first painted layout is the final one.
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
	let peekHeight = $state(48);
	let stageBounds = $state.raw<{
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	} | null>(null);
	let inViewDetent = $state('half');
	let liveListLimit = $state(12);
	let mobileScrollTop = 0;
	let listScrollBeforeSelection: number | null = null;
	let restoreListTrigger = false;
	let autoOpenedSheet = false;
	let inViewTrigger = $state<HTMLButtonElement | null>(null);
	let controlsTrigger = $state<HTMLButtonElement | null>(null);
	let sheetContent = $state<HTMLElement | null>(null);
	let sheetTrigger: HTMLButtonElement | null = null;
	let inViewBody = $state<HTMLDivElement | null>(null);
	let returnVehicle = $state<string | null>(null);
	let recoveryFocusTarget: HTMLElement | null = null;

	const detents: readonly SheetDetent[] = [
		{ id: 'peek', size: '168px', label: sheetCopy[locale].peek },
		{ id: 'half', size: '50%', label: sheetCopy[locale].half },
		{ id: 'full', size: '90%', label: sheetCopy[locale].full },
	];

	function ownsMapFocus(element: HTMLElement): boolean {
		return Boolean(
			heroEl?.contains(element) ||
			element.closest(
				'[data-map-controls], [data-slot="map-mobile-sheet"], [data-slot="surface-rail"], .surface-rail-sheet, .surface-rail-scrim',
			),
		);
	}

	const hero = createMapHeroSession({
		locale,
		manifest,
		provider: v1.provider,
		timeZone,
		providerName,
		alertsAvailable,
		translations: t,
		currentHref: () => (page.shallow?.url ?? page.url).href,
		goto,
		refreshEpoch: () => getV1Runtime().refresh.epoch,
		dataServerNow: () => dataClock.serverNow,
		wide: () => wide,
		mapWidthPx: () => mapWidthPx,
		reducedMotion: () => $prefersReducedMotion,
		controlsVisible: () => controlsVisible,
		controlsSheetOpen: () => controlsSheetOpen,
		closeControlsSheet: () => mapControlsSheet?.setOpen(false),
		pageProvider: () => page.data.provider,
		pageRouteTypes: () => page.data.routeTypes,
		initialRoutes: () => page.data.schedule?.routes ?? [],
		directionLabel: (direction, headsigns, lang, lineId) =>
			display.directionLabel(direction, headsigns, lang, lineId),
		mapPort: untrack(() => mapPort),
		livePort: untrack(() => livePort),
		callbacks: {
			onready: () => onready?.(),
			onidle: () => onidle?.(),
			oninitialdata: (settled) => oninitialdata?.(settled),
			onrecovering: () => onrecovering?.(),
			onfailure: (failure) => onfailure?.(failure),
			onNearMeOriginFocus: () => {
				void tick().then(() =>
					inViewBody
						?.querySelector<HTMLElement>('[data-slot="map-nearby-stops"] h2')
						?.focus({ preventScroll: true }),
				);
			},
			onOpenMobilePanel: (panel, opts) => showMapPanel(panel, null, Boolean(opts?.auto)),
			onBeforeRecovery: () => {
				const focused = document.activeElement;
				const ownedFocus = focused instanceof HTMLElement && ownsMapFocus(focused) ? focused : null;
				recoveryFocusTarget =
					ownedFocus && !ownedFocus.closest('[data-map-runtime]') ? ownedFocus : null;
				ownedFocus?.blur();
			},
			onAfterIdle: () => {
				const focused = recoveryFocusTarget;
				recoveryFocusTarget = null;
				if (!focused) return;
				void tick().then(() => {
					if (
						!hero.core.recovering &&
						focused.isConnected &&
						ownsMapFocus(focused) &&
						document.activeElement === document.body &&
						!focused.closest('[inert]')
					) {
						focused.focus({ preventScroll: true });
					}
				});
			},
		},
	});

	onMount(() => hero.mountLive());

	provideLiveAbsenceContext(() => ({
		familyStates: hero.live.familyStates,
		providerId: v1.manifest.provider,
		staleCutoffS: hero.staleCutoffS,
	}));

	const publishRecordSourceDate = getContext<((date: string | null) => void) | undefined>(
		mapRecordSourceDateContext,
	);
	$effect(() => {
		publishRecordSourceDate?.(hero.isRecordLayer ? hero.reportState.recordSourceDate : null);
		return () => publishRecordSourceDate?.(null);
	});

	$effect(() => {
		if (!hero.recordHover?.pinned) return;
		const dismissOnOutsideTap = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) {
				hero.recordHover = null;
				return;
			}
			if (target.closest('[data-slot="map-hover-card"]')) return;
			const canvas = hero.map?.getCanvas?.();
			if (canvas && (target === canvas || canvas.contains(target))) return;
			hero.recordHover = null;
		};
		document.addEventListener('pointerdown', dismissOnOutsideTap, true);
		return () => document.removeEventListener('pointerdown', dismissOnOutsideTap, true);
	});

	type MapRecordPanelComponent = typeof import('./MapRecordPanel.svelte').default;
	let RecordPanel = $state.raw<MapRecordPanelComponent | null>(null);
	let recordPanelLoadFailed = $state(false);
	let recordPanelAttempt = $state(0);
	let recordContent = $state.raw<Snippet<[Snippet | undefined]> | undefined>(undefined);
	let recordHeadline = $state<string | null>(null);
	/** What the Record says while loading, waiting, building 3D geometry, or unavailable. */
	let recordStatus = $state.raw<{
		text: string;
		retry: (() => void) | null;
		busy?: boolean;
		threeD?: boolean;
	} | null>(null);
	let routeSwitching = $state(false);
	let navSeq = 0;
	beforeNavigate((nav) => {
		if (nav.willUnload || !nav.to?.url) return;
		const fromUrl = nav.from?.url;
		const cityChanged =
			nav.to.url.searchParams.get('provider') !== fromUrl?.searchParams.get('provider');
		const pathChanged = nav.to.url.pathname !== fromUrl?.pathname;
		if (cityChanged || pathChanged) {
			const seq = ++navSeq;
			routeSwitching = true;
			void nav.complete?.then(
				() => {
					if (seq === navSeq) routeSwitching = false;
				},
				() => {
					if (seq === navSeq) routeSwitching = false;
				},
			);
		}
	});
	afterNavigate(() => {
		navSeq += 1;
		routeSwitching = false;
	});
	$effect(() => {
		void recordPanelAttempt;
		if (!hero.isRecordLayer) {
			recordPanelLoadFailed = false;
			recordContent = undefined;
			recordHeadline = null;
			recordStatus = null;
			hero.resetRecordState();
			return;
		}
		if (RecordPanel) return;
		recordPanelLoadFailed = false;
		let active = true;
		void import('./MapRecordPanel.svelte').then(
			(module) => {
				if (active) RecordPanel = module.default;
			},
			() => {
				if (active) recordPanelLoadFailed = true;
			},
		);
		return () => {
			active = false;
		};
	});
	const mobileSheetClosed = $derived(!wide && !hero.panels.inViewOpen);
	const stageRecordStatus = $derived.by(() => {
		if (!hero.isRecordLayer || routeSwitching) return null;
		if (recordStatus?.threeD) return recordStatus;
		if (!mobileSheetClosed) return null;
		if (!RecordPanel) {
			return recordPanelLoadFailed
				? {
						text: tr(
							'The record is temporarily unavailable.',
							'Le bilan est temporairement indisponible.',
						),
						retry: () => {
							recordPanelAttempt += 1;
						},
						busy: false,
					}
				: { text: t.recordLoading, retry: null, busy: true };
		}
		return recordStatus;
	});
	const stageMapLoading = $derived.by(() => {
		if (!mobileSheetClosed) return null;
		if (routeSwitching) return t.switchingCity;
		if (!hero.isRecordLayer) {
			const vehiclesState = hero.live.familyStates.vehicles;
			if (
				hero.recovering ||
				(vehiclesState.phase === 'loading' && vehiclesState.lastGoodAt === null)
			) {
				return t.liveLoading;
			}
		}
		return null;
	});

	function insetToBounds(inset: ReturnType<typeof measureMapFocusInset>) {
		if (!inset.containerWidth || !inset.containerHeight) return null;
		const left = inset.fitPadding.left;
		const top = inset.fitPadding.top;
		const right = Math.max(left, inset.containerWidth - inset.fitPadding.right);
		const bottom = Math.max(top, inset.containerHeight - inset.fitPadding.bottom);
		return { x: left, y: top, width: right - left, height: bottom - top };
	}

	// Opening/resizing detail surfaces updates safe hover bounds and refits fit-owned cameras.
	$effect(() => {
		const instance = hero.map;
		const target = hero.cameraFraming;
		void hero.detailOpen;
		void hero.recordFocusDetail;
		void hero.isRecordLayer;
		void hero.panels.inViewOpen;
		void controlsSheetOpen;
		void wide;
		void peekHeight;
		if (!instance) {
			stageBounds = null;
			return;
		}
		let disposed = false;
		const update = () => {
			if (disposed || !heroEl) return;
			const inset = measureMapFocusInset(instance);
			if (!inset.containerWidth || !inset.containerHeight) return;
			const nextBounds = insetToBounds(inset);
			if (
				nextBounds &&
				(!stageBounds ||
					stageBounds.x !== nextBounds.x ||
					stageBounds.y !== nextBounds.y ||
					stageBounds.width !== nextBounds.width ||
					stageBounds.height !== nextBounds.height)
			) {
				stageBounds = nextBounds;
			}
			if (import.meta.env.MODE === 'e2e')
				heroEl.dataset.cameraPadding = JSON.stringify(inset.fitPadding);
			if (!target) return;
			hero.camera.update(instance, {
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
				'.map-head, [data-slot="map-details"], [data-frame-controls], [data-slot="surface-rail-mobile"], [data-slot="map-mobile-dock"]',
			))
				observer.observe(el);
			update();
		});
		return () => {
			disposed = true;
			observer.disconnect();
		};
	});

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

	const hoverPeekBounds = $derived.by(() => {
		if (!hero.activeHover?.point || !hero.map) return null;
		return stageBounds ?? insetToBounds(measureMapFocusInset(hero.map));
	});

	const title = $derived(
		hero.isRecordLayer ? MAP_RECORD.title[locale] : tr('Live map', 'Carte en direct'),
	);
	const viewLabel = $derived(
		isReadingsLayer(hero.recordLayer)
			? tr('Record results', 'Résultats du bilan')
			: tr('What is in view', 'Ce qui est en vue'),
	);
	const regionLabel = $derived(hero.isRecordLayer ? t.recordMapLabel : t.mapLabel);

	function inViewScroller(): HTMLElement | null {
		return (
			inViewBody?.closest('[data-slot="map-details"], [data-slot="bottom-sheet-body"]') ?? null
		);
	}
	function restoreInViewScroll(node: HTMLDivElement): void {
		node.scrollTop = mobileScrollTop;
	}
	function selectReportVehicle(id: string): void {
		hero.camera.interact();
		returnVehicle = id;
		const scroller = inViewScroller();
		listScrollBeforeSelection = scroller?.scrollTop ?? null;
		hero.commitPickedSelection({ kind: 'vehicle', id });
		void tick().then(() => {
			if (wide && scroller) scroller.scrollTop = 0;
		});
	}
	function closeDetail(): void {
		hero.closeDetail();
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
	function clearDetailOnEscape(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if (hero.recordHover) {
			event.preventDefault();
			hero.recordHover = null;
			return;
		}
		if (hero.isRecordLayer && hero.recordSelectedId) {
			if (!(event.target instanceof HTMLElement) || !ownsMapFocus(event.target)) return;
			event.preventDefault();
			hero.incrementRecordClearNonce();
			return;
		}
		if (hero.selection.hovered && !hero.detailOpen) {
			event.preventDefault();
			hero.clearLiveHover();
			return;
		}
		if (!hero.detailOpen && !hero.vehicleMissing) return;
		if (!(event.target instanceof HTMLElement) || !ownsMapFocus(event.target)) return;
		event.preventDefault();
		closeDetail();
	}
	function showMapPanel(
		panel: 'list' | 'legend',
		trigger: HTMLButtonElement | null = null,
		autoOpened = false,
	): void {
		if (wide) return;
		if (mapControlsSheet?.open()) mapControlsSheet.setOpen(false);
		if (trigger || !hero.panels.inViewOpen) sheetTrigger = trigger;
		hero.panels.mobileTab = panel;
		if (!hero.panels.inViewOpen) {
			inViewDetent = 'half';
			autoOpenedSheet = autoOpened;
		}
		hero.panels.inViewOpen = true;
	}
	function openMapControlsSheet(trigger: HTMLButtonElement | null = controlsTrigger): void {
		if (wide) return;
		if (hero.panels.inViewOpen) {
			restoreListTrigger = false;
			sheetTrigger = null;
			autoOpenedSheet = false;
			flushSync(() => {
				hero.panels.inViewOpen = false;
			});
		}
		if (trigger && document.activeElement !== trigger) {
			trigger.focus({ preventScroll: true });
		}
		mapControlsSheet?.setOpen(true);
	}
	function showLineFilters(): void {
		hero.panels.filtersOpen = true;
		if (!wide) openMapControlsSheet();
		void tick()
			.then(() => tick())
			.then(() => {
				if (!wide && !controlsSheetOpen) return;
				(
					document.querySelector<HTMLElement>('[data-map-reading-line-picker] input') ??
					document.querySelector<HTMLElement>('[data-map-reading-line-picker] button')
				)?.focus();
			});
	}
	function turnNorth(): void {
		if (hero.turnNorth()) hero.map?.getCanvas().focus({ preventScroll: true });
	}
</script>

{#snippet mapBody()}
	<StageComponent
		camera={hero.camera}
		class="map-hero-stage"
		basemapLoader={hero.loadBasemap}
		theme={theme.current}
		center={hero.cameraFraming?.center}
		bounds={hero.cameraFraming?.bounds}
		maxBounds={hero.cameraFraming?.maxBounds}
		fitPadding={hero.cameraFraming?.fitPadding}
		onready={hero.onMapReady}
		onorientation={hero.onMapOrientation}
		onrecovering={hero.onMapRecovering}
		onidle={hero.onMapIdle}
		onstyleload={hero.onStyleLoad}
		onthemerepaint={hero.onThemeRepaint}
		onerror={hero.onMapFailure}
		onbeforeremove={hero.onBeforeRemove}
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
		detail={hero.selection.detail}
		selectionKind={hero.selection.selected?.kind}
		routesIndex={hero.selection.routesIndex}
		nextStopFeedGap={hero.reportState.nextStopFeedGap}
		{locale}
		{timeZone}
		url={hero.filterController.recordUrl}
		city={manifest.provider}
		provider={page.data.provider}
		vehiclesInView={hero.selection.detail?.kind === 'route'
			? hero.reportState.vehiclesInViewForRoute(hero.selection.detail.id)
			: null}
		notReporting={hero.selection.vehicleAbsence !== null}
		detailLineId={hero.reportState.detailLineId}
		chosenTrip={hero.filterController.chosenLine?.trip}
		tripOptions={hero.reportState.liveTripOptions}
		onclose={closeDetail}
		onchoose={hero.filterController.chooseOnMap}
	/>
{/snippet}

{#snippet mapControls()}
	{#if !hero.mapFailure}
		<MapFilters
			filters={hero.filterController}
			bind:open={hero.panels.filtersOpen}
			{locale}
			copy={t}
			occupancyAvailable={hero.occupancyAvailable}
			v1Provider={v1.provider}
			{providerName}
			routesIndex={hero.selection.routesIndex}
			stops={hero.stopList}
			vehicles={hero.live.vehicles?.vehicles ?? []}
			onLocateMe={() => {
				trackEvent('Locate Me');
				hero.panels.openNearby();
				hero.nearMeController.useLocation();
			}}
			onOpenAddress={hero.panels.openAddress}
		/>
	{/if}
{/snippet}

{#snippet layerChoice()}
	<MapRecordLayerChoice
		layer={hero.recordLayer}
		options={hero.filterController.recordOptions}
		threeD={hero.threeD}
		disabled={!hero.map || hero.recovering}
		{locale}
		onSelectLayer={hero.filterController.changeRecordLayer}
		onToggleThreeD={hero.toggleThreeD}
	/>
{/snippet}

{#snippet desktopLegend()}
	<MapFrameLegend
		{locale}
		layer={hero.recordLayer}
		threeD={hero.threeD}
		approximate={hero.reportState.recordApproximate}
		colourBy={hero.filterController.colourBy}
		railName={hero.railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		staleCutoffS={hero.staleCutoffS}
		collapsible
	/>
{/snippet}

{#snippet phoneLegend()}
	<MapFrameLegend
		{locale}
		layer={hero.recordLayer}
		threeD={hero.threeD}
		approximate={hero.reportState.recordApproximate}
		colourBy={hero.filterController.colourBy}
		railName={hero.railName}
		scheduleOnlyLines={hasScheduleOnlyLines(page.data.provider)}
		staleCutoffS={hero.staleCutoffS}
	/>
{/snippet}

{#snippet stamp()}
	{#if hero.isRecordLayer && hero.filterController.recordPeriod}
		<div data-slot="freshness-stamp" data-form="record">
			<time datetime={hero.filterController.recordPeriod.to}
				><Stamp
					kind="record"
					label={recordStamp(hero.filterController.recordPeriod, locale)}
				/></time
			>
		</div>
	{:else if !hero.isRecordLayer && hero.presentation.stamp.visible}
		<div class="map-stamp-line">
			<MapLiveStamp
				stamp={hero.presentation.stamp}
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
	<div
		class="grid grid-cols-1 gap-4 [min-inline-size:0] [&>*]:[min-inline-size:0]"
		bind:this={inViewBody}
	>
		{#if hero.nearMeController.open}
			<div class="flex items-start justify-between gap-2">
				<h2 class="text-lg font-semibold">
					{tr('Find nearby stops', 'Trouver des arrêts à proximité')}
				</h2>
				<Button variant="ghost" size="sm" class="min-h-11" onclick={hero.panels.closeLookup}>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			<MapNearMeControl
				bind:query={hero.nearMeController.query}
				{locale}
				copy={t}
				loading={hero.nearMeController.loading}
				error={hero.nearMeController.error}
				onsearch={hero.nearMeController.search}
				onsuggestion={hero.nearMeController.selectSuggestion}
			/>
		{:else if hero.isRecordLayer}
			{@render recordContent?.(stamp)}
		{:else if hero.detailOpen && hero.nearMeController.origin}
			{@render detailPanel()}
		{:else if hero.nearMeController.origin}
			<MapNearbyStops
				{locale}
				city={manifest.provider}
				copy={t}
				heading={hero.nearMeController.usingDeviceLocation
					? tr('Stops near you', 'Arrêts près de vous')
					: tr('Stops near', 'Arrêts près de') + ' ' + hero.nearMeController.origin.label}
				stops={hero.reportState.nearbyStops}
				details={hero.reportState.nearbyDetails}
				onselect={hero.selectNearbyStop}
				onclear={hero.panels.clearNearby}
			/>
		{:else}
			{#if !wide}<MapFeedStallBanner presentation={hero.presentation} inline />{/if}
			<MapInView
				view={hero.reportState.reportView}
				sortedRows={hero.reportState.sortedRows}
				statusCounts={hero.reportState.statusCounts}
				{locale}
				line={(id) => lineLabel(id, hero.selection.routesIndex)}
				headsign={hero.reportState.headsign}
				onselect={selectReportVehicle}
				stamp={wide ? stamp : undefined}
				detail={hero.detailOpen ? detailPanel : undefined}
				bind:limit={liveListLimit}
				liveViewHref={hero.reportState.liveViewHref}
				modeNotice={hero.liveModeNotice}
				pauseNotice={hero.reportState.vehiclesPaused}
			/>
		{/if}
	</div>
{/snippet}

{#snippet stage()}
	<div class="map-surface" data-slot="map-surface">
		{@render mapBody()}
		<div class="map-vignette" aria-hidden="true"></div>
		<MapStageOverlay
			mapFailure={hero.mapFailure}
			vehicleMissing={hero.vehicleMissing}
			isRecordLayer={hero.isRecordLayer}
			{wide}
			{locale}
			copy={t}
			presentation={hero.presentation}
			activeHover={hero.activeHover}
			{hoverPeekBounds}
			feedGap={hero.reportState.nextStopFeedGap}
			recordStatus={stageRecordStatus?.text ?? null}
			recordStatusBusy={Boolean(stageRecordStatus?.busy)}
			mapLoading={stageMapLoading}
			onRecordRetry={stageRecordStatus?.retry ?? undefined}
			onCloseDetail={closeDetail}
			onDismissHover={() => (hero.recordHover = null)}
			onOpenRecordDetail={() => {
				hero.recordHover = null;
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
			showHead={!hero.nearMeController.open && !hero.nearMeController.origin}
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
		{#if !wide && !hero.isRecordLayer}
			<div class="map-live-chip map-head" data-slot="map-live-chip">
				{#if hero.presentation.stamp.visible || hero.presentation.bannerState !== 'idle'}
					<RefreshButton {locale}
						><MapLiveStamp
							stamp={hero.presentation.stamp}
							{locale}
							{timeZone}
							{wide}
							latestReportLabel={t.latestReport}
						/></RefreshButton
					>
				{/if}
				{#if !hero.panels.inViewOpen && !controlsSheetOpen}
					<MapFeedStallBanner presentation={hero.presentation} inline announcedOnly />
				{/if}
			</div>
		{/if}
		<MapCameraActions
			{wide}
			hasFailure={Boolean(hero.mapFailure)}
			disabled={!hero.map || hero.recovering}
			{locale}
			copy={t}
			bearing={hero.orientation.bearing}
			pitch={hero.orientation.pitch}
			northStatus={hero.northStatus}
			onZoomIn={() => {
				hero.camera.interact();
				hero.map?.zoomIn();
			}}
			onZoomOut={() => {
				hero.camera.interact();
				hero.map?.zoomOut();
			}}
			onWholeNetwork={hero.wholeNetwork}
			onResetNorth={turnNorth}
		/>
	</MapFrame>
	{#if !wide}
		<MapMobileDock
			sheetVisible={controlsVisible}
			open={hero.panels.inViewOpen}
			activePanel={hero.panels.mobileTab === 'legend' ? 'secondary' : 'primary'}
			controlsExpanded={controlsSheetOpen}
			{detents}
			bind:detent={inViewDetent}
			bind:primaryTrigger={inViewTrigger}
			bind:controlsTrigger
			bind:sheetContent
			sheetTitle={viewLabel}
			listTabLabel={hero.reportState.listTabLabel}
			secondaryTabLabel={t.legend.title}
			controlsButtonLabel={frameCopy[locale].controls}
			controlsAriaLabel={tr('Open map controls', 'Ouvrir les options de la carte')}
			panelAriaLabel={tr('Map panels', 'Panneaux de la carte')}
			closeLabel={tr('Close', 'Fermer')}
			handleLabel={sheetCopy[locale].height}
			peekLabelFull={hero.reportState.peekReading(recordHeadline)}
			peekLabelCompact={hero.reportState.peekReading(recordHeadline, true)}
			sheetMode={hero.detailOpen || (hero.isRecordLayer && hero.recordFocusDetail)
				? 'detail'
				: hero.nearMeController.origin
					? 'nearby'
					: 'in-view'}
			sourceCredit={sourceCredit?.() ?? null}
			sourceCreditLabel={tr('Data source', 'Source des données')}
			primaryPanel={phoneList}
			secondaryPanel={phoneLegend}
			onPeekHeight={(value) => (peekHeight = value)}
			onOpenPrimary={() => showMapPanel('list', inViewTrigger)}
			onOpenControls={() => openMapControlsSheet(controlsTrigger)}
			onOpenChange={(open) => {
				if (open && mapControlsSheet?.open()) mapControlsSheet.setOpen(false);
				if (!open) autoOpenedSheet = false;
				restoreListTrigger = !open && hero.panels.inViewOpen;
				hero.panels.inViewOpen = open;
			}}
			onPanelChange={(panel) => {
				hero.panels.mobileTab = panel === 'secondary' ? 'legend' : 'list';
			}}
			onOpenAutoFocus={(event) => {
				if (!autoOpenedSheet) return;
				autoOpenedSheet = false;
				event.preventDefault();
				// Keep automatic opens inside the dialog without showing a keyboard ring on the handle;
				// a real Tab key still lands on the handle and shows its ring.
				requestAnimationFrame(() => {
					if (!sheetContent?.isConnected || sheetContent.getAttribute('data-state') !== 'open') {
						return;
					}
					if (sheetContent.contains(document.activeElement)) return;
					sheetContent.focus({ preventScroll: true });
				});
			}}
			onEscapeKeydown={(event) => {
				if (hero.panels.inViewOpen && hero.detailOpen) {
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
	data-selection-presence={hero.selection.presence}
	data-selection-source-health={hero.selection.sourceHealth}
	data-motion-stale={feedIsStale(hero.live.familyStates.vehicles.health)}
	data-motion-tick-key={hero.processedMotion?.tickKey}
	data-motion-vehicle-count={hero.processedMotion?.vehicleCount}
	bind:this={heroEl}
	{@attach observedSize('clientWidth', (value) => (mapWidthPx = value))}
	data-record-layer={hero.recordLayer}
	data-has-near-target={hero.nearMeController.origin ? 'true' : undefined}
	data-has-mobile-credit={!wide && sourceCredit?.() ? 'true' : undefined}
	data-map-wide={wide}
	style:--map-peek-height={`${peekHeight}px`}
>
	<span
		class="map-layout-marker"
		aria-hidden="true"
		{@attach observedSize('clientWidth', (value) => (remWidth = value))}
	></span>
	{@render mapContent(recordContent, recordHeadline)}
	{#if hero.isRecordLayer && RecordPanel}
		<RecordPanel
			scheduleCache={hero.scheduleCache}
			threeD={hero.threeD}
			pitch={hero.orientation.pitch}
			onsourcedate={(date) => (hero.reportState.recordSourceDate = date)}
			ondata={(settled) => (hero.reportState.recordDataSettled = settled)}
			oncount={(count) => (hero.reportState.recordCount = count)}
			onapproximate={(shown) => (hero.reportState.recordApproximate = shown)}
			pinOnClick={!wide}
			pinnedId={hero.recordHover?.pinned ? hero.recordHover.peek.id : null}
			onhover={(hover) => (hero.recordHover = hover)}
			onselectionchange={(id, fromFocus) => {
				hero.recordSelectedId = id;
				hero.recordFocusDetail = Boolean(id && fromFocus);
			}}
			onstatus={(status) => (recordStatus = status)}
			clearSelectionNonce={hero.recordClearNonce}
			focusedStopRequest={hero.recordFocusedStop}
			nearOrigin={hero.nearMeController.origin}
			usingDeviceLocation={hero.nearMeController.usingDeviceLocation}
			nearbyStops={hero.reportState.nearbyStops}
			nearbyDetails={hero.reportState.nearbyDetails}
			nearMeClearLabel={t.nearMeClear}
			nearMeNoResultsLabel={t.nearMeNoResults}
			onClearNearby={hero.panels.clearNearby}
			reportCamera={hero.reportState.camera}
			map={hero.map}
			layer={hero.recordLayer}
			line={hero.filterController.recordLine}
			lines={hero.filterController.mapFilterRoutes}
			readings={hero.filterController.store.state.mapReadings}
			direction={hero.filterController.recordDirection}
			city={manifest.provider}
			period={hero.filterController.recordPeriod}
			url={hero.filterController.recordUrl}
			{locale}
			stops={hero.stopList}
			routes={hero.selection.routesIndex}
			routeDirections={hero.mapDirections}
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
		--z-map-scrim: 1;
		--z-map-overlay: 2;
		--z-map-banner-content: 2;
		--z-map-detail: 3;
	}
	.map-hero[data-map-wide='false'] {
		--map-peek-bottom: max(0.75rem, env(safe-area-inset-bottom));
		--map-attribution-bottom: calc(var(--map-peek-bottom) + var(--map-peek-height) + 0.75rem);
	}
	.map-hero[data-map-wide='false'][data-has-mobile-credit='true'] {
		--map-peek-bottom: 0px;
		--map-attribution-bottom: calc(var(--map-peek-height) + min(0.5rem, 8px));
	}
	.map-surface {
		position: absolute;
		/* The frame keeps its panels above the credit. The canvas keeps its original viewport. */
		inset: calc(0px - var(--map-frame-top)) 0 calc(0px - var(--map-frame-bottom));
		overflow: hidden;
	}
	.map-surface :global(.map-hero-stage) {
		position: absolute;
		inset: 0;
		z-index: var(--z-map-canvas);
		border-radius: 0;
	}
	.map-vignette {
		position: absolute;
		inset: 0;
		z-index: var(--z-map-scrim);
		pointer-events: none;
		background:
			linear-gradient(
				to bottom,
				color-mix(in srgb, var(--background) 34%, transparent) 0%,
				transparent 18%,
				transparent 86%,
				color-mix(in srgb, var(--background) 24%, transparent) 100%
			),
			radial-gradient(
				120% 90% at 50% 42%,
				transparent 58%,
				color-mix(in srgb, var(--foreground) 7%, transparent) 100%
			);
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
