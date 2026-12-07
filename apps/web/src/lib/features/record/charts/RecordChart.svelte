<script lang="ts">
	import {
		ChartAxis,
		ChartBarSeries,
		ChartDetails,
		ChartFrame,
		ChartLegend,
		ChartLineSeries,
		SeverityHourGrid,
		type ChartPlot,
		type ChartPoint,
	} from '@yesid/ui/chart';
	import type { StopLadderStop } from '#lib/components/dataviz/chart/StopLadder.svelte';
	import ChartPlotTargets from '#lib/components/dataviz/chart/ChartPlotTargets.svelte';
	import { statusVar } from '#lib/components/dataviz/tokens.ts';
	import { SegmentedChoice, StatusMark } from '@yesid/ui/brand';
	import type { DataTableColumn } from '@yesid/ui/table';
	import { type Locale } from '#lib/i18n/index.ts';
	import type { DelayDistribution, RecordCell, RecordSeries } from '#lib/server/engine.ts';
	import { countedUnit, noHourObserved, tooFewHours } from '#lib/site/presenter.ts';
	import RecordDataTable from '../RecordDataTable.svelte';
	import { tally } from '../recordText.ts';
	import StateMark from '../StateMark.svelte';
	import RecordStopLadder from './RecordStopLadder.svelte';
	import RecordBandBar from './RecordBandBar.svelte';
	import {
		bandChart,
		chartState,
		histogramChart,
		hourChart,
		hourGridNote,
		hourGridEmpty,
		minimumSample,
		stopLadderChart,
		trendChart,
		trendBuckets,
		type TrendBucket,
	} from './recordCharts.ts';

	type Input =
		| { kind: 'bands'; answer: RecordCell }
		| { kind: 'hours'; answer: RecordSeries }
		| {
				kind: 'ladder';
				answer: RecordSeries;
				stop: (id: string) => Pick<StopLadderStop, 'name' | 'code' | 'href' | 'timingPoint'>;
				observed?: boolean;
		  }
		| {
				kind: 'histogram';
				answer: DelayDistribution;
				boundaries?: readonly [number, number];
		  }
		| { kind: 'trend'; answer: RecordSeries; network?: RecordSeries; stop?: boolean };

	let {
		input,
		title,
		locale,
		table = false,
		id,
		fill = false,
	}: {
		input: Input;
		title: string;
		locale: Locale;
		table?: boolean;
		id: string;
		fill?: boolean;
	} = $props();
	const bucketCopy = {
		en: { day: 'Day by day', week: 'Week by week', month: 'Month by month' },
		fr: { day: 'Jour par jour', week: 'Semaine par semaine', month: 'Mois par mois' },
	};
	let selectedBucket = $state<TrendBucket>('day');
	const buckets = $derived(input.kind === 'trend' ? trendBuckets(input.answer.evidence) : []);
	$effect(() => {
		if (!buckets.includes(selectedBucket)) selectedBucket = 'day';
	});
	const bucket = $derived(buckets.includes(selectedBucket) ? selectedBucket : 'day');
	const bucketOptions = $derived(buckets.map((key) => ({ key, label: bucketCopy[locale][key] })));
	const reading = $derived(
		input.kind === 'bands'
			? { kind: input.kind, ...bandChart(input.answer, title, locale) }
			: input.kind === 'hours'
				? { kind: input.kind, ...hourChart(input.answer, title, locale) }
				: input.kind === 'ladder'
					? {
							kind: input.kind,
							...stopLadderChart(input.answer, title, locale, input.stop, input.observed),
						}
					: input.kind === 'histogram'
						? {
								kind: input.kind,
								...histogramChart(input.answer, title, locale, input.boundaries),
							}
						: {
								kind: input.kind,
								...trendChart(input.answer, title, locale, input.network, input.stop, bucket),
							},
	);
	const hasTrendData = $derived(
		reading.kind === 'trend' &&
			(reading.props.points.some(({ y }) => y !== null) ||
				reading.props.reference.some(({ y }) => y !== null)),
	);
	const hasReferenceData = $derived(
		reading.kind === 'trend' && reading.props.reference.some(({ y }) => y !== null),
	);

	/**
	 * ChartLineSeries omits circle markers for reference lines, so an isolated measured day would
	 * produce a zero-length polyline. Expand any 1-point reference run into a short horizontal
	 * dashed mark centered on that day so the drawn reference always matches the legend.
	 */
	function referenceLinePoints(
		reference: readonly ChartPoint[],
		xDomain: readonly [number, number],
		plot: ChartPlot,
	): ChartPoint[] {
		if (reference.length === 1) {
			const only = reference[0];
			return only?.y != null ? xDomain.map((x) => ({ x, y: only.y })) : [];
		}
		const pxPerStep = Math.abs(plot.x(1) - plot.x(0));
		const halfSpan = pxPerStep > 0 ? Math.min(0.35, 20 / pxPerStep) : 0.25;
		const expanded: ChartPoint[] = [];
		let index = 0;
		while (index < reference.length) {
			if (reference[index]?.y == null) {
				expanded.push(reference[index]!);
				index += 1;
				continue;
			}
			const start = index;
			while (index < reference.length && reference[index]?.y != null) index += 1;
			if (index - start === 1) {
				const point = reference[start]!;
				const left = Math.max(xDomain[0], point.x - halfSpan);
				const right = Math.min(xDomain[1], point.x + halfSpan);
				if (expanded.length > 0 && expanded.at(-1)?.y !== null) {
					expanded.push({ x: Number.NaN, y: null });
				}
				expanded.push({ x: left, y: point.y }, { x: right, y: point.y });
				if (index < reference.length) expanded.push({ x: Number.NaN, y: null });
			} else {
				for (let i = start; i < index; i++) expanded.push(reference[i]!);
			}
		}
		return expanded;
	}
	const details = $derived(
		reading.table.rows.map((row, index) => ({
			key: row.id,
			heading: row.label,
			rows: [
				{ label: reading.table.columns.value, value: row.value },
				...(row.detail && reading.table.columns.detail
					? [{ label: reading.table.columns.detail, value: row.detail }]
					: []),
				...(reading.kind === 'trend' ? (reading.props.samples[index] ?? []) : []),
			],
		})),
	);
	/** An hour grid with no hour to judge says so once, with its count, and shows no grid. */
	const emptyHours = $derived.by(() => {
		const state = input.kind === 'hours' ? hourGridEmpty(input.answer) : null;
		if (input.kind !== 'hours' || state === null) return null;
		if (state === 'not_measured') return { state, text: noHourObserved(locale) };
		const total = input.answer.cells.reduce(
			(sum, cell) => sum + (cell.evidence.counts.classified ?? 0),
			0,
		);
		const minimum = minimumSample(input.answer, 'late') ?? null;
		return {
			state,
			text: tooFewHours(total, input.answer.evidence.days_included.length, minimum, locale),
		};
	});
	// A count stays in its own column; a stop-ladder detail belongs on the stop's row header.
	const tableRows = $derived(
		reading.table.rows.map(({ detail, ...row }) => ({
			...row,
			detail: reading.kind === 'ladder' ? detail : undefined,
			count: reading.kind === 'ladder' ? undefined : detail,
		})),
	);
	type Row = (typeof tableRows)[number];
	const columns = $derived<DataTableColumn<Row>[]>([
		{ key: 'value', header: reading.table.columns.value, numeric: true, cell: value },
		...(reading.table.columns.detail
			? [
					{
						key: 'detail',
						header: reading.table.columns.detail,
						numeric: true,
						cell: detail,
					},
				]
			: []),
	]);
