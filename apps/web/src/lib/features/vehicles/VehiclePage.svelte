<script lang="ts">
	import type { Ready } from '#lib/site/ready.ts';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import { page } from '$app/state';
	import { Surface } from '@yesid/ui/layout';
	import { getLocale } from '#lib/i18n/index.ts';
	import { vehicleTrackingDisabled } from '#lib/site/providerCapabilities.ts';
	import { choose } from '#lib/features/record/recordText.ts';
	import AboutLiveFigures from '#lib/features/record/AboutLiveFigures.svelte';
	import { cityAgency } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import VehicleDetailRecord from './VehicleDetailRecord.svelte';
	import type { loadVehiclePage } from '#lib/server/vehicleRecord.ts';
	import { frameHref } from '#lib/site/frameState.ts';
	import { pinnedRecordUrl } from '#lib/features/record/recordScreen.ts';
	import type { Manifest } from '#lib/schemas/index.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import VehicleLive from './VehicleLive.svelte';
	import { vehicleHref } from './vehicleLinks.ts';
	import { notTracked, vehicleLines } from './vehicleText.ts';

	let {
		data,
	}: {
		data: Ready<ReturnType<typeof loadVehiclePage>> & {
			v1: { manifest: Manifest } | null;
			provider: PublicCity | null;
			seoTitle: string;
		};
	} = $props();
	const locale = getLocale();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const pinned = $derived(
		pinnedRecordUrl(page.url.href, {
			city: data.city,
			mode: data.mode,
			period: data.period,
			keepPreset: true,
			clearHash: true,
		}),
	);
	const title = $derived(data.seoTitle);
	const notTrackedLive = $derived(vehicleTrackingDisabled(data.provider));
	const display = transitDisplay();
	const operator = $derived(data.provider?.labels[locale].operator);
	const lineAnswer = $derived(data.sections.find(({ section }) => section === 'lines')?.answer);
	const recordHref = $derived(frameHref(pinned, { mode: 'record', period: data.period }));
	function mostlyOnLine(line: string) {
		const { number, name } = display.lineName(line);
		const label = [number ?? line, name && name !== number ? name : null].filter(Boolean).join(' ');
		return [operator, t(`mostly on line ${label}`, `surtout sur la ligne ${label}`)]
			.filter(Boolean)
			.join(', ');
	}
</script>

{#snippet heading(subtitle: string | undefined)}
	<ScreenTitle
		{title}
		{subtitle}
		back={{
			href: vehicleHref('/vehicles', pinned, locale, data.city),
			label: t('All vehicles', 'Tous les véhicules'),
		}}
		dot={false}
	/>
{/snippet}

{#snippet recordTitle()}
	{#await lineAnswer}
		{@render heading(operator)}
	{:then result}
		{@const line =
			result?.kind === 'answer' && result.answer.form === 'series' && !notTrackedLive
				? vehicleLines(result.answer).find(
						(cell) => cell.state === 'measured' && (cell.value.vehicle_trips_run ?? 0) > 0,
					)?.key.line
				: undefined}
		{@render heading(typeof line === 'string' ? mostlyOnLine(line) : operator)}
	{/await}
{/snippet}

{#snippet liveTitle(line: string | null | undefined)}
	{@render heading(
		line
			? [
					operator,
					t(`on line ${display.line(line)} now`, `sur la ligne ${display.line(line)} en ce moment`),
				]
					.filter(Boolean)
					.join(', ')
			: operator,
	)}
{/snippet}

<Surface>
	<RecordScreen>
		{#if data.id}
			<div class="min-w-0">
				{#if data.mode === 'live' && !notTrackedLive && data.v1}
					{#key data.city}
						<VehicleLive
							manifest={data.v1.manifest}
							timeZone={data.provider?.timezone ?? data.v1.manifest.tz ?? 'UTC'}
							id={data.id}
							{locale}
							url={pinned}
							city={data.city}
							{operator}
							agency={cityAgency(data.provider)}
							{recordHref}
							lastSeen={data.lastSeen}
							titleBlock={liveTitle}
						/>
					{/key}
				{:else}
					<div class="min-w-0" data-slot="screen-content">
						{#if data.mode === 'record'}
							<VehicleDetailRecord
								{data}
								{locale}
								{title}
								url={pinned}
								trackingDisabled={notTrackedLive}
								titleBlock={recordTitle}
								{operator}
							/>
						{:else}
							<RecordGroup>
								{@render heading(operator)}
								<div data-slot="screen-answer">
									<RecordAnswer
										value={null}
										state={notTrackedLive ? 'not_tracked' : 'no_live_data'}
										{locale}
										sentence={notTrackedLive
											? notTracked[locale]
											: t(
													'Live reports are temporarily unavailable.',
													'Les signalements en direct sont temporairement indisponibles.',
												)}
									/>
								</div>
								<a
									class="inline-flex min-h-11 items-center justify-self-start text-primary underline"
									href={recordHref}
								>
									{t(
										'This vehicle’s record for the chosen dates',
										'Bilan de ce véhicule pour les dates choisies',
									)}
								</a>
							</RecordGroup>
							<RecordGroup>
								<AboutLiveFigures
									{locale}
									{operator}
									healthLink={vehicleHref('/status', pinned, locale, data.city)}
								/>
							</RecordGroup>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</RecordScreen>
</Surface>
