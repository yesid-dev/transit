<script lang="ts">
	import type { CityId, StopId } from '#lib/schemas/types.ts';
	import type { CaptureTripReport } from './captureSnapshot.ts';
	import LiveTripReport from './LiveTripReport.svelte';

	let {
		city,
		id,
		seed,
		now,
		refreshed,
	}: {
		city: CityId;
		id: StopId;
		seed: Promise<CaptureTripReport | null>;
		now: number;
		refreshed: boolean;
	} = $props();
</script>

<LiveTripReport {city} kind="stop" {id} {seed} {now} {refreshed}>
	{#snippet children(report)}
		<p data-testid="report">{report?.feed.captured_at ?? 'none'}</p>
	{/snippet}
</LiveTripReport>