</script>

{#snippet value(row: Row)}{row.value}{/snippet}
{#snippet detail(row: Row)}{row.count ?? ''}{/snippet}

<div {id} class="grid min-w-0 gap-2" class:grow={fill}>
	{#if bucketOptions.length > 1 && (hasTrendData || (table && reading.table.rows.length > 0))}
		<header class="min-w-0">
			<SegmentedChoice
				options={bucketOptions}
				value={bucket}
				label={locale === 'fr' ? 'Regroupement de la tendance' : 'Trend grouping'}
				variant="fit-row"
				onSelect={(key) => (selectedBucket = key)}
			/>
		</header>
	{/if}
	{#if emptyHours}
		<p><StateMark state={emptyHours.state} {locale} /> {emptyHours.text}</p>
	{:else if table && reading.table.rows.length}
		<RecordDataTable
			{locale}
			{title}
			rowHeader={reading.table.columns.label}
			{columns}
			rows={tableRows}
			value="value"
			scrollMinWidth="28rem"
			pageSize={reading.table.pageSize && reading.table.rows.length > reading.table.pageSize
				? reading.table.pageSize
				: undefined}
			phone={{ line: (row) => row.count ?? row.detail ?? null }}
		/>
	{:else if reading.kind === 'bands'}
		<RecordBandBar {...reading.props}>
			{#snippet absent()}<StateMark state={chartState(input.answer.state)} {locale} />{/snippet}
		</RecordBandBar>
	{:else if reading.kind === 'ladder'}
		<RecordStopLadder {...reading.props} {locale} />
	{:else if reading.kind === 'hours'}
		{#if reading.props.columns.length}
			<SeverityHourGrid
				{...reading.props}
				readings={details}
				scrollCue={locale === 'fr'
					? 'Faites défiler de côté pour voir toutes les heures.'
					: 'Scroll sideways to see all hours.'}
			/>
			{#if input.kind === 'hours'}
				<p class="text-small text-muted-foreground">{hourGridNote(input.answer, locale)}</p>
			{/if}
		{:else}
			<StateMark state={chartState(input.answer.state)} {locale} />
		{/if}
	{:else if reading.kind === 'histogram'}
		{#if reading.props.points.length}
			<div class="flex flex-wrap justify-between gap-x-2 gap-y-1 text-small">
				{#each reading.props.bands as band (band.status)}
					<StatusMark status={band.status} label={band.label} />
				{/each}
			</div>
			<ChartDetails label={title} readings={details}>
				<ChartFrame
					class="sm:min-h-96"
					label={reading.props.label}
					xDomain={reading.props.xDomain}
					yDomain={reading.props.yDomain}
				>
					{#snippet children(plot)}
						<ChartAxis
							{plot}
							axis="y"
							ticks={plot.left < 2.5 * plot.unit
								? reading.props.yTicks.map((tick) =>
										tick.value === 0 ? tick : { ...tick, label: tick.label.replace(/\s*%$/u, '') },
									)
								: reading.props.yTicks}
						/>
						<ChartAxis {plot} axis="x" ticks={reading.props.ticks} />
						{@const [early, late] = reading.props.boundaries}
						{#each reading.props.bands as band (band.status)}
							<g style:--foreground={statusVar(band.status)}>
								<ChartBarSeries
									{plot}
									points={reading.props.points.filter(
										({ x }) =>
											(x < early ? 'early' : x > late ? 'late' : 'on_time') === band.status,
									)}
									bandWidth={1}
								/>
							</g>
						{/each}
						{#each reading.props.boundaries as x (x)}
							<ChartLineSeries
								{plot}
								points={reading.props.yDomain.map((y) => ({ x, y }))}
								reference
							/>
						{/each}
						<ChartPlotTargets {plot} positions={reading.props.points.map(({ x }) => x)} />
					{/snippet}
					{#snippet legend()}
						<p class="text-right text-small text-muted-foreground">{reading.props.axis}</p>
					{/snippet}
				</ChartFrame>
			</ChartDetails>
		{:else}
			<StateMark state={chartState(input.answer.state)} {locale} />
			{#if input.kind === 'histogram' && input.answer.state === 'too_few_to_judge'}
				{@const observed = input.answer.evidence.counts.classified}
				{@const minimum = input.answer.info?.[0]?.minimum_sample}
				{#if observed != null && minimum != null}
					<p class="text-small text-muted-foreground">
						{countedUnit(observed, 'event', locale)} · minimum {tally(minimum, locale)}
					</p>
				{/if}
			{/if}
		{/if}
	{:else if hasTrendData}
		<ChartDetails label={title} readings={details}>
			<ChartFrame
				label={reading.props.label}
				xDomain={reading.props.xDomain}
				yDomain={reading.props.yDomain}
			>
				{#snippet children(plot)}
					<ChartAxis {plot} axis="x" ticks={reading.props.ticks} />
					<ChartAxis {plot} axis="y" ticks={reading.props.yTicks} />
					{#if reading.props.last}
						<ChartLineSeries {plot} points={reading.props.points} />
					{/if}
					{#if hasReferenceData}
						<ChartLineSeries
							{plot}
							points={referenceLinePoints(reading.props.reference, reading.props.xDomain, plot)}
							reference
						/>
					{/if}
					{#if reading.props.last}
						{@const last = reading.props.last}
						{@const lastIndex = reading.props.points.findIndex(({ x }) => x === last.x)}
						{@const previous = reading.props.points[lastIndex - 1]?.y}
						{@const pointY = plot.y(last.y)}
						{@const below =
							pointY < plot.top + plot.unit ||
							(previous != null && previous > last.y && pointY + plot.unit <= plot.bottom)}
						<text
							class="trend-end"
							x={Math.min(plot.right, plot.x(last.x) + plot.unit * 0.4)}
							y={below ? pointY + plot.unit : pointY - plot.unit * 0.4}
							text-anchor="end">{last.label}</text
						>
					{/if}
					<ChartPlotTargets {plot} positions={reading.props.points.map(({ x }) => x)} />
				{/snippet}
				{#snippet legend()}
					<ChartLegend
						label={title}
						items={[
							...(reading.props.last
								? [{ kind: 'line' as const, label: reading.table.columns.value }]
								: []),
							...(reading.table.columns.detail && hasReferenceData
								? [{ kind: 'reference' as const, label: reading.table.columns.detail }]
								: []),
						]}
					/>
				{/snippet}
			</ChartFrame>
		</ChartDetails>
	{:else}
		<StateMark state={chartState(input.answer.state)} {locale} />
	{/if}
	{#if reading.kind === 'trend' && reading.props.gapNote}
		<p class="text-small text-muted-foreground">{reading.props.gapNote}</p>
	{/if}
</div>

<style>
	/* A halo in the card colour keeps a gridline or the line itself from striking through it. */
	.trend-end {
		fill: var(--foreground);
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		paint-order: stroke;
		stroke: var(--card);
		stroke-width: 4px;
		stroke-linejoin: round;
	}
</style>
