<script lang="ts">
	import { Badge } from '@yesid/ui/badge';
	import { Separator } from '@yesid/ui/separator';
	import { isInService, vehicleServiceCopy } from '#lib/live/vehicleService.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	const { line, readName } = transitDisplay();
	import type { Locale } from '#lib/i18n/index.ts';
	import { AbsentValue } from '#lib/components/edge/index.ts';
	import {
		stopNameFallback,
		liveAbsenceReason,
		readLiveAbsenceContext,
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
		/** The agency's own gap, said when the city's feed gives no next stop at all. */
		feedGap?: string | null;
		/** When pinned via touch tap, expose dismiss and navigation controls; desktop hover stays inert. */
		pinned?: boolean;
		ondismiss?: () => void;
		onopendetail?: () => void;
	}

	let { peek, locale, feedGap = null, pinned = false, ondismiss, onopendetail }: Props = $props();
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
	const vehicleAbsence = $derived(
		liveAbsenceReason('vehicle-delay', {
			...absenceContext(),
			notReporting: peek.kind === 'vehicle' && peek.notReportingAgeS != null,
			unsupported:
				peek.kind === 'vehicle' &&
				routeHasNoLiveData(absenceContext().providerId, peek.route?.type),
		}),
	);
</script>

<!-- A glance at what the pointer is on: the same header and fact rows as the
     detail panel, cut to what helps decide whether to open it. Passive: no
     controls, no live region. -->
