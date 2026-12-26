<script lang="ts">
	import { untrack } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { liveAbsenceReason } from '#lib/site/absence.ts';
	import { pauseNotice } from '#lib/live/liveNotice.ts';
	import { pausePlace } from '#lib/site/providerDisplay.ts';
	import { getV1Context } from '#lib/live/boot.ts';
	import { createLiveResource } from '#lib/live/resource.ts';
	import LiveTripPredictions from './LiveTripPredictions.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import type { TripId } from '#lib/live/captureSnapshot.ts';
	import { tripCopy } from './trips.copy';

	let { id, locale, stopNames }: { id: TripId; locale: Locale; stopNames: Record<string, string> } =
		$props();
	const { manifest, provider } = getV1Context();
	const { live, resource } = createLiveResource(
		manifest,
		'trips',
		untrack(() => ({ kind: 'trip', id })),
	);
	const paused = $derived(
		pauseNotice([live.familyStates.trips.health], locale, pausePlace(provider)),
	);
</script>

{#if paused}
	<RecordCard title={tripCopy[locale].reportedPredictions}>
		<p>{paused.message}</p>
	</RecordCard>
{:else if resource.data}
	<LiveTripPredictions
		{id}
		report={resource.data}
		{locale}
		provider={manifest.provider}
		timeZone={provider?.timezone ?? manifest.tz ?? 'UTC'}
		{stopNames}
		current={live.familyStates.trips.health.state === 'live'}
		absenceReason={liveAbsenceReason('trip-delay', { familyStates: live.familyStates })}
	/>
{:else}
	<RecordCard title={tripCopy[locale].reportedPredictions} reserve={{ shape: 'table', rows: 6 }}>
		{#if !resource.settled}
			<RecordPending {locale} live shape={{ shape: 'table', rows: 6 }} />
		{:else}
			<p>{tripCopy[locale].noPredictions}</p>
		{/if}
	</RecordCard>
{/if}
