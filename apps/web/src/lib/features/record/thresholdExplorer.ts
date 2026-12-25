import { intl, type Locale } from '#lib/i18n/index.ts';
import type { DelayDistribution } from '#lib/server/engine.ts';
import { choose, tally } from './recordText.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

export const CANONICAL_EARLY_MINUTES = -1;
export const CANONICAL_LATE_MINUTES = 5;

export const EARLY_THRESHOLD_MINUTES = [-5, -3, -2, -1, 0] as const;
export const LATE_THRESHOLD_MINUTES = [1, 2, 3, 5, 8, 10, 15] as const;

export type EarlyThresholdMinutes = (typeof EARLY_THRESHOLD_MINUTES)[number];
export type LateThresholdMinutes = (typeof LATE_THRESHOLD_MINUTES)[number];

export interface ThresholdSelection {
	earlyMinutes: EarlyThresholdMinutes;
	lateMinutes: LateThresholdMinutes;
	includeCancelled: boolean;
}

export interface ThresholdReading {
	early: number;
	onTime: number;
	late: number;
	classified: number;
	cancelled: number | null;
	cancelledIncluded: boolean;
	denominator: number;
	earlyShare: number;
	onTimeShare: number;
	lateShare: number;
	cancelledShare: number | null;
	canonicalOnTimeShare: number;
	deltaPoints: number;
	isCanonical: boolean;
	isDefaultSelection: boolean;
	boundaries: readonly [number, number];
}

export type ThresholdDistributionInput = Pick<DelayDistribution, 'state' | 'cells'> & {
	evidence: {
		excluded?: Record<string, number | null | undefined>;
	};
};

export function defaultThresholdSelection(): ThresholdSelection {
	return {
		earlyMinutes: CANONICAL_EARLY_MINUTES,
		lateMinutes: CANONICAL_LATE_MINUTES,
		includeCancelled: false,
	};
}

function classifyBins(
	cells: DelayDistribution['cells'],
	earlyMinutes: number,
	lateMinutes: number,
) {
	const earlySeconds = earlyMinutes * 60;
	const lateSeconds = lateMinutes * 60;
	let early = 0;
	let onTime = 0;
	let late = 0;
	let canonicalOnTime = 0;
	for (const { key, value } of cells) {
		const count = value.stop_events;
		if (key.band === 'on_time') canonicalOnTime += count;
		if (key.max_seconds !== null && key.max_seconds < earlySeconds) early += count;
		else if (key.min_seconds !== null && key.min_seconds >= lateSeconds) late += count;
		else onTime += count;
	}
	return { early, onTime, late, classified: early + onTime + late, canonicalOnTime };
}

export function evaluateThresholds(
	distribution: ThresholdDistributionInput,
	selection: ThresholdSelection,
): ThresholdReading | null {
	if (distribution.state !== 'measured' || distribution.cells.length === 0) return null;
	const { early, onTime, late, classified, canonicalOnTime } = classifyBins(
		distribution.cells,
		selection.earlyMinutes,
		selection.lateMinutes,
	);
	if (classified <= 0) return null;

	const rawCancelled = distribution.evidence.excluded?.cancelled;
	const cancelled =
		typeof rawCancelled === 'number' && Number.isFinite(rawCancelled) && rawCancelled >= 0
			? rawCancelled
			: null;
	const cancelledIncluded = selection.includeCancelled && cancelled !== null;
	const denominator = cancelledIncluded ? classified + cancelled : classified;
	if (denominator <= 0) return null;

	const canonicalOnTimeShare = canonicalOnTime / classified;
	const onTimeShare = onTime / denominator;
	const isDefaultSelection =
		selection.earlyMinutes === CANONICAL_EARLY_MINUTES &&
		selection.lateMinutes === CANONICAL_LATE_MINUTES &&
		!selection.includeCancelled;

	return {
		early,
		onTime,
		late,
		classified,
		cancelled,
		cancelledIncluded,
		denominator,
		earlyShare: early / denominator,
		onTimeShare,
		lateShare: late / denominator,
		cancelledShare: cancelledIncluded ? cancelled / denominator : null,
		canonicalOnTimeShare,
		deltaPoints: (onTimeShare - canonicalOnTimeShare) * 100,
		isCanonical:
			selection.earlyMinutes === CANONICAL_EARLY_MINUTES &&
			selection.lateMinutes === CANONICAL_LATE_MINUTES &&
			!cancelledIncluded,
		isDefaultSelection,
		boundaries: [selection.earlyMinutes, selection.lateMinutes],
	};
}

