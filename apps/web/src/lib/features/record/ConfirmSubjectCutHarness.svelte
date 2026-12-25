<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import ConfirmSubject from './ConfirmSubject.svelte';
	import RecordPatience from './RecordPatience.svelte';
	import ThresholdExplorer from './ThresholdExplorer.svelte';
	import { recoverReadings } from './recordRecovery.svelte.ts';

	/** A page with its own cut, and one of its cards that asks a reading only when it is opened. */
	let subject: Omit<ComponentProps<typeof ConfirmSubject>, 'children'> = $props();
	const record = { sections: [] };
	recoverReadings(
		() => record,
		() => ({
			screen: 'line',
			city: subject.city,
			id: subject.id,
			from: subject.confirming.from,
			to: subject.confirming.to,
			page: 'direction=1&day_type=weekday',
		}),
	);
</script>

<RecordPatience locale="en" period={null} scope={subject.id}>
	<ConfirmSubject {...subject}><ThresholdExplorer locale="en" /></ConfirmSubject>
</RecordPatience>
