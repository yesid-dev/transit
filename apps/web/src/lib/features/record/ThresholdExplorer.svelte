<script lang="ts">
	import { ChevronToggle, SegmentedChoice, StatusMark } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@yesid/ui/collapsible';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import { Separator } from '@yesid/ui/separator';
	import { Switch } from '@yesid/ui/switch';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { DelayDistribution, EngineResult } from '#lib/server/engine.ts';
	import { recordPercent } from '#lib/site/presenter.ts';
	import { onDemandReading } from './onDemandReading.svelte.ts';
	import { recordOutcomeReader } from './recordOutcomeReader.ts';
	import RecordPending from './RecordPending.svelte';
	import { choose, unansweredText } from './recordText.ts';
	import {
		EARLY_THRESHOLD_MINUTES,
		LATE_THRESHOLD_MINUTES,
		defaultThresholdSelection,
		evaluateThresholds,
		formatCancelledStopsCount,
		formatDeltaPoints,
		formatMinuteAccessible,
		formatMinuteChoice,
		formatThresholdRatio,
		formatThresholdWindow,
		type EarlyThresholdMinutes,
		type LateThresholdMinutes,
		type ThresholdSelection,
	} from './thresholdExplorer.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let {
		distribution,
		selection = $bindable(defaultThresholdSelection()),
		locale,
		card = false,
		id,
	}: {
		/** The screen's delay bands when it already drew them; without them, asked for when opened. */
		distribution?: DelayDistribution;
		selection?: ThresholdSelection;
		locale: Locale;
		/** Render as its own card rather than separated inside a host card. */
		card?: boolean;
		id?: string;
	} = $props();

	let open = $state(false);
	const t = (en: string, fr: string) => choose(locale, en, fr);
	// Few visitors open the explorer, so a screen that does not draw the bands asks only then.
	const asksWhenOpened = $derived(distribution === undefined);
	const onDemand = onDemandReading<EngineResult<DelayDistribution>>('delayDistribution');
	const readings = recordOutcomeReader();
	const asked = $derived(asksWhenOpened ? onDemand.settled : undefined);
	const answered = $derived(asked ? readings.answer(asked) : null);
	const source = $derived(distribution ?? answered);
	const reading = $derived(source ? evaluateThresholds(source, selection) : null);
	const shown = $derived(
		asksWhenOpened
			? onDemand.available && readings.availability() !== 'no_record_yet'
			: reading !== null,
	);

	$effect(() => {
		if (open && asksWhenOpened) onDemand.ask();
	});

	const earlyOptions = $derived(
		EARLY_THRESHOLD_MINUTES.map((minutes) => ({
			key: String(minutes),
			label: formatMinuteAccessible(minutes, locale),
			compactLabel: formatMinuteChoice(minutes),
		})),
	);
	const lateOptions = $derived(
		LATE_THRESHOLD_MINUTES.map((minutes) => ({
			key: String(minutes),
			label: formatMinuteAccessible(minutes, locale),
			compactLabel: formatMinuteChoice(minutes),
		})),
	);

	function selectEarly(key: string) {
		const next = Number(key) as EarlyThresholdMinutes;
		if (EARLY_THRESHOLD_MINUTES.includes(next)) {
			selection = { ...selection, earlyMinutes: next };
		}
	}

	function selectLate(key: string) {
		const next = Number(key) as LateThresholdMinutes;
		if (LATE_THRESHOLD_MINUTES.includes(next)) {
			selection = { ...selection, lateMinutes: next };
		}
	}

	function toggleCancelled(checked: boolean) {
		selection = { ...selection, includeCancelled: checked };
	}

	function resetToStandard() {
		selection = defaultThresholdSelection();
	}
</script>

