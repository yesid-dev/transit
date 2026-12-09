<script lang="ts">
	import XIcon from '@lucide/svelte/icons/x';
	import { Badge } from '@yesid/ui/badge';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { cn } from '@yesid/ui/cn';
	import { AbsentValue } from '@yesid/ui/dashboard';
	import { Separator } from '@yesid/ui/separator';
	import { placeFloatingSurface, type FloatingAnchor, type FloatingRect } from '@yesid/ui/tooltip';
	import { STATUS_GLYPH, statusVar } from '#lib/components/dataviz/tokens.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { isInService, vehicleServiceCopy } from '#lib/live/vehicleService.ts';
	import { routeHasNoLiveData } from '#lib/providers/providers.ts';
	import {
		describeAbsence,
		liveAbsenceReason,
		readLiveAbsenceContext,
		stopNameFallback,
		type AbsenceReasonKey,
	} from '#lib/site/absence.ts';
	import { liveStatusWords, minuteReading } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { observeSize } from '#lib/utils/observedSize.ts';
	import MapDetailAlerts from './MapDetailAlerts.svelte';
	import type { MapHoverPeek } from './mapHoverPeek';
	import { MAP_SELECTION_DETAIL_COPY } from './mapSelectionDetail.copy';
	import { formatAge } from './mapSelectionDetail.logic';
	import { mapStatusLabel } from './mapStatusLabels.ts';

	interface HoverFact {
		readonly label: string;
		readonly value: string;
		readonly detail?: string;
		readonly mono?: boolean;
		readonly glyph?: string;
		readonly glyphColor?: string;
	}

	interface HoverAction {
		readonly label: string;
		readonly href?: string;
		readonly onclick?: () => void;
	}

	interface Props {
		peek: MapHoverPeek;
		locale: Locale;
		/** The agency's own gap, said when the city declares that its feed gives no next stop. */
		feedGap?: string | null;
		/** When pinned via touch tap, expose dismiss and navigation controls; desktop hover stays inert. */
		pinned?: boolean;
		anchor?: FloatingAnchor | null;
		bounds?: FloatingRect | null;
		class?: string;
		ondismiss?: () => void;
		onopendetail?: () => void;
	}

	const { line, readName } = transitDisplay();
	const titleId = $props.id();

	let {
		peek,
		locale,
		feedGap = null,
		pinned = false,
		anchor = null,
		bounds = null,
		class: className,
		ondismiss,
		onopendetail,
	}: Props = $props();

	let measuredSize = $state({ width: 0, height: 0 });
	let parentBounds = $state<FloatingRect | null>(null);

	function measureCard(node: HTMLElement): { destroy: () => void } {
		const update = () => {
			const rect = node.getBoundingClientRect();
			const width = rect.width || node.offsetWidth;
			const height = rect.height || node.offsetHeight;
			if (width !== measuredSize.width || height !== measuredSize.height) {
				measuredSize = { width, height };
			}
			const host = node.offsetParent as HTMLElement | null;
			if (host) {
				const hostWidth = host.clientWidth || host.getBoundingClientRect().width;
				const hostHeight = host.clientHeight || host.getBoundingClientRect().height;
				if (
					!parentBounds ||
					parentBounds.width !== hostWidth ||
					parentBounds.height !== hostHeight
				) {
					parentBounds = { x: 0, y: 0, width: hostWidth, height: hostHeight };
				}
			}
		};
		update();
		return { destroy: observeSize(node, update) };
	}

	const smartPlacement = $derived.by(() => {
		if (!anchor) return null;
		const effectiveBounds =
			bounds ??
			parentBounds ??
			(typeof window !== 'undefined'
				? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
				: { x: 0, y: 0, width: 800, height: 600 });
		return placeFloatingSurface({
			anchor,
			surface: measuredSize,
			bounds: effectiveBounds,
			preferredSide: 'top',
			gap: 14,
			obstacles: [],
		});
	});

	const positionStyle = $derived(
		smartPlacement
			? `transform: translate3d(${smartPlacement.x}px, ${smartPlacement.y}px, 0);`
			: undefined,
	);

	const absenceContext = readLiveAbsenceContext();
	const t = $derived(MAP_SELECTION_DETAIL_COPY[locale]);
	const closeLabel = $derived(locale === 'fr' ? 'Fermer' : 'Close');
	const showDismiss = $derived(pinned && Boolean(ondismiss));
	const kindLabel = $derived(
		peek.kind === 'record'
			? peek.kindLabel
			: peek.kind === 'vehicle'
				? t.vehicle
				: peek.kind === 'route'
					? t.route
					: t.stop,
	);
	const title = $derived(
		peek.kind === 'stop' && peek.nameAbsent ? stopNameFallback(peek.id, locale) : peek.title,
	);
	const badge = $derived(
		peek.kind === 'record'
			? (peek.lineCode ?? undefined)
			: peek.kind === 'vehicle' && peek.route
				? `${t.route} ${line(peek.route.id)}`
				: undefined,
	);
	const subtitle = $derived(
		peek.kind === 'record'
			? (peek.subtitle ?? undefined)
			: peek.kind === 'vehicle' && peek.route
				? peek.route.longName
					? readName(peek.route.longName, locale)
					: `${t.route} ${line(peek.route.id)}`
				: peek.kind === 'route'
					? peek.longName
						? readName(peek.longName, locale)
						: `${t.route} ${peek.title}`
					: undefined,
	);
	const vehicleAbsence = $derived(
		liveAbsenceReason('vehicle-delay', {
			...absenceContext(),
			notReporting: peek.kind === 'vehicle' && peek.notReportingAgeS != null,
			unsupported:
				peek.kind === 'vehicle' &&
				routeHasNoLiveData(absenceContext().providerId, peek.route?.type),
		}),
	);
	const simpleFacts = $derived.by((): readonly HoverFact[] => {
		if (peek.kind === 'record') return peek.facts;
		if (peek.kind === 'stop') {
			return [
				{ label: t.stopCode, value: peek.code ?? peek.id, mono: true },
				{ label: t.approaching, value: t.vehicleCount(peek.vehicleCount) },
				{
					label: t.departuresLabel,
					value:
						peek.departureCount == null
							? t.departuresUnavailable
							: t.departures(peek.departureCount),
				},
			];
		}
		return [];
	});
	const recordActions = $derived.by((): readonly HoverAction[] => {
		if (peek.kind !== 'record' || !pinned) return [];
		const list: HoverAction[] = [];
		if (peek.action) list.push({ label: peek.action.label, href: peek.action.href });
		if (onopendetail) {
			list.push({ label: locale === 'fr' ? 'Détails' : 'Details', onclick: onopendetail });
		}
		return list;
	});
	const hasServingLines = $derived(
		peek.kind === 'record' && pinned && Boolean(peek.servingLines?.length),
	);
	const showFooter = $derived(pinned && (recordActions.length > 0 || hasServingLines));

	function absenceOf(reason: AbsenceReasonKey, params?: Readonly<Record<string, string | number>>) {
		return describeAbsence(reason, locale, params);
	}
