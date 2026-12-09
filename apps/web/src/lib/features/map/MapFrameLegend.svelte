<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ChartDetails } from '@yesid/ui/chart';
	import { RoutePlate } from '@yesid/ui/brand';
	import { Card } from '@yesid/ui/card';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { mapRailCardStyle } from '#lib/components/shell/railCard.ts';
	import { statusVar } from '#lib/components/dataviz/tokens.ts';
	import { mapOccupancyColour } from '#lib/components/map/vehicleSprites.ts';
	import { OCCUPANCY_CODES } from '#lib/schemas/types.ts';
	import { OCCUPANCY_LABELS } from '#lib/providers/enumLabels.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { StatusCode } from '#lib/schemas/index.ts';
	import { ON_TIME_LIMITS_S } from '#lib/live/statusBands.ts';
	import { mapLegend, recordLayerTitle, type LegendColourBy } from './mapLegend';
	import { copy } from './map.copy';
	import { recordColours, recordUnmeasuredLine, type RecordMapLayer } from './recordMap';
	import { MAP_RECORD_STATE, type MapRecordUnmeasuredState } from './recordMapAnswer';

	type LegendRow =
		| { readonly label: string; readonly kind: 'snippet'; readonly symbol: Snippet }
		| { readonly label: string; readonly kind: 'status'; readonly code: StatusCode }
		| { readonly label: string; readonly kind: 'swatch'; readonly swatch: string };

	interface LegendGroup {
		readonly title: string;
		readonly items: readonly LegendRow[];
	}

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
	const live = $derived(mapLegend(locale, { colourBy }));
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

	const occupancyScale = $derived.by(() => {
		if (layer !== 'live' || colourBy !== 'occupancy') return null;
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
				{
					kind: 'snippet',
					label: tr('Too few to judge', 'Trop peu pour juger'),
					symbol: lowSampleMark,
				},
				{ kind: 'snippet', label: tr('Not measured', 'Non mesuré'), symbol: noSampleMark },
				{
					kind: 'snippet',
					label: tr('No live data', 'Aucune donnée en direct'),
					symbol: scheduleMark,
				},
				...((layer === 'corridors' || layer === 'clear-run' || layer === 'speed') && approximate
					? [
							{
								kind: 'snippet' as const,
								label: tr('Straight between stops', 'Tracé direct entre les arrêts'),
								symbol: approximateMark,
							},
						]
					: []),
			] satisfies LegendRow[],
		};
	});

	const groups = $derived.by((): readonly LegendGroup[] => {
		if (layer !== 'live') {
			if (!recordScale) return [];
			return [
				{
					title: recordScale.title,
					items: [
						...recordScale.steps.map(
							({ label, swatch }): LegendRow => ({ kind: 'swatch', label, swatch }),
						),
						...recordScale.states,
					],
				},
			];
		}
		const network: LegendGroup = {
			title: tr('The network', 'Le réseau'),
			items: [
				{
					kind: 'snippet',
					label: tr('Line with live data', 'Ligne avec données en direct'),
					symbol: lineMark,
				},
				{ kind: 'snippet', label: tr('Line number', 'Numéro de ligne'), symbol: numberMark },
				...(scheduleOnlyLines
					? [
							{
								kind: 'snippet' as const,
								label: tr(
									`Rail${railName ? ` (${railName})` : ''}: schedule only, no live data`,
									`Rail${railName ? ` (${railName})` : ''}\u00a0: horaire seulement, aucune donnée en direct`,
								),
								symbol: railMark,
							},
						]
					: []),
				{ kind: 'snippet', label: tr('Selected', 'Sélection'), symbol: selectedMark },
				{ kind: 'snippet', label: copy[locale].legend.stop, symbol: stopMark },
				{ kind: 'snippet', label: copy[locale].legend.heading, symbol: headingMark },
				{ kind: 'snippet', label: staleLabel, symbol: staleMark },
			],
		};
		if (colourBy === 'occupancy') return [network];
		return [
			{
				title: tr(
					'Vehicles, by their delay at the last report',
					'Véhicules, selon le retard au dernier signalement',
				),
				items: live.rows.map(
					({ code, label }): LegendRow => ({
						kind: 'status',
						code,
						label: `${label}${code === 'early' ? ' (violet)' : ''}${locale === 'fr' ? '\u00a0: ' : ': '}${detail[code]}`,
					}),
				),
			},
			network,
		];
	});

	const steps = $derived(recordScale?.steps ?? occupancyScale?.steps ?? []);
	const stepsTitle = $derived(
		recordScale?.title ?? occupancyScale?.title ?? copy[locale].legend.title,
	);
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

