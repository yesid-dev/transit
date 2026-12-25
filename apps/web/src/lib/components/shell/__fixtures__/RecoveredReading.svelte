<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { getRecordPatience, getRecordRecovered } from '#lib/features/record/recordPatience.ts';

	/** A reading that had to wait for its turn and then came. */
	const register = getRecordPatience();
	const recovered = getRecordRecovered();
	onMount(async () => {
		await tick();
		const release = register?.(true);
		recovered?.();
		release?.(true);
	});
</script>

<h1>The page</h1>
