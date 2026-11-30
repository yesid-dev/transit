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
	let returnFocus: HTMLElement | null = null;
	setContext(FrameControlsExtensionContext, (value: FrameControlsExtension) => {
		extension = value;
		return () => {
			if (extension === value) extension = undefined;
		};
	});
	function setControlsSheetOpen(value: boolean) {
		if (value && !controlsSheetOpen) {
			returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		}
		const wasOpen = controlsSheetOpen;
		controlsSheetOpen = value;
		if (!value && wasOpen) {
			const target = returnFocus;
			returnFocus = null;
			if (target?.isConnected) target.focus({ preventScroll: true });
		}
	}
	setContext<MapControlsSheetContext>(mapControlsSheetContext, {
		open: () => controlsSheetOpen,
		setOpen: setControlsSheetOpen,
	});
</script>

<div data-ripple-exempt data-harness-controls-sheet-open={controlsSheetOpen}>
	{#if controlsSheetOpen && !desktop.current}
		<button
			type="button"
			data-testid="harness-close-controls-sheet"
			onclick={() => setControlsSheetOpen(false)}>Close controls</button
		>
	{/if}
	{@render extension?.between?.()}
	{@render extension?.extra?.({
		presentation: desktop.current ? 'desktop' : 'mobile',
		closeSheet: () => setControlsSheetOpen(false),
	})}
	{#if desktop.current}{@render extension?.after?.()}{/if}
</div>
<MapHero {...props} />
