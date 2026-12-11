<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import { setScreenReadings } from './onDemandReading.svelte.ts';
	import type { RecoveryQuery } from './recordReadings.ts';
	import ThresholdExplorer from './ThresholdExplorer.svelte';

	let {
		record,
		query,
		locale = 'en',
	}: { record: { period: string }; query: RecoveryQuery; locale?: Locale } = $props();
	// A screen that recovers its readings offers its page data and cut to its cards.
	setScreenReadings(
		() => record,
		() => query,
	);
</script>

<ThresholdExplorer {locale} />
