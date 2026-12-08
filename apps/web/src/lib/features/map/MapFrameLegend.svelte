<script lang="ts">
	import { ChartDetails } from '@yesid/ui/chart';
	import { createRawSnippet } from 'svelte';
	import { RoutePlate } from '@yesid/ui/brand';
	import { Card } from '@yesid/ui/card';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { mapRailCardStyle } from '#lib/components/shell/railCard.ts';
	import {
		MapLegend,
		type MapLegendItem,
		type MapLegendProps,
	} from '#lib/components/map/chrome/index.ts';
	import { statusVar } from '#lib/components/dataviz/tokens.ts';
	import { mapOccupancyColour } from '#lib/components/map/vehicleSprites.ts';
	import { OCCUPANCY_CODES } from '#lib/schemas/types.ts';
	import { OCCUPANCY_LABELS } from '#lib/providers/enumLabels.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { ON_TIME_LIMITS_S } from '#lib/live/statusBands.ts';
	import { mapLegend, recordLayerTitle, type LegendColourBy, type LegendMark } from './mapLegend';
	import { copy } from './map.copy';
	import { recordColours, recordUnmeasuredLine, type RecordMapLayer } from './recordMap';
	import { MAP_RECORD_STATE, type MapRecordUnmeasuredState } from './recordMapAnswer';

	let {
		locale,
		layer,
		colourBy,
		staleCutoffS,
		collapsible = false,
		railName,
		scheduleOnlyLines = true,
		threeD = false,
		approximate = false,
	}: {
		locale: Locale;
		layer: RecordMapLayer;
		colourBy: LegendColourBy;
		staleCutoffS: number;
		collapsible?: boolean;
		railName?: string;
		/** False hides the rail key for a city that declares no line without live data. */
		scheduleOnlyLines?: boolean;
		threeD?: boolean;
		approximate?: boolean;
	} = $props();

	let open = $state(true);
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const legendText =
		'text-sm leading-tight [--text-small:var(--text-caption)] [&_ol>li>span]:min-h-[16px]';
	const legendClass = `gap-0 p-2 ${legendText}`;
	const live = $derived(mapLegend(locale, { colourBy, staleCutoffS }));
	const staleLabel = $derived.by(() => {
		const total = Math.max(0, Math.round(staleCutoffS));
		const m = Math.floor(total / 60);
		const sec = total % 60;
		const nb = '\u00a0';
		const span = [m ? `${m}${nb}min` : '', sec ? `${sec}${nb}s` : ''].filter(Boolean).join(nb);
		return tr(`No position for ${span} or more`, `Aucune position depuis ${span} ou plus`);
	});
	const early = -ON_TIME_LIMITS_S.from / 60;
	const late = ON_TIME_LIMITS_S.through / 60;
	const detail = $derived({
		early: tr(
			`more than ${early} minute ahead of the timetable`,
			`plus de ${early} minute d’avance sur l’horaire`,
		),
		on_time: tr(
			`between ${early} minute early and ${late} minutes late`,
			`entre ${early} minute d’avance et ${late} minutes de retard`,
		),
		late: tr(
			`more than ${late} minutes behind the timetable`,
			`plus de ${late} minutes de retard sur l’horaire`,
		),
		unknown: tr(
			'reporting, with no trip to compare it with',
			'un signalement sans trajet de référence',
		),
	});

	function symbol(mark: LegendMark) {
		if (mark.kind === 'status') {
			return createRawSnippet(() => ({
				render: () =>
					`<svg width="16" height="16" viewBox="0 0 26 26" aria-hidden="true" style="color:${statusVar(mark.code)}"><path fill="currentColor" fill-rule="evenodd" d="M10.5 3.5h5a4 4 0 0 1 4 4v11a4 4 0 0 1-4 4h-5a4 4 0 0 1-4-4v-11a4 4 0 0 1 4-4Zm0.4 2.4a2 2 0 0 0-2 2v1.6a2 2 0 0 0 2 2h4.2a2 2 0 0 0 2-2V7.9a2 2 0 0 0-2-2h-4.2ZM11.25 19.1a1.15 1.15 0 1 0-2.3 0 1.15 1.15 0 0 0 2.3 0Zm5.8 0a1.15 1.15 0 1 0-2.3 0 1.15 1.15 0 0 0 2.3 0Z"/></svg>`,
			}));
		}
		return emptyMark;
	}

	const groups = $derived.by(() => {
		if (layer !== 'live') {
			// One swatch and its whole label per row: five labels under five narrow swatches wrap.
			const reading = recordScale
				? [
						{
							title: recordScale.title,
							items: [
								...recordScale.steps.map(
									({ label, swatch }): MapLegendItem => ({ label, symbol: stepMark(swatch) }),
								),
								...recordScale.states,
							],
						},
					]
				: [];
			return reading;
		}
		const network = {
			title: tr('The network', 'Le réseau'),
			items: [
				{ label: tr('Line with live data', 'Ligne avec données en direct'), symbol: lineMark },
				{ label: tr('Line number', 'Numéro de ligne'), symbol: numberMark },
				...(scheduleOnlyLines
					? [
							{
								label: tr(
									`Rail${railName ? ` (${railName})` : ''}: schedule only, no live data`,
									`Rail${railName ? ` (${railName})` : ''}\u00a0: horaire seulement, aucune donnée en direct`,
								),
								symbol: railMark,
							},
						]
					: []),
				{ label: tr('Selected', 'Sélection'), symbol: selectedMark },
				{ label: copy[locale].legend.stop, symbol: stopMark },
				{ label: copy[locale].legend.heading, symbol: headingMark },
				// The mark a vehicle takes when it stops reporting, at the map's own cutoff.
				{ label: staleLabel, symbol: staleMark },
			] satisfies MapLegendItem[],
		};
		if (colourBy === 'occupancy') return [network];
		// mapLegend always opens with the colour group.
		const colour = live.groups[0]!;
		return [
			{
				title:
					colourBy === 'status'
						? tr(
								'Vehicles, by their delay at the last report',
								'Véhicules, selon le retard au dernier signalement',
							)
						: colour.heading,
				items: colour.rows.map(
					(row): MapLegendItem => ({
						label:
							row.mark.kind === 'status'
								? `${row.label}${row.mark.code === 'early' ? ' (violet)' : ''}${locale === 'fr' ? '\u00a0: ' : ': '}${detail[row.mark.code]}`
								: row.label,
						symbol: symbol(row.mark),
					}),
				),
			},
			network,
		];
	});
	const scale = $derived.by((): MapLegendProps['scale'] => {
		if (layer !== 'live' || colourBy !== 'occupancy') return undefined;
		return {
			title: tr('Room on board', 'Places à bord'),
			steps: OCCUPANCY_CODES.map((code) => ({
				label: OCCUPANCY_LABELS[locale][code],
				swatch: mapOccupancyColour(code),
			})),
		};
	});
	const recordScale = $derived.by(() => {
		if (layer === 'live') return null;
		const labels =
			layer === 'stops'
				? [
						tr('Under 10%', 'Moins de 10\u00a0%'),
						tr('10 to under 15%', '10 à moins de 15\u00a0%'),
						tr('15 to under 20%', '15 à moins de 20\u00a0%'),
						tr('20 to under 25%', '20 à moins de 25\u00a0%'),
						tr('25% and over', '25\u00a0% et plus'),
					]
				: layer === 'speed'
					? [
							tr('35\u00a0km/h and over', '35\u00a0km/h et plus'),
							tr('25 to under 35\u00a0km/h', '25 à moins de 35\u00a0km/h'),
							tr('18 to under 25\u00a0km/h', '18 à moins de 25\u00a0km/h'),
							tr('12 to under 18\u00a0km/h', '12 à moins de 18\u00a0km/h'),
							tr('Under 12\u00a0km/h', 'Moins de 12\u00a0km/h'),
						]
					: [
							layer === 'waits'
								? tr('No extra wait', 'Aucune attente en plus')
								: tr('No time lost', 'Aucun temps perdu'),
							tr('Under 30\u00a0s', 'Moins de 30\u00a0s'),
							tr('30 to under 60\u00a0s', '30 à moins de 60\u00a0s'),
							tr('1 to under 2\u00a0min', '1 à moins de 2\u00a0min'),
							tr('2\u00a0min and over', '2\u00a0min et plus'),
						];
		return {
			title: recordLayerTitle(layer, locale),
			steps: labels.map((label, index) => ({ label, swatch: recordColours[index] ?? '' })),
			states: [
				{ label: tr('Too few to judge', 'Trop peu pour juger'), symbol: lowSampleMark },
				{ label: tr('Not measured', 'Non mesuré'), symbol: noSampleMark },
				{ label: tr('No live data', 'Aucune donnée en direct'), symbol: scheduleMark },
				...((layer === 'corridors' || layer === 'clear-run' || layer === 'speed') && approximate
					? [
							{
								label: tr('Straight between stops', 'Tracé direct entre les arrêts'),
								symbol: approximateMark,
							},
						]
					: []),
			] satisfies MapLegendItem[],
		};
	});
	const steps = $derived(recordScale?.steps ?? scale?.steps ?? []);
	const stepsTitle = $derived(recordScale?.title ?? scale?.title ?? copy[locale].legend.title);
	/** A step's swatch, as wide as the state marks beside it. */
	function stepMark(swatch: string) {
		return createRawSnippet(() => ({
			render: () =>
				`<span data-record-step style="display:block;inline-size:2rem;block-size:0.75rem;border-radius:2px;background-color:${swatch}"></span>`,
		}));
	}
