<script lang="ts">
	import { resolveColor } from '#lib/components/map/vehicleSprites.ts';
	import type { WithDistance } from '#lib/components/map/index.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { distanceReading } from '#lib/site/presenter.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import { z } from 'zod';
	import { MAP_RECORD_STATE, mapRecordAnswer } from './recordMapAnswer';
	import { tick, untrack, type Snippet } from 'svelte';
	import { Badge } from '@yesid/ui/badge';
	import { Card } from '@yesid/ui/card';
	import { SearchInput } from '@yesid/ui/brand';
	import { Separator } from '@yesid/ui/separator';
	import { theme } from '@yesid/ui/state';
	import type { Locale } from '#lib/i18n/index.ts';
	import { choose } from '#lib/features/record/recordText.ts';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import MapPanelAnswer from './MapPanelAnswer.svelte';
	import MapPanelRow from './MapPanelRow.svelte';
	import { Button } from '@yesid/ui/button';
	import type { parseFrameState } from '#lib/site/frameState.ts';
	import { isReadingsLayer, isStretchLayer } from '#lib/site/mapFrame.ts';
	import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
	import { getRoute } from '#lib/providers/repositories/static.ts';
	import {
		getScheduleShapes,
		withScheduleShapes,
	} from '#lib/providers/repositories/scheduleShapes.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { RouteFile, StopIndexEntry } from '#lib/schemas/index.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { getV1Context } from '#lib/live/boot.ts';
	import { readMapRecordCuts, type MapReadingFilters } from '#lib/filters/mapReadings.ts';
	import { recordLayerLabels } from './map.copy';
	import { focusCoordinate } from './mapCamera';
	import type { NearMeOrigin } from './mapNearMeController.svelte';
	import { corridorMapAnswer, indexCorridorPaths, type CorridorIndex } from './corridorMap';
	import { recordLayerAnswer } from './recordLayerAnswer';
	import { readMapRecordPatiently } from './mapRecordFetch';
	import type { MapReportCamera } from './mapReportCamera';
	import { measureMapFocusInset } from './mapFocusInset';
	import {
		attachRecordMap,
		setRecordMeasuredLinesHidden,
		type RecordHoverHit,
	} from './recordMapLayers';
	import { attachCorridorMesh, updateCorridorMeshColours } from './corridorMeshLayer';
	import { attachPointColumnMesh, updatePointColumnPaint } from './pointColumnLayer';
	import { corridorProfiles, pointColumns, speedExtrusionHeight } from './recordExtrusions';
	import type { MapHoverPoint, RecordHoverPeek } from './mapHoverPeek';
	import {
		createMapRecordPresentation,
		findLeaderMark,
		indexMapRecordLookups,
		listMarksInView,
		searchRecordMarks,
	} from './mapRecordPresentation';
	import {
		highestWaitsByStop,
		overviewCorridors,
		recordColours,
		recordCorridors,
		recordFeatures,
		recordLayerMarks,
		recordMapGapNotes,
		recordRampStep,
		recordStops,
		type RecordMapLayer,
	} from './recordMap';

	/** `/api/map-record`: the answer, and whether it is the last good one kept while the Engine is away. */
	const mapRecordResponse = z.intersection(
		mapRecordAnswer.or(recordLayerAnswer),
		z.object({ stale: z.boolean().optional() }),
	);

	interface Props {
		map: MapLibreMap | null;
		layer: RecordMapLayer;
		line: string;
		lines?: readonly string[];
		readings?: MapReadingFilters;
		direction: string;
		city: string;
		period: ReturnType<typeof parseFrameState>['period'];
		url: URL;
		locale: Locale;
		stops: readonly StopIndexEntry[];
		routes: readonly RouteIndexEntry[];
		routeDirections?: ScheduleEdition['route_directions'];
		onlinefilters: () => void;
		onsourcedate: (date: string | null) => void;
		ondata?: (settled: boolean) => void;
		scheduleCache?: Map<string, unknown>;
		reportCamera?: MapReportCamera | null;
		threeD?: boolean;
		pitch?: number;
		oncount?: (count: number | null) => void;
		onapproximate?: (shown: boolean) => void;
		pinOnClick?: boolean;
		pinnedId?: string | null;
		onhover?: (
			hover: { peek: RecordHoverPeek; point: MapHoverPoint; pinned?: boolean } | null,
		) => void;
		onselectionchange?: (id: string | null) => void;
		/**
		 * What the map itself says while the Record has no answer to draw (waiting or unavailable),
		 * and, once asking again is welcome, the way to ask again.
		 */
		onstatus?: (status: { text: string; retry: (() => void) | null } | null) => void;
		clearSelectionNonce?: number;
		focusedStopRequest?: { readonly id: string; readonly nonce: number } | null;
		nearOrigin?: NearMeOrigin | null;
		usingDeviceLocation?: boolean;
		nearbyStops?: readonly WithDistance<SlimStopEntry>[];
		nearbyDetails?: ReadonlyMap<string, string>;
		nearMeClearLabel?: string;
		nearMeNoResultsLabel?: string;
		onClearNearby?: () => void;
		onpanel?: (
			content: Snippet<[Snippet | undefined]> | undefined,
			headline: string | null,
		) => void;
		children?: Snippet<[Snippet<[Snippet | undefined]> | undefined, string | null]>;
	}
	let {
		map,
		layer,
		line,
		lines = [],
		readings,
		direction,
		city,
		period,
		url,
		locale,
		stops,
		routes,
		routeDirections,
		onlinefilters,
		onsourcedate,
		ondata,
		scheduleCache,
		reportCamera,
		threeD = false,
		pitch = 0,
		oncount,
		onapproximate,
		pinOnClick = false,
		pinnedId = null,
		onhover,
		onselectionchange,
		onstatus,
		clearSelectionNonce = 0,
		focusedStopRequest = null,
		nearOrigin = null,
		usingDeviceLocation = false,
		nearbyStops = [],
		nearbyDetails = new Map(),
		nearMeClearLabel,
		nearMeNoResultsLabel,
		onClearNearby,
		onpanel,
		children,
	}: Props = $props();
	const { provider } = getV1Context();
	const display = transitDisplay();
	const tr = (en: string, fr: string) => choose(locale, en, fr);
	const stopLayer = $derived(layer === 'stops');
	const waitLayer = $derived(layer === 'waits');
	const speedLayer = $derived(layer === 'speed');
	const stretchLayer = $derived(isStretchLayer(layer));
	const pointLayer = $derived(stopLayer || waitLayer);
	const additionalReading = $derived(isReadingsLayer(layer));
	const corridorLayer = $derived(layer === 'corridors' || stretchLayer);
	const network = $derived(corridorLayer && !line);
	const rampMode = $derived(speedLayer ? ('speed' as const) : stopLayer);
	let corridorResult = $state.raw<{ city: string; paths: CorridorIndex | null } | null>(null);
	const corridorPending = $derived(network && corridorResult?.city !== city);
	$effect(() => {
		const provider = city;
		if (!network || untrack(() => corridorResult?.city === provider && corridorResult.paths))
			return;
		const controller = new AbortController();
		void fetch(`/api/corridor-map?${new URLSearchParams({ city: provider })}`, {
			signal: controller.signal,
		})
			.then(async (response) => {
				if (!response.ok) return null;
				const parsed = corridorMapAnswer.safeParse(await response.json());
				return parsed.success && parsed.data.schedule
					? indexCorridorPaths(parsed.data.schedule)
					: null;
			})
			.catch(() => null)
			.then((paths) => {
				if (!controller.signal.aborted) corridorResult = { city: provider, paths };
			});
		return () => controller.abort();
	});
	const recordCuts = $derived(readMapRecordCuts(url.searchParams));
	const stopLines = $derived(lines.length ? lines : stopLayer && line ? [line] : []);
	const scopedDirection = $derived(
		readings?.direction !== undefined
			? String(readings.direction)
			: line || (!stopLayer && additionalReading)
				? direction
				: '',
	);
	const scope = $derived(
		period && layer !== 'live'
			? new URLSearchParams({
					city,
					from: period.from,
					to: period.to,
					...(additionalReading ? { layer } : network ? { layer: 'corridors' } : {}),
					...(!stopLayer && line
						? { line }
						: stopLines.length
							? { lines: JSON.stringify(stopLines) }
							: {}),
					...(scopedDirection ? { direction: scopedDirection } : {}),
					...(readings?.vehicleType !== undefined
						? { route_type: String(readings.vehicleType) }
						: {}),
					...(recordCuts.dayType ? { day_type: recordCuts.dayType } : {}),
					...(recordCuts.hours
						? { hour_from: String(recordCuts.hours[0]), hour_to: String(recordCuts.hours[1]) }
						: {}),
				}).toString()
			: '',
	);
	const routeTypes = $derived(new Map(routes.map((route) => [route.id, route.type ?? null])));
	const scheduleOnly = $derived(lineIsScheduleOnly(provider, line, routeTypes.get(line) ?? null));
	let request = $state.raw<{
		key: string;
		answer: z.infer<typeof mapRecordResponse> | null;
		chooseLine?: boolean;
		/** The Record said busy: the map waits for a turn and asks again. */
		waiting?: boolean;
		/** When the Record's last busy window closes: "Try again" waits for it. */
		retryAt?: number;
	} | null>(null);
	let attempt = $state(0);
	const answer = $derived(request?.key === scope ? request.answer : null);
	const waiting = $derived(Boolean(scope && request?.key === scope && request.waiting));
	const gapNotes = $derived(answer ? recordMapGapNotes(answer.evidence, locale) : []);
	const noMeasuredDays = $derived(
		gapNotes.length > 0 && answer?.evidence.days_measured?.length === 0,
	);
	$effect(() => onsourcedate(answer?.evidence.source_date ?? null));
	const pending = $derived(Boolean(scope && (scope !== request?.key || waiting)));
	const chooseLine = $derived(
		network && (!scope || (request?.key === scope && request.chooseLine)),
	);
	let routeResult = $state.raw<{ id: string; route: RouteFile | null } | null>(null);
	const route = $derived(routeResult?.id === line ? routeResult.route : null);
	$effect(() => {
		// Waiting for a turn is a state to show, not a load to hide behind the map's loading screen.
		ondata?.(
			(!pending || waiting) &&
				(!answer || !corridorPending) &&
				(!corridorLayer || !line || routeResult?.id === line),
		);
	});
	let selectedId = $state<string | null>(null);
	let focusedStopId = $state<string | null>(null);
	let lastFocusedNonce = 0;
	let lastClearNonce = 0;
	let search = $state('');
	let searchInput = $state<HTMLInputElement | null>(null);
	let panelEl = $state<HTMLDivElement | null>(null);
	let fitted: {
		map: MapLibreMap;
		line: string;
		direction: string;
		layer: RecordMapLayer;
		directionsReady: boolean;
	} | null = null;

	function scrollPanelToTop() {
		const scroller = panelEl?.closest<HTMLElement>(
			'[data-slot="map-details"], [data-slot="bottom-sheet-body"]',
		);
		if (scroller) scroller.scrollTop = 0;
	}

	function coordinateBounds(
		coords: readonly (readonly [number, number])[],
	): [[number, number], [number, number]] {
		let minLon = Infinity;
		let maxLon = -Infinity;
		let minLat = Infinity;
		let maxLat = -Infinity;
		for (const [lon, lat] of coords) {
			if (lon < minLon) minLon = lon;
			if (lon > maxLon) maxLon = lon;
			if (lat < minLat) minLat = lat;
			if (lat > maxLat) maxLat = lat;
		}
		return [
			[minLon, minLat],
			[maxLon, maxLat],
		];
	}

	function focusMarkOnMap(mark: (typeof marks)[number]) {
		const instance = map;
		if (!instance) return;
		if (mark.geometry.type === 'Point') {
			focusCoordinate(instance, mark.geometry.coordinates, 15);
			return;
		}
		const coords = mark.geometry.coordinates;
		if (!coords.length) return;
		const bounds = coordinateBounds(coords);
		if (bounds[0][0] === bounds[1][0] && bounds[0][1] === bounds[1][1]) {
			focusCoordinate(instance, bounds[0], 15);
			return;
		}
		instance.fitBounds(
			bounds,
			{
				padding: measureMapFocusInset(instance).fitPadding,
				maxZoom: 15,
				duration: 0,
			},
			{ cameraIntent: 'focus' },
		);
	}

	function selectMark(id: string, focusOnMap = false) {
		focusedStopId = null;
		selectedId = id;
		if (focusOnMap) {
			const mark = markById.get(id);
			if (mark) focusMarkOnMap(mark);
		}
		void tick().then(scrollPanelToTop);
	}

	function clearSelection() {
		selectedId = null;
		focusedStopId = null;
	}

	$effect(() => {
		if (clearSelectionNonce > lastClearNonce) {
			lastClearNonce = clearSelectionNonce;
			clearSelection();
		}
	});

	$effect(() => {
		const key = scope;
		void attempt;
		request = null;
		selectedId = null;
		search = '';
		if (!key) return;
		const controller = new AbortController();
		const { signal } = controller;
		void readMapRecordPatiently(key, mapRecordResponse, signal, () => {
			if (!signal.aborted) request = { key, answer: null, waiting: true };
		})
			.then((reading) => {
				if (signal.aborted) return;
				request =
					reading.kind === 'answer'
						? { key, answer: reading.answer }
						: reading.kind === 'choose_line'
							? { key, answer: null, chooseLine: true }
							: { key, answer: null, retryAt: reading.retryAt };
			})
			.catch(() => {
				if (!signal.aborted) request = { key, answer: null };
			});
		return () => controller.abort();
	});
	const waitingText = $derived(
		tr(
			'Waiting for a turn. The map asks again in a few seconds.',
			'En attente de votre tour. La carte redemande dans quelques secondes.',
		),
	);
	const unavailableText = $derived(
		tr('The record is temporarily unavailable.', 'Le bilan est temporairement indisponible.'),
	);
	const unavailable = $derived(Boolean(scope && !chooseLine && !pending && !answer));
	// "Try again" opens once the Record's last busy window has closed, measured on the page's
	// monotonic clock, so a wall clock that steps back or forward never opens or holds it.
	let retryClock = $state(performance.now());
	const retryAt = $derived(request?.key === scope ? request.retryAt : undefined);
	const retryOpen = $derived(retryAt === undefined || retryAt <= retryClock);
	$effect(() => {
		const at = retryAt;
		if (at === undefined) return;
		const wait = at - performance.now();
		if (wait <= 0) {
			retryClock = Math.max(performance.now(), at);
			return;
		}
		// The window has closed when the timer fires, even if it fires a little early.
		const timer = setTimeout(() => (retryClock = Math.max(performance.now(), at)), wait);
		return () => clearTimeout(timer);
	});
	function tryAgain() {
		if (retryOpen) attempt += 1;
	}
	$effect(() => {
		onstatus?.(
			waiting
				? { text: waitingText, retry: null }
				: unavailable
					? { text: unavailableText, retry: retryOpen ? tryAgain : null }
					: null,
		);
	});
	$effect(() => () => onstatus?.(null));

	$effect(() => {
		const id = line;
		routeResult = null;
		if (!map || !corridorLayer || !id) return;
		const controller = new AbortController();
		const context = { providerId: city, signal: controller.signal, cache: scheduleCache };
		const edition = getRoute(id, context).catch(() => null);
		const shapes = getScheduleShapes([id], context).catch(() => [null]);
		void Promise.all([edition, shapes]).then(([baseRoute, maps]) => {
			if (controller.signal.aborted) return;
			routeResult = { id, route: baseRoute ? withScheduleShapes(baseRoute, maps) : null };
		});
		return () => controller.abort();
	});

	const marks = $derived.by(() => {
		if (!answer || corridorPending || noMeasuredDays) return [];
		if (
			answer.measure === 'stretch_time_lost' ||
			answer.measure === 'stretch_clear_run_speed' ||
			answer.measure === 'excess_wait_time'
		) {
			return recordLayerMarks(
				stops,
				answer,
				route && line ? { line, directions: route.directions ?? [] } : undefined,
				corridorResult?.city === city ? corridorResult.paths : undefined,
				{
					line: line || undefined,
					lines: lines.length ? lines : undefined,
					direction: scopedDirection || undefined,
				},
			);
		}
		if (!stopLayer)
			return recordCorridors(
				stops,
				route?.directions ?? [],
				answer,
				scopedDirection,
				scheduleOnly,
				corridorResult?.city === city ? corridorResult.paths : undefined,
				line,
			);
		let scopedStops = stops;
		if (stopLines.length > 0) {
			const allowedStopIds: Record<string, true> = {};
			const fallbackLineLookup: Record<string, true> = {};
			let hasFallbackLine = false;
			if (answer.measure === 'late') {
				for (const id of answer.stop) {
					allowedStopIds[id] = true;
				}
			}
			for (const id of stopLines) {
				const dirs = routeDirections?.[id];
				if (dirs?.length) {
					for (const dir of dirs) {
						if (scopedDirection && String(dir.dir) !== scopedDirection) continue;
						for (const stop of dir.stops ?? []) {
							allowedStopIds[stop.id] = true;
						}
					}
				} else {
					fallbackLineLookup[id] = true;
					hasFallbackLine = true;
				}
			}
			if (hasFallbackLine && !scopedDirection) {
				for (const stop of stops) {
					if (stop.routes?.some((routeId) => fallbackLineLookup[routeId])) {
						allowedStopIds[stop.id] = true;
					}
				}
			}
			scopedStops = stops.filter((stop) => allowedStopIds[stop.id]);
		}
		return recordStops(scopedStops, answer, (stop) =>
			Boolean(
				stop.routes?.length &&
				stop.routes.every((id) => lineIsScheduleOnly(provider, id, routeTypes.get(id) ?? null)),
			),
		);
	});
	const markById = $derived(new Map(marks.map((mark) => [mark.id, mark])));
	const selected = $derived(selectedId === null ? null : (markById.get(selectedId) ?? null));
	const corridorOverview = $derived(
		corridorLayer && network ? overviewCorridors(marks, speedLayer) : marks,
	);
	const corridorOverviewIds = $derived(
		corridorLayer && network && corridorOverview.length < marks.length
			? new Set(corridorOverview.map(({ id }) => id))
			: undefined,
	);
	const waitsByStop = $derived(waitLayer ? highestWaitsByStop(marks) : []);
	const mapped = $derived(waitLayer ? waitsByStop : marks);
	$effect(() => onapproximate?.(mapped.some(({ approximate }) => approximate === true)));
	const lookups = $derived(indexMapRecordLookups(stops, routes));
	const presentation = $derived(
		createMapRecordPresentation({
			layer,
			line,
			city,
			period,
			url,
			locale,
			display,
			lookups,
			routeDirections,
			route,
		}),
	);
	// Every reading in view, coloured on the map or not: the list, its count and the answer.
	const listed = $derived(listMarksInView(marks, reportCamera, layer));
	const leader = $derived(findLeaderMark(listed));
	const answerView = $derived(presentation.answer(leader));
	const selectedView = $derived(presentation.selection(selected));
	const focusedStopEntry = $derived(
		focusedStopId ? (stops.find((stop) => stop.id === focusedStopId) ?? null) : null,
	);
	const focusedStopView = $derived.by(() => {
		if (!focusedStopId || selectedView) return null;
		const name = focusedStopEntry ? stopDisplayName(focusedStopEntry.name) : focusedStopId;
		const stopCode = focusedStopEntry?.code ?? focusedStopId;
		return {
			id: focusedStopId,
			name,
			stopCode,
			href: presentation.recordLink(focusedStopId, null, 'stop'),
		};
	});
	const hasSelection = $derived(Boolean(selectedView || focusedStopView));
	$effect(() => {
		if (!focusedStopRequest || focusedStopRequest.nonce === lastFocusedNonce) return;
		lastFocusedNonce = focusedStopRequest.nonce;
		focusedStopId = focusedStopRequest.id;
		selectedId = null;
		void tick().then(scrollPanelToTop);
	});
	$effect(() => {
		if (!focusedStopId || pending) return;
		const match = stopLayer
			? (markById.get(focusedStopId) ?? marks.find((mark) => mark.stop === focusedStopId))
			: waitLayer
				? (waitsByStop.find((mark) => mark.stop === focusedStopId) ??
					marks.find((mark) => mark.stop === focusedStopId))
				: null;
		if (match) {
			selectedId = match.id;
			focusedStopId = null;
			void tick().then(scrollPanelToTop);
		}
	});
	$effect(() => {
		onselectionchange?.(selected?.id ?? focusedStopId);
	});
	const nearbyRecordValues = $derived.by(() => {
		const values: Record<string, string> = {};
		if (layer === 'live' || !nearOrigin || !nearbyStops.length) return values;
		const wanted = new Set(nearbyStops.map((stop) => stop.id));
		if (stopLayer) {
			for (const mark of marks) {
				if (
					mark.stop &&
					wanted.has(mark.stop) &&
					mark.state === MAP_RECORD_STATE.measured &&
					mark.value != null
				) {
					const formatted = presentation.valueText(mark.value);
					if (formatted) values[mark.stop] = formatted;
				}
			}
			return values;
		}
		if (waitLayer) {
			for (const mark of waitsByStop) {
				if (
					mark.stop &&
					wanted.has(mark.stop) &&
					mark.state === MAP_RECORD_STATE.measured &&
					mark.value != null
				) {
					const formatted = presentation.valueText(mark.value);
					if (formatted) values[mark.stop] = formatted;
				}
			}
			return values;
		}
		const bestRaw: Record<string, number> = {};
		const recordBetter = (stopId: string | undefined, value: number) => {
			if (!stopId || !wanted.has(stopId)) return;
			const current = bestRaw[stopId];
			if (current === undefined || (speedLayer ? value < current : value > current)) {
				bestRaw[stopId] = value;
			}
		};
		for (const mark of marks) {
			if (mark.state !== MAP_RECORD_STATE.measured || mark.value == null) continue;
			recordBetter(mark.fromStop, mark.value);
			recordBetter(mark.toStop, mark.value);
		}
		for (const [stopId, value] of Object.entries(bestRaw)) {
			const formatted = presentation.valueText(value);
			if (formatted) values[stopId] = formatted;
		}
		return values;
	});
	const loadingLabel = $derived.by(() => {
		if (layer === 'live') return '';
		const layerName = recordLayerLabels[locale][layer];
		const lineNumber = line
			? (display.lineName(line, lookups.routeNames.get(line)).number ?? line)
			: null;
		if (locale === 'fr') {
			return lineNumber
				? `Chargement · ${layerName}, ligne ${lineNumber}…`
				: `Chargement · ${layerName}…`;
		}
		const lowerLayer = layerName.charAt(0).toLowerCase() + layerName.slice(1);
		return lineNumber ? `Loading ${lowerLayer} for line ${lineNumber}…` : `Loading ${lowerLayer}…`;
	});
	let limit = $state(12);
	$effect(() => {
		void scope;
		limit = 12;
	});
	$effect(() => oncount?.(answer && (additionalReading || reportCamera) ? listed.length : null));
	const matching = $derived(searchRecordMarks(marks, search, locale));
	const paint = $derived.by(() => {
		const palette = theme.current === 'dark' ? 'dark' : 'light';
		const mutedInk = resolveColor(
			'var(--muted-foreground)',
			palette === 'dark' ? '#949494' : '#545e75',
		);
		// MapLibre takes sRGB values, while the legend can use the CSS token mixes directly.
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 1;
		const context = canvas.getContext('2d', { willReadFrequently: true });
		const ramp = recordColours.map((colour) => {
			if (!context) return [0, 0, 0] as const;
			context.fillStyle = resolveColor(colour, mutedInk);
			context.fillRect(0, 0, 1, 1);
			const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
			return [red, green, blue] as const;
		});
		const outline = resolveColor('var(--foreground)', mutedInk);
		let outlineRgb: readonly [number, number, number] = [0, 0, 0];
		if (context) {
			context.fillStyle = outline;
			context.fillRect(0, 0, 1, 1);
			const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
			outlineRgb = [red / 255, green / 255, blue / 255];
		}
		return {
			ramp,
			css: context
				? ramp.map(([r, g, b]) => `rgb(${r}, ${g}, ${b})`)
				: recordColours.map(() => mutedInk),
			mutedInk,
			outline,
			outlineRgb,
		};
	});
	const measuredPointColumns = $derived(
		pointLayer ? pointColumns(mapped, waitLayer ? 'waits' : 'stops', rampMode) : [],
	);
	const corridorMeshActive = $derived(!pointLayer && layer !== 'live' && (threeD || pitch > 0.5));
	const corridorMeshProfiles = $derived(
		corridorMeshActive
			? corridorProfiles(marks, {
					...(speedLayer ? { heightValue: (mark) => speedExtrusionHeight(mark.value!) } : {}),
					rampMode,
				})
			: [],
	);
	function emitRecordHover(hit: RecordHoverHit | null) {
		const mark = hit ? markById.get(hit.id) : null;
		const peek = mark ? presentation.hoverPeek(mark) : null;
		if (!hit || !peek) {
			onhover?.(null);
			return;
		}
		onhover?.({ peek, point: hit.point, pinned: hit.pinned });
	}
	$effect(() => {
		if (!map || !mapped.length) {
			onhover?.(null);
			return;
		}
		const { css, mutedInk, outline } = paint;
		const features = recordFeatures(mapped, css, rampMode, mutedInk, corridorOverviewIds);
		const initialHideLines = untrack(
			() => !pointLayer && corridorMeshActive && corridorMeshProfiles.length > 0,
		);
		return attachRecordMap(map, features, (id) => selectMark(id), {
			network,
			waits: waitLayer,
			corridorOverview: corridorOverviewIds !== undefined,
			outline,
			hideMeasuredPoints: pointLayer,
			hideShapedMeasuredLines: initialHideLines,
			pinOnClick: () => pinOnClick,
			pinnedId: () => pinnedId,
			onhover: emitRecordHover,
		});
	});
	$effect(() => {
		if (!map || pointLayer) return;
		const hide = corridorMeshActive && corridorMeshProfiles.length > 0;
		setRecordMeasuredLinesHidden?.(map, hide);
	});
	function buildPointColumnColours(ramp: typeof paint.ramp) {
		// `ramp` has one colour per ramp step, and every step names one.
		return new Map(
			measuredPointColumns.map(({ id, step }) => {
				const [r, g, b] = ramp[step]!;
				return [id, [r / 255, g / 255, b / 255] as const];
			}),
		);
	}
	function buildCorridorColours(ramp: typeof paint.ramp) {
		// `ramp` has one colour per ramp step, and every step names one.
		return new Map(
			marks.map(({ id, value, state }) => {
				const step = recordRampStep(state, value, rampMode) ?? 0;
				const [r, g, b] = ramp[step]!;
				return [id, [r / 255, g / 255, b / 255] as const];
			}),
		);
	}
	$effect(() => {
		if (!map || !pointLayer || !measuredPointColumns.length) return;
		const currentPaint = untrack(() => paint);
		return attachPointColumnMesh(
			map,
			measuredPointColumns,
			buildPointColumnColours(currentPaint.ramp),
			{
				waits: waitLayer,
				outline: currentPaint.outlineRgb,
			},
		);
	});
	$effect(() => {
		if (!map || !pointLayer || !measuredPointColumns.length) return;
		updatePointColumnPaint(map, buildPointColumnColours(paint.ramp), paint.outlineRgb);
	});
	$effect(() => {
		if (!map || !corridorMeshActive || !corridorMeshProfiles.length) return;
		const currentPaint = untrack(() => paint);
		return attachCorridorMesh(map, corridorMeshProfiles, buildCorridorColours(currentPaint.ramp));
	});
	$effect(() => {
		if (!map || !corridorMeshActive || !corridorMeshProfiles.length) return;
		updateCorridorMeshColours(map, buildCorridorColours(paint.ramp));
	});
	$effect(() => {
		const instance = map;
		const id = line || lines.join(',');
		const dir = scopedDirection;
		const activeLayer = layer;
		const directionsReady = !stopLayer || routeDirections !== undefined;
		if (!id) {
			fitted = null;
			return;
		}
		if (
			!instance ||
			!marks.length ||
			(fitted?.map === instance &&
				fitted.line === id &&
				fitted.direction === dir &&
				fitted.layer === activeLayer &&
				fitted.directionsReady === directionsReady)
		)
			return;
		const coordinates = marks.flatMap(({ geometry }) =>
			geometry.type === 'LineString' ? geometry.coordinates : [geometry.coordinates],
		);
		if (!coordinates.length) return;
		const bounds = coordinateBounds(coordinates);
		if (bounds[0][0] === bounds[1][0] && bounds[0][1] === bounds[1][1]) {
			untrack(() => focusCoordinate(instance, bounds[0], 15));
		} else {
			untrack(() => {
				instance.fitBounds(
					bounds,
					{
						padding: measureMapFocusInset(instance).fitPadding,
						maxZoom: 15,
						duration: 0,
					},
					{ cameraIntent: 'focus' },
				);
			});
		}
		fitted = { map: instance, line: id, direction: dir, layer: activeLayer, directionsReady };
	});
	$effect(() => {
		onpanel?.(layer === 'live' ? undefined : recordContent, answerView.headline);
		return () => onpanel?.(undefined, null);
	});
