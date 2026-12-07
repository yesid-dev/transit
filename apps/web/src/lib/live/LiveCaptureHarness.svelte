<script lang="ts">
	import type { CityId } from '#lib/schemas/types.ts';
	import type { CaptureSnapshot } from './captureSnapshot.ts';
	import LiveCapture from './LiveCapture.svelte';

	let { city, capture }: { city: CityId; capture: Promise<CaptureSnapshot | null> } = $props();
</script>

<LiveCapture {city} {capture}>
	{#snippet pending()}<p>pending</p>{/snippet}
	{#snippet children(snapshot, _now, refreshed)}
		<p data-testid="state">{refreshed ? 'refreshed' : 'seed'}:{snapshot?.published_at ?? 'none'}</p>
	{/snippet}
</LiveCapture>
