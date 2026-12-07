<script lang="ts">
	import type { Ready } from '#lib/site/ready.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { loadLineRecord } from '#lib/server/lineRecord.ts';
	import { recordStamp } from '#lib/site/presenter.ts';
	import { recordOutcomeReader } from '../record/recordOutcomeReader.ts';
	import LineRecordSchedule from './LineRecordSchedule.svelte';

	let {
		record,
		locale,
		url,
		headsigns,
	}: {
		record: Ready<ReturnType<typeof loadLineRecord>>;
		locale: Locale;
		url: URL;
		headsigns: Record<number, string>;
	} = $props();

	const frequencyAnswer = $derived(
		record.sections.find(({ section }) => section === 'frequency')!.answer,
	);
	const boundariesAnswer = $derived(
		record.sections.find(({ section }) => section === 'boundaries')!.answer,
	);
	const stamp = $derived({ kind: 'record' as const, label: recordStamp(record.period, locale) });
	const readings = recordOutcomeReader();
</script>

<div id="schedule" class="min-w-0">
	{#snippet loading(answer: typeof frequencyAnswer)}
		<LineRecordSchedule
			{locale}
			{stamp}
			{headsigns}
			direction={record.direction}
			directionalFrequency={null}
			pending={{ answer }}
		/>
	{/snippet}
	{#await frequencyAnswer}
		{@render loading(frequencyAnswer)}
	{:then frequency}
		{#await boundariesAnswer}
			{@render loading(boundariesAnswer)}
		{:then boundaries}
			{@const outcomes = [readings.outcome(frequency), readings.outcome(boundaries)]}
			{@const retry = outcomes.flatMap((outcome) =>
				outcome.kind === 'unavailable' && outcome.retry ? [outcome.retry] : [],
			)}
			{@const planned = readings.answer(frequency)}
			{@const edges = readings.answer(boundaries)}
			<LineRecordSchedule
				frequency={planned && planned.form === 'measure' ? planned : undefined}
				boundaries={edges && edges.form === 'series' ? edges : undefined}
				{locale}
				{stamp}
				{headsigns}
				direction={record.direction}
				directionalFrequency={record.directionalFrequency}
				day={url.searchParams.get('dayType') ?? url.searchParams.get('day_type')}
				unavailable={outcomes.some(({ kind }) => kind === 'unavailable')}
				pending={outcomes.some(({ kind }) => kind === 'busy') ? { busy: true } : undefined}
				retry={retry.length ? () => retry.forEach((read) => read()) : undefined}
			/>
		{/await}
	{/await}
</div>
