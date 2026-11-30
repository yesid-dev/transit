<script lang="ts">
	import { getContext } from 'svelte';
	import {
		mapControlsVisibilityContext,
		type RegisterMapControlsVisibility,
	} from '../mapControlsVisibility.ts';
	import { mapControlsSheetContext, type MapControlsSheetContext } from '../mapControlsSheet.ts';

	let { visible = true }: { visible?: boolean } = $props();
	let trigger = $state<HTMLButtonElement | null>(null);
	const registerVisibility = getContext<RegisterMapControlsVisibility>(
		mapControlsVisibilityContext,
	);
	const sheet = getContext<MapControlsSheetContext>(mapControlsSheetContext);
	$effect(() => registerVisibility(() => visible));
</script>

<button
	bind:this={trigger}
	type="button"
	data-testid="map-controls-trigger"
	aria-expanded={sheet.open()}
	onclick={() => {
		trigger?.focus({ preventScroll: true });
		sheet.setOpen(true);
	}}
>
	Controls
</button>
