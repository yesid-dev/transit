import { resolveColor } from '#lib/components/map/vehicleSprites.ts';
import type { WithDistance } from '#lib/components/map/index.ts';
import { choose } from '#lib/features/record/recordText.ts';
import { readMapRecordCuts, type MapReadingFilters } from '#lib/filters/mapReadings.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { getV1Context } from '#lib/live/boot.ts';
import {
	getScheduleShapes,
	withScheduleShapes,
} from '#lib/providers/repositories/scheduleShapes.ts';
import { getRoute } from '#lib/providers/repositories/static.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { RouteFile, StopIndexEntry } from '#lib/schemas/index.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { parseFrameState } from '#lib/site/frameState.ts';
import { isReadingsLayer, isStretchLayer } from '#lib/site/mapFrame.ts';
import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
import { theme } from '@yesid/ui/state';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { tick, untrack } from 'svelte';
import { z } from 'zod';
import { fetchCorridorPaths, peekCorridorPaths, type CorridorIndex } from './corridorMap';
import { recordLayerLabels } from './map.copy';
import { focusCoordinate } from './mapCamera';
import { measureMapFocusInset } from './mapFocusInset';
import type { MapHoverPoint, RecordHoverPeek } from './mapHoverPeek';
import type { NearMeOrigin } from './mapNearMeController.svelte';
import { peekMapRecordCache, readMapRecordPatiently } from './mapRecordFetch';
import {
	createMapRecordPresentation,
	findLeaderMark,
	indexMapRecordLookups,
	listMarksInView,
	searchRecordMarks,
} from './mapRecordPresentation';
import type { MapReportCamera } from './mapReportCamera';
import { recordLayerAnswer } from './recordLayerAnswer';
import {
	highestWaitsByStop,
	overviewCorridors,
	recordColours,
	recordCorridors,
	recordFeatures,
	recordLayerMarks,
	recordMapGapNotes,
	recordStops,
	type RecordMapLayer,
	type RecordMark,
} from './recordMap';
import { MAP_RECORD_STATE, mapRecordAnswer } from './recordMapAnswer';
import { attachRecordMap, updateRecordMapPaint, type RecordHoverHit } from './recordMapLayers';
import { createRecordMeshLifecycle } from './recordMeshLifecycle';

/** `/api/map-record`: the answer, and whether it is the last good one kept while the Engine is away. */
const mapRecordResponse = z.intersection(
	mapRecordAnswer.or(recordLayerAnswer),
	z.object({ stale: z.boolean().optional() }),
);

type MapRecordResponse = z.infer<typeof mapRecordResponse>;

export interface RecordMapStatus {
	readonly text: string;
	readonly retry: (() => void) | null;
	readonly busy?: boolean;
	readonly threeD?: boolean;
}

export interface RecordMapSessionInput {
	readonly map: MapLibreMap | null;
	readonly layer: RecordMapLayer;
	readonly line: string;
	readonly lines: readonly string[];
	readonly readings: MapReadingFilters | undefined;
	readonly direction: string;
	readonly city: string;
	readonly period: ReturnType<typeof parseFrameState>['period'];
	readonly url: URL;
	readonly locale: Locale;
	readonly stops: readonly StopIndexEntry[];
	readonly routes: readonly RouteIndexEntry[];
	readonly routeDirections: ScheduleEdition['route_directions'] | undefined;
	readonly scheduleCache: Map<string, unknown> | undefined;
	readonly reportCamera: MapReportCamera | null | undefined;
	readonly threeD: boolean;
	readonly pitch: number;
	readonly pinOnClick: boolean;
	readonly pinnedId: string | null;
	readonly clearSelectionNonce: number;
	readonly focusedStopRequest: { readonly id: string; readonly nonce: number } | null;
	readonly nearOrigin: NearMeOrigin | null;
	readonly nearbyStops: readonly WithDistance<SlimStopEntry>[];
	readonly onsourcedate: (date: string | null) => void;
	readonly ondata: ((settled: boolean) => void) | undefined;
	readonly oncount: ((count: number | null) => void) | undefined;
	readonly onapproximate: ((shown: boolean) => void) | undefined;
	readonly onhover:
		| ((hover: { peek: RecordHoverPeek; point: MapHoverPoint; pinned?: boolean } | null) => void)
		| undefined;
	readonly onselectionchange: ((id: string | null, fromFocus?: boolean) => void) | undefined;
	readonly onstatus: ((status: RecordMapStatus | null) => void) | undefined;
	readonly onScrollToTop: () => void;
}

