<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import { frameSurfaceRailContext, type RegisterFrameSurfaceRail } from '../shellContext.ts';

	let { record }: { record: { selection: { kind: string } } } = $props();
	const { kind } = $derived(record.selection);
	const register = getContext<RegisterFrameSurfaceRail>(frameSurfaceRailContext);
	$effect(() => untrack(() => register(controls, () => kind)));
</script>

{#snippet controls()}
	<p data-testid="lent-controls">{kind}</p>
{/snippet}

<h1>Ranking</h1>