<article class="map-hover-peek" data-kind={peek.kind} data-pinned={pinned ? 'true' : undefined}>
	<header class="peek-header" class:peek-header--pinned={pinned}>
		<div class="peek-header-copy">
			<p class="peek-kind">{kindLabel}</p>
			<h2 class="peek-title">{title}</h2>
		</div>
		{#if pinned && ondismiss}
			<button
				type="button"
				class="peek-close"
				data-slot="map-peek-close"
				aria-label={locale === 'fr' ? 'Fermer' : 'Close'}
				onclick={ondismiss}
			>
				<span aria-hidden="true">×</span>
			</button>
		{/if}
	</header>

	{#if peek.kind === 'record'}
		{#if peek.lineCode || peek.subtitle}
			<p class="peek-lede" data-slot="peek-lede">
				{#if peek.lineCode}
					<Badge variant="tag" size="xs" class="peek-route-tag">{peek.lineCode}</Badge>
				{/if}
				{#if peek.subtitle}
					<span class="peek-lede-item">{peek.subtitle}</span>
				{/if}
			</p>
		{/if}
		<Separator decorative />
		<dl class="peek-facts">
			{#each peek.facts as fact (fact.label)}
				<div>
					<dt>{fact.label}</dt>
					<dd class="map-peek-status">
						<span class:peek-data={fact.mono}>{fact.value}</span>
						{#if fact.detail}
							<span class="map-peek-delay">{fact.detail}</span>
						{/if}
					</dd>
				</div>
			{/each}
		</dl>
		{#if pinned && (peek.action || peek.servingLines?.length || onopendetail)}
			<Separator decorative />
			<div class="peek-actions">
				{#if peek.action}
					<a class="peek-action" href={peek.action.href} data-slot="map-peek-action"
						>{peek.action.label}</a
					>
				{/if}
				{#if onopendetail}
					<button
						type="button"
						class="peek-action peek-action-button"
						data-slot="map-peek-details"
						onclick={onopendetail}
					>
						{locale === 'fr' ? 'Détails' : 'Details'}
					</button>
				{/if}
			</div>
			{#if peek.servingLines?.length}
				<ul
					class="peek-serving-lines"
					aria-label={locale === 'fr'
						? 'Lignes qui desservent ce segment'
						: 'Lines serving this segment'}
				>
					{#each peek.servingLines as servingLine (servingLine.id)}
						<li>
							<a class="peek-action" href={servingLine.href}>{servingLine.label}</a>
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	{:else if peek.kind === 'vehicle'}
		<p class="peek-lede" data-slot="peek-lede">
			{#if peek.route}
				<Badge variant="tag" size="xs" class="peek-route-tag">{t.route} {line(peek.route.id)}</Badge
				>
				<span class="peek-lede-item"
					>{peek.route.longName
						? readName(peek.route.longName, locale)
						: `${t.route} ${line(peek.route.id)}`}</span
				>
				{#if peek.route.labelInferred}<AbsentValue reason="inferred" {locale} />{/if}
			{:else}
				<AbsentValue reason={vehicleAbsence} {locale} />
			{/if}
		</p>
		{#if peek.notReportingAgeS != null}
			<AbsentValue
				reason="last-seen"
				params={{
					age: t.ago(formatAge(peek.notReportingAgeS)),
				}}
				{locale}
				class="map-peek-stale"
			/>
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
							<!-- The panel's status mark: a coloured glyph before the plain label. -->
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
							<AbsentValue reason={vehicleAbsence} {locale} />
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
						<AbsentValue
							reason={liveAbsenceReason('next-stop', {
								...absenceContext(),
								notReporting: peek.notReportingAgeS != null,
								scheduleMissing: peek.nextStopAbsence === 'not-in-schedule',
								unsupported: routeHasNoLiveData(absenceContext().providerId, peek.route?.type),
							})}
							{locale}
						/>
					{/if}
				</dd>
			</div>
		</dl>
	{:else if peek.kind === 'route'}
		<p class="peek-lede" data-slot="peek-lede">
			<span class="peek-lede-item"
				>{peek.longName ? readName(peek.longName, locale) : `${t.route} ${peek.title}`}</span
			>
			{#if peek.labelInferred}<AbsentValue reason="inferred" {locale} />{/if}
		</p>
		<Separator decorative />
		<dl class="peek-facts">
			<div>
				<dt>{t.direction}</dt>
				<dd>
					{#if peek.directionLabel}{peek.directionLabel}{:else}<AbsentValue
							reason="not-in-schedule"
							{locale}
						/>{/if}
				</dd>
			</div>
			<div>
				<dt>{t.liveVehicles}</dt>
				<dd>
					{#if peek.visibleVehicleCount === 0 && routeHasNoLiveData(absenceContext().providerId, peek.type)}
						<AbsentValue reason="metro-no-realtime" {locale} />
					{:else}{t.visibleVehicles(peek.visibleVehicleCount)}{/if}
				</dd>
			</div>
		</dl>
	{:else}
		<Separator decorative />
		<dl class="peek-facts">
			<div>
				<dt>{t.stopCode}</dt>
				<dd class="peek-data">{peek.code ?? peek.id}</dd>
			</div>
			<div>
				<dt>{t.approaching}</dt>
				<dd>{t.vehicleCount(peek.vehicleCount)}</dd>
			</div>
			<div>
				<dt>{t.departuresLabel}</dt>
				<dd>
					{peek.departureCount == null
						? t.departuresUnavailable
						: t.departures(peek.departureCount)}
				</dd>
			</div>
		</dl>
	{/if}

	{#if peek.alerts && peek.alerts.length > 0}<MapDetailAlerts
			alerts={peek.alerts}
			{locale}
			{t}
			presentation="peek-passive"
		/>{/if}
</article>

<style>
	.map-hover-peek {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.5rem;
		min-width: min(14rem, 100%);
		font-family: var(--font-body);
		color: var(--foreground);
	}
	/* The detail panel's header: kind label over the name in the heading face. */
	.peek-header {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.peek-header--pinned {
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: start;
		column-gap: 0.5rem;
	}
	.peek-header-copy {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.peek-close {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
		margin: -0.5rem -0.5rem -0.5rem 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--muted-foreground);
		font-family: var(--font-mono);
		font-size: 1.25rem;
		line-height: 1;
		cursor: pointer;
	}
	.peek-close:hover {
		color: var(--foreground);
	}
	.peek-close:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}
	.peek-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.25rem 0.75rem;
	}
	.peek-action {
		display: inline-flex;
		align-items: center;
		min-block-size: var(--size-tap-min);
		margin-block: -0.375rem;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
		border-radius: var(--radius-sm);
		width: fit-content;
	}
	.peek-action-button {
		border: 0;
		padding: 0;
		background: transparent;
		cursor: pointer;
	}
	.peek-serving-lines {
		display: flex;
		flex-wrap: wrap;
		gap: 0.125rem 0.75rem;
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.peek-action:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
	.peek-kind {
		margin: 0;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}
	.peek-title {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		font-variant-numeric: tabular-nums;
	}
	.peek-lede {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		min-width: 0;
		margin: 0;
		font-size: var(--text-small);
		line-height: 1.4;
		color: var(--muted-foreground);
	}
	.peek-lede :global(.peek-route-tag) {
		font-family: var(--font-mono);
		white-space: nowrap;
	}
	.peek-lede-item {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	/* Label | value rows, the panel's fact grid at glance density. */
	.peek-facts {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		margin: 0;
	}
	.peek-facts > div {
		display: grid;
		grid-template-columns: 7rem minmax(0, 1fr);
		column-gap: 0.75rem;
		align-items: baseline;
		padding-block: 0.375rem;
	}
	dt {
		min-width: 0;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		line-height: 1.3;
		color: var(--muted-foreground);
	}
	dd {
		min-width: 0;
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
	.map-peek-delay,
	.peek-data {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}
	.map-peek-delay {
		color: var(--muted-foreground);
	}
</style>
