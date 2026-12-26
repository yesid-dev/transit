<script lang="ts">
	import { Stamp, StatusDot } from '@yesid/ui/brand';
	import { clock } from '@yesid/ui/state';
	import ChartDatumPopover from '#lib/components/dataviz/chart/ChartDatumPopover.svelte';
	import { createTouchTapTracker } from '#lib/components/dataviz/chart/tapPointer.ts';
	import { createChartDatumPopover } from '#lib/components/dataviz/chart/useChartDatumPopover.svelte.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { tickingLiveStamp } from '#lib/site/presenter.ts';
	import type { livePresentation } from '#lib/live/livePresentation.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';

	interface Props {
		stamp: ReturnType<typeof livePresentation>['stamp'];
		locale: Locale;
		timeZone: string | undefined;
		wide: boolean;
		latestReportLabel: string;
	}

	let { stamp, locale, timeZone, wide, latestReportLabel }: Props = $props();

	const liveTime = $derived(
		liveStamp({
			...stamp,
			notResponding: !stamp.paused && stamp.ageLabel != null,
			lateLabel: stamp.paused ? null : stamp.ageLabel,
			pausedLabel: stamp.paused ? stamp.ageLabel : null,
		}),
	);
	const liveStampLabel = $derived(stampText(liveTime, locale, timeZone));
	const liveStampProps = $derived(
		liveTime.state === 'current' && liveTime.generatedUtc
			? tickingLiveStamp(new Date(liveTime.generatedUtc), locale, { label: liveStampLabel })
			: { kind: 'live' as const, label: liveStampLabel, late: stamp.isStale },
	);
	const desktopStampText = $derived.by(() => {
		if (!('updatedAt' in liveStampProps) || !liveStampProps.updatedAt || !liveStampProps.agoLabel)
			return liveStampProps.label;
		const age = Math.max(
			0,
			Math.floor((clock.serverNow - liveStampProps.updatedAt.getTime()) / 1000),
		);
		return liveStampProps.agoLabel(age);
	});
	const stampPopover = createChartDatumPopover();
	const stampTapTracker = createTouchTapTracker();

	function handleWideStampTap(event: MouseEvent & { currentTarget: HTMLSpanElement }): void {
		if (!wide) return;
		const { isTouchTap, dismissedKey } = stampTapTracker.consumeClick(event);
		if (!isTouchTap) return;
		const text = liveStampLabel || desktopStampText;
		if (!text) return;
		if (
			dismissedKey === 'live-stamp' ||
			(stampPopover.open && stampPopover.model?.key === 'live-stamp')
		) {
			stampPopover.close(false);
			return;
		}
		stampPopover.openFromTrigger(
			event.currentTarget,
			{
				key: 'live-stamp',
				heading: latestReportLabel,
				rows: [{ label: '', value: text }],
			},
			event.currentTarget,
		);
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<span
	class="inline-flex min-w-0"
	class:map-stamp-chip-wrap={wide}
	data-slot="freshness-stamp"
	data-form="live"
	data-age-seconds={liveTime.ageSeconds ?? undefined}
	data-stale={stamp.isStale}
	title={wide ? desktopStampText : liveStampLabel}
	onpointerdown={wide ? (event) => stampTapTracker.notePointerDown(event) : undefined}
	onpointerup={wide ? (event) => stampTapTracker.notePointerUp(event) : undefined}
	onpointercancel={wide ? (event) => stampTapTracker.notePointerCancel(event) : undefined}
	onmousedown={wide ? () => stampTapTracker.noteMouseDown() : undefined}
	onmouseup={wide ? () => stampTapTracker.noteMouseUp() : undefined}
	onclick={wide ? handleWideStampTap : undefined}
>
	{#if wide}
		<time
			class="map-stamp-chip"
			data-slot="stamp"
			data-kind="live"
			data-late={stamp.isStale}
			datetime={liveTime.generatedUtc ?? undefined}
		>
			<StatusDot
				color={stamp.isStale ? 'caution' : stamp.paused ? 'unknown' : 'green'}
				aria-hidden="true"
			/>
			<span class="map-stamp-label">{desktopStampText}</span>
		</time>
	{:else}
		<time class="min-w-0 whitespace-normal" datetime={liveTime.generatedUtc ?? undefined}>
			<Stamp {...liveStampProps} reserveHeight={false} />
		</time>
	{/if}
</span>
{#if wide}
	<ChartDatumPopover
		controller={stampPopover}
		onOutsideDismiss={(key, event) => stampTapTracker.noteOutsideDismiss(key, event)}
	/>
{/if}

<style>
	.map-stamp-chip-wrap {
		flex: 1 1 0;
	}
	.map-stamp-chip {
		display: flex;
		align-items: center;
		gap: 0.5em;
		inline-size: 100%;
		min-inline-size: 0;
		min-block-size: var(--size-tap-min);
		padding-inline: 0.5em;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--muted);
		color: var(--muted-foreground);
		font-size: var(--text-caption);
	}
	.map-stamp-label {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
