<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import LoadingSpinner from '#lib/components/edge/LoadingSpinner.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { Awaitable } from '#lib/site/ready.ts';
	import { getRecordPatience } from './recordPatience.ts';
	import { cardWaitingWords, STILL_CALCULATING_MS, type RecordWaiting } from './recordWaiting.ts';
	import RecordSkeleton from './RecordSkeleton.svelte';

	let {
		locale,
		live = false,
		liveAnswer = false,
		fullWidthContext = false,
		busy = false,
		answer,
		shape,
		skeleton,
	}: {
		locale: Locale;
		/** Marks a live-data waiting card so its immediate label names live data. */
		live?: boolean;
		/** Live answers show a stamp and two actions without a Record evidence row. */
		liveAnswer?: boolean;
		fullWidthContext?: boolean;
		busy?: boolean;
		answer?: Awaitable<{ kind: string }>;
		/** The final shape of the card body. Without one, the loading line stands on its own. */
		shape?: RecordWaiting;
		/** A caller can supply a skeleton for a layout with no shared shape. */
		skeleton?: Snippet;
	} = $props();
	// An answer says its waiting words on its own evidence line, where "Counted: …" will be, so
	// the settled answer is exactly as tall as its placeholder.
	const answerShape = $derived(
		!skeleton && (typeof shape === 'string' ? shape : shape?.shape) === 'answer',
	);
	// A Live answer has no evidence line, so its words keep the foot line.
	const inlineWords = $derived(answerShape && !liveAnswer);
	const isLive = $derived(live || liveAnswer);
	const register = getRecordPatience();
	let late = $state(false);
	onMount(() => {
		const timer = setTimeout(() => (late = true), STILL_CALCULATING_MS);
		return () => clearTimeout(timer);
	});
	onMount(() => {
		const release = register?.(busy);
		if (!release) return;
		let done = false;
		function finish(success?: boolean) {
			if (done) return;
			done = true;
			release?.(success);
		}
		if (answer !== undefined)
			void Promise.resolve(answer).then(
				(result) => finish(result.kind === 'answer'),
				() => finish(false),
			);
		// An await block may unmount before the promise's other listeners have run.
		return () => queueMicrotask(finish);
	});
	// Waiting, slow and busy share one skeleton and reserved line; only these words escalate.
	const words = $derived(
		busy
			? cardWaitingWords.busy[locale]
			: late
				? cardWaitingWords.still[locale]
				: isLive
					? cardWaitingWords.loadingLive[locale]
					: cardWaitingWords.loading[locale],
	);
</script>

<!-- The shape, then a foot line showing the spinner and loading copy from the first frame, so
     waiting cards feel clearly active and nothing moves when the copy escalates at 3 s.
     Screens with a RecordPatience region announce once for every card. -->
<div
	class="record-pending"
	class:plain-answer={!shape && !skeleton}
	aria-busy="true"
	data-record-pending={busy ? undefined : ''}
	data-record-busy={busy ? '' : undefined}
>
	{#snippet pendingWords()}
		<div
			class={inlineWords ? 'pending-evidence' : 'pending-words'}
			role={register ? undefined : 'status'}
			data-slot="record-pending-words"
		>
			<LoadingSpinner />
			<span>{words}</span>
		</div>
	{/snippet}
	{#if skeleton}
		{@render skeleton()}
	{:else if shape}
		<RecordSkeleton
			{shape}
			{liveAnswer}
			{fullWidthContext}
			answerStatus={inlineWords ? pendingWords : undefined}
		/>
	{/if}
	{#if !inlineWords}{@render pendingWords()}{/if}
</div>

<style>
	.record-pending {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-content: start;
		/* pendingFootRem.gap */
		gap: 0.5rem;
		min-inline-size: 0;
	}
	.pending-words {
		display: flex;
		align-items: flex-start;
		gap: 0.5rem;
		/* pendingFootRem.wide: one line of small text */
		min-block-size: 1.375rem;
		max-inline-size: var(--measure-body);
		margin: 0;
		font-size: var(--text-small);
		line-height: 1.375rem;
		color: var(--muted-foreground);
	}
	/* On the answer's evidence line the words read like "Counted: …" and take its height. */
	.pending-evidence {
		display: inline-flex;
		align-items: flex-start;
		gap: 0.5rem;
		min-inline-size: 0;
		font-size: var(--text-small);
		line-height: 1.375rem;
		color: var(--muted-foreground);
	}
	.pending-words :global([data-slot='loading-spinner']),
	.pending-evidence :global([data-slot='loading-spinner']) {
		margin-block-start: 0.25rem;
	}
	/* pendingFootRem.phone: the busy sentence takes two lines on a phone. */
	@media (max-width: 39.999rem) {
		.pending-words {
			min-block-size: 2.75rem;
		}
	}
	/* Older answer slots participate before they opt into a specific skeleton. */
	:global([data-slot='screen-answer']) > .plain-answer {
		min-block-size: 15rem;
	}
	@media (max-width: 39.999rem) {
		:global([data-slot='screen-answer']) > .plain-answer {
			min-block-size: 18.5rem;
		}
	}
	/* On a desktop an answer is two rows: the figure with its stamp and actions, then one context line. */
	@media (min-width: 80rem) {
		:global([data-slot='screen-answer']) > .plain-answer {
			min-block-size: 7rem;
		}
	}
</style>
