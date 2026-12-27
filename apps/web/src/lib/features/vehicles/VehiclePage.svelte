<script lang="ts">
	import type { Ready } from '#lib/site/ready.ts';
	import ConfirmSubject from '#lib/features/record/ConfirmSubject.svelte';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import { page } from '$app/state';
	import { Surface } from '@yesid/ui/layout';
	import { getLocale } from '#lib/i18n/index.ts';
	import {
		untrackedVehiclesText,
		vehicleTrackingDisabled,
	} from '#lib/site/providerCapabilities.ts';
	import { choose } from '#lib/features/record/recordText.ts';
	import AboutLiveFigures from '#lib/features/record/AboutLiveFigures.svelte';
	import { cityAgency, vehicleLabelText } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import VehicleDetailRecord from './VehicleDetailRecord.svelte';
	import type { loadVehiclePage } from '#lib/server/vehicleRecord.ts';
	import { frameHref } from '#lib/site/frameState.ts';
	import { pinnedRecordUrl } from '#lib/features/record/recordScreen.ts';
	import type { Manifest } from '#lib/schemas/index.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { Confirming } from '#lib/server/lateIdentity.ts';
	import VehicleLive from './VehicleLive.svelte';
	import { vehicleHref } from './vehicleLinks.ts';
	import { vehicleHeading, vehicleLines } from './vehicleText.ts';

	let {
		data,
	}: {
		data: Ready<ReturnType<typeof loadVehiclePage>> & {
			v1: { manifest: Manifest } | null;
			provider: PublicCity | null;
			seoTitle: string;
			vehicleLabel?: string;
			confirming?: Ready<Confirming>;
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
	/** The title and note for the label a reading brought, if any. */
	function named(label?: string | null) {
		return data.id
			? vehicleHeading(
					vehicleLabelText(label) ?? data.vehicleLabel,
					data.id,
					cityAgency(data.provider),
					locale,
				)
			: { title: data.seoTitle, note: null };
	}
	const title = $derived(named().title);
	const notTrackedLive = $derived(vehicleTrackingDisabled(data.provider));
	const display = transitDisplay();
	const operator = $derived(data.provider?.labels[locale].operator);
	const serviceAnswer = $derived(
		data.sections.find(({ section }) => section === 'service')?.answer,
	);
	const lineAnswer = $derived(data.sections.find(({ section }) => section === 'lines')?.answer);
	const recordHref = $derived(frameHref(pinned, { mode: 'record', period: data.period }));
	const lineOperator = (line: string) => display.directory.operator(line) ?? operator;
	function mostlyOnLine(line: string) {
		const { number, name } = display.lineName(line);
		const label = [number ?? line, name && name !== number ? name : null].filter(Boolean).join(' ');
		return [lineOperator(line), t(`mostly on line ${label}`, `surtout sur la ligne ${label}`)]
			.filter(Boolean)
			.join(', ');
	}
</script>

{#snippet heading(subtitle: string | undefined, label?: string | null)}
	{@const shown = named(label)}
	<ScreenTitle
		title={shown.title}
		{subtitle}
		back={{
			href: vehicleHref('/vehicles', pinned, locale, data.city),
			label: t('All vehicles', 'Tous les véhicules'),
		}}
		dot={false}
	/>
	<!-- A page translator must leave the feed code as it is. -->
	{#if shown.note}<p class="mt-1 text-small break-words text-muted-foreground">
			{shown.note.prefix} <span translate="no">{shown.note.code}</span>
		</p>{/if}
{/snippet}

{#snippet waitingTitle()}{@render heading(operator)}{/snippet}

{#snippet recordTitle()}
	{#await Promise.all([lineAnswer, serviceAnswer])}
		{@render heading(operator)}
	{:then [lineResult, serviceResult]}
		{@const line =
			lineResult?.kind === 'answer' && lineResult.answer.form === 'series' && !notTrackedLive
				? vehicleLines(lineResult.answer).find(
						(cell) => cell.state === 'measured' && (cell.value.vehicle_trips_run ?? 0) > 0,
					)?.key.line
				: undefined}
		{@const recordLabel =
			serviceResult?.kind === 'answer' && 'label' in serviceResult.answer
				? serviceResult.answer.label
				: undefined}
		{@render heading(typeof line === 'string' ? mostlyOnLine(line) : operator, recordLabel)}
	{/await}
{/snippet}

{#snippet liveTitle(line: string | null | undefined, liveLabel?: string | null)}
	{@render heading(
		line
			? [
					lineOperator(line),
					t(`on line ${display.line(line)} now`, `sur la ligne ${display.line(line)} en ce moment`),
				]
					.filter(Boolean)
					.join(', ')
			: operator,
		liveLabel,
	)}
{/snippet}

{#if data.confirming && data.id}
	<ConfirmSubject
		kind="vehicle"
		id={data.id}
		city={data.city}
		confirming={data.confirming}
		view={data.mode}
		waiting={{ shape: 'answer', live: data.mode === 'live' }}
		tight={false}
		heading={waitingTitle}
	/>
{:else}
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
								unpublished={data.provider?.unpublished_vehicle_fields}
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
												? untrackedVehiclesText(data.provider, locale)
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
{/if}
