<script lang="ts">
	import {
		ChartAxis,
		ChartDetails,
		ChartFrame,
		ChartLegend,
		ChartLineSeries,
	} from '@yesid/ui/chart';
	import ChartPlotTargets from '#lib/components/dataviz/chart/ChartPlotTargets.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { MissingDataAnswer } from '#lib/server/engine.ts';
	import RecordDataTable, { type RecordTableRow } from '../record/RecordDataTable.svelte';
	import RecordChartToggle from '../record/charts/RecordChartToggle.svelte';
	import { choose } from '../record/recordText.ts';
	import { missingDataTrend } from './missingAndGpsText.ts';

	let {
		answer,
		locale,
		id = 'missing-data-trend',
	}: {
		answer: MissingDataAnswer;
		locale: Locale;
		id?: string;
	} = $props();

	let table = $state(false);
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const trend = $derived(missingDataTrend(answer, locale));
	const heading = $derived(
		trend?.granularity === 'week'
			? t('Weekly missing-data trend', 'Tendance hebdomadaire des données manquantes')
			: t('Daily missing-data trend', 'Tendance quotidienne des données manquantes'),
	);
	const busSilentLabel = $derived(t('Vehicle reported nothing', 'Véhicule muet'));
	const feedDownLabel = $derived(t('Feed was down', 'Flux indisponible'));
	const totalMissingLabel = $derived(t('Total missing', 'Total manquant'));
	const hoursLabel = $derived(t('Hours covered', 'Heures couvertes'));
	type TrendRow = RecordTableRow & {
		hours: string;
		busSilent: string;
		feedDown: string;
		totalMissing: string;
	};
</script>

{#snippet hoursCell(row: TrendRow)}{row.hours}{/snippet}
{#snippet busSilentCell(row: TrendRow)}{row.busSilent}{/snippet}
{#snippet feedDownCell(row: TrendRow)}{row.feedDown}{/snippet}
{#snippet totalMissingCell(row: TrendRow)}{row.totalMissing}{/snippet}

{#if trend}
	<div class="mt-4 grid min-w-0 gap-2">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h3 class="text-subheading font-semibold">{heading}</h3>
			<RecordChartToggle {locale} controls={id} bind:table />
		</div>
		<div {id} class="min-w-0">
			{#if table}
				<RecordDataTable
					{locale}
					title={heading}
					rowHeader={trend.granularity === 'week'
						? t('Service week', 'Semaine de service')
						: t('Service date', 'Date de service')}
					rows={trend.tableRows}
					columns={[
						{ key: 'busSilent', header: busSilentLabel, numeric: true, cell: busSilentCell },
						{ key: 'feedDown', header: feedDownLabel, numeric: true, cell: feedDownCell },
						{
							key: 'totalMissing',
							header: totalMissingLabel,
							numeric: true,
							cell: totalMissingCell,
						},
						{ key: 'hours', header: hoursLabel, numeric: true, cell: hoursCell },
					]}
					value="totalMissing"
					pageSize={trend.tableRows.length > 12 ? 12 : undefined}
				/>
			{:else}
				<ChartDetails label={heading} readings={trend.readings}>
					<ChartFrame label={heading} xDomain={trend.xDomain} yDomain={trend.yDomain}>
						{#snippet children(plot)}
							<ChartAxis {plot} axis="x" ticks={trend.ticks} />
							<ChartAxis {plot} axis="y" ticks={trend.yTicks} />
							<ChartLineSeries {plot} points={trend.busSilent} />
							<ChartLineSeries {plot} points={trend.feedDown} reference />
							<ChartPlotTargets {plot} positions={trend.busSilent.map(({ x }) => x)} />
						{/snippet}
						{#snippet legend()}
							<ChartLegend
								label={heading}
								items={[
									{ kind: 'line', label: busSilentLabel },
									{ kind: 'reference', label: feedDownLabel },
								]}
							/>
						{/snippet}
					</ChartFrame>
				</ChartDetails>
			{/if}
		</div>
	</div>
{/if}
