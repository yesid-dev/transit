<script lang="ts" generics="A, M = A">
	import type { Snippet } from 'svelte';
	import type { StampProps } from '@yesid/ui/brand';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { EngineResult } from '#lib/server/engine.ts';
	import { recordAvailabilityReader } from '#lib/site/dayOneRecordContext.ts';
	import type { Awaitable } from '#lib/site/ready.ts';
	import RecordAnswer from './RecordAnswer.svelte';
	import RecordPending from './RecordPending.svelte';
	import RecordUnavailable from './RecordUnavailable.svelte';
	import StateMark from './StateMark.svelte';
	import {
		gapMark,
		measuredMark,
		recordOutcome,
		type MeasuredOutcome,
		type RecordAvailability,
		type RecordConnection,
		type RecordGapOutcome,
	} from './recordOutcome.ts';
	import type { RecordState } from './recordStates.ts';
	import { recordConnection } from './recordText.ts';
	import type { RecordWaiting } from './recordWaiting.ts';

	let {
		reading,
		locale,
		availability: chosenAvailability,
		measured,
		shape,
		waitFor,
		retry,
		slot,
		time,
		sentence,
		mark = (gap) => gapMark(gap.kind),
		gap,
		unavailable,
		restart = false,
		none,
		noRecordYet,
		children,
	}: {
		/** The reading as the page sent it; null or undefined when the screen asked no question. */
		reading: Awaitable<EngineResult<A>> | null | undefined;
		locale: Locale;
		/** Defaults to the city's availability, read from the screen title's Day-1 decision. */
		availability?: RecordAvailability;
		measured?: (answer: A) => M | null | undefined;
		/** The final shape of the answer, held while the reading waits. */
		shape?: RecordWaiting;
		/** The reading the screen's patience region follows, so it hears when the answer arrives. */
		waitFor?: Awaitable<{ kind: string }>;
		retry?: () => void;
		/** Wraps each shared state in `<div data-slot={slot}>`; a screen's own snippets wrap themselves. */
		slot?: string;
		/** The Record stamp beside a gap's sentence. */
		time?: StampProps;
		/** The screen's sentence for a gap; without one the gap shows its state mark alone. */
		sentence?: (gap: RecordGapOutcome<A>) => string;
		/** The state mark of a gap, when the screen words it more precisely than the gap itself. */
		mark?: (gap: RecordGapOutcome<A>) => RecordState;
		/** Replaces the shared gap answer when the screen adds its own facts about the gap. */
		gap?: Snippet<[RecordGapOutcome<A>]>;
		/** Replaces the shared sentence when the screen words an unanswered reading its own way. */
		unavailable?: Snippet<[RecordConnection]>;
		/** Starts the waiting card afresh for each new reading, so its patience restarts with it. */
		restart?: boolean;
		/** What the screen shows when it asked no question, such as before a date is chosen. */
		none?: Snippet;
		/** Shown on Day 1; by default nothing, since the screen title already explains it once. */
		noRecordYet?: Snippet;
		/** The measured answer, drawn by the screen. */
		children?: Snippet<[M, MeasuredOutcome<M>]>;
	} = $props();

	const readAvailability = recordAvailabilityReader();
	const availability = $derived(chosenAvailability ?? readAvailability());
	const before = $derived(recordOutcome<A, M>(null, { availability }));
</script>

{#snippet framed(content: Snippet)}
	{#if slot}<div data-slot={slot}>{@render content()}</div>{:else}{@render content()}{/if}
{/snippet}

{#if before.kind === 'no_record_yet'}
	{@render noRecordYet?.()}
{:else if reading == null}
	{@render none?.()}
{:else}
	{#await reading}
		{#snippet pending()}
			{#if restart}
				{#key reading}<RecordPending {locale} {shape} answer={waitFor} />{/key}
			{:else}
				<RecordPending {locale} {shape} answer={waitFor} />
			{/if}
		{/snippet}
		{@render framed(pending)}
	{:then result}
		{@const outcome = recordOutcome(result, { availability, measured })}
		{#if outcome.kind === 'measured'}
			{#if children}{@render children(outcome.answer, outcome)}{:else}<StateMark
					state={measuredMark(outcome.answer)}
					{locale}
				/>{/if}
		{:else if outcome.kind === 'busy'}
			{#snippet busy()}<RecordPending {locale} busy {shape} />{/snippet}
			{@render framed(busy)}
		{:else if outcome.kind === 'unavailable'}
			{#snippet unanswered()}
				{#if unavailable && outcome.kind === 'unavailable'}
					{@render unavailable(outcome.connection)}
				{:else if outcome.kind === 'unavailable' && outcome.connection === 'unconfigured'}
					<p>{recordConnection.unconfigured[locale]}</p>
				{:else}
					<RecordUnavailable
						{locale}
						retry={retry ?? (outcome.kind === 'unavailable' ? outcome.retry : undefined)}
					/>
				{/if}
			{/snippet}
			{@render framed(unanswered)}
		{:else if outcome.kind === 'not_measured' || outcome.kind === 'not_published' || outcome.kind === 'not_tracked'}
			{#if gap}
				{@render gap(outcome)}
			{:else}
				{@const missing = outcome}
				{#snippet answered()}
					{#if sentence}
						<RecordAnswer
							{locale}
							value={null}
							state={mark(missing)}
							sentence={sentence(missing)}
							{time}
						/>
					{:else}
						<StateMark state={mark(missing)} {locale} />
					{/if}
				{/snippet}
				{@render framed(answered)}
			{/if}
		{/if}
	{/await}
{/if}
