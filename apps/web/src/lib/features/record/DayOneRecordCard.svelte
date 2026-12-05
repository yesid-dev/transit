<script lang="ts">
	import { Button } from '@yesid/ui/button';
	import type { DayOneRecordNotice } from '#lib/site/dayOneRecord.ts';
	import RecordCard from './RecordCard.svelte';

	let { notice }: { notice: DayOneRecordNotice } = $props();
</script>

<!-- A city's first capture day: Record has no complete day yet. The card says when it will, and
     offers Live now on the page itself, so a phone reader need not open the controls sheet. -->
<div class="day-one-record" data-slot="day-one-record">
	<RecordCard title={notice.title} interactive={notice.live !== null}>
		<p data-slot="day-one-record-text">{notice.text}</p>
		{#if notice.live}
			<div class="day-one-record-action">
				<Button
					href={notice.live.href}
					variant="default"
					size="cta-sm"
					wrap
					class="min-h-11 max-w-full"
					data-slot="day-one-live-link">{notice.live.label}</Button
				>
			</div>
		{/if}
	</RecordCard>
</div>

<style>
	.day-one-record {
		margin-block-start: var(--space-card-gap);
	}
	.day-one-record p {
		margin: 0;
	}
	.day-one-record-action {
		margin-block-start: var(--space-card-gap);
	}
</style>