interface CachedMarksEntry {
	readonly key: string;
	readonly stops: readonly StopIndexEntry[];
	readonly route: RouteFile | null;
	readonly paths: CorridorIndex | null | undefined;
	readonly routeDirections: ScheduleEdition['route_directions'] | undefined;
	readonly provider: unknown;
	readonly marks: RecordMark[];
}

// Keep built marks attached to the validated answer reference so returning to a cached layer
// preserves exact array identity for WeakMap 3D mesh caches in recordMeshLifecycle.
const marksByAnswer = new WeakMap<MapRecordResponse, CachedMarksEntry>();
const waitsByMarks = new WeakMap<readonly RecordMark[], RecordMark[]>();

let sharedSampleContext: CanvasRenderingContext2D | null = null;

function sampleContext(): CanvasRenderingContext2D | null {
	if (sharedSampleContext) return sharedSampleContext;
	if (typeof document === 'undefined') return null;
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 1;
	const context = canvas.getContext('2d', { willReadFrequently: true });
	if (context) sharedSampleContext = context;
	return context;
}

function coordinateBounds(
	coords: readonly (readonly [number, number])[],
): [[number, number], [number, number]] {
	let minLon = Infinity;
	let maxLon = -Infinity;
	let minLat = Infinity;
	let maxLat = -Infinity;
	for (let i = 0; i < coords.length; i++) {
		const [lon, lat] = coords[i]!;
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

function sampleRecordPaint(palette: 'dark' | 'light') {
	const mutedInk = resolveColor(
		'var(--muted-foreground)',
		palette === 'dark' ? '#949494' : '#545e75',
	);
	// MapLibre takes sRGB values, while the legend can use the CSS token mixes directly.
	const context = sampleContext();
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
}

/**
 * Owns Record map state, cached data fetching, mark assembly (preserving identity across
 * layer round-trips), in-place 2D/3D theme retinting, camera framing, selection, and hover peeks.
 */
export function createRecordMapSession(input: RecordMapSessionInput) {
	const { provider } = getV1Context();
	const display = transitDisplay();
	const tr = (en: string, fr: string) => choose(input.locale, en, fr);

	const stopLayer = $derived(input.layer === 'stops');
	const waitLayer = $derived(input.layer === 'waits');
	const speedLayer = $derived(input.layer === 'speed');
	const stretchLayer = $derived(isStretchLayer(input.layer));
	const pointLayer = $derived(stopLayer || waitLayer);
	const additionalReading = $derived(isReadingsLayer(input.layer));
	const corridorLayer = $derived(input.layer === 'corridors' || stretchLayer);
	const network = $derived(corridorLayer && !input.line);
	const rampMode = $derived(speedLayer ? ('speed' as const) : stopLayer);

	let corridorResult = $state.raw<{ city: string; paths: CorridorIndex | null } | null>(null);
	const activeCorridorPaths = $derived(
		corridorResult?.city === input.city ? corridorResult.paths : peekCorridorPaths(input.city),
	);
	const corridorPending = $derived(network && activeCorridorPaths === undefined);
	$effect(() => {
		const activeCity = input.city;
		if (!network) return;
		const cached = peekCorridorPaths(activeCity);
		if (cached) {
			corridorResult = { city: activeCity, paths: cached };
			return;
		}
		if (untrack(() => corridorResult?.city === activeCity && corridorResult.paths)) return;
		const controller = new AbortController();
		void fetchCorridorPaths(activeCity, controller.signal).then((paths) => {
			if (!controller.signal.aborted) corridorResult = { city: activeCity, paths };
		});
		return () => controller.abort();
	});

	const recordCuts = $derived(readMapRecordCuts(input.url.searchParams));
	const stopLines = $derived.by(() => {
		const { lines, line } = input;
		return lines.length ? lines : stopLayer && line ? [line] : [];
	});
	const scopedDirection = $derived.by(() => {
		const { readings, line, direction } = input;
		if (readings?.direction !== undefined) return String(readings.direction);
		return line || (!stopLayer && additionalReading) ? direction : '';
	});
	const scope = $derived.by(() => {
		const { period, layer, city, line, readings } = input;
		if (!period || layer === 'live') return '';
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- one-shot derived query string
		return new URLSearchParams({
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
			...(readings?.vehicleType !== undefined ? { route_type: String(readings.vehicleType) } : {}),
			...(recordCuts.dayType ? { day_type: recordCuts.dayType } : {}),
			...(recordCuts.hours
				? { hour_from: String(recordCuts.hours[0]), hour_to: String(recordCuts.hours[1]) }
				: {}),
		}).toString();
	});
	const routeTypes = $derived(
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral derived lookup
		new Map(input.routes.map((route) => [route.id, route.type ?? null])),
	);
	const scheduleOnly = $derived(
		lineIsScheduleOnly(provider, input.line, routeTypes.get(input.line) ?? null),
	);

	let request = $state.raw<{
		key: string;
		answer: MapRecordResponse | null;
		chooseLine?: boolean;
		/** The Record said busy: the map waits for a turn and asks again. */
		waiting?: boolean;
		/** When the Record's last busy window closes: "Try again" waits for it. */
		retryAt?: number;
	} | null>(null);
	let attempt = $state(0);
	let lastAttempt = 0;
	let lastScheduleCache: Map<string, unknown> | undefined = untrack(() => input.scheduleCache);

	const answer = $derived(request?.key === scope ? request.answer : null);
	const waiting = $derived(Boolean(scope && request?.key === scope && request.waiting));
	const gapNotes = $derived(answer ? recordMapGapNotes(answer.evidence, input.locale) : []);
	// The notes explain an empty map: no day was measured, or every measured day was left out.
	const noMeasuredDays = $derived.by(() => {
		if (!answer || !gapNotes.length) return false;
		const { days_measured, days_included, days_excluded_low_coverage } = answer.evidence;
		return (
			days_measured?.length === 0 ||
			Boolean(days_excluded_low_coverage?.length && days_included?.length === 0)
		);
	});
	$effect(() => input.onsourcedate(answer?.evidence.source_date ?? null));
	const pending = $derived(Boolean(scope && (scope !== request?.key || waiting)));
	const chooseLine = $derived(
		network && (!scope || (request?.key === scope && request.chooseLine)),
	);

	let routeResult = $state.raw<{ id: string; route: RouteFile | null } | null>(null);
	const route = $derived(routeResult?.id === input.line ? routeResult.route : null);
	const routePending = $derived(
		Boolean(input.map && corridorLayer && input.line && routeResult?.id !== input.line),
	);
	let threeDBuilding = $state(false);
	$effect(() => {
		// Waiting for a turn is a state to show, not a load to hide behind the map's loading screen.
		input.ondata?.(
			(!pending || waiting) &&
				(!answer || !corridorPending) &&
				(!corridorLayer || !input.line || routeResult?.id === input.line),
		);
	});

	let selectedId = $state<string | null>(null);
	let focusedStopId = $state<string | null>(null);
	let selectionFromFocus = $state(false);
	let lastFocusedNonce = 0;
	let lastClearNonce = 0;
	let search = $state('');
	let limit = $state(12);
	let fitted: {
		map: MapLibreMap;
		line: string;
		direction: string;
		layer: RecordMapLayer;
		directionsReady: boolean;
	} | null = null;

	function focusMarkOnMap(mark: RecordMark) {
		const instance = input.map;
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
		selectionFromFocus = false;
		selectedId = id;
		if (focusOnMap) {
			const mark = markById.get(id);
			if (mark) focusMarkOnMap(mark);
		}
		void tick().then(() => input.onScrollToTop());
	}

	function clearSelection() {
		selectedId = null;
		focusedStopId = null;
		selectionFromFocus = false;
	}

	$effect(() => {
		const nonce = input.clearSelectionNonce;
		if (nonce > lastClearNonce) {
			lastClearNonce = nonce;
			clearSelection();
		}
	});

	let lastScope = '';
	$effect(() => {
		const key = scope;
		const currentAttempt = attempt;
		const currentScheduleCache = input.scheduleCache;
		const refreshed =
			lastScheduleCache !== undefined &&
			currentScheduleCache !== undefined &&
			currentScheduleCache !== lastScheduleCache;
		lastScheduleCache = currentScheduleCache;
		const scopeChanged = key !== lastScope;
		lastScope = key;
		const isRetry = currentAttempt !== lastAttempt || refreshed;
		lastAttempt = currentAttempt;
		if (scopeChanged) {
			selectedId = null;
			selectionFromFocus = false;
			search = '';
		}
		if (!key) {
			request = null;
			return;
		}
		if (!isRetry) {
			const cached = peekMapRecordCache(key, mapRecordResponse);
			if (cached) {
				request = { key, answer: cached };
				return;
			}
		}
		request = null;
		const controller = new AbortController();
		const { signal } = controller;
		void readMapRecordPatiently(
			key,
			mapRecordResponse,
			signal,
			() => {
				if (!signal.aborted) request = { key, answer: null, waiting: true };
			},
			Math.random,
			isRetry ? { skipCache: true } : undefined,
		)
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
		const { map, line, city, scheduleCache } = input;
		routeResult = null;
		if (!map || !corridorLayer || !line) return;
		const controller = new AbortController();
		const context = { providerId: city, signal: controller.signal, cache: scheduleCache };
		const edition = getRoute(line, context).catch(() => null);
		const shapes = getScheduleShapes([line], context).catch(() => [null]);
		void Promise.all([edition, shapes]).then(([baseRoute, maps]) => {
			if (controller.signal.aborted) return;
			routeResult = { id: line, route: baseRoute ? withScheduleShapes(baseRoute, maps) : null };
		});
		return () => controller.abort();
	});

	const marks = $derived.by(() => {
		if (!answer || corridorPending || noMeasuredDays) return [];
		const { stops, line, lines, routeDirections } = input;
		const paths = activeCorridorPaths;
		const cacheKey = `${stopLayer ? 's' : 'c'}\u0000${line}\u0000${lines.join(',')}\u0000${scopedDirection}\u0000${scheduleOnly ? 1 : 0}`;
		const cached = marksByAnswer.get(answer);
		if (
			cached &&
			cached.key === cacheKey &&
			cached.stops === stops &&
			cached.route === route &&
			cached.paths === paths &&
			cached.routeDirections === routeDirections &&
			cached.provider === provider
		) {
			return cached.marks;
		}
		let built: RecordMark[];
		if (
			answer.measure === 'stretch_time_lost' ||
			answer.measure === 'stretch_clear_run_speed' ||
			answer.measure === 'excess_wait_time'
		) {
			built = recordLayerMarks(
				stops,
				answer,
				route && line ? { line, directions: route.directions ?? [] } : undefined,
				paths,
				{
					line: line || undefined,
					lines: lines.length ? lines : undefined,
					direction: scopedDirection || undefined,
				},
			);
		} else if (!stopLayer) {
			built = recordCorridors(
				stops,
				route?.directions ?? [],
				answer,
				scopedDirection,
				scheduleOnly,
				paths,
				line,
			);
		} else {
			let scopedStops = stops;
			if (stopLines.length > 0) {
				const allowedStopIds: Record<string, true> = {};
				const fallbackLineLookup: Record<string, true> = {};
				let hasFallbackLine = false;
				if (answer.measure === 'late') {
					for (const id of answer.stop) allowedStopIds[id] = true;
				}
				for (const id of stopLines) {
					const dirs =
						routeDirections && Object.hasOwn(routeDirections, id) ? routeDirections[id] : undefined;
					if (dirs?.length) {
						for (const dir of dirs) {
							if (scopedDirection && String(dir.dir) !== scopedDirection) continue;
							for (const stop of dir.stops ?? []) allowedStopIds[stop.id] = true;
						}
					} else {
						fallbackLineLookup[id] = true;
						hasFallbackLine = true;
					}
				}
				if (hasFallbackLine && !scopedDirection) {
					for (const stop of stops) {
						if (stop.routes?.some((routeId) => Object.hasOwn(fallbackLineLookup, routeId))) {
							allowedStopIds[stop.id] = true;
						}
					}
				}
				scopedStops = stops.filter((stop) => Object.hasOwn(allowedStopIds, stop.id));
			}
			built = recordStops(scopedStops, answer, (stop) =>
				Boolean(
					stop.routes?.length &&
					stop.routes.every((id) => lineIsScheduleOnly(provider, id, routeTypes.get(id) ?? null)),
				),
			);
		}
		marksByAnswer.set(answer, {
			key: cacheKey,
			stops,
			route,
			paths,
			routeDirections,
			provider,
			marks: built,
		});
		return built;
	});

	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral derived lookup
	const markById = $derived(new Map(marks.map((mark) => [mark.id, mark])));
	const selected = $derived(selectedId === null ? null : (markById.get(selectedId) ?? null));
	const corridorOverview = $derived(
		corridorLayer && network ? overviewCorridors(marks, speedLayer) : marks,
	);
	const corridorOverviewIds = $derived(
		corridorLayer && network && corridorOverview.length < marks.length
			? // eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral derived set
				new Set(corridorOverview.map(({ id }) => id))
			: undefined,
	);
	const waitsByStop = $derived.by(() => {
		if (!waitLayer) return [];
		let cached = waitsByMarks.get(marks);
		if (!cached) {
			cached = highestWaitsByStop(marks);
			waitsByMarks.set(marks, cached);
		}
		return cached;
	});
	const mapped = $derived(waitLayer ? waitsByStop : marks);
	$effect(() => input.onapproximate?.(mapped.some(({ approximate }) => approximate === true)));

	const lookups = $derived(indexMapRecordLookups(input.stops, input.routes));
	const presentation = $derived.by(() => {
		const { layer, line, city, period, url, locale, routeDirections } = input;
		return createMapRecordPresentation({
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
		});
	});
	// Every reading in view, coloured on the map or not: the list, its count and the answer.
	const listed = $derived(listMarksInView(marks, input.reportCamera, input.layer));
	const leader = $derived(findLeaderMark(listed));
	const answerView = $derived(presentation.answer(leader));
	const selectedView = $derived(presentation.selection(selected));
	const focusedStopEntry = $derived(
		focusedStopId ? (input.stops.find((stop) => stop.id === focusedStopId) ?? null) : null,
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
		const req = input.focusedStopRequest;
		if (!req || req.nonce === lastFocusedNonce) return;
		lastFocusedNonce = req.nonce;
		focusedStopId = req.id;
		selectionFromFocus = true;
		selectedId = null;
		void tick().then(() => input.onScrollToTop());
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
			void tick().then(() => input.onScrollToTop());
		}
	});
	$effect(() => {
		const activeId = selected?.id ?? focusedStopId;
		input.onselectionchange?.(activeId, activeId !== null && selectionFromFocus);
	});

	const nearbyRecordValues = $derived.by(() => {
		const values: Record<string, string> = {};
		const { layer, nearOrigin, nearbyStops } = input;
		if (layer === 'live' || !nearOrigin || !nearbyStops.length) return values;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral derived lookup set
		const wanted = new Set(nearbyStops.map((stop) => stop.id));
		if (stopLayer || waitLayer) {
			const source = waitLayer ? waitsByStop : marks;
			for (const mark of source) {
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
			const current = Object.hasOwn(bestRaw, stopId) ? bestRaw[stopId] : undefined;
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
		const { layer, locale, line } = input;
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
	const threeDBuildingText = $derived(tr('Building 3D view…', 'Préparation de la vue 3D…'));
	const recordLoadingActive = $derived(
		Boolean(scope && (pending || (answer && corridorPending) || routePending)),
	);
	$effect(() => {
		input.onstatus?.(
			threeDBuilding
				? { text: threeDBuildingText, retry: null, busy: true, threeD: true }
				: waiting
					? { text: waitingText, retry: null, busy: true }
					: recordLoadingActive && loadingLabel
						? { text: loadingLabel, retry: null, busy: true }
						: unavailable
							? { text: unavailableText, retry: retryOpen ? tryAgain : null, busy: false }
							: null,
		);
	});
	$effect(() => () => input.onstatus?.(null));

	$effect(() => {
		void scope;
		limit = 12;
	});
	$effect(() =>
		input.oncount?.(answer && (additionalReading || input.reportCamera) ? listed.length : null),
	);
	const matching = $derived(searchRecordMarks(marks, search, input.locale));

	const paint = $derived(sampleRecordPaint(theme.current === 'dark' ? 'dark' : 'light'));
	const corridorMeshActive = $derived(
		!pointLayer && input.layer !== 'live' && (input.threeD || input.pitch > 0.5),
	);
	const meshLifecycle = createRecordMeshLifecycle({
		onBuildingChange: (building) => {
			threeDBuilding = building;
		},
	});
	$effect(() => () => meshLifecycle.dispose());

	function emitRecordHover(hit: RecordHoverHit | null) {
		const mark = hit ? markById.get(hit.id) : null;
		const peek = mark ? presentation.hoverPeek(mark) : null;
		if (!hit || !peek) {
			input.onhover?.(null);
			return;
		}
		input.onhover?.({ peek, point: hit.point, pinned: hit.pinned });
	}

	let lastAttachedPaint: typeof paint | null = null;
	$effect(() => {
		const instance = input.map;
		if (!instance || !mapped.length) {
			lastAttachedPaint = null;
			input.onhover?.(null);
			return;
		}
		const currentPaint = untrack(() => paint);
		lastAttachedPaint = currentPaint;
		const features = recordFeatures(
			mapped,
			currentPaint.css,
			rampMode,
			currentPaint.mutedInk,
			corridorOverviewIds,
		);
		return attachRecordMap(instance, features, (id) => selectMark(id), {
			network,
			waits: waitLayer,
			corridorOverview: corridorOverviewIds !== undefined,
			outline: currentPaint.outline,
			paint: currentPaint,
			hideMeasuredPoints: pointLayer,
			hideShapedMeasuredLines: untrack(() => meshLifecycle.hasCorridorMesh),
			pinOnClick: () => input.pinOnClick,
			pinnedId: () => input.pinnedId,
			onhover: emitRecordHover,
			onclearpick: clearSelection,
		});
	});
	$effect(() => {
		const currentPaint = untrack(() => paint);
		meshLifecycle.sync({
			map: input.map,
			layer: input.layer,
			marks,
			mapped,
			pointLayer,
			waitLayer,
			speedLayer,
			rampMode,
			corridorMeshActive,
			paint: currentPaint,
		});
	});
	$effect(() => {
		const currentPaint = paint;
		const instance = input.map;
		if (instance && lastAttachedPaint !== currentPaint && untrack(() => mapped.length > 0)) {
			lastAttachedPaint = currentPaint;
			updateRecordMapPaint(instance, currentPaint);
		}
		meshLifecycle.updatePaint(currentPaint);
	});
	$effect(() => {
		const { map: instance, line, lines, layer: activeLayer, routeDirections } = input;
		const id = line || lines.join(',');
		const dir = scopedDirection;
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

	return {
		get pointLayer() {
			return pointLayer;
		},
		get additionalReading() {
			return additionalReading;
		},
		get scope() {
			return scope;
		},
		get answer() {
			return answer;
		},
		get waiting() {
			return waiting;
		},
		get pending() {
			return pending;
		},
		get chooseLine() {
			return chooseLine;
		},
		get gapNotes() {
			return gapNotes;
		},
		get noMeasuredDays() {
			return noMeasuredDays;
		},
		get retryOpen() {
			return retryOpen;
		},
		get waitingText() {
			return waitingText;
		},
		get unavailableText() {
			return unavailableText;
		},
		get loadingLabel() {
			return loadingLabel;
		},
		get marks() {
			return marks;
		},
		get listed() {
			return listed;
		},
		get leader() {
			return leader;
		},
		get presentation() {
			return presentation;
		},
		get answerView() {
			return answerView;
		},
		get selectedView() {
			return selectedView;
		},
		get focusedStopView() {
			return focusedStopView;
		},
		get hasSelection() {
			return hasSelection;
		},
		get nearbyRecordValues() {
			return nearbyRecordValues;
		},
		get matching() {
			return matching;
		},
		get search() {
			return search;
		},
		set search(value: string) {
			search = value;
		},
		get limit() {
			return limit;
		},
		showMore() {
			limit += 12;
		},
		selectMark,
		clearSelection,
		tryAgain,
	};
}
