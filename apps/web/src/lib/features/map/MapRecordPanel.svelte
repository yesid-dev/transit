<script lang="ts">
	import { mapRecordDuration, mapRecordReading, searchCount } from '#lib/site/presenter.ts';
	import { resolveColor } from '#lib/components/map/vehicleSprites.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { directionHeadsigns } from '#lib/features/lines/directions.ts';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import { untrack, type Snippet } from 'svelte';
	import { Separator } from '@yesid/ui/separator';
	import { theme } from '@yesid/ui/state';
	import { intl } from '#lib/i18n/copy.ts';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import { choose, lowCoverageLabel, notMeasuredLabel } from '#lib/features/record/recordText.ts';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import MapPanelAnswer from './MapPanelAnswer.svelte';
	import MapPanelRow from './MapPanelRow.svelte';
	import { Button } from '@yesid/ui/button';
	import { frameHref, type parseFrameState } from '#lib/site/frameState.ts';
	import { isReadingsLayer, isStretchLayer } from '#lib/site/mapFrame.ts';
	import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
	import { getRoute } from '#lib/v1/repositories/static.ts';
	import { getMapRoutes } from '#lib/v1/repositories/scheduleShapes.ts';
	import type { RouteFile, StopIndexEntry } from '#lib/v1/schemas/index.ts';
	import type { RouteIndexEntry } from '#lib/v1/schemas/routes_index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { getV1Context } from '#lib/v1/boot.ts';
	import { mapReadingHours, type MapReadingFilters } from '#lib/filters/mapReadings.ts';
	import type { MapRecordAnswer } from './recordMapAnswer';
	import { corridorMapAnswer, indexCorridorPaths, type CorridorIndex } from './corridorMap';
	import type { RecordLayerAnswer } from './recordLayerAnswer';
	import type { MapReportCamera } from './mapReportCamera';
	import { measureMapFocusInset } from './mapFocusInset';
	import { isMarkInCapturedView } from './recordMarkInView';
	import { attachRecordMap, type RecordHoverHit } from './recordMapLayers';
	import { attachCorridorMesh } from './corridorMeshLayer';
	import { attachPointColumnMesh } from './pointColumnLayer';
	import { corridorProfiles, pointColumns, speedExtrusionHeight } from './recordExtrusions';
	import { buildRecordHoverPeek, type MapHoverPoint, type RecordHoverPeek } from './mapHoverPeek';
	import { recordLayerListLabels } from './map.copy';
	import {
		RECORD_CORRIDOR_BLEND_ZOOM,
		RECORD_DETAIL_MIN_ZOOM,
		RECORD_OVERVIEW_LIMIT,
		RECORD_UNDERLAY_MIN_ZOOM,
		highestWaitsByStop,
		overviewCorridors,
		overviewWaits,
		recordColours,
		recordCorridors,
		recordFeatures,
		recordLayerMarks,
		recordMapGapNotes,
		recordMapSampleText,
		recordRampStep,
		recordStops,
		recordUnderlay,
		type RecordMapLayer,
		type RecordMark,
	} from './recordMap';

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
		oncount?: (count: number | null) => void;
		onapproximate?: (shown: boolean) => void;
		/** How many marks a capped overview colours; null when every mark is drawn. */
		oncap?: (count: number | null) => void;
		pinOnClick?: boolean;
		pinnedId?: string | null;
		onhover?: (
			hover: { peek: RecordHoverPeek; point: MapHoverPoint; pinned?: boolean } | null,
		) => void;
		children: Snippet<[Snippet<[Snippet | undefined]> | undefined, string | null]>;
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
		oncount,
		onapproximate,
		oncap,
		pinOnClick = false,
		pinnedId = null,
		onhover,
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
	const timetableCorridors = $derived(layer === 'corridors');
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
	const hours = $derived(mapReadingHours(readings?.timeOfDay));
	const scopedDirection = $derived(
		readings?.direction !== undefined
			? String(readings.direction)
			: !stopLayer && (line || additionalReading)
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
					...(!stopLayer && line ? { line } : lines.length ? { lines: JSON.stringify(lines) } : {}),
					...(scopedDirection ? { direction: scopedDirection } : {}),
					...(readings?.vehicleType !== undefined
						? { route_type: String(readings.vehicleType) }
						: {}),
					...(readings?.dayType ? { day_type: readings.dayType } : {}),
					...(hours ? { hour_from: String(hours[0]), hour_to: String(hours[1]) } : {}),
				}).toString()
			: '',
	);
	const routeTypes = $derived(new Map(routes.map((route) => [route.id, route.type ?? null])));
	const scheduleOnly = $derived(lineIsScheduleOnly(provider, line, routeTypes.get(line) ?? null));
	let request = $state.raw<{
		key: string;
		answer: ((MapRecordAnswer | RecordLayerAnswer) & { stale?: boolean }) | null;
		chooseLine?: boolean;
	} | null>(null);
	const answer = $derived(request?.key === scope ? request.answer : null);
	const gapNotes = $derived(answer ? recordMapGapNotes(answer.evidence, locale) : []);
	const noMeasuredDays = $derived(
		gapNotes.length > 0 && answer?.evidence.days_measured?.length === 0,
	);
	$effect(() => onsourcedate(answer?.evidence.source_date ?? null));
	const pending = $derived(Boolean(scope && scope !== request?.key));
	const chooseLine = $derived(
		network && (!scope || (request?.key === scope && request.chooseLine)),
	);
	let routeResult = $state.raw<{ id: string; route: RouteFile | null } | null>(null);
	const route = $derived(routeResult?.id === line ? routeResult.route : null);
	$effect(() => {
		ondata?.(
			!pending &&
				(!answer || !corridorPending) &&
				(!corridorLayer || !line || routeResult?.id === line),
		);
	});
	let selectedId = $state<string | null>(null);
	let search = $state('');
	let searchInput = $state<HTMLInputElement | null>(null);
	let fitted: { map: MapLibreMap; line: string; direction: string } | null = null;

	$effect(() => {
		const key = scope;
		request = null;
		selectedId = null;
		search = '';
		if (!key) return;
		const controller = new AbortController();
		void fetch(`/api/map-record?${key}`, { signal: controller.signal })
			.then(async (response) => {
				if (response.status === 409) {
					if (!controller.signal.aborted) request = { key, answer: null, chooseLine: true };
					return;
				}
				if (!response.ok) throw new Error('Record unavailable');
				const answer: (MapRecordAnswer | RecordLayerAnswer) & { stale?: boolean } =
					await response.json();
				if (!controller.signal.aborted) request = { key, answer };
			})
			.catch(() => {
				if (!controller.signal.aborted) request = { key, answer: null };
			});
		return () => controller.abort();
	});

	$effect(() => {
		const id = line;
		routeResult = null;
		if (!map || !corridorLayer || !id) return;
		const controller = new AbortController();
		const context = { providerId: city, signal: controller.signal, cache: scheduleCache };
		const edition = getRoute(id, context).catch(() => null);
		const shaped = getMapRoutes([id], context).then(
			([route]) => route,
			() => null,
		);
		void shaped.then(async (mapRoute) => {
			const route = mapRoute ?? (await edition);
			if (controller.signal.aborted) return;
			routeResult = { id, route };
		});
		return () => controller.abort();
	});

	const marks = $derived.by(() => {
		if (!answer || corridorPending || noMeasuredDays) return [];
		if (
			answer.measure === 'stretch_time_lost' ||
			answer.measure === 'stretch_clear_run_speed' ||
			answer.measure === 'clear_run_time_lost' ||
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
		return recordStops(stops, answer, (stop) =>
			Boolean(
				stop.routes?.length &&
				stop.routes.every((id) => lineIsScheduleOnly(provider, id, routeTypes.get(id) ?? null)),
			),
		);
	});
	const markById = $derived(new Map(marks.map((mark) => [mark.id, mark])));
	const selected = $derived(selectedId === null ? null : (markById.get(selectedId) ?? null));
	const corridorOverview = $derived(network ? overviewCorridors(marks, speedLayer) : marks);
	const corridorOverviewIds = $derived(
		timetableCorridors && corridorOverview.length < marks.length
			? new Set(corridorOverview.map(({ id }) => id))
			: undefined,
	);
	const stretchOverviewIds = $derived(
		stretchLayer && corridorOverview.length < marks.length
			? new Set(corridorOverview.map(({ id }) => id))
			: undefined,
	);
	const waitsByStop = $derived(waitLayer ? highestWaitsByStop(marks) : []);
	const waitOverview = $derived(overviewWaits(waitsByStop));
	const waitOverviewIds = $derived(
		waitLayer && waitOverview.length < waitsByStop.length
			? new Set(waitOverview.map(({ id }) => id))
			: undefined,
	);
	const atOverview = $derived(
		timetableCorridors
			? (reportCamera?.zoom ?? 0) <= RECORD_CORRIDOR_BLEND_ZOOM
			: (reportCamera?.zoom ?? 0) < RECORD_DETAIL_MIN_ZOOM,
	);
	const drawn = $derived(
		atOverview ? (waitLayer ? waitOverview : corridorOverview) : waitLayer ? waitsByStop : marks,
	);
	// The overview colours only the worst; the rest of the layer is drawn thin and neutral.
	const mapped = $derived(waitLayer ? waitsByStop : marks);
	// Some marks wait for a closer zoom: the 300 limit, or readings that are not measured.
	const limited = $derived(atOverview && drawn.length < mapped.length);
	const capped = $derived(limited && drawn.length === RECORD_OVERVIEW_LIMIT);
	const underlaid = $derived(limited && (reportCamera?.zoom ?? 0) >= RECORD_UNDERLAY_MIN_ZOOM);
	$effect(() => oncap?.(capped ? drawn.length : null));
	$effect(() => onapproximate?.(drawn.some(({ approximate }) => approximate === true)));
	const byValue = (a: RecordMark, b: RecordMark) => {
		if (a.value == null && b.value == null) return 0;
		if (a.value == null) return 1;
		if (b.value == null) return -1;
		return speedLayer ? a.value - b.value : b.value - a.value;
	};
	const inView = (camera: MapReportCamera, { geometry }: RecordMark) =>
		isMarkInCapturedView(camera, geometry);
	// Every reading in view, coloured on the map or not: the list, its count and the answer.
	const listed = $derived.by(() => {
		const camera = reportCamera;
		if (!camera) return additionalReading ? [...marks].sort(byValue) : [];
		return marks.filter((mark) => inView(camera, mark)).sort(byValue);
	});
	const leader = $derived(listed.find((mark) => mark.state === 3 && mark.value !== null));
	const leaderStop = $derived(
		leader?.stop ? (stops.find((stop) => stop.id === leader.stop)?.code ?? leader.stop) : null,
	);
	let limit = $state(12);
	$effect(() => {
		void scope;
		limit = 12;
	});
	$effect(() => oncount?.(answer && (additionalReading || reportCamera) ? listed.length : null));
	const searchQuery = $derived(stopDisplayName(search.trim()).toLocaleLowerCase(locale));
	const matching = $derived(
		searchQuery
			? marks
					.filter(({ name, stop }) =>
						`${name} ${stop ?? ''}`.toLocaleLowerCase(locale).includes(searchQuery),
					)
					.slice(0, 12)
			: [],
	);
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
			const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
			return [red, green, blue] as const;
		});
		const outline = resolveColor('var(--foreground)', mutedInk);
		let outlineRgb: readonly [number, number, number] = [0, 0, 0];
		if (context) {
			context.fillStyle = outline;
			context.fillRect(0, 0, 1, 1);
			const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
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
	const flatMarks = $derived(timetableCorridors ? marks : drawn);
	const measuredPointColumns = $derived(
		pointLayer
			? pointColumns(waitLayer ? waitsByStop : marks, waitLayer ? 'waits' : 'stops', rampMode)
			: [],
	);
	const corridorMeshProfiles = $derived(
		!pointLayer && threeD && layer !== 'live'
			? corridorProfiles(
					marks,
					speedLayer ? { heightValue: (mark) => speedExtrusionHeight(mark.value!) } : undefined,
				)
			: [],
	);
	function emitRecordHover(hit: RecordHoverHit | null) {
		if (!hit || layer === 'live') {
			onhover?.(null);
			return;
		}
		const mark = markById.get(hit.id);
		if (!mark) {
			onhover?.(null);
			return;
		}
		const lineId = measuredLine(mark);
		const lineNumber = lineId
			? (display.lineName(lineId, routeNames.get(lineId)).number ?? lineId)
			: null;
		const lineBadge = lineNumber
			? tr(`Line ${lineNumber}`, `Ligne ${lineNumber}`)
			: !pointLayer && mark.lines && mark.lines.length > 1
				? tr(`${mark.lines.length} lines`, `${mark.lines.length} lignes`)
				: null;
		const stopCode = mark.stop ? (stopCodes.get(mark.stop) ?? mark.stop) : null;
		const directionText = readingDirection(mark) || null;
		const href = rowLink(mark);
		const actionLabel =
			pointLayer || !lineId
				? tr('Stop Record', 'Bilan de l’arrêt')
				: tr('Line Record', 'Bilan de la ligne');
		onhover?.({
			peek: buildRecordHoverPeek(mark, {
				layer,
				locale,
				stateLabel: stateLabel(mark) ?? '',
				stopCode,
				lineBadge,
				directionLabel: directionText,
				action: href ? { href, label: actionLabel } : null,
			}),
			point: hit.point,
			pinned: hit.pinned,
		});
	}
	$effect(() => {
		if (!map || !flatMarks.length) {
			onhover?.(null);
			return;
		}
		const { css, mutedInk, outline } = paint;
		const features = recordFeatures(flatMarks, css, rampMode, mutedInk, corridorOverviewIds);
		return attachRecordMap(map, features, (id) => (selectedId = id), {
			network,
			waits: waitLayer,
			corridorOverview: corridorOverviewIds !== undefined,
			underlay: !timetableCorridors && underlaid ? recordUnderlay(mapped, drawn) : undefined,
			underlayColour: mutedInk,
			outline,
			hideMeasuredPoints: pointLayer,
			hideShapedMeasuredLines: !pointLayer && threeD && corridorMeshProfiles.length > 0,
			pinOnClick: () => pinOnClick,
			pinnedId: () => pinnedId,
			onhover: emitRecordHover,
		});
	});
	$effect(() => {
		if (!map || !pointLayer || !measuredPointColumns.length) return;
		const colours = new Map(
			measuredPointColumns.map(({ id, step }) => {
				const [r, g, b] = paint.ramp[step]!;
				return [id, [r / 255, g / 255, b / 255] as const];
			}),
		);
		return attachPointColumnMesh(map, measuredPointColumns, colours, {
			waits: waitLayer,
			outline: paint.outlineRgb,
			overview: waitLayer ? waitOverviewIds : undefined,
		});
	});
	$effect(() => {
		if (!map || layer === 'live' || pointLayer || !threeD || !corridorMeshProfiles.length) return;
		const colours = new Map(
			marks.map(({ id, value, state }) => {
				const step = recordRampStep(state, value, rampMode) ?? 0;
				const [r, g, b] = paint.ramp[step]!;
				return [id, [r / 255, g / 255, b / 255] as const];
			}),
		);
		const overviewIds = timetableCorridors ? corridorOverviewIds : stretchOverviewIds;
		return attachCorridorMesh(map, corridorMeshProfiles, colours, overviewIds);
	});
	$effect(() => {
		const instance = map;
		const id = line;
		const dir = direction;
		if (pointLayer || !id) {
			fitted = null;
			return;
		}
		if (
			!instance ||
			!marks.length ||
			(fitted?.map === instance && fitted.line === id && fitted.direction === dir)
		)
			return;
		const coordinates = marks.flatMap(({ geometry }) =>
			geometry.type === 'LineString' ? geometry.coordinates : [],
		);
		if (!coordinates.length) return;
		const lon = coordinates.map(([x]) => x);
		const lat = coordinates.map(([, y]) => y);
		const bounds = [
			[Math.min(...lon), Math.min(...lat)],
			[Math.max(...lon), Math.max(...lat)],
		] as [[number, number], [number, number]];
		if (bounds[0][0] === bounds[1][0] && bounds[0][1] === bounds[1][1]) return;
		untrack(() => {
			instance.fitBounds(bounds, {
				padding: measureMapFocusInset(instance).fitPadding,
				maxZoom: 15,
				duration: 0,
			});
		});
		fitted = { map: instance, line: id, direction: dir };
	});

	const stateLabels = $derived([
		notMeasuredLabel[locale],
		tr('Too few to judge', 'Trop peu pour juger'),
		tr('No live data', 'Aucune donnée en direct'),
		tr('Measured', 'Mesuré'),
	]);
	const routeNames = $derived(new Map(routes.map((route) => [route.id, route.long])));
	const stopCodes = $derived(new Map(stops.map((stop) => [stop.id, stop.code ?? stop.id])));
	const stopNames = $derived(new Map(stops.map(({ id, name }) => [id, name])));
	const shownCount = (value: number) => searchCount(value, locale);
	const sampleLabel = (value: number) => shownCount(value) + ' ' + tr('stop arrivals', 'passages');
	const listLabel = $derived(layer === 'live' ? '' : recordLayerListLabels[locale][layer]);
	function stateLabel(mark: RecordMark) {
		if (mark.readingState === 'no_frequent_periods') return tr('Infrequent', 'Peu fréquent');
		if (mark.readingState === 'unknown') return tr('Unknown', 'Inconnu');
		return stateLabels[mark.state];
	}
	function measuredLine(mark: RecordMark) {
		return (
			mark.line ??
			(stopLayer ? undefined : line || (mark.lines?.length === 1 ? mark.lines[0] : undefined))
		);
	}
	function readingDirection(mark: RecordMark) {
		if (!mark.line) return '';
		const scheduled = routeDirections?.[mark.line] ?? [];
		const directions =
			mark.line === line ? [...(route?.directions ?? []), ...scheduled] : scheduled;
		return display.directionLabel(
			mark.direction,
			directionHeadsigns(directions, stopNames),
			locale,
			mark.line,
		);
	}
	function rowDetail(mark: RecordMark) {
		if (stopLayer && mark.sample !== null) return sampleLabel(mark.sample);
		const towards = readingDirection(mark);
		// One phrase for a stretch: where it ends, then the way the line runs.
		const place = [
			mark.toName ? tr('to', 'à') + ' ' + mark.toName : '',
			towards && mark.toName ? towards[0]!.toLocaleLowerCase(locale) + towards.slice(1) : towards,
		]
			.filter(Boolean)
			.join(', ');
		const piece =
			mark.pieces && mark.pieces > 1 && mark.piece
				? tr(`part ${mark.piece}/${mark.pieces}`, `tronçon ${mark.piece}/${mark.pieces}`)
				: '';
		const missingSample = mark.readingState === 'too_few_to_judge' ? requiredSample(mark) : '';
		return [place, piece, missingSample].filter(Boolean).join(' · ');
	}
	function readingName(mark: RecordMark) {
		if (!mark.line) return undefined;
		const id = display.lineName(mark.line, routeNames.get(mark.line)).number ?? mark.line;
		const place = mark.toName
			? tr(`${mark.fromName} to ${mark.toName}`, `${mark.fromName} à ${mark.toName}`)
			: mark.name;
		return [place, tr(`line ${id}`, `ligne ${id}`), readingDirection(mark)]
			.filter(Boolean)
			.join(' · ');
	}
	function requiredSample(mark: RecordMark) {
		if (mark.sample == null || mark.minimumSample == null) return '';
		const observed = shownCount(mark.sample);
		const required = shownCount(mark.minimumSample);
		return waitLayer
			? tr(
					`${observed} of ${required} intervals needed`,
					`${observed} intervalles sur ${required} requis`,
				)
			: stretchLayer
				? tr(
						`${observed} of ${required} passes needed`,
						`${observed} passages sur ${required} requis`,
					)
				: tr(
						`${observed} of ${required} runs needed`,
						`${observed} parcours sur ${required} requis`,
					);
	}
	function corridorReading(mark: RecordMark) {
		const id = measuredLine(mark);
		const names = tr(`${mark.fromName} to ${mark.toName}`, `de ${mark.fromName} à ${mark.toName}`);
		return id
			? tr(
					`line ${display.lineName(id).number ?? id}, ${names}`,
					`ligne ${display.lineName(id).number ?? id}, ${names}`,
				)
			: names;
	}
	function recordLink(
		id: string,
		dir?: number | null,
		page: 'stop' | 'lines' = pointLayer ? 'stop' : 'lines',
	) {
		const target = new URL(localizeHref(`/${page}/${encodeURIComponent(id)}`, locale, city), url);
		if (page === 'lines' && dir != null) target.searchParams.set('direction', String(dir));
		return frameHref(target, { mode: 'record', period });
	}
	/** A stretch shared by several lines links to the stop where it starts, like its neighbours. */
	function rowLink(mark: RecordMark) {
		const lineId = measuredLine(mark);
		if (pointLayer) return mark.stop ? recordLink(mark.stop) : undefined;
		if (lineId) return recordLink(lineId, mark.direction);
		return mark.fromStop ? recordLink(mark.fromStop, null, 'stop') : undefined;
	}
	const recordHref = $derived(
		pointLayer
			? selected?.stop && recordLink(selected.stop)
			: (selected?.line ?? line) && recordLink(selected?.line ?? line, selected?.direction),
	);
	const sampleText = $derived.by(() => {
		if (!selected) return null;
		if (!selected.readingState) return recordMapSampleText(selected, stopLayer, locale);
		if (selected.readingState === 'too_few_to_judge') return requiredSample(selected);
		const unit = waitLayer
			? tr('observed intervals', 'intervalles observés')
			: stretchLayer
				? tr('observed passes', 'passages observés')
				: tr('observed runs', 'parcours observés');
		const reading = `${shownCount(selected.sample ?? 0)} ${unit}`;
		return selected.lowCoverage ? `${lowCoverageLabel[locale]} · ${reading}` : reading;
	});
	function speedText(kmh: number) {
		return `${intl.number(locale, { maximumFractionDigits: 0 }).format(Math.round(kmh))}\u00a0km/h`;
	}
	function valueText(value: number) {
		if (speedLayer) return speedText(value);
		return additionalReading
			? mapRecordDuration(value, locale)
			: mapRecordReading(value, stopLayer, locale);
	}
	const headline = $derived(leader?.value == null ? null : valueText(leader.value));
	const answerSentence = $derived.by(() => {
		if (!leader) return '';
		if (stopLayer)
			return tr(
				`is the highest late share of recorded stop arrivals in view, at stop ${leaderStop}, ${leader.name}.`,
				`est la part de passages enregistrés en retard la plus élevée en vue, à l’arrêt ${leaderStop}, ${leader.name}.`,
			);
		if (waitLayer) {
			const id = leader.line ? (display.lineName(leader.line).number ?? leader.line) : null;
			return id
				? tr(
						`is the longest extra wait in view: line ${id} at ${leader.name}.`,
						`est la plus longue attente en plus en vue\u00a0: ligne ${id} à ${leader.name}.`,
					)
				: tr(
						`is the longest extra wait in view: at ${leader.name}.`,
						`est la plus longue attente en plus en vue\u00a0: à ${leader.name}.`,
					);
		}
		if (speedLayer) {
			return tr(
				`is the slowest speed in view: ${corridorReading(leader)}.`,
				`est la vitesse la plus lente en vue\u00a0: ${corridorReading(leader)}.`,
			);
		}
		return layer === 'clear-run'
			? tr(
					`is the most traffic delay in view: ${corridorReading(leader)}.`,
					`est le plus grand ralentissement en vue\u00a0: ${corridorReading(leader)}.`,
				)
			: tr(
					`is the most time lost between two stops in view: ${corridorReading(leader)}.`,
					`est le plus grand temps perdu entre deux arrêts en vue\u00a0: ${corridorReading(leader)}.`,
				);
	});
</script>

{#snippet recordBody(stamp: Snippet | undefined)}
	{#if leader?.value != null}
		<MapPanelAnswer value={headline ?? ''} sentence={answerSentence} />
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
	{:else}
		{#if pending}
			{#key scope}<RecordPending {locale} />{/key}
		{:else if !answer}
			<p role="status">
				{tr('The record is temporarily unavailable.', 'Le bilan est temporairement indisponible.')}
			</p>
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
					<section aria-label={listLabel} data-slot="map-in-view">
						<div class="flex items-baseline justify-between gap-2">
							<h2 class="map-record-list-title">{listLabel}</h2>
							<span class="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground"
								>{shownCount(listed.length)}</span
							>
						</div>
						{#if limited}
							<p class="text-muted-foreground" data-record-cap-note>
								{capped
									? tr(
											`The map colours the ${shownCount(drawn.length)} worst at this zoom.`,
											`La carte colore les ${shownCount(drawn.length)} pires à ce zoom.`,
										)
									: pointLayer
										? tr(
												'Zoom in to see the stops without a reading.',
												'Zoomez pour voir les arrêts sans mesure.',
											)
										: tr(
												'Zoom in to see the stretches without a reading.',
												'Zoomez pour voir les tronçons sans mesure.',
											)}
							</p>
						{/if}
						<ul>
							{#each listed.slice(0, limit) as mark (mark.id)}
								{@const lineId = measuredLine(mark)}
								{@const sharedLines =
									!lineId && !stopLayer && mark.lines && mark.lines.length > 1
										? mark.lines
										: undefined}
								{@const sharedNames = sharedLines
									?.map((id) => display.lineName(id, routeNames.get(id)).number ?? id)
									.join(', ')}
								<MapPanelRow
									code={lineId
										? (display.lineName(lineId, routeNames.get(lineId)).number ?? lineId)
										: stopLayer
											? stopCodes.get(mark.stop ?? '')
											: undefined}
									routePlate={Boolean(lineId)}
									multiLineCount={sharedLines?.length}
									multiLineLabel={sharedLines
										? tr(
												`${sharedLines.length} lines: ${sharedNames}`,
												`${sharedLines.length} lignes\u00a0: ${sharedNames}`,
											)
										: undefined}
									name={pointLayer ? mark.name : (mark.fromName ?? mark.name)}
									accessibleName={readingName(mark)}
									href={rowLink(mark)}
									onselect={() => (selectedId = mark.id)}
									detail={rowDetail(mark)}
								>
									{#snippet value()}{mark.value !== null
											? valueText(mark.value)
											: stateLabel(mark)}{/snippet}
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
				{#if additionalReading}
					<p class="text-muted-foreground" data-record-method>
						{waitLayer
							? tr(
									'How much longer riders wait than scheduled during frequent service. A negative reading means a shorter wait.',
									'Attente en plus par rapport à l’horaire en service fréquent. Une valeur négative indique une attente plus courte.',
								)
							: speedLayer
								? tr(
										'How fast vehicles move on this stretch when nothing holds them up. Time stopped is not counted. Needs at least 20 observed passes.',
										'Vitesse des véhicules sur ce tronçon quand rien ne les retient. Le temps d’arrêt n’est pas compté. Il faut au moins 20 passages observés.',
									)
								: tr(
										'Extra time a typical pass takes on this stretch, compared with the fastest 10% of passes. Needs at least 20 observed passes.',
										'Temps supplémentaire d’un passage typique sur ce tronçon, par rapport aux 10\u00a0% de passages les plus rapides. Il faut au moins 20 passages observés.',
									)}
					</p>
				{/if}
				<label class="find">
					{pointLayer
						? tr('Find a stop', 'Trouver un arrêt')
						: tr('Find a segment', 'Trouver un segment')}
					<input type="search" bind:this={searchInput} bind:value={search} />
				</label>
				{#if matching.length > 0}
					<ul class="results">
						{#each matching as mark (mark.id)}
							<li>
								<button
									type="button"
									onclick={() => {
										selectedId = mark.id;
										search = '';
										searchInput?.focus({ preventScroll: true });
									}}>{mark.name}</button
								>
							</li>
						{/each}
					</ul>
				{/if}
			{:else if !noMeasuredDays}
				<p>
					{tr(
						'No locations are available for this selection.',
						'Aucun emplacement disponible pour cette sélection.',
					)}
				</p>
			{/if}
		{/if}
		<div role="status" aria-atomic="true" data-slot="record-map-selection">
			{#if selected}
				<Button variant="ghost" size="sm" class="min-h-11" onclick={() => (selectedId = null)}
					>{tr('Back', 'Retour')}</Button
				>
				<h2>{selected.name}</h2>
				{#if selected.line}
					<p>
						{display.lineName(selected.line, routeNames.get(selected.line)).label} · {readingDirection(
							selected,
						)}
					</p>
				{/if}
				<p>
					{stateLabel(selected)}{selected.value !== null ? ` · ${valueText(selected.value)}` : ''}
				</p>
				{#if sampleText}
					<p>{sampleText}</p>
				{/if}
				{#if selected.approximate}
					<p>{tr('Shown straight between stops', 'Tracé direct entre les arrêts')}</p>
				{/if}
				{#if selected.clearRunSpeedKmh != null}
					<p>{tr('Clean speed', 'Vitesse libre')} · {speedText(selected.clearRunSpeedKmh)}</p>
				{/if}
				{#if selected.typicalSpeedKmh != null}
					<p>{tr('Run speed', 'Vitesse réelle')} · {speedText(selected.typicalSpeedKmh)}</p>
				{/if}
				{#if selected.reference != null && selected.median != null}
					<p>
						{tr('Clean pass', 'Passage fluide')} · {mapRecordDuration(selected.reference, locale)}
					</p>
					<p>
						{tr('Typical pass', 'Passage typique')} · {mapRecordDuration(selected.median, locale)}
					</p>
				{/if}
			{/if}
		</div>
		{#if selected && recordHref}
			<a class="record-link text-primary underline" href={recordHref}
				>{pointLayer
					? tr('Stop Record', 'Bilan de l’arrêt')
					: tr('Line Record', 'Bilan de la ligne')}</a
			>
		{/if}
		{#if network && selected?.lines?.length}
			<ul aria-label={tr('Lines serving this segment', 'Lignes qui desservent ce segment')}>
				{#each selected.lines as id (id)}
					<li>
						<a class="record-link text-primary underline" href={recordLink(id)}
							>{display.lineName(id, routeNames.get(id)).label}</a
						>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
{/snippet}

{#snippet recordContent(stamp: Snippet | undefined)}
	<div class="record-panel">
		{@render recordBody(stamp)}
	</div>
{/snippet}

{@render children(layer === 'live' ? undefined : recordContent, headline)}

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
	label {
		display: grid;
		gap: 0.2rem;
		min-width: 0;
		font-weight: 600;
	}
	input {
		width: 100%;
		min-width: 0;
		min-height: var(--size-tap-min);
		background: var(--background);
		color: var(--foreground);
		border: 1px solid var(--muted-foreground);
		border-radius: var(--radius-sm);
		padding-inline: 0.5rem;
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
	}
	.results button {
		width: 100%;
		padding-inline: 0.25rem;
	}
</style>
