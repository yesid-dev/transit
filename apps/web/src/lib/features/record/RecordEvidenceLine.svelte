<script lang="ts">
	let {
		sample,
		note,
	}: {
		sample?: string | null;
		note?: string | null;
	} = $props();
</script>

{#if sample || note}
	<div
		class="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 font-body text-small text-muted-foreground tabular-nums"
	>
		{#if sample}<span>{sample}</span>{/if}
		{#if note}<span class="ms-auto text-end">{note}</span>{/if}
	</div>
{/if}