export function formatMinuteChoice(minutes: number): string {
	return minutes > 0 ? `+${minutes}` : String(minutes);
}

export function formatMinuteAccessible(minutes: number, locale: Locale): string {
	if (minutes === 0) return choose(locale, '0 minutes (on schedule)', '0 minute (à l’horaire)');
	const abs = Math.abs(minutes);
	if (minutes < 0) {
		return choose(
			locale,
			`${abs} ${abs === 1 ? 'minute' : 'minutes'} early`,
			`${abs} ${abs === 1 ? 'minute' : 'minutes'} d’avance`,
		);
	}
	if (minutes === CANONICAL_LATE_MINUTES) {
		return choose(locale, `up to ${abs} minutes late`, `jusqu’à ${abs} minutes de retard`);
	}
	return choose(
		locale,
		`under ${abs} ${abs === 1 ? 'minute' : 'minutes'} late`,
		`moins de ${abs} ${abs === 1 ? 'minute' : 'minutes'} de retard`,
	);
}

export function formatThresholdWindow(
	earlyMinutes: number,
	lateMinutes: number,
	locale: Locale,
): string {
	const latePart =
		lateMinutes === CANONICAL_LATE_MINUTES
			? choose(locale, `${lateMinutes} min late`, `${lateMinutes} min de retard`)
			: choose(locale, `under ${lateMinutes} min late`, `moins de ${lateMinutes} min de retard`);
	if (earlyMinutes === 0) {
		return choose(locale, `on schedule to ${latePart}`, `de l’heure prévue à ${latePart}`);
	}
	return choose(
		locale,
		`${Math.abs(earlyMinutes)} min early to ${latePart}`,
		`${Math.abs(earlyMinutes)} min d’avance à ${latePart}`,
	);
}

export function formatDeltaPoints(deltaPoints: number, locale: Locale): string {
	const rounded = Math.round(deltaPoints * 10) / 10;
	if (rounded === 0) {
		return choose(
			locale,
			// name-grammar
			`Same as ${PRODUCT_NAME} standard`,
			`Identique au standard ${PRODUCT_NAME}`,
		);
	}
	const formatted = intl
		.number(locale, {
			minimumFractionDigits: 1,
			maximumFractionDigits: 1,
			signDisplay: 'exceptZero',
		})
		.format(rounded);
	return choose(
		locale,
		// name-grammar
		`${formatted} percentage points vs. ${PRODUCT_NAME} standard`,
		`${formatted}\u00a0points de pourcentage par rapport au standard ${PRODUCT_NAME}`,
	);
}

export function formatThresholdRatio(
	count: number,
	denominator: number,
	locale: Locale,
	includesCancelled: boolean,
): string {
	if (includesCancelled) {
		return choose(
			locale,
			`${tally(count, locale)} of ${tally(denominator, locale)} stops (recorded + cancelled)`,
			`${tally(count, locale)} sur ${tally(denominator, locale)} arrêts (enregistrés + annulés)`,
		);
	}
	return choose(
		locale,
		`${tally(count, locale)} of ${tally(denominator, locale)} stop arrivals`,
		`${tally(count, locale)} sur ${tally(denominator, locale)} passages aux arrêts`,
	);
}

export function formatCancelledStopsCount(count: number, locale: Locale): string {
	return choose(
		locale,
		`${tally(count, locale)} ${count === 1 ? 'cancelled stop' : 'cancelled stops'} in this period.`,
		`${tally(count, locale)} ${count === 1 ? 'arrêt annulé' : 'arrêts annulés'} pendant cette période.`,
	);
}
