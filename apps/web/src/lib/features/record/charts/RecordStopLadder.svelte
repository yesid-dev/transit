<script lang="ts">
	import { ChartDetails } from '@yesid/ui/chart';
	import StopLadder, {
		type StopLadderProps,
	} from '#lib/components/dataviz/chart/StopLadder.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { timingPointText, type RecordLadderStop } from './recordCharts.ts';

	let {
		locale,
		...props
	}: Omit<StopLadderProps, 'stops'> & {
		locale: Locale;
		stops: readonly RecordLadderStop[];
	} = $props();
	const stops = $derived(
		props.stops.map((stop) => ({
			...stop,
			timingPoint: stop.timepoint ?? stop.timingPoint,
		})),
	);
	const timingPoint = $derived(timingPointText(locale));
	const readings = $derived(
		stops.map((stop) => ({
			key: stop.id,
			heading: stop.name,
			rows: [
				{ label: props.columns.value, value: stop.state ?? stop.valueLabel },
				...(stop.timingPoint ? [{ label: '', value: timingPoint }] : []),
				...(stop.sample ? [{ label: '', value: stop.sample }] : []),
			],
		})),
	);
</script>

<div class="record-stop-ladder">
	<ChartDetails label={props.label} {readings} targets="[data-slot='stop-ladder'] li">
		<StopLadder {...props} {stops} />
	</ChartDetails>
	{#if stops.some(({ timingPoint }) => timingPoint)}
		<p class="mt-2 text-small text-muted-foreground">
			{locale === 'fr'
				? 'Les grands anneaux indiquent les points de régulation prévus à l’horaire. Les véhicules en avance y attendent l’heure prévue.'
				: 'Larger rings mark scheduled timing points. Vehicles that arrive early wait there until the scheduled time.'}
		</p>
	{/if}
</div>

<style>
	.record-stop-ladder :global([data-slot='stop-ladder'] .point) {
		box-sizing: border-box;
		inline-size: 9px;
		block-size: 9px;
		inset-inline-start: calc(-4.5px - 1px);
	}

	.record-stop-ladder :global([data-slot='stop-ladder'] [data-timing-point] .point) {
		inline-size: 15px;
		block-size: 15px;
		inset-inline-start: calc(-7.5px - 1px);
		border: 3px solid var(--foreground);
		scale: none;
	}

	@media (forced-colors: active) {
		.record-stop-ladder :global([data-slot='stop-ladder'] .point),
		.record-stop-ladder :global([data-slot='stop-ladder'] [data-timing-point] .point) {
			border-color: CanvasText;
			background: Canvas;
		}
	}
</style>