</script>

{#snippet findMark()}
	<SearchInput
		type="search"
		name="record-map-find"
		visibleLabel
		clearable
		clearLabel={tr('Clear search', 'Effacer la recherche')}
		label={pointLayer
			? tr('Find a stop', 'Trouver un arrêt')
			: tr('Find a segment', 'Trouver un segment')}
		placeholder={pointLayer
			? tr('Stop name or code', 'Nom ou code d’arrêt')
			: tr('Stop or street name', 'Nom d’arrêt ou de rue')}
		class="font-sans"
		bind:ref={searchInput}
		bind:value={search}
	/>
	{#if matching.length > 0}
		<ul class="results">
			{#each matching as mark (mark.id)}
				<li>
					<button
						type="button"
						onclick={() => {
							selectMark(mark.id, true);
							search = '';
						}}>{mark.name}</button
					>
				</li>
			{/each}
		</ul>
	{/if}
{/snippet}

{#snippet recordBody(stamp: Snippet | undefined)}
	{#if nearOrigin}
		<div class="record-near-bar" data-slot="record-near-bar">
			<p class="record-near-label">
				{usingDeviceLocation
					? tr('Near your location', 'Près de votre position')
					: `${tr('Near', 'Près de')} ${nearOrigin.label}`}
			</p>
			{#if onClearNearby}
				<Button
					variant="ghost"
					size="sm"
					type="button"
					class="min-h-11 shrink-0"
					aria-label={nearMeClearLabel ?? tr('Clear location', 'Effacer le lieu')}
					onclick={onClearNearby}
				>
					{tr('Clear', 'Effacer')}
				</Button>
			{/if}
		</div>
	{/if}
	{#if selectedView}
		<Card
			edge="neutral"
			class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
			data-slot="record-map-selection"
			role="status"
			aria-atomic="true"
		>
			<div class="flex items-start justify-between gap-2">
				<div class="record-detail-identity">
					<span class="record-detail-kind">{selectedView.kindLabel}</span>
					<h2 class="record-detail-title">{selectedView.name}</h2>
				</div>
				<Button
					variant="ghost"
					size="sm"
					class="min-h-11 shrink-0"
					data-map-detail-back
					onclick={clearSelection}
				>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			{#if selectedView.stopCode || selectedView.lineSubtitle}
				<p class="record-detail-sub">
					{#if selectedView.stopCode}
						<Badge variant="tag" size="xs" class="record-detail-tag"
							>{tr('Stop', 'Arrêt')} {selectedView.stopCode}</Badge
						>
					{/if}
					{#if selectedView.lineSubtitle}
						<span>{selectedView.lineSubtitle}</span>
					{/if}
				</p>
			{/if}
			{#if selectedView.metricValue}
				<p class="record-detail-metric text-xl font-bold tabular-nums">
					{selectedView.metricValue}
				</p>
			{/if}
			<p class="text-muted-foreground">{selectedView.statusLine}</p>
			{#if selectedView.sampleText}
				<p class="text-muted-foreground">{selectedView.sampleText}</p>
			{/if}
			{#if selectedView.approximateNote}
				<p class="text-muted-foreground">{selectedView.approximateNote}</p>
			{/if}
			{#if selectedView.detailLines.length > 0}
				<div class="record-detail-lines">
					{#each selectedView.detailLines as detailLine (detailLine.id)}
						<p>{detailLine.text}</p>
					{/each}
				</div>
			{/if}
			{#if selectedView.servingLines.length > 0}
				<Separator decorative />
				<div class="grid gap-1">
					<p class="record-detail-kind">
						{tr('Lines serving this segment', 'Lignes qui desservent ce segment')}
					</p>
					<ul
						class="record-serving-lines"
						aria-label={tr('Lines serving this segment', 'Lignes qui desservent ce segment')}
					>
						{#each selectedView.servingLines as servingLine (servingLine.id)}
							<li>
								<a class="record-line-pill text-primary underline" href={servingLine.href}
									>{servingLine.label}</a
								>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
			{#if selectedView.recordLink || selectedView.stopLink}
				<Separator decorative />
				<div class="record-detail-links">
					{#if selectedView.recordLink}
						<a class="record-link text-primary underline" href={selectedView.recordLink.href}
							>{selectedView.recordLink.label}</a
						>
					{/if}
					{#if selectedView.stopLink}
						<a class="record-link text-primary underline" href={selectedView.stopLink.href}
							>{selectedView.stopLink.label}</a
						>
					{/if}
				</div>
			{/if}
		</Card>
		{@render stamp?.()}
		{#if !chooseLine && !pending && answer && marks.length > 0}
			{@render findMark()}
		{/if}
	{:else if focusedStopView}
		<Card
			edge="neutral"
			class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
			data-slot="record-map-selection"
			role="status"
			aria-atomic="true"
		>
			<div class="flex items-start justify-between gap-2">
				<div class="record-detail-identity">
					<span class="record-detail-kind">{tr('Stop', 'Arrêt')}</span>
					<h2 class="record-detail-title">{focusedStopView.name}</h2>
				</div>
				<Button
					variant="ghost"
					size="sm"
					class="min-h-11 shrink-0"
					data-map-detail-back
					onclick={clearSelection}
				>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			{#if focusedStopView.stopCode}
				<p class="record-detail-sub">
					<Badge variant="tag" size="xs" class="record-detail-tag"
						>{tr('Stop', 'Arrêt')} {focusedStopView.stopCode}</Badge
					>
				</p>
			{/if}
			<p class="text-muted-foreground">
				{tr(
					'Not measured as a single stop on this layer.',
					'Non mesuré comme arrêt individuel sur cette couche.',
				)}
			</p>
			<Separator decorative />
			<a class="record-link text-primary underline" href={focusedStopView.href}
				>{tr('Stop Record', 'Bilan de l’arrêt')}</a
			>
		</Card>
		{@render stamp?.()}
		{#if !chooseLine && !pending && answer && marks.length > 0}
			{@render findMark()}
		{/if}
	{:else}
		{#if nearOrigin}
			<section
				aria-label={tr('Nearby stops', 'Arrêts à proximité')}
				data-slot="map-nearby-stops"
				class="grid gap-1"
			>
				<h2 class="map-record-list-title" tabindex="-1">
					{tr('Nearby stops', 'Arrêts à proximité')}
				</h2>
				{#if nearbyStops.length > 0}
					<ul>
						{#each nearbyStops as stop (stop.id)}
							{@const reading = nearbyRecordValues[stop.id]}
							{@const dist = distanceReading(stop.distanceM, locale)}
							{@const linesDetail = nearbyDetails.get(stop.id)}
							<MapPanelRow
								code={stop.code ?? stop.id}
								name={stopDisplayName(stop.name)}
								detail={reading ? [dist, linesDetail].filter(Boolean).join(' · ') : linesDetail}
								href={presentation.recordLink(stop.id, null, 'stop')}
							>
								{#snippet value()}{reading ?? dist}{/snippet}
							</MapPanelRow>
						{/each}
					</ul>
				{:else}
					<p role="status" class="text-muted-foreground">
						{nearMeNoResultsLabel ?? tr('No nearby stops', 'Aucun arrêt proche')}
					</p>
				{/if}
			</section>
			<Separator decorative />
		{/if}
		{#if leader?.value != null}
			<MapPanelAnswer value={answerView.headline ?? ''} sentence={answerView.sentence} />
		{/if}
		{@render stamp?.()}
		{#if chooseLine}
			<p>
				{tr(
					'Choose a line to see time lost between its stops.',
					'Choisissez une ligne pour voir le temps perdu entre ses arrêts.',
				)}
			</p>
			<Button variant="outline" size="sm" class="min-h-11" onclick={onlinefilters}>
				{tr('Choose a line', 'Choisir une ligne')}
			</Button>
		{:else if waiting}
			<p role="status" class="text-muted-foreground" data-slot="map-record-waiting">
				{waitingText}
			</p>
		{:else if pending}
			<p role="status" class="text-muted-foreground" data-slot="map-record-loading">
				{loadingLabel}
			</p>
			{#key scope}<RecordPending {locale} />{/key}
		{:else if !answer}
			<p role="status" data-slot="map-record-unavailable">{unavailableText}</p>
			<Button variant="outline" size="sm" class="min-h-11" disabled={!retryOpen} onclick={tryAgain}>
				{tr('Try again', 'Réessayer')}
			</Button>
		{:else}
			{#if answer.stale}
				<p>{tr('Showing the last available answer.', 'Dernier résultat disponible.')}</p>
			{/if}
			{#if gapNotes.length > 0}
				<div role="status" data-slot="map-record-gaps">
					{#each gapNotes as note (note)}<p>{note}</p>{/each}
				</div>
			{/if}
			{#if marks.length > 0}
				{#if additionalReading || reportCamera}
					<Separator decorative />
					<section aria-label={presentation.listLabel} data-slot="map-in-view">
						<div class="flex items-baseline justify-between gap-2">
							<h2 class="map-record-list-title">{presentation.listLabel}</h2>
							<span class="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground"
								>{presentation.shownCount(listed.length)}</span
							>
						</div>
						<ul>
							{#each listed.slice(0, limit) as mark (mark.id)}
								{@const row = presentation.row(mark)}
								<MapPanelRow
									code={row.code}
									routePlate={row.routePlate}
									multiLineCount={row.multiLineCount}
									multiLineLabel={row.multiLineLabel}
									name={row.name}
									accessibleName={row.accessibleName}
									href={row.href}
									onselect={() => selectMark(mark.id)}
									detail={row.detail}
								>
									{#snippet value()}{row.value}{/snippet}
								</MapPanelRow>
							{/each}
						</ul>
						{#if listed.length > limit}
							<Button variant="outline" size="cta-sm" class="min-h-11" onclick={() => (limit += 12)}
								>{tr('Show 12 more', 'Afficher 12 de plus')}</Button
							>
						{/if}
					</section>
				{/if}
				{#if presentation.methodNote}
					<p class="text-muted-foreground" data-record-method>
						{presentation.methodNote}
					</p>
				{/if}
				{@render findMark()}
			{:else if !noMeasuredDays}
				<p>
					{tr(
						'No locations are available for this selection.',
						'Aucun emplacement disponible pour cette sélection.',
					)}
				</p>
			{/if}
		{/if}
	{/if}
{/snippet}

{#snippet recordContent(stamp: Snippet | undefined)}
	<div
		class="record-panel"
		bind:this={panelEl}
		data-record-selection-open={hasSelection ? 'true' : undefined}
	>
		{@render recordBody(stamp)}
	</div>
{/snippet}

{@render children?.(layer === 'live' ? undefined : recordContent, answerView.headline)}

<style>
	.record-panel {
		display: grid;
		gap: calc(var(--spacing) * 2);
		color: var(--foreground);
		font-size: var(--text-small);
		line-height: 1.35;
	}
	.record-panel .map-record-list-title {
		font-size: var(--text-control);
	}
	.record-near-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.25rem 0.5rem 0.25rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		background: var(--muted);
	}
	.record-near-label {
		min-width: 0;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.record-detail-identity {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.record-detail-kind {
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}
	.record-detail-title {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		color: var(--foreground);
	}
	.record-detail-sub {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		color: var(--muted-foreground);
	}
	.record-detail-sub :global(.record-detail-tag) {
		font-family: var(--font-mono);
		white-space: nowrap;
	}
	.record-detail-metric {
		font-family: var(--font-heading);
		line-height: 1.1;
	}
	.record-detail-lines {
		display: grid;
		gap: 0.125rem;
		font-variant-numeric: tabular-nums;
	}
	.record-serving-lines,
	.record-detail-links {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.75rem;
	}
	.record-line-pill {
		display: inline-flex;
		align-items: center;
		min-height: var(--size-tap-min);
		padding-inline: 0.5rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--muted);
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 600;
	}
	p,
	h2,
	ul {
		margin: 0;
	}
	h2 {
		font-size: inherit;
		font-weight: 700;
	}
	ul {
		list-style: none;
		padding: 0;
	}
	button,
	.record-link {
		min-height: var(--size-tap-min);
		text-align: start;
	}
	.record-link {
		display: inline-flex;
		align-items: center;
		width: fit-content;
	}
	.results {
		max-height: 8rem;
		overflow: auto;
		overscroll-behavior: contain;
	}
	.results button {
		width: 100%;
		padding-inline: 0.25rem;
	}
</style>