</script>

{#snippet absentPill(
	reason: AbsenceReasonKey,
	params?: Readonly<Record<string, string | number>>,
	extraClass?: string,
)}
	{@const d = absenceOf(reason, params)}
	<AbsentValue label={d.label} explanation={d.why} class={extraClass} />
{/snippet}

<article
	use:measureCard
	class={cn('map-hover-card', className)}
	data-slot="map-hover-card"
	data-kind={peek.kind}
	data-pinned={pinned ? 'true' : undefined}
	data-placed={smartPlacement ? 'anchor' : undefined}
	data-side={smartPlacement?.side}
	data-avoids-anchor={smartPlacement ? (smartPlacement.avoidsAnchor ? 'true' : 'false') : undefined}
	aria-labelledby={titleId}
	style={positionStyle}
>
	<Card edge="neutral" textSize="inherit" class="map-hover-card-surface gap-2 p-3">
		<header class="hover-header" class:hover-header--pinned={showDismiss}>
			<div class="hover-header-copy">
				<p class="hover-category" data-slot="map-hover-category">{kindLabel}</p>
				<h2 id={titleId} class="hover-title">{title}</h2>
			</div>
			{#if showDismiss}
				<Button
					type="button"
					variant="ghost"
					size="icon-tap"
					class="hover-close"
					data-slot="map-hover-close"
					aria-label={closeLabel}
					onclick={ondismiss}
				>
					<XIcon aria-hidden="true" />
				</Button>
			{/if}
		</header>

		{#if badge || subtitle}
			<p class="hover-lede" data-slot="map-hover-lede">
				{#if badge}
					<Badge variant="tag" size="xs" class="hover-badge">{badge}</Badge>
				{/if}
				{#if subtitle}
					<span class="hover-subtitle">{subtitle}</span>
				{/if}
			</p>
		{/if}

		{#if peek.kind === 'vehicle'}
			{#if !peek.route}
				{@render absentPill(vehicleAbsence)}
			{:else if peek.route.labelInferred}
				{@render absentPill('inferred')}
			{/if}
			{#if peek.notReportingAgeS != null}
				{@render absentPill(
					'last-seen',
					{ age: t.ago(formatAge(peek.notReportingAgeS)) },
					'map-peek-stale',
				)}
			{/if}
			<Separator decorative />
			<dl class="hover-facts" data-slot="map-hover-facts">
				<div class="hover-fact-row">
					<dt>{t.status}</dt>
					<dd class="hover-fact-value map-peek-status">
						{#if !isInService({ trip: peek.tripId })}
							{vehicleServiceCopy[locale].status}
						{:else}
							{@const statusWords = liveStatusWords(
								peek.status,
								mapStatusLabel(locale, peek.status),
								peek.delayMin == null ? null : peek.delayMin * 60,
								locale,
							)}
							{#if peek.delayMin != null || peek.status !== 'unknown'}
								<span class="peek-status" data-status={peek.status}
									><span
										class="hover-fact-glyph"
										aria-hidden="true"
										style:color={statusVar(peek.status)}>{STATUS_GLYPH[peek.status]}</span
									>
									{statusWords.label}</span
								>
							{/if}
							{#if peek.delayMin == null}
								{@render absentPill(vehicleAbsence)}
							{:else if statusWords.detail}
								<span class="hover-detail map-peek-delay">{statusWords.detail}</span>
							{:else if peek.status === 'unknown'}
								<span class="hover-detail map-peek-delay"
									>{minuteReading(peek.delayMin, locale, true)}</span
								>
							{/if}
						{/if}
					</dd>
				</div>
				<div class="hover-fact-row">
					<dt>{t.nextStop}</dt>
					<dd>
						{#if peek.nextStop}
							{peek.nextStop.nameAbsent
								? stopNameFallback(peek.nextStop.id, locale)
								: peek.nextStop.name}
						{:else if feedGap && peek.notReportingAgeS == null}
							<span class="map-peek-gap" data-slot="next-stop-feed-gap">{feedGap}</span>
						{:else}
							{@render absentPill(
								liveAbsenceReason('next-stop', {
									...absenceContext(),
									notReporting: peek.notReportingAgeS != null,
									scheduleMissing: peek.nextStopAbsence === 'not-in-schedule',
									unsupported: routeHasNoLiveData(absenceContext().providerId, peek.route?.type),
								}),
							)}
						{/if}
					</dd>
				</div>
			</dl>
		{:else if peek.kind === 'route'}
			{#if peek.labelInferred}
				{@render absentPill('inferred')}
			{/if}
			<Separator decorative />
			<dl class="hover-facts" data-slot="map-hover-facts">
				<div class="hover-fact-row">
					<dt>{t.direction}</dt>
					<dd>
						{#if peek.directionLabel}
							{peek.directionLabel}
						{:else}
							{@render absentPill('not-in-schedule')}
						{/if}
					</dd>
				</div>
				<div class="hover-fact-row">
					<dt>{t.liveVehicles}</dt>
					<dd>
						{#if peek.visibleVehicleCount === 0 && routeHasNoLiveData(absenceContext().providerId, peek.type)}
							{@render absentPill('metro-no-realtime')}
						{:else}
							{t.visibleVehicles(peek.visibleVehicleCount)}
						{/if}
					</dd>
				</div>
			</dl>
		{:else if simpleFacts.length > 0}
			<Separator decorative />
			<dl class="hover-facts" data-slot="map-hover-facts">
				{#each simpleFacts as fact, index (`${fact.label}-${index}`)}
					<div class="hover-fact-row">
						<dt>{fact.label}</dt>
						<dd class="hover-fact-value">
							{#if fact.glyph}
								<span class="hover-fact-glyph" style:color={fact.glyphColor} aria-hidden="true">
									{fact.glyph}
								</span>
							{/if}
							<span class:hover-mono={fact.mono}>{fact.value}</span>
							{#if fact.detail}
								<span class="hover-detail">{fact.detail}</span>
							{/if}
						</dd>
					</div>
				{/each}
			</dl>
		{/if}

		{#if peek.alerts && peek.alerts.length > 0}
			<MapDetailAlerts alerts={peek.alerts} {locale} {t} />
		{/if}

		{#if showFooter}
			<Separator decorative />
			<div class="hover-actions" data-slot="map-hover-actions">
				{#each recordActions as action, index (`${action.label}-${index}`)}
					{#if action.href != null}
						<Button
							variant="ghost"
							size="sm"
							href={action.href}
							class="hover-action min-h-11"
							onclick={action.onclick}
						>
							{action.label}
						</Button>
					{:else}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="hover-action min-h-11"
							onclick={action.onclick}
						>
							{action.label}
						</Button>
					{/if}
				{/each}
				{#if peek.kind === 'record' && peek.servingLines?.length}
					<ul
						class="peek-serving-lines"
						aria-label={locale === 'fr'
							? 'Lignes qui desservent ce segment'
							: 'Lines serving this segment'}
					>
						{#each peek.servingLines as servingLine (servingLine.id)}
							<li>
								<a class="peek-serving-link" href={servingLine.href}>{servingLine.label}</a>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		{/if}
	</Card>
</article>

<style>
	.map-hover-card {
		display: block;
		min-inline-size: min(14rem, 100%);
		max-inline-size: min(20rem, 100%);
		font-family: var(--font-body);
		color: var(--foreground);
		pointer-events: none;
	}

	.map-hover-card[data-pinned='true'] {
		pointer-events: auto;
	}

	.map-hover-card[data-placed='anchor'] {
		position: absolute;
		z-index: var(--z-overlay);
		inset-block-start: 0;
		inset-inline-start: 0;
		will-change: transform;
	}

	.map-hover-card :global(.map-hover-card-surface) {
		box-shadow: var(--shadow-card);
	}

	.hover-header {
		display: grid;
		gap: 0.125rem;
		min-inline-size: 0;
	}

	.hover-header--pinned {
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: start;
		column-gap: 0.5rem;
	}

	.hover-header-copy {
		display: grid;
		gap: 0.125rem;
		min-inline-size: 0;
	}

	.map-hover-card :global(.hover-close) {
		margin: -0.5rem -0.5rem -0.5rem 0;
		color: var(--muted-foreground);
	}

	.map-hover-card :global(.hover-close:hover) {
		color: var(--foreground);
	}

	.hover-category {
		margin: 0;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}

	.hover-title {
		margin: 0;
		min-inline-size: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		font-variant-numeric: tabular-nums;
	}

	.hover-lede {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		min-inline-size: 0;
		margin: 0;
		font-size: var(--text-small);
		line-height: 1.4;
		color: var(--muted-foreground);
	}

	.hover-lede :global(.hover-badge) {
		font-family: var(--font-mono);
		white-space: nowrap;
	}

	.hover-subtitle {
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}

	.hover-facts {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		margin: 0;
	}

	.hover-fact-row {
		display: grid;
		grid-template-columns: minmax(5rem, 7rem) minmax(0, 1fr);
		column-gap: 0.75rem;
		align-items: baseline;
		padding-block: 0.375rem;
	}

	dt {
		min-inline-size: 0;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		line-height: 1.3;
		color: var(--muted-foreground);
	}

	dd {
		min-inline-size: 0;
		margin: 0;
		overflow-wrap: anywhere;
		font-size: var(--text-small);
		line-height: 1.4;
	}

	.hover-fact-value {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
	}

	.hover-fact-glyph {
		margin-inline-end: 0.125rem;
		font-family: var(--font-mono);
		font-weight: 800;
	}

	.hover-mono,
	.hover-detail {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}

	.hover-detail {
		color: var(--muted-foreground);
	}

	.hover-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
	}

	.map-hover-card :global(.hover-action) {
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
	}

	.peek-serving-lines {
		flex-basis: 100%;
		display: flex;
		flex-wrap: wrap;
		gap: 0.125rem 0.75rem;
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.peek-serving-link {
		display: inline-flex;
		align-items: center;
		min-block-size: var(--size-tap-min);
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
		border-radius: var(--radius-sm);
	}

	.map-hover-card :global(.hover-action:focus-visible),
	.map-hover-card :global(.hover-close:focus-visible),
	.peek-serving-link:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	@media (prefers-reduced-motion: reduce) {
		.map-hover-card[data-placed='anchor'] {
			will-change: auto;
		}
	}
</style>