{#snippet legendBody(showTitle: boolean)}
	{#if showTitle}
		<p class="map-legend-title">{copy[locale].legend.title}</p>
	{/if}
	<div>
		{#if occupancyScale}
			<p class="group-title">{occupancyScale.title}</p>
			<ol
				class="ramp"
				role="list"
				aria-label={occupancyScale.title}
				style:--legend-steps={occupancyScale.steps.length}
			>
				{#each occupancyScale.steps as step, index (`${step.label}-${index}`)}
					<li>
						<span class="step" style:background-color={step.swatch} aria-hidden="true"
						></span>{step.label}
					</li>
				{/each}
			</ol>
		{/if}
		{#each groups as group, index (`${group.title}-${index}`)}
			<p class="group-title">{group.title}</p>
			<ul class="items" role="list" aria-label={group.title} data-slot="map-legend">
				{#each group.items as item, itemIndex (`${item.label}-${itemIndex}`)}
					<li>
						<span class="map-legend-symbol" aria-hidden="true">
							{#if item.kind === 'status'}
								<svg width="16" height="16" viewBox="0 0 26 26" style:color={statusVar(item.code)}>
									<path
										fill="currentColor"
										fill-rule="evenodd"
										d="M10.5 3.5h5a4 4 0 0 1 4 4v11a4 4 0 0 1-4 4h-5a4 4 0 0 1-4-4v-11a4 4 0 0 1 4-4Zm0.4 2.4a2 2 0 0 0-2 2v1.6a2 2 0 0 0 2 2h4.2a2 2 0 0 0 2-2V7.9a2 2 0 0 0-2-2h-4.2ZM11.25 19.1a1.15 1.15 0 1 0-2.3 0 1.15 1.15 0 0 0 2.3 0Zm5.8 0a1.15 1.15 0 1 0-2.3 0 1.15 1.15 0 0 0 2.3 0Z"
									/>
								</svg>
							{:else if item.kind === 'swatch'}
								<span
									class="record-step-swatch"
									data-record-step
									style:background-color={item.swatch}
								></span>
							{:else}
								{@render item.symbol()}
							{/if}
						</span>
						<span>{item.label}</span>
					</li>
				{/each}
			</ul>
		{/each}
	</div>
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
		<RailCard
			label={copy[locale].legend.title}
			bind:open
			persistKey="transit:map-legend-open"
			class={legendText}
			style={mapRailCardStyle}
			data-map-legend="desktop"
			data-record-legend={layer !== 'live' ? '' : undefined}
		>
			{@render legendBody(false)}
		</RailCard>
	{:else}
		<Card
			edge="neutral"
			class={legendClass}
			data-map-legend="phone"
			data-record-legend={layer !== 'live' ? '' : undefined}
		>
			{@render legendBody(true)}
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

	.map-legend-title {
		margin: 0;
		font-size: var(--text-control);
		font-weight: 600;
	}

	.group-title {
		margin-block: 0.75rem 0.375rem;
		font-weight: 600;
		overflow-wrap: normal;
		word-break: normal;
		hyphens: none;
	}

	:global([data-record-legend]) .group-title {
		margin-block: 0.375rem 0.25rem;
	}

	.items {
		display: grid;
		gap: 0.25rem;
		margin: 0;
		padding: 0;
		list-style: none;
		font-size: var(--text-small);
	}

	:global([data-record-legend]) .items {
		gap: 0.125rem;
	}

	.items li {
		display: grid;
		grid-template-columns: 2rem minmax(0, 1fr);
		align-items: start;
		gap: 0.5em;
		overflow-wrap: normal;
		word-break: normal;
		hyphens: none;
	}

	.map-legend-symbol {
		display: inline-grid;
		place-items: center;
		min-inline-size: 0;
	}

	.record-step-swatch {
		display: block;
		inline-size: 2rem;
		block-size: 0.75rem;
		border-radius: 2px;
	}

	.ramp {
		display: grid;
		grid-template-columns: repeat(var(--legend-steps), minmax(min-content, 1fr));
		margin: 0 0 0.625rem;
		padding: 0;
		list-style: none;
		font-size: var(--text-small);
		text-align: center;
		overflow-wrap: normal;
		word-break: normal;
		hyphens: none;
	}

	.step {
		display: block;
		block-size: 0.65rem;
		margin-block-end: 0.375rem;
	}

	.ramp li:first-child .step {
		border-start-start-radius: var(--radius-sm);
		border-end-start-radius: var(--radius-sm);
	}

	.ramp li:last-child .step {
		border-start-end-radius: var(--radius-sm);
		border-end-end-radius: var(--radius-sm);
	}

	@media (forced-colors: active) {
		.step,
		.record-step-swatch {
			border: 1px solid CanvasText;
		}
	}

	.legend-note {
		font-size: var(--text-caption);
		line-height: 1.3;
		overflow-wrap: normal;
		word-break: normal;
		hyphens: none;
	}

	@media (max-height: 58rem) {
		:global([data-map-legend='desktop'][data-record-legend]) .group-title {
			margin-block: 0 0.0625rem;
			font-size: var(--text-caption);
			line-height: 1.15;
		}
		:global([data-map-legend='desktop'][data-record-legend]) .items {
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
		.ramp {
			grid-template-columns: minmax(0, 1fr);
			gap: 0.25rem;
			text-align: start;
		}

		.ramp > li {
			display: grid;
			grid-template-columns: 1.5em minmax(0, 1fr);
			align-items: center;
			gap: 0.5em;
		}

		.ramp > li > .step {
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
