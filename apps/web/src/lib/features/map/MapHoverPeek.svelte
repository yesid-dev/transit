<script lang="ts">
	import { AbsentValue } from '@yesid/ui/dashboard';
	import {
		MapHoverCard,
		type FloatingAnchor,
		type FloatingRect,
		type MapHoverAction,
		type MapHoverFact,
	} from '#lib/components/map/chrome/index.ts';
	import { Separator } from '@yesid/ui/separator';
	import { isInService, vehicleServiceCopy } from '#lib/live/vehicleService.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import {
		describeAbsence,
		liveAbsenceReason,
		readLiveAbsenceContext,
		stopNameFallback,
		type AbsenceReasonKey,
	} from '#lib/site/absence.ts';
	import { routeHasNoLiveData } from '#lib/providers/providers.ts';
	import type { MapHoverPeek } from './mapHoverPeek';
	import { STATUS_GLYPH, statusVar } from '#lib/components/dataviz/tokens.ts';
	import { liveStatusWords, minuteReading } from '#lib/site/presenter.ts';
	import MapDetailAlerts from './MapDetailAlerts.svelte';
	import { MAP_SELECTION_DETAIL_COPY } from './mapSelectionDetail.copy';
	import { formatAge } from './mapSelectionDetail.logic';
	import { mapStatusLabel } from './mapStatusLabels.ts';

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

	const absenceContext = readLiveAbsenceContext();
	const t = $derived(MAP_SELECTION_DETAIL_COPY[locale]);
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
	const cardFacts = $derived.by((): readonly MapHoverFact[] => {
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
	const recordActions = $derived.by((): readonly MapHoverAction[] => {
		if (peek.kind !== 'record' || !pinned) return [];
		const list: MapHoverAction[] = [];
		if (peek.action) list.push({ label: peek.action.label, href: peek.action.href });
		if (onopendetail) {
			list.push({ label: locale === 'fr' ? 'Détails' : 'Details', onclick: onopendetail });
		}
		return list;
	});
	const hasExtra = $derived(
		peek.kind === 'vehicle' ||
			peek.kind === 'route' ||
			Boolean(peek.alerts && peek.alerts.length > 0),
	);
	const hasServingLines = $derived(
		peek.kind === 'record' && pinned && Boolean(peek.servingLines?.length),
	);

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

{#snippet extraContent()}
	{#if peek.kind === 'vehicle'}
		<div class="peek-domain-stack">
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
			<dl class="peek-facts">
				<div>
					<dt>{t.status}</dt>
					<dd class="map-peek-status">
						{#if !isInService({ trip: peek.tripId })}{vehicleServiceCopy[locale].status}{:else}
							{@const statusWords = liveStatusWords(
								peek.status,
								mapStatusLabel(locale, peek.status),
								peek.delayMin == null ? null : peek.delayMin * 60,
								locale,
							)}
							{#if peek.delayMin != null || peek.status !== 'unknown'}
								<span class="peek-status" data-status={peek.status}
									><span
										class="peek-status-glyph"
										aria-hidden="true"
										style={`--glyph: ${statusVar(peek.status)}`}>{STATUS_GLYPH[peek.status]}</span
									>
									{statusWords.label}</span
								>
							{/if}
							{#if peek.delayMin == null}
								{@render absentPill(vehicleAbsence)}
							{:else if statusWords.detail}
								<span class="map-peek-delay">{statusWords.detail}</span>
							{:else if peek.status === 'unknown'}
								<span class="map-peek-delay">{minuteReading(peek.delayMin, locale, true)}</span>
							{/if}
						{/if}
					</dd>
				</div>
				<div>
					<dt>{t.nextStop}</dt>
					<dd>
						{#if peek.nextStop}
							{#if peek.nextStop.nameAbsent}
								{stopNameFallback(peek.nextStop.id, locale)}
							{:else}
								{peek.nextStop.name}
							{/if}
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
		</div>
	{:else if peek.kind === 'route'}
		<div class="peek-domain-stack">
			{#if peek.labelInferred}
				{@render absentPill('inferred')}
			{/if}
			<Separator decorative />
			<dl class="peek-facts">
				<div>
					<dt>{t.direction}</dt>
					<dd>
						{#if peek.directionLabel}{peek.directionLabel}{:else}{@render absentPill(
								'not-in-schedule',
							)}{/if}
					</dd>
				</div>
				<div>
					<dt>{t.liveVehicles}</dt>
					<dd>
						{#if peek.visibleVehicleCount === 0 && routeHasNoLiveData(absenceContext().providerId, peek.type)}
							{@render absentPill('metro-no-realtime')}
						{:else}{t.visibleVehicles(peek.visibleVehicleCount)}{/if}
					</dd>
				</div>
			</dl>
		</div>
	{/if}

	{#if peek.alerts && peek.alerts.length > 0}
		<MapDetailAlerts alerts={peek.alerts} {locale} {t} />
	{/if}
{/snippet}

{#snippet servingLinesFooter()}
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
{/snippet}

<MapHoverCard
	category={kindLabel}
	{title}
	{badge}
	{subtitle}
	facts={cardFacts}
	{pinned}
	closeLabel={locale === 'fr' ? 'Fermer' : 'Close'}
	onDismiss={ondismiss}
	actions={recordActions}
	{anchor}
	{bounds}
	data-kind={peek.kind}
	class={className}
	children={hasExtra ? extraContent : undefined}
	footer={hasServingLines ? servingLinesFooter : undefined}
/>

<style>
	.peek-domain-stack {
		display: grid;
		gap: 0.5rem;
		min-inline-size: 0;
	}
	.peek-facts {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		margin: 0;
	}
	.peek-facts > div {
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
	.map-peek-status {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
	}
	.peek-status-glyph {
		margin-inline-end: 0.25rem;
		font-family: var(--font-mono);
		font-weight: 800;
		color: var(--glyph);
	}
	.map-peek-delay {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		color: var(--muted-foreground);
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
	.peek-serving-link:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
</style>
