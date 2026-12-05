<script module lang="ts">
	import type { Snippet } from 'svelte';
	import type { SurfaceRailContext } from '@yesid/ui/layout';

	export interface FrameControlsExtension {
		between?: Snippet;
		extra?: Snippet<[SurfaceRailContext]>;
		after?: Snippet;
		hideSummary?: () => boolean;
	}

	export const FrameControlsExtensionContext = Symbol('frame controls extension');
	export type RegisterFrameControlsExtension = (extension: FrameControlsExtension) => () => void;
</script>

<script lang="ts">
	import { railCardStyle } from './railCard.ts';
	import { onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Field, Select } from '@yesid/ui/input';
	import { Switch } from '@yesid/ui/switch';
	import { DateRangePicker } from '@yesid/ui/layout';
	import RailCard from './RailCard.svelte';
	import * as Sheet from '@yesid/ui/sheet';
	import { actionSheetLayout } from '#lib/components/shared/actionSheetLayout.svelte.ts';
	import { mapReadingHours } from '#lib/filters/mapReadings.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { livePause } from '#lib/live/livePause.ts';
	import { routeTypeLabel } from '#lib/search/stopMode.ts';
	import { stampCopy } from '#lib/live/stamp.copy.ts';
	import { longDate, readerClock } from '#lib/site/presenter.ts';
	import {
		frameDateLimit,
		frameHref,
		MAX_RECORD_DAYS,
		parseFrameState,
		periodError,
		presetPeriod,
		PRESETS,
		recordPickerDateLimit,
		RECORD_START,
		type FrameClock,
		type FrameDayType,
		type FrameTimeBand,
		type FrameMode,
		type Preset,
	} from '#lib/site/frameState.ts';
	import { frameCopy, framePeriodSummary, type frameControlsState } from './frameControlsState.ts';

	let {
		locale,
		url,
		clock,
		frame,
		context,
		extension,
		beforeCuts,
	}: {
		locale: Locale;
		url: URL;
		clock: FrameClock;
		frame: ReturnType<typeof frameControlsState>;
		context: SurfaceRailContext;
		extension?: FrameControlsExtension;
		beforeCuts?: Snippet;
	} = $props();

	const uid = $props.id();
	const datesPanelId = `${uid}-dates`;
	const hoursPanelId = `${uid}-hours`;
	const copy = $derived(frameCopy[locale]);
	const pauseCopy = $derived(stampCopy[locale]);
	let pauseAnnouncement = $state('');
	onMount(() => livePause.restore());
	const { today, recordThrough } = $derived(clock);
	const dateLimit = $derived(recordPickerDateLimit(clock));
	const dateBounds = $derived(
		dateLimit < frameDateLimit(clock)
			? copy.publishedBounds(longDate(dateLimit, locale))
			: dateLimit === today
				? copy.bounds
				: copy.completeBounds,
	);
	const summary = $derived(framePeriodSummary(frame.period, locale));
	const start = $derived(clock.recordStart ?? RECORD_START);
	const startLabel = $derived(longDate(start, locale));
	const modes = $derived([
		{
			key: 'live' as const,
			label: copy.live,
		},
		{
			key: 'record' as const,
			label: copy.record,
			disabled: frame.liveOnly,
			describedById: frame.liveOnly ? uid : undefined,
		},
	]);
	const presets = $derived(
		PRESETS.map((key) => ({
			key,
			label: copy.presets[key],
			disabled: !presetPeriod(key, clock),
		})),
	);
	const modeOptions = $derived([
		{ key: '', label: copy.modes.all },
		...frame.routeTypes.map((type) => ({
			key: String(type),
			label: routeTypeLabel(type, locale),
		})),
	]);
	const routeTypeValue = $derived(
		frame.route_type !== undefined && frame.routeTypes.includes(frame.route_type)
			? String(frame.route_type)
			: '',
	);
	// On the Live map's desktop rail, Mode is a select in the View card's label row: a separate
	// card with its options stacked would push the open legend below a 900 px tall window.
	const inlineMode = $derived(
		frame.showModeCut &&
			Boolean(extension) &&
			frame.mode === 'live' &&
			context.presentation === 'desktop',
	);
	// Record's map rail is compact on desktop; Live's is too once it carries the Mode row.
	const compactView = $derived(
		context.presentation === 'desktop' && (frame.mode === 'record' || inlineMode),
	);
	const modeSelectOptions = $derived(modeOptions.map(({ key, label }) => ({ value: key, label })));
	const modeSummary = $derived(
		modeOptions.find((option) => option.key === routeTypeValue)?.label ?? copy.modes.all,
	);
	const dayOptions = $derived([
		{ key: '' as const, label: copy.dayTypes.all },
		{ key: 'weekday' as const, label: copy.dayTypes.weekday },
		{ key: 'weekend' as const, label: copy.dayTypes.weekend },
	]);
	const timeOptions = $derived([
		{ key: '' as const, label: copy.timeBands.all },
		{ key: 'morning' as const, label: copy.timeBands.morning },
		{ key: 'midday' as const, label: copy.timeBands.midday },
		{ key: 'afternoon' as const, label: copy.timeBands.afternoon },
		{ key: 'evening' as const, label: copy.timeBands.evening },
		{ key: 'overnight' as const, label: copy.timeBands.overnight },
	]);
	const dayValue = $derived(frame.day_type ?? frame.legacyMapDayType ?? '');
	const timeValue = $derived(frame.time_band ?? (frame.customHours ? 'custom' : ''));
	const customHoursSummary = $derived(
		frame.customHours
			? `${readerClock(frame.customHours[0], 0, locale)} – ${readerClock(frame.customHours[1], 0, locale)}`
			: null,
	);
	const viewSummary = $derived(frame.mode === 'live' ? copy.live : copy.record);
	const periodCardSummary = $derived(
		frame.period?.preset ? copy.presets[frame.period.preset] : summary?.dates,
	);
	const daySummary = $derived(
		dayOptions.find((option) => option.key === dayValue)?.label ?? copy.dayTypes.all,
	);
	const timeSummary = $derived(
		customHoursSummary ??
			timeOptions.find((option) => option.key === timeValue)?.label ??
			copy.timeBands.all,
	);
	const hourChoices = Array.from({ length: 25 }, (_, hour) => hour);
	let hoursOpen = $state(false);
	let customFrom = $state(0);
	let customTo = $state(24);
	const fromHourOptions = $derived(
		hourChoices.slice(0, 24).map((hour) => ({
			value: String(hour),
			label: readerClock(hour, 0, locale),
			disabled: hour === customTo,
		})),
	);
	const untilHourOptions = $derived(
		hourChoices.map((hour) => ({
			value: String(hour),
			label: readerClock(hour, 0, locale),
			disabled: hour === customFrom,
		})),
	);
	const hourSelectClass = 'font-sans py-2 pl-2.5 pr-8';
	// The map's desktop rail keeps its cut cards compact in both views (Live has Mode only).
	const cutCardStyle = $derived(
		extension && context.presentation === 'desktop'
			? 'padding: calc(var(--spacing) * 1.5) calc(var(--spacing) * 2); gap: calc(var(--spacing) * 1);'
			: railCardStyle,
	);
	let open = $state(false);
	let tooLong = $state(false);
	const windowLayout = actionSheetLayout();
	let datesTitle = $state<HTMLElement | null>(null);

	async function navigate(href: string | URL, shallow: boolean) {
		// SegmentedChoice moves focus after onSelect when the reader uses an arrow key.
		await tick();
		const focused = document.activeElement;
		await goto(href, { shallow, reset: false, state: { ...page.state } });
		// The header's eventless navigation fallback can restore focus to the body.
		if (
			focused instanceof HTMLElement &&
			focused.isConnected &&
			document.activeElement === document.body
		) {
			focused.focus({ preventScroll: true });
		}
	}

	function selectMode(mode: FrameMode) {
		if (frame.mode === mode) return;
		// A view switch carries the requested dates so returning to Record can use a newly built day.
		const { period } = parseFrameState(url.searchParams, clock);
		const target = new URL(frameHref(url, { mode, period }), url);
		// frameMode says which view; Line and Stop redirect the older `tab=detail` to it, which would
		// make one switch load the page twice.
		if (frame.detail) target.searchParams.delete('tab');
		if (frame.map) {
			if (mode === 'live') target.searchParams.delete('mapLayer');
			else target.searchParams.set('mapLayer', 'stops');
		}
		// The mounted map reads its layers and Record answers from the displayed URL.
		void navigate(target, frame.map || !frame.usesFrameRecord);
	}

	function selectPeriod(period: NonNullable<typeof frame.period>) {
		void navigate(
			frameHref(url, { mode: frame.mode, period }),
			!frame.map && (!frame.usesFrameRecord || frame.mode === 'live'),
		);
	}

	function selectPreset(key: Preset | '') {
		if (!key) return;
		const period = presetPeriod(key, clock);
		if (period) selectPeriod(period);
	}

	function selectRouteType(key: string) {
		const route_type = key === '' ? '' : Number(key);
		if (routeTypeValue === key && !(frame.map && url.searchParams.has('vehicleType'))) return;
		const target = new URL(
			frameHref(url, { mode: frame.mode, period: frame.period, route_type }),
			url,
		);
		if (frame.map) target.searchParams.delete('vehicleType');
		if (target.searchParams.has('class') && target.searchParams.get('class') !== 'all') {
			target.searchParams.delete('class');
		}
		void navigate(target, frame.map);
	}

	function selectDayType(day_type: FrameDayType | '') {
		if (dayValue === day_type && !(frame.map && url.searchParams.has('dayType'))) return;
		const target = new URL(
			frameHref(url, { mode: frame.mode, period: frame.period, day_type }),
			url,
		);
		if (frame.map) target.searchParams.delete('dayType');
		void navigate(target, frame.map);
	}

	function selectTimeBand(time_band: FrameTimeBand | '') {
		if (timeValue === time_band && !(frame.map && url.searchParams.has('timeOfDay'))) return;
		hoursOpen = false;
		const target = new URL(
			frameHref(url, { mode: frame.mode, period: frame.period, time_band }),
			url,
		);
		if (frame.map) target.searchParams.delete('timeOfDay');
		void navigate(target, frame.map);
	}

	function toggleCustomHours() {
		if (!hoursOpen) {
			const initial =
				frame.customHours ??
				(frame.time_band ? mapReadingHours(frame.time_band) : undefined) ??
				([0, 24] as const);
			customFrom = initial[0];
			customTo = initial[1];
		}
		hoursOpen = !hoursOpen;
	}

	function applyCustomHours() {
		if (customFrom === customTo) return;
		hoursOpen = false;
		const target = new URL(
			frameHref(url, { mode: frame.mode, period: frame.period, time_band: '' }),
			url,
		);
		target.searchParams.set('timeOfDay', `${customFrom}-${customTo}`);
		void navigate(target, frame.map);
	}

	function applyDates({ start, end }: { start: string; end: string }) {
		const period = { from: start, to: end, preset: null };
		tooLong = periodError(period, dateLimit, start) === 'tooLong';
		if (tooLong) return;
		open = false;
		selectPeriod(period);
	}
