<script lang="ts">
	import { resolveColor } from '#lib/components/map/vehicleSprites.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import { untrack, type Snippet } from 'svelte';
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
	import { getMapRoutes } from '#lib/providers/repositories/scheduleShapes.ts';
	import type { RouteFile, StopIndexEntry } from '#lib/schemas/index.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { getV1Context } from '#lib/live/boot.ts';
	import { mapReadingHours, type MapReadingFilters } from '#lib/filters/mapReadings.ts';
	import type { MapRecordAnswer } from './recordMapAnswer';
	import { corridorMapAnswer, indexCorridorPaths, type CorridorIndex } from './corridorMap';
	import type { RecordLayerAnswer } from './recordLayerAnswer';
	import type { MapReportCamera } from './mapReportCamera';
	import { measureMapFocusInset } from './mapFocusInset';
	import { attachRecordMap, type RecordHoverHit } from './recordMapLayers';
	import { attachCorridorMesh } from './corridorMeshLayer';
	import { attachPointColumnMesh } from './pointColumnLayer';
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
	const measuredPointColumns = $derived(
		pointLayer ? pointColumns(mapped, waitLayer ? 'waits' : 'stops', rampMode) : [],
	);
	const corridorMeshProfiles = $derived(
		!pointLayer && threeD && layer !== 'live'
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
		return attachRecordMap(map, features, (id) => (selectedId = id), {
			network,
			waits: waitLayer,
			corridorOverview: corridorOverviewIds !== undefined,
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
		return attachCorridorMesh(map, corridorMeshProfiles, colours);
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
</script>

{#snippet recordBody(stamp: Snippet | undefined)}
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
									onselect={() => (selectedId = mark.id)}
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
			{#if selectedView}
				<Button variant="ghost" size="sm" class="min-h-11" onclick={() => (selectedId = null)}
					>{tr('Back', 'Retour')}</Button
				>
				<h2>{selectedView.name}</h2>
				{#if selectedView.lineSubtitle}
					<p>{selectedView.lineSubtitle}</p>
				{/if}
				<p>{selectedView.statusLine}</p>
				{#if selectedView.sampleText}
					<p>{selectedView.sampleText}</p>
				{/if}
				{#if selectedView.approximateNote}
					<p>{selectedView.approximateNote}</p>
				{/if}
				{#each selectedView.detailLines as detailLine (detailLine.id)}
					<p>{detailLine.text}</p>
				{/each}
			{/if}
		</div>
		{#if selectedView?.recordLink}
			<a class="record-link text-primary underline" href={selectedView.recordLink.href}
				>{selectedView.recordLink.label}</a
			>
		{/if}
		{#if selectedView && selectedView.servingLines.length > 0}
			<ul aria-label={tr('Lines serving this segment', 'Lignes qui desservent ce segment')}>
				{#each selectedView.servingLines as servingLine (servingLine.id)}
					<li>
						<a class="record-link text-primary underline" href={servingLine.href}
							>{servingLine.label}</a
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

{@render children(layer === 'live' ? undefined : recordContent, answerView.headline)}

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
		overscroll-behavior: contain;
	}
	.results button {
		width: 100%;
		padding-inline: 0.25rem;
	}
</style>
