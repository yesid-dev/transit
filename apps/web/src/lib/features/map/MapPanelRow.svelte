<script lang="ts">
	import { RoutePlate } from '@yesid/ui/brand';
	import type { Snippet } from 'svelte';
	import ChartDatumPopover from '#lib/components/dataviz/chart/ChartDatumPopover.svelte';
	import { createChartDatumPopover } from '#lib/components/dataviz/chart/useChartDatumPopover.svelte.ts';
	import { createTouchTapTracker } from '#lib/components/dataviz/chart/tapPointer.ts';

	let {
		code,
		routePlate = false,
		multiLineCount,
		multiLineLabel,
		name,
		accessibleName,
		detail,
		href,
		onselect,
		value,
		vehicleId,
	}: {
		code?: string;
		routePlate?: boolean;
		/** When a corridor is shared by several lines, show a compact neutral count badge. */
		multiLineCount?: number;
		multiLineLabel?: string;
		name: string;
		accessibleName?: string;
		detail?: string | null;
		href?: string;
		onselect?: () => void;
		value: Snippet;
		vehicleId?: string;
	} = $props();

	const hasMultiLine = $derived(!code && multiLineCount != null && multiLineCount > 1);
	const hasBadge = $derived(Boolean(code) || hasMultiLine);
	const badgePopover = createChartDatumPopover();
	const badgeTapTracker = createTouchTapTracker();

	function multiLineModel(label: string) {
		const sep = label.indexOf(':');
		if (sep > 0 && sep < label.length - 1) {
			return {
				key: 'multi-line',
				heading: label.slice(0, sep).trim(),
				rows: [{ label: '', value: label.slice(sep + 1).trim() }],
			};
		}
		return { key: 'multi-line', heading: label, rows: [] };
	}

	function handleMultiLineTap(event: MouseEvent & { currentTarget: HTMLSpanElement }) {
		if (!multiLineLabel) return;
		const { isTouchTap, dismissedKey } = badgeTapTracker.consumeClick(event);
		if (!isTouchTap) return;
		event.preventDefault();
		event.stopPropagation();
		if (
			dismissedKey === 'multi-line' ||
			(badgePopover.open && badgePopover.model?.key === 'multi-line')
		) {
			badgePopover.close(false);
			return;
		}
		badgePopover.openFromTrigger(
			event.currentTarget,
			multiLineModel(multiLineLabel),
			event.currentTarget,
		);
	}

	function follow(event: MouseEvent) {
		if (!onselect || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
		event.preventDefault();
		onselect();
	}
</script>

<li
	class="panel-row"
	data-map-panel-row
	data-unbadged={!hasBadge ? '' : undefined}
	data-report-row={vehicleId ? '' : undefined}
	data-report-id={vehicleId}
>
	{#if hasBadge}
		<span class="code" data-map-row-code>
			{#if code}
				{#if routePlate}<RoutePlate {code} />{:else}<span class="stop-code" title={code}
						>{code}</span
					>{/if}
			{:else if hasMultiLine}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<span
					class="multi-line-badge"
					data-map-multi-line
					title={multiLineLabel}
					onpointerdown={multiLineLabel
						? (event) => badgeTapTracker.notePointerDown(event)
						: undefined}
					onpointerup={multiLineLabel ? (event) => badgeTapTracker.notePointerUp(event) : undefined}
					onpointercancel={multiLineLabel
						? (event) => badgeTapTracker.notePointerCancel(event)
						: undefined}
					onmousedown={multiLineLabel ? () => badgeTapTracker.noteMouseDown() : undefined}
					onmouseup={multiLineLabel ? () => badgeTapTracker.noteMouseUp() : undefined}
					onclick={multiLineLabel ? handleMultiLineTap : undefined}
				>
					<svg width="11" height="10" viewBox="0 0 11 10" aria-hidden="true">
						<path
							d="M1 2h9M1 5h9M1 8h9"
							stroke="currentColor"
							stroke-width="1.4"
							stroke-linecap="round"
						/>
					</svg>
					<span aria-hidden="true">{multiLineCount}</span>
					{#if multiLineLabel}<span class="sr-only">{multiLineLabel}</span>{/if}
				</span>
				{#if multiLineLabel}
					<ChartDatumPopover
						controller={badgePopover}
						onOutsideDismiss={(key, event) => badgeTapTracker.noteOutsideDismiss(key, event)}
					/>
				{/if}
			{/if}
		</span>
	{/if}
	{#if href}
		<a
			class="name text-primary underline"
			{href}
			aria-label={accessibleName}
			title={name}
			onclick={follow}
			data-map-row-name
			data-in-view-vehicle={vehicleId}>{name}</a
		>
	{:else}
		<button
			class="name text-primary underline"
			type="button"
			aria-label={accessibleName}
			title={name}
			onclick={onselect}
			data-map-row-name>{name}</button
		>
	{/if}
	<span class="value" data-map-row-value>{@render value()}</span>
	{#if detail}<small title={detail}>{detail}</small>{/if}
</li>

<style>
	.panel-row {
		position: relative;
		display: grid;
		grid-template: 'code name value' auto '. detail detail' auto / 3.25rem minmax(0, 1fr) auto;
		align-items: baseline;
		column-gap: 0.5rem;
		padding-block: 0.375rem;
		min-block-size: var(--size-tap-min);
		min-inline-size: 0;
		font-size: var(--text-small);
	}
	.panel-row > * {
		min-inline-size: 0;
	}
	.panel-row[data-unbadged] {
		grid-template: 'name value' auto 'detail detail' auto / minmax(0, 1fr) auto;
	}
	.panel-row[data-report-row] {
		/* The status sizes its column up to 9rem, room for its mark and word ("○ Retard inconnu")
		   on one line; a detail such as "(4 min après l’horaire)" wraps below, and the vehicle name
		   keeps the rest of the row. */
		grid-template-columns: 3.25rem minmax(0, 1fr) fit-content(9rem);
		overflow-wrap: anywhere;
	}
	.panel-row[data-report-row] .value {
		overflow-wrap: normal;
	}
	.panel-row[data-report-row] .value :global(.status-word) {
		white-space: nowrap;
	}
	/* Below 15rem (200% text on narrow phones or narrow desktop rails), stack the live status below
	   the vehicle row so fleet numbers stay whole without overlapping the status text. */
	@container (inline-size < 15rem) {
		.panel-row[data-report-row] {
			grid-template:
				'code name' auto
				'value value' auto
				'detail detail' auto / 3.25rem minmax(0, 1fr);
			row-gap: 0.125rem;
		}
		.panel-row[data-report-row][data-unbadged] {
			grid-template:
				'name' auto
				'value' auto
				'detail' auto / minmax(0, 1fr);
		}
		.panel-row[data-report-row] .value {
			text-align: start;
		}
		.panel-row[data-report-row] .value :global([data-slot='status-mark']) {
			justify-content: flex-start;
		}
		.panel-row[data-report-row] .value :global(.status-word) {
			white-space: normal;
		}
	}
	.code {
		grid-area: code;
		min-inline-size: 0;
	}
	.stop-code {
		display: inline-block;
		vertical-align: middle;
		max-inline-size: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding-inline: 0.15em;
		font-family: var(--font-mono);
	}
	.multi-line-badge {
		position: relative;
		z-index: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.25rem;
		vertical-align: middle;
		max-inline-size: 100%;
		min-inline-size: 2.25rem;
		padding: 0.125rem 0.35rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--muted);
		color: var(--muted-foreground);
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-variant-numeric: tabular-nums;
		line-height: 1.25;
	}
	.name {
		grid-area: name;
		min-inline-size: 0;
		min-block-size: 1.5rem;
		text-align: start;
		cursor: pointer;
	}
	.name::after {
		content: '';
		position: absolute;
		inset: 0;
	}
	/* One line per field; the full name stays in the link's accessible name and title. */
	.panel-row:not([data-report-row]) .name,
	.panel-row:not([data-report-row]) small {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.value {
		grid-area: value;
		text-align: end;
		font-variant-numeric: tabular-nums;
		font-weight: 600;
	}
	small {
		grid-area: detail;
		min-inline-size: 0;
		color: var(--muted-foreground);
	}
</style>
