<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import type { EngineResult } from '#lib/server/engine.ts';
	import RecordPending from './RecordPending.svelte';
	import RecordUnavailable from './RecordUnavailable.svelte';
	import StateMark from './StateMark.svelte';
	import { recordStateFor } from './recordStates.ts';
	import { recordConnection } from './recordText.ts';
	import type { RecordWaiting } from './recordWaiting.ts';

	let {
		result,
		locale,
		shape,
		retry,
	}: {
		result: EngineResult<unknown>;
		locale: Locale;
		shape?: RecordWaiting;
		retry?: () => void;
	} = $props();

	const answerState = $derived(
		result.kind === 'answer' &&
			result.answer &&
			typeof result.answer === 'object' &&
			'state' in result.answer &&
			typeof result.answer.state === 'string'
			? result.answer.state
			: undefined,
	);
</script>

{#if result.kind === 'busy'}
	<RecordPending {locale} busy {shape} />
{:else if result.kind === 'unreachable'}
	<RecordUnavailable {locale} retry={retry ?? result.retry} />
{:else if result.kind !== 'answer'}
	<p>{recordConnection[result.kind][locale]}</p>
{:else if answerState && answerState !== 'measured'}
	<StateMark state={recordStateFor(answerState)} {locale} />
{:else}
	<StateMark state="unknown" {locale} />
{/if}