{#snippet explorer()}
	<Collapsible bind:open>
		<CollapsibleTrigger
			class="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 py-1 text-left transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
		>
			<span class="grid min-w-0 gap-0.5">
				<span class="font-medium text-foreground">
					{t('Test other on-time thresholds', 'Tester d’autres seuils de ponctualité')}
				</span>
				<span class="text-small text-muted-foreground">
					{#if !reading || reading.isCanonical}
						{t(
							'Published headline stays 1 min early to 5 min late.',
							'Le chiffre publié reste de 1 min d’avance à 5 min de retard.',
						)}
					{:else}
						{formatThresholdWindow(selection.earlyMinutes, selection.lateMinutes, locale)} · {recordPercent(
							reading.onTimeShare,
							locale,
						)}
					{/if}
				</span>
			</span>
			<ChevronToggle {open} direction="right" class="shrink-0" />
		</CollapsibleTrigger>

		<CollapsibleContent class="pt-3">
			{#if open && !reading && asked === undefined}
				<RecordPending {locale} shape={{ shape: 'facts', count: 3 }} />
			{:else if open && !reading && asked}
				{@const outcome = readings.outcome(asked)}
				{#if answered}
					<p class="text-small text-muted-foreground">
						{t(
							'Too few stop arrivals were observed in this choice to test other thresholds.',
							'Trop peu de passages ont été observés dans ce choix pour tester d’autres seuils.',
						)}
					</p>
				{:else}
					<div class="grid gap-3">
						<p>{unansweredText(outcome, locale)}</p>
						{#if outcome.kind === 'busy' || outcome.kind === 'unavailable'}
							<div>
								<Button type="button" size="sm" class="min-h-11 min-w-11" onclick={onDemand.retry}>
									{t('Try again', 'Réessayer')}
								</Button>
							</div>
						{/if}
					</div>
				{/if}
			{:else if open && reading}
				<div class="grid gap-4">
					<div class="grid gap-3">
						<div class="grid gap-1.5">
							<p class="text-small text-muted-foreground" aria-hidden="true">
								{t('Early limit (minutes)', 'Limite d’avance (minutes)')}
							</p>
							<SegmentedChoice
								options={earlyOptions}
								value={String(selection.earlyMinutes)}
								label={t('Early limit in minutes', 'Limite d’avance en minutes')}
								variant="fit-row"
								onSelect={selectEarly}
							/>
						</div>
						<div class="grid gap-1.5">
							<p class="text-small text-muted-foreground" aria-hidden="true">
								{t('Late limit (minutes)', 'Limite de retard (minutes)')}
							</p>
							<SegmentedChoice
								options={lateOptions}
								value={String(selection.lateMinutes)}
								label={t('Late limit in minutes', 'Limite de retard en minutes')}
								variant="fit-row"
								onSelect={selectLate}
							/>
						</div>
						<div class="grid gap-1">
							<Switch
								label={t(
									'Count cancelled stops as not on time',
									'Compter les arrêts annulés comme non à l’heure',
								)}
								stateLabels={{ on: t('On', 'Oui'), off: t('Off', 'Non') }}
								checked={selection.includeCancelled}
								disabled={reading.cancelled === null}
								onCheckedChange={toggleCancelled}
							/>
							<p class="text-small text-muted-foreground">
								{#if reading.cancelled === null}
									{t(
										'Cancelled stop count is unknown for this selection, so it is not included.',
										'Le nombre d’arrêts annulés est inconnu pour ce choix et n’est donc pas inclus.',
									)}
								{:else}
									{formatCancelledStopsCount(reading.cancelled, locale)}
								{/if}
							</p>
						</div>
					</div>

					<div class="grid gap-3">
						<p class="text-small text-muted-foreground">
							{t('Active window: ', 'Fenêtre active\u00a0: ')}
							<span class="text-foreground">
								{formatThresholdWindow(selection.earlyMinutes, selection.lateMinutes, locale)}
							</span>
							{#if !reading.isCanonical}
								· {formatDeltaPoints(reading.deltaPoints, locale)}
							{/if}
						</p>
						<FactList>
							<FactRow
								label={t('On time', 'À l’heure')}
								emphasis
								detail={formatThresholdRatio(
									reading.onTime,
									reading.denominator,
									locale,
									reading.cancelledIncluded,
								)}
							>
								<StatusMark status="on_time" label={recordPercent(reading.onTimeShare, locale)} />
							</FactRow>
							<FactRow
								label={t('Early', 'En avance')}
								detail={formatThresholdRatio(
									reading.early,
									reading.denominator,
									locale,
									reading.cancelledIncluded,
								)}
							>
								<StatusMark status="early" label={recordPercent(reading.earlyShare, locale)} />
							</FactRow>
							<FactRow
								label={t('Late', 'En retard')}
								detail={formatThresholdRatio(
									reading.late,
									reading.denominator,
									locale,
									reading.cancelledIncluded,
								)}
							>
								<StatusMark status="late" label={recordPercent(reading.lateShare, locale)} />
							</FactRow>
							{#if reading.cancelledIncluded && reading.cancelled !== null && reading.cancelledShare !== null}
								<FactRow
									label={t('Cancelled stops', 'Arrêts annulés')}
									detail={formatThresholdRatio(
										reading.cancelled,
										reading.denominator,
										locale,
										true,
									)}
								>
									{recordPercent(reading.cancelledShare, locale)}
								</FactRow>
							{/if}
						</FactList>
					</div>

					{#if !reading.isDefaultSelection}
						<div>
							<Button
								class="min-h-11"
								variant="outline"
								size="cta-sm"
								wrap
								onclick={resetToStandard}
							>
								{t(
									// name-grammar
									`Reset to ${PRODUCT_NAME} standard (-1 to +5 min)`,
									`Revenir au standard ${PRODUCT_NAME} (-1 à +5 min)`,
								)}
							</Button>
						</div>
					{/if}

					<p class="text-small text-muted-foreground">
						{#if reading.cancelledIncluded}
							{t(
								'Re-grouped from whole-minute delay bands (custom late limits exclude the exact minute edge). Cancelled stops are added to the denominator here; missing trips are counted separately.',
								'Recalculé à partir des tranches de retard d’une minute (les limites de retard personnalisées excluent la borne exacte). Les arrêts annulés sont ajoutés au dénominateur ici\u00a0; les trajets manquants sont comptés à part.',
							)}
						{:else}
							{t(
								'Re-grouped from whole-minute delay bands (custom late limits exclude the exact minute edge). Cancelled stops and missing trips are counted separately.',
								'Recalculé à partir des tranches de retard d’une minute (les limites de retard personnalisées excluent la borne exacte). Les arrêts annulés et les trajets manquants sont comptés à part.',
							)}
						{/if}
					</p>
				</div>
			{/if}
		</CollapsibleContent>
	</Collapsible>
{/snippet}

{#if shown}
	{#if card}
		<div {id} class="min-w-0">
			<Card interactive textSize="inherit" class="min-w-0 px-4 sm:px-6">
				<div data-slot="record-card" class="min-w-0">
					{@render explorer()}
				</div>
			</Card>
		</div>
	{:else}
		<div {id} class="grid gap-3">
			<Separator />
			{@render explorer()}
		</div>
	{/if}
{/if}
