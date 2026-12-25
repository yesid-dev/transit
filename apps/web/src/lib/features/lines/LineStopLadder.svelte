<script lang="ts">
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import RecordStopLadder from '#lib/features/record/charts/RecordStopLadder.svelte';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import PhoneSwitch from '#lib/features/record/PhoneSwitch.svelte';
	import { LADDER_CAP } from '../record/recordWaiting.ts';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { choose } from '#lib/features/record/recordText.ts';
	import {
		stopLadderChart,
		chartState,
		timingPointText,
	} from '#lib/features/record/charts/recordCharts.ts';
	import type { RecordSeries } from '#lib/server/engine.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { countedUnit, minuteReading, showAllStops } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { routeFor } from '#lib/nav/index.ts';
	import { delayBuilds } from './lineRecordText.ts';
	import LineReadingTable from './LineReadingTable.svelte';

	let {
		series,
		title,
		locale,
		headsigns,
		stopNames,
		stopCodes,
		stopTimepoints,
		pinned,
		city,
		table,
	}: {
		series: RecordSeries;
		title: string;
		locale: Locale;
		headsigns: Record<number, string>;
		stopNames: Record<string, string>;
		stopCodes: Record<string, string>;
		stopTimepoints?: Record<string, boolean>;
		pinned: URL;
		city: string;
		table: boolean;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const { directionLabel } = transitDisplay();
	const ids = $derived([...new Set(series.cells.map(({ key }) => String(key.direction)))].sort());
	const options = $derived(
		ids.map((id) => ({ key: id, label: directionLabel(id, headsigns, locale) })),
	);
	let selected = $state<string>();
	const direction = $derived(selected && ids.includes(selected) ? selected : ids[0]);
	const rows = $derived(
		series.cells
			.filter(({ key }) => String(key.direction) === direction)
			.toSorted((a, b) => Number(a.key.stop_sequence) - Number(b.key.stop_sequence)),
	);
	const reading = $derived(
		stopLadderChart({ ...series, cells: rows }, title, locale, (id) => {
			const knownName = Object.hasOwn(stopNames, id) ? stopNames[id] : undefined;
			return {
				name: knownName ? stopDisplayName(knownName) : id,
				code: Object.hasOwn(stopCodes, id) ? stopCodes[id] : undefined,
				timingPoint:
					stopTimepoints && Object.hasOwn(stopTimepoints, id) ? stopTimepoints[id] : undefined,
				href: knownName
					? carryFrameState(localizeHref(routeFor({ kind: 'stop', id }), locale, city), pinned)
					: undefined,
			};
		}),
	);
	const threshold = { value: 300, label: t('5 minutes late', '5 minutes de retard') };
	const stretch = $derived(delayBuilds(rows));
	const from = $derived(stretch ? reading.props.stops[stretch.from] : undefined);
	const to = $derived(stretch ? reading.props.stops[stretch.to] : undefined);
	const highlight = $derived(
		from && to
			? { fromId: from.id, toId: to.id, label: t('Where delay builds', 'Où le retard augmente') }
			: undefined,
	);
	const peak = $derived(
		reading.props.stops.reduce<(typeof reading.props.stops)[number] | undefined>(
			(highest, stop) =>
				stop.value != null && (highest?.value == null || stop.value > highest.value)
					? stop
					: highest,
			undefined,
		),
	);
	/** On a phone: the first stop, where delay builds (or the highest delay) and the last stop. */
	const short = $derived.by(() => {
		const stops = reading.props.stops;
		const middle = to ?? peak;
		const picks = [stops[0], middle, stops.at(-1)].filter((stop) => stop !== undefined);
		return picks.filter((stop, index) => picks.findIndex(({ id }) => id === stop.id) === index);
	});
	/**
	 * The first stop of the collapsed ladder: the line's start, unless the sentence above names a
	 * stretch past the cap; then the window that ends at its last stop, so the named stretch is drawn.
	 */
	function cappedStart(count: number, named: { from: number; to: number } | null | undefined) {
		if (!named || named.to < LADDER_CAP) return 0;
		return Math.max(0, Math.min(named.to - LADDER_CAP + 1, count - LADDER_CAP));
	}
	let showAll = $state(false);
	$effect(() => {
		void direction;
		showAll = false;
	});
	const ladderMax = $derived(Math.max(threshold.value, reading.props.max));
</script>

{#snippet showAllButton()}
	<Button
		class="mt-3 min-h-11"
		variant="outline"
		size="sm"
		aria-expanded="false"
		aria-controls="line-stop-ladder"
		onclick={() => (showAll = true)}
	>
		{showAllStops(reading.props.stops.length, locale)}
	</Button>
{/snippet}

{#snippet fullLadder()}
	{@const capped = !showAll && reading.props.stops.length > LADDER_CAP}
	{@const start = capped ? cappedStart(reading.props.stops.length, stretch) : 0}
	{@const shown = capped
		? reading.props.stops.slice(start, start + LADDER_CAP)
		: reading.props.stops}
	<RecordStopLadder
		{...reading.props}
		{locale}
		stops={shown}
		max={ladderMax}
		{threshold}
		highlight={highlight && shown.some((stop) => stop.id === highlight.toId)
			? highlight
			: undefined}
	/>
	{#if capped}{@render showAllButton()}{/if}
{/snippet}

{#if stretch && from && to}
	{@const stops = countedUnit(stretch.to - stretch.from + 1, 'stop', locale)}
	<p class="mb-3">
		{t(
			`Median delay rises by ${minuteReading(stretch.seconds / 60, locale)} over ${stops} between ${from.name} and ${to.name}.`,
			`Le retard médian augmente de ${minuteReading(stretch.seconds / 60, locale)} sur ${stops} entre ${from.name} et ${to.name}.`,
		)}
	</p>
{:else if peak}
	<p class="mb-3">
		{t(
			`The highest measured median delay was at ${peak.name} (${peak.valueLabel}).`,
			`Le retard médian mesuré le plus élevé était à l’arrêt ${peak.name} (${peak.valueLabel}).`,
		)}
	</p>
{:else}
	<p class="mb-3"><StateMark state={chartState(series.state)} {locale} /></p>
{/if}
{#if options.length > 1 && direction}
	<div class="mb-3">
		<SegmentedChoice
			{options}
			value={direction}
			label={t('Stop ladder direction', 'Direction du profil des arrêts')}
			variant="fit-row"
			onSelect={(id) => (selected = id)}
		/>
	</div>
{/if}
<div id="line-stop-ladder">
	{#if table}
		{@const timingPoint = timingPointText(locale)}
		<LineReadingTable
			{title}
			{locale}
			headers={[reading.props.columns.stop, reading.props.columns.value]}
			rows={reading.props.stops.map((stop) => ({
				label: stop.name,
				detail: stop.timingPoint ? timingPoint : undefined,
				href: stop.href,
				values: [stop.valueLabel],
			}))}
		/>
	{:else if reading.props.stops.length > short.length && !showAll}
		<PhoneSwitch wide={fullLadder}>
			{#snippet narrow()}
				<RecordStopLadder {...reading.props} stops={short} max={ladderMax} {threshold} {locale} />
				{@render showAllButton()}
			{/snippet}
		</PhoneSwitch>
	{:else if reading.props.stops.length}
		{@render fullLadder()}
	{/if}
</div>
