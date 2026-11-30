<script lang="ts">
	import { setContext } from 'svelte';
	import { desktop } from '@yesid/ui/state';
	import {
		FrameControlsExtensionContext,
		type FrameControlsExtension,
	} from '#lib/components/shell/FrameControls.svelte';
	import {
		mapControlsSheetContext,
		type MapControlsSheetContext,
	} from '#lib/components/shell/mapControlsSheet.ts';
	import type { ProgressiveMapHeroProps } from '../MapProgressive.svelte';
	import MapHero from '../MapHero.svelte';

	let props: ProgressiveMapHeroProps = $props();
	let extension = $state.raw<FrameControlsExtension>();
	let controlsSheetOpen = $state(false);
	setContext(FrameControlsExtensionContext, (value: FrameControlsExtension) => {
		extension = value;
		return () => {
			if (extension === value) extension = undefined;
		};
	});
	setContext<MapControlsSheetContext>(mapControlsSheetContext, {
		open: () => controlsSheetOpen,
		setOpen: (value) => {
			controlsSheetOpen = value;
		},
	});
</script>

<div data-ripple-exempt data-harness-controls-sheet-open={controlsSheetOpen}>
	{@render extension?.between?.()}
	{@render extension?.extra?.({
		presentation: desktop.current ? 'desktop' : 'mobile',
		closeSheet: () => {},
	})}
	{#if desktop.current}{@render extension?.after?.()}{/if}
</div>
<MapHero {...props} />