</script>

{#snippet networkLine(ink: string, dash?: string)}
	<svg class="map-key-line" viewBox="0 0 32 12" aria-hidden="true">
		<line x1="0" y1="8" x2="32" y2="8" stroke={ink} stroke-width="2" stroke-dasharray={dash} />
	</svg>
{/snippet}
{#snippet lineMark()}{@render networkLine('var(--muted-foreground)')}{/snippet}
{#snippet railMark()}{@render networkLine('var(--muted-foreground)', '4 6')}{/snippet}
{#snippet selectedMark()}{@render networkLine('var(--accent-text)')}{/snippet}
{#snippet stopMark()}
	<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
		<path d="M8 14C7 12 3 9 3 6a5 5 0 1 1 10 0c0 3-4 6-5 8Z" fill="var(--map-stop-fill)" />
		<circle cx="8" cy="6" r="1.5" fill="var(--card)" />
	</svg>
{/snippet}
{#snippet staleMark()}
	<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
		<rect x="2" y="2" width="12" height="12" rx="3.5" fill="var(--foreground)" />
		<path d="M8 4.6v4.2" stroke="var(--background)" stroke-width="2" stroke-linecap="round" />
		<circle cx="8" cy="11.2" r="1.1" fill="var(--background)" />
	</svg>
{/snippet}
{#snippet headingMark()}
	<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
		<path d="m8 3 5 7-5-2-5 2Z" fill="currentColor" />
	</svg>
{/snippet}
{#snippet numberMark()}<RoutePlate code="51" />{/snippet}
{#snippet emptyMark()}{/snippet}
{#snippet unmeasuredMark(state: MapRecordUnmeasuredState)}
	<svg class="record-state-mark text-muted-foreground" viewBox="0 0 32 12" aria-hidden="true">
		{#if layer === 'stops' || layer === 'waits'}
			<circle
				cx="16"
				cy="6"
				r="3"
				fill={state === MAP_RECORD_STATE.tooFew ? 'currentColor' : 'none'}
				stroke={state === MAP_RECORD_STATE.tooFew ? 'none' : 'currentColor'}
				stroke-width="1.5"
			/>
			{#if state === MAP_RECORD_STATE.noLiveData}<circle
					cx="16"
					cy="6"
					r="1.25"
					fill="currentColor"
				/>{/if}
		{:else}
			<line
				x1="1"
				y1="6"
				x2="31"
				y2="6"
				stroke="currentColor"
				stroke-linecap="round"
				stroke-width={recordUnmeasuredLine.width}
				stroke-dasharray={recordUnmeasuredLine.dashes[state]
					.map((length) => length * recordUnmeasuredLine.width)
					.join(' ')}
			/>
		{/if}
	</svg>
{/snippet}
{#snippet lowSampleMark()}{@render unmeasuredMark(MAP_RECORD_STATE.tooFew)}{/snippet}
{#snippet noSampleMark()}{@render unmeasuredMark(MAP_RECORD_STATE.notMeasured)}{/snippet}
{#snippet scheduleMark()}{@render unmeasuredMark(MAP_RECORD_STATE.noLiveData)}{/snippet}
{#snippet approximateMark()}{@render networkLine('var(--foreground)', '1 3')}{/snippet}

{#snippet notes()}
	{#if open && recordScale}
		<div class="severity-ramp mt-1.5" aria-hidden="true"></div>
	{/if}
	{#if open && layer !== 'live' && threeD}
		<p class="legend-note mt-1.5 text-muted-foreground" data-corridor-height-note>
			{layer === 'stops'
				? tr(
						'Taller columns show a higher late share. Large values are compressed.',
						'Plus la colonne est haute, plus la part en retard est grande. Les grandes valeurs sont comprimées.',
					)
				: layer === 'waits'
					? tr(
							'Taller columns show longer extra wait. Large values are compressed.',
							'Plus la colonne est haute, plus l’attente en plus est longue. Les grandes valeurs sont comprimées.',
						)
					: layer === 'speed'
						? tr(
								'Taller stretches show slower vehicle speed. Large values are compressed.',
								'Plus le tronçon est haut, plus la vitesse des véhicules est lente. Les grandes valeurs sont comprimées.',
							)
						: tr(
								'Taller stretches show more time lost. Large values are compressed.',
								'Plus le tronçon est haut, plus le temps perdu est grand. Les grandes valeurs sont comprimées.',
							)}
		</p>
	{/if}
	{#if open && layer === 'waits'}
		<p class="legend-note mt-1.5 text-muted-foreground" data-waits-legend-note>
			{tr(
				'The map shows the longest wait at each stop. The list breaks it down by line and direction.',
				'La carte montre la plus longue attente à chaque arrêt. La liste la détaille par ligne et direction.',
			)}
		</p>
	{/if}
{/snippet}

{#snippet legendCard()}
	{#if collapsible}
		<!-- The map rail's Legend card: the same collapsible card as every control above it. -->
		<RailCard
			label={copy[locale].legend.title}
			bind:open
			persistKey="transit:map-legend-open"
			class={legendText}
			style={mapRailCardStyle}
			data-map-legend="desktop"
			data-record-legend={layer !== 'live' ? '' : undefined}
		>
			<MapLegend
				class="contents"
				title={copy[locale].legend.title}
				titleHidden
				{groups}
				{scale}
				scalePlacement="before-groups"
			/>
			{@render notes()}
		</RailCard>
	{:else}
		<Card
			edge="neutral"
			class={legendClass}
			data-map-legend="phone"
			data-record-legend={layer !== 'live' ? '' : undefined}
		>
			<MapLegend
				class="contents"
				title={copy[locale].legend.title}
				{groups}
				{scale}
				scalePlacement="before-groups"
			/>
			{@render notes()}
		</Card>
	{/if}
{/snippet}

<!-- Step tooltips need the chart wrapper; a legend without steps stays one named group. -->
{#if steps.length}
	<ChartDetails
		label={stepsTitle}
		targets={recordScale ? 'li:has([data-record-step])' : 'ol[aria-label] > li'}
		readings={open
			? steps.map((step) => ({
					key: step.label,
					heading: stepsTitle,
					rows: [{ label: tr('Range', 'Plage'), value: step.label, colorVar: step.swatch }],
				}))
			: []}
	>
		{@render legendCard()}
	</ChartDetails>
{:else}
	{@render legendCard()}
{/if}

<style>
	:global([data-map-legend]) {
		container: map-legend / inline-size;
	}

	/* The rail card's body is a wrapping row of controls; the key reads top to bottom instead. */
	:global(.rail-card[data-map-legend] > .controls-rail__body:not([hidden])) {
		display: block;
	}

	:global([data-map-legend] :is(button, p, li, ol[role='list'])) {
		overflow-wrap: normal;
		word-break: normal;
		hyphens: none;
	}

	/* Give each swatch and its label room for the longest word in that label. */
	:global([data-map-legend] ol[role='list']) {
		grid-template-columns: repeat(var(--legend-steps), minmax(min-content, 1fr));
	}

	:global([data-record-legend] .group-title) {
		margin-block: 0.375rem 0.25rem;
	}

	:global([data-record-legend] .items) {
		gap: 0.125rem;
	}

	.legend-note {
		font-size: var(--text-caption);
		line-height: 1.3;
	}

	@media (max-height: 58rem) {
		:global([data-map-legend='desktop'][data-record-legend] .group-title) {
			margin-block: 0 0.0625rem;
			font-size: var(--text-caption);
			line-height: 1.15;
		}
		:global([data-map-legend='desktop'][data-record-legend] .items) {
			gap: 0;
			font-size: var(--text-caption);
			line-height: 1.14;
		}
		:global([data-map-legend='desktop'][data-record-legend]) .severity-ramp,
		:global([data-map-legend='desktop'][data-record-legend]) .legend-note {
			margin-block-start: 0.1875rem;
			line-height: 1.15;
		}
	}

	@container map-legend (inline-size < 14rem) {
		:global([data-map-legend] ol[role='list']) {
			grid-template-columns: minmax(0, 1fr);
			gap: 0.25rem;
			text-align: start;
		}

		:global([data-map-legend] ol[role='list'] > li) {
			display: grid;
			grid-template-columns: 1.5em minmax(0, 1fr);
			align-items: center;
			gap: 0.5em;
		}

		:global([data-map-legend] ol[role='list'] > li > [aria-hidden='true']) {
			margin-block-end: 0;
			border-radius: var(--radius-sm);
		}
	}

	.record-state-mark {
		inline-size: 2rem;
		block-size: 0.75rem;
		margin-block-start: 0.15em;
	}
	.map-key-line {
		inline-size: 100%;
		block-size: 0.75rem;
	}
</style>
