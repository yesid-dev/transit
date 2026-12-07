<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import type { StampProps } from '@yesid/ui/brand';
	import type { Snippet } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type {
		EngineResult,
		RecordAnswer,
		RecordMeasure,
		RecordSeries,
	} from '#lib/server/engine.ts';
	import { countedUnit } from '#lib/site/presenter.ts';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import WaitingFoot from '../home/WaitingFoot.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import { skeletonBlockSize, type RecordWaiting } from '../record/recordWaiting.ts';
	import { countedRecordDays, lastGoodNote, recordConnection } from '../record/recordText.ts';
	import { answered } from '../record/recordOutcome.ts';
	import { recordOutcomeReader } from '../record/recordOutcomeReader.ts';

	let {
		answer,
		title,
		locale,
		stamp,
		reading,
		control,
		id,
		fill = false,
		interactive = false,
		waiting,
		compactWhenSettled = false,
		more,
		after,
		foot = true,
	}: {
		answer: Awaitable<EngineResult<RecordAnswer>>;
		title: string;
		locale: Locale;
		stamp: StampProps;
		reading: Snippet<[RecordMeasure | RecordSeries]>;
		control?: Snippet;
		id: string;
		fill?: boolean;
		interactive?: boolean;
		/** The body's final shape, drawn while it waits or the engine is busy, and kept as its least
		    height when it ends in a short honest state. */
		waiting: RecordWaiting;
		compactWhenSettled?: boolean;
		/** More of the final shape under the first one, for a card in two parts. */
		more?: RecordWaiting;
		/** Parts of the card that need no answer from this reading, drawn from the first frame. */
		after?: Snippet;
		/** False when the agency publishes nothing to count: no counted-readings foot then. */
		foot?: boolean;
	} = $props();
	const reserved = $derived(skeletonBlockSize(waiting));
	const readings = recordOutcomeReader();
	/** The reading's answer, when it is one this card draws (a ranking is not). */
	function drawn(result: EngineResult<RecordAnswer>) {
		const answer = readings.answer(result);
		return answer?.form === 'measure' || answer?.form === 'series' ? answer : null;
	}

	function sample(result: RecordMeasure | RecordSeries) {
		const values = (key: string) => {
			if (result.form !== 'series') return result.evidence.counts[key] ?? null;
			const counts = result.cells.flatMap((cell) => cell.evidence.counts[key] ?? []);
			return counts.length ? counts.reduce((sum, count) => sum + count, 0) : null;
		};
		const events = values('classified');
		const trips = values('eligible');
		const readings = values('occupancy_readings');
		const counted = [
			events != null ? countedUnit(events, 'event', locale) : null,
			trips != null ? countedUnit(trips, 'trip', locale) : null,
			readings != null ? countedUnit(readings, 'reading', locale) : null,
		].filter(Boolean);
		// A foot says what was counted over the days; the days alone say nothing.
		if (!counted.length) return null;
		return [...counted, countedRecordDays(result.evidence, locale)].filter(Boolean).join(', ');
	}
</script>

<section {id} class="grid min-w-0">
	<RecordCard {title} {stamp} stampRule {fill} interactive={interactive || !!control}>
		<!-- The reading keeps its waiting height when it ends in a short state; what follows it stays put. -->
		<div
			class="reading"
			class:fill
			style:min-block-size={compactWhenSettled ? undefined : reserved}
		>
			{#await answer}
				{#key answer}<RecordPending {locale} {answer} shape={waiting} />{/key}
				{#if more}<RecordSkeleton shape={more} />{/if}
			{:then result}
				{@const outcome = readings.outcome(result)}
				{@const arrived = answered(outcome)}
				{#if outcome.kind === 'busy'}<RecordPending {locale} busy shape={waiting} />
					{#if more}<RecordSkeleton shape={more} />{/if}
				{:else if outcome.kind === 'unavailable'}<p>{recordConnection.unreachable[locale]}</p>
				{:else if arrived && (arrived.answer.form === 'measure' || arrived.answer.form === 'series')}
					{@render reading(arrived.answer)}
					{#if arrived.lastGood}<p>{lastGoodNote[locale]}</p>{/if}
				{/if}
			{/await}
		</div>
		{@render after?.()}
		{#snippet evidence()}
			{#await answer}<WaitingFoot />{:then result}
				{@const counted = drawn(result)}
				{#if foot && counted}
					<RecordEvidenceLine evidence={counted.evidence} sample={sample(counted)} {locale} />
				{/if}
			{/await}
		{/snippet}
		{#snippet toggle()}
			{#await answer then result}
				{#if drawn(result)}
					{#if control}{@render control()}{/if}
				{/if}
			{/await}
		{/snippet}
	</RecordCard>
</section>

<style>
	.reading {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-content: start;
		min-inline-size: 0;
	}
	.reading.fill {
		display: flex;
		flex: 1;
		flex-direction: column;
	}
</style>
