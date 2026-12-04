<script lang="ts">
	import { ChevronToggle, SegmentedChoice, StatusMark } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@yesid/ui/collapsible';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import { Separator } from '@yesid/ui/separator';
	import { Switch } from '@yesid/ui/switch';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { DelayDistribution } from '#lib/server/engine.ts';
	import { countedUnit, recordPercent } from '#lib/site/presenter.ts';
	import { choose } from './recordText.ts';
	import {
		EARLY_THRESHOLD_MINUTES,
		LATE_THRESHOLD_MINUTES,
		defaultThresholdSelection,
		evaluateThresholds,
		formatDeltaPoints,
		formatMinuteAccessible,
		formatMinuteChoice,
		formatThresholdRatio,
		formatThresholdWindow,
		type EarlyThresholdMinutes,
		type LateThresholdMinutes,
		type ThresholdSelection,
	} from './thresholdExplorer.ts';

	let {
		distribution,
		selection = $bindable(defaultThresholdSelection()),
		locale,
	}: {
		distribution: DelayDistribution;
		selection?: ThresholdSelection;
		locale: Locale;
	} = $props();

	let open = $state(false);
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const reading = $derived(evaluateThresholds(distribution, selection));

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

{#if reading}
	<div class="grid gap-3">
		<Separator />
		<Collapsible bind:open>
			<CollapsibleTrigger
				class="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 py-1 text-left transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
			>
				<span class="grid gap-0.5">
					<span class="font-medium text-foreground">
						{t('Test other on-time thresholds', 'Tester d’autres seuils de ponctualité')}
					</span>
					<span class="text-small text-muted-foreground">
						{#if reading.isCanonical}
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
				<ChevronToggle {open} direction="right" />
			</CollapsibleTrigger>

			<CollapsibleContent class="pt-3">
				<div class="grid gap-4">
					<div class="grid gap-3">
						<div class="grid gap-1.5">
							<p class="text-small text-muted-foreground">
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
							<p class="text-small text-muted-foreground">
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
								checked={reading.cancelledIncluded}
								disabled={reading.cancelled === null}
								onCheckedChange={toggleCancelled}
							/>
							<p class="text-small text-muted-foreground">
								{#if reading.cancelled === null}
									{t(
										'Cancelled stop count is unknown for this selection.',
										'Le nombre de passages annulés est inconnu pour ce choix.',
									)}
								{:else}
									{t(
										`${countedUnit(reading.cancelled, 'event', locale)} on cancelled trips in this period.`,
										`${countedUnit(reading.cancelled, 'event', locale)} sur des trajets annulés pendant cette période.`,
									)}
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
								detail={formatThresholdRatio(reading.onTime, reading.denominator, locale)}
							>
								<StatusMark status="on_time" label={recordPercent(reading.onTimeShare, locale)} />
							</FactRow>
							<FactRow
								label={t('Early', 'En avance')}
								detail={formatThresholdRatio(reading.early, reading.denominator, locale)}
							>
								<StatusMark status="early" label={recordPercent(reading.earlyShare, locale)} />
							</FactRow>
							<FactRow
								label={t('Late', 'En retard')}
								detail={formatThresholdRatio(reading.late, reading.denominator, locale)}
							>
								<StatusMark status="late" label={recordPercent(reading.lateShare, locale)} />
							</FactRow>
							{#if reading.cancelledIncluded && reading.cancelled !== null && reading.cancelledShare !== null}
								<FactRow
									label={t('Cancelled trips', 'Trajets annulés')}
									detail={formatThresholdRatio(reading.cancelled, reading.denominator, locale)}
								>
									{recordPercent(reading.cancelledShare, locale)}
								</FactRow>
							{/if}
						</FactList>
					</div>

					{#if !reading.isCanonical}
						<div>
							<Button variant="outline" size="sm" onclick={resetToStandard}>
								{t(
									'Reset to Transit standard (-1 to +5 min)',
									'Revenir au standard Transit (-1 à +5 min)',
								)}
							</Button>
						</div>
					{/if}

					<p class="text-small text-muted-foreground">
						{t(
							'Re-grouped from the whole-minute delay bands above. Missing trips stay separate under Service delivered.',
							'Recalculé à partir des tranches d’une minute ci-dessus. Les trajets manquants restent distincts sous Service effectué.',
						)}
					</p>
				</div>
			</CollapsibleContent>
		</Collapsible>
	</div>
{/if}