</script>

{#snippet datePicker()}
	<DateRangePicker
		presets={[]}
		value={{ start: frame.period?.from ?? '', end: frame.period?.to ?? '' }}
		min={start}
		max={dateLimit}
		labels={{
			legend: copy.custom,
			presets: copy.period,
			custom: copy.custom,
			start: copy.from,
			end: copy.to,
			apply: copy.apply,
			missing: copy.missing,
			bounds: dateBounds,
			order: copy.order,
		}}
		onValueChange={applyDates}
	/>
	{#if tooLong}<p role="alert">{copy.tooLong(MAX_RECORD_DAYS)}</p>{/if}
{/snippet}

{#snippet viewContent()}
	<SegmentedChoice
		options={modes}
		value={frame.mode}
		label={copy.view}
		onSelect={selectMode}
		variant="fit-row"
	/>
	{#if frame.liveOnly}
		<p id={uid} class="text-sm text-muted-foreground">{copy.liveOnly}</p>
	{:else if frame.showViewHint}
		<p class="text-sm text-muted-foreground">{copy.viewHint[frame.mode]}</p>
	{/if}
	{#if frame.mode === 'live'}
		<div
			class="w-full min-w-0"
			data-slot="live-pause-switch"
			data-paused={livePause.paused ? 'true' : 'false'}
		>
			<Switch
				label={pauseCopy.pause}
				stateLabels={{ on: pauseCopy.switchOn, off: pauseCopy.switchOff }}
				checked={livePause.paused}
				onCheckedChange={(paused) => {
					pauseAnnouncement = paused ? pauseCopy.pausedStatus : pauseCopy.resumedStatus;
					livePause.set(paused);
				}}
				class="min-h-(--size-tap-min) w-full"
			/>
			<p class="sr-only" role="status" aria-live="polite" data-slot="live-pause-status">
				{pauseAnnouncement}
			</p>
		</div>
	{/if}
{/snippet}

<!-- Live shows View only: dates apply to Record, so Live has no Period card. -->
{#snippet periodContent()}
	{#if !extension}<SegmentedChoice
			options={presets}
			value={frame.period?.preset ?? ''}
			label={copy.period}
			onSelect={selectPreset}
			variant="joined-grid"
		/>{/if}
	{#if recordThrough && recordThrough.slice(0, 7) < today.slice(0, 7)}
		<p class="w-full text-sm text-muted-foreground">{copy.waitingForMonth}</p>
	{/if}
	{#if summary}
		<p class="w-full text-sm" data-slot="frame-period-summary">
			<span>{summary.dates} · {summary.duration}</span>
		</p>
	{/if}
	{#if context.presentation === 'desktop'}
		<Button
			variant="outline"
			size="cta-sm"
			wrap
			class="min-h-11 max-w-full"
			aria-expanded={open}
			aria-controls={datesPanelId}
			onclick={() => {
				open = !open;
				if (open) tooLong = false;
			}}
		>
			{copy.custom}
		</Button>
		{#if open}
			<div id={datesPanelId} class="grid w-full min-w-0 gap-3 pt-1" data-slot="inline-date-range">
				{#if extension}
					<SegmentedChoice
						options={presets}
						value={frame.period?.preset ?? ''}
						label={copy.period}
						onSelect={(key) => {
							open = false;
							selectPreset(key);
						}}
						variant="joined-grid"
					/>
				{/if}
				{@render datePicker()}
			</div>
		{/if}
	{:else}
		<Sheet.Root
			bind:open
			onOpenChange={(value) => {
				if (value) tooLong = false;
			}}
		>
			<Sheet.Trigger {...windowLayout.trigger}>
				{#snippet child({ props })}
					<Button {...props} variant="outline" size="cta-sm" wrap class="min-h-11 max-w-full">
						{copy.custom}
					</Button>
				{/snippet}
			</Sheet.Trigger>
			<Sheet.Content
				side={windowLayout.side}
				closeLabel={windowLayout.centered ? copy.closeDates : copy.close}
				class={windowLayout.centered ? undefined : 'overflow-y-auto overscroll-contain p-4'}
				onOpenAutoFocus={(event) => windowLayout.focusTitle(event, datesTitle)}
			>
				<Sheet.Header
					class={windowLayout.centered ? undefined : 'mx-auto w-full max-w-xl p-0 pr-8'}
				>
					<Sheet.Title
						bind:ref={datesTitle}
						tabindex={windowLayout.centered ? -1 : undefined}
						class={windowLayout.titleClass}
					>
						{copy.datesTitle}
					</Sheet.Title>
				</Sheet.Header>
				<Sheet.Body
					class={windowLayout.centered
						? 'grid gap-4 pb-4'
						: 'mx-auto grid w-full max-w-xl gap-4 px-0 pr-8'}
				>
					<Sheet.Description>{copy.note(startLabel)}</Sheet.Description>
					{#if extension}
						<SegmentedChoice
							options={presets}
							value={frame.period?.preset ?? ''}
							label={copy.period}
							onSelect={(key) => {
								open = false;
								selectPreset(key);
							}}
							variant="joined-grid"
						/>
					{/if}
					{@render datePicker()}
				</Sheet.Body>
			</Sheet.Content>
		</Sheet.Root>
	{/if}
	{#if !extension}<p class="w-full text-sm text-muted-foreground">{copy.note(startLabel)}</p>{/if}
{/snippet}

<!-- On the Live map's desktop rail, Mode sits in the View card's label row. -->
{#snippet modeAction()}
	<div class="flex shrink-0 items-center gap-2" data-slot="frame-mode-row">
		<span aria-hidden="true" class="text-small whitespace-nowrap text-muted-foreground"
			>{copy.mode}</span
		>
		<Select
			aria-label={copy.mode}
			class={hourSelectClass}
			value={routeTypeValue}
			options={modeSelectOptions}
			onchange={(event) => selectRouteType(event.currentTarget.value)}
		/>
	</div>
{/snippet}

<div
	class="grid min-w-0 {extension ? 'gap-2' : 'gap-3'}"
	data-frame-controls={context.presentation}
>
	{#if extension}
		<RailCard
			label={copy.view}
			summary={viewSummary}
			persistKey="transit:rail-map-view"
			action={inlineMode ? modeAction : undefined}
			style={`padding: calc(var(--spacing) * ${compactView ? 1.5 : 2}) calc(var(--spacing) * 2); gap: calc(var(--spacing) * ${compactView ? 1 : 2});`}
		>
			{@render viewContent()}
			{@render extension.between?.()}
			{#if frame.mode !== 'live'}
				{@render periodContent()}
			{/if}
			{@render extension.extra?.(context)}
		</RailCard>
	{:else}
		{#if !frame.recordOnly}
			<RailCard
				label={copy.view}
				summary={viewSummary}
				persistKey="transit:rail-view"
				style={railCardStyle}
			>
				{@render viewContent()}
			</RailCard>
		{/if}
		{#if frame.mode !== 'live' && (frame.usesFrameRecord || frame.map)}
			<RailCard
				label={copy.period}
				summary={periodCardSummary}
				persistKey="transit:rail-period"
				style={railCardStyle}
			>
				{@render periodContent()}
			</RailCard>
		{/if}
		{#if frame.mode !== 'live'}
			{@render beforeCuts?.()}
		{/if}
	{/if}
	<!-- In Live view, Mode sits above screen filters (which can mount once live data arrives) so
	     they append below it without shifting it. In Record view, screen choices keep their primary
	     slot above Mode, Days, and Time so Rankings choices stay visible at 1366x768. -->
	{#if frame.showModeCut && !inlineMode}
		<RailCard
			label={copy.mode}
			summary={modeSummary}
			persistKey="transit:rail-mode"
			style={cutCardStyle}
		>
			<SegmentedChoice
				options={modeOptions}
				value={routeTypeValue}
				label={copy.mode}
				onSelect={selectRouteType}
				variant="joined-grid"
			/>
		</RailCard>
	{/if}
	{#if !extension && frame.mode === 'live'}
		{@render beforeCuts?.()}
	{/if}
	{#if frame.showDayCut}
		<RailCard
			label={copy.days}
			summary={daySummary}
			persistKey="transit:rail-days"
			style={cutCardStyle}
		>
			<SegmentedChoice
				options={dayOptions}
				value={dayValue}
				label={copy.days}
				onSelect={(key) => selectDayType(key as FrameDayType | '')}
				variant="joined-grid"
			/>
		</RailCard>
	{/if}
	{#if frame.showHourCut}
		<RailCard
			label={copy.timeOfDay}
			summary={timeSummary}
			persistKey="transit:rail-time-of-day"
			style={cutCardStyle}
		>
			<SegmentedChoice
				options={timeOptions}
				value={timeValue}
				label={copy.timeOfDay}
				onSelect={(key) => selectTimeBand(key as FrameTimeBand | '')}
				variant="joined-grid"
			/>
			{#if frame.map}
				{#if customHoursSummary}
					<p class="w-full text-sm tabular-nums" data-slot="frame-hours-summary">
						{customHoursSummary}
					</p>
				{/if}
				<Button
					variant="outline"
					size="cta-sm"
					wrap
					class="min-h-11 max-w-full"
					aria-expanded={hoursOpen}
					aria-controls={hoursPanelId}
					onclick={toggleCustomHours}
				>
					{copy.customHours}
				</Button>
				{#if hoursOpen}
					<div
						id={hoursPanelId}
						class="grid w-full min-w-0 gap-2 pt-1"
						data-slot="inline-hour-range"
					>
						<div class="grid min-w-0 grid-cols-2 gap-2">
							<Field label={copy.hoursFrom} class="gap-1">
								{#snippet children({ id })}
									<Select
										{id}
										class={hourSelectClass}
										value={String(customFrom)}
										options={fromHourOptions}
										onchange={(event) => (customFrom = Number(event.currentTarget.value))}
									/>
								{/snippet}
							</Field>
							<Field label={copy.hoursUntil} class="gap-1">
								{#snippet children({ id })}
									<Select
										{id}
										class={hourSelectClass}
										value={String(customTo)}
										options={untilHourOptions}
										onchange={(event) => (customTo = Number(event.currentTarget.value))}
									/>
								{/snippet}
							</Field>
						</div>
						<Button
							variant="default"
							size="cta-sm"
							wrap
							class="min-h-11 max-w-full"
							disabled={customFrom === customTo}
							onclick={applyCustomHours}
						>
							{copy.applyHours}
						</Button>
					</div>
				{/if}
			{/if}
		</RailCard>
	{/if}
</div>

<style>
	/* The Live map's View card with Mode in its label row keeps its rows as close as Record's. */
	:global(
		[data-frame-controls='desktop']
			[data-slot='controls-rail']:has([data-slot='frame-mode-row'])
			> .controls-rail__body
	) {
		gap: 0.375rem;
	}
</style>
