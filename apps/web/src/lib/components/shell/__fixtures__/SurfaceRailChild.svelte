<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import {
		FrameControlsExtensionContext,
		type RegisterFrameControlsExtension,
	} from '../FrameControls.svelte';
	import { frameSurfaceRailContext, type RegisterFrameSurfaceRail } from '../shellContext.ts';

	let { record, lends }: { record: { selection: { kind: string } }; lends: 'rail' | 'extension' } =
		$props();
	const { kind } = $derived(record.selection);
	const registerRail = getContext<RegisterFrameSurfaceRail>(frameSurfaceRailContext);
	const registerExtension = getContext<RegisterFrameControlsExtension>(
		FrameControlsExtensionContext,
	);
	$effect(() =>
		untrack(() =>
			lends === 'rail'
				? registerRail(controls, () => kind)
				: registerExtension({ between: controls, hideSummary: () => kind === 'line' }),
		),
	);
</script>

{#snippet controls()}
	<p data-testid="lent-controls">{kind}</p>
{/snippet}

<h1>The page that lends</h1>
