import { intl, type Locale } from '#lib/i18n/index.ts';
import type { DelayDistribution } from '#lib/server/engine.ts';
import { countedUnit, recordPercent } from '#lib/site/presenter.ts';
import { choose, tally } from './recordText.ts';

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

export function isCanonicalSelection(selection: ThresholdSelection): boolean {
	return (
		selection.earlyMinutes === CANONICAL_EARLY_MINUTES &&
		selection.lateMinutes === CANONICAL_LATE_MINUTES &&
		!selection.includeCancelled
	);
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
	for (const { key, value } of cells) {
		const count = value.stop_events;
		if (key.max_seconds !== null && key.max_seconds < earlySeconds) early += count;
		else if (key.min_seconds !== null && key.min_seconds >= lateSeconds) late += count;
		else onTime += count;
	}
	return { early, onTime, late, classified: early + onTime + late };
}

export function evaluateThresholds(
	distribution: ThresholdDistributionInput,
	selection: ThresholdSelection,
): ThresholdReading | null {
	if (distribution.state !== 'measured' || distribution.cells.length === 0) return null;
	const { early, onTime, late, classified } = classifyBins(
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

	const canonical = classifyBins(
		distribution.cells,
		CANONICAL_EARLY_MINUTES,
		CANONICAL_LATE_MINUTES,
	);
	const canonicalOnTimeShare = canonical.onTime / canonical.classified;
	const onTimeShare = onTime / denominator;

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
		boundaries: [selection.earlyMinutes, selection.lateMinutes],
	};
}

export function histogramTicks(
	boundaries: readonly [number, number],
): { value: number; label: string }[] {
	const [early, late] = boundaries;
	const values =
		early === CANONICAL_EARLY_MINUTES && late === CANONICAL_LATE_MINUTES
			? [-1, 0, 5, 10]
			: buildCustomTicks(early, late);
	return values.map((value) => ({
		value,
		label: value > 0 ? `+${value}` : String(value),
	}));
}

function buildCustomTicks(early: number, late: number): number[] {
	const chosen = new Set<number>([early, late]);
	if (!chosen.has(0) && Math.abs(early) >= 1 && Math.abs(late) >= 1) chosen.add(0);
	for (const anchor of [-5, 5, 10, 15]) {
		const tooClose = [...chosen].some((existing) => Math.abs(existing - anchor) < 2);
		if (!tooClose) chosen.add(anchor);
	}
	return [...chosen].toSorted((a, b) => a - b);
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
	return choose(
		locale,
		`${abs} ${abs === 1 ? 'minute' : 'minutes'} late`,
		`${abs} ${abs === 1 ? 'minute' : 'minutes'} de retard`,
	);
}

export function formatThresholdWindow(
	earlyMinutes: number,
	lateMinutes: number,
	locale: Locale,
): string {
	if (earlyMinutes === 0) {
		return choose(
			locale,
			`on schedule to ${lateMinutes} min late`,
			`de l’heure prévue à ${lateMinutes} min de retard`,
		);
	}
	return choose(
		locale,
		`${Math.abs(earlyMinutes)} min early to ${lateMinutes} min late`,
		`${Math.abs(earlyMinutes)} min d’avance à ${lateMinutes} min de retard`,
	);
}

export function formatDeltaPoints(deltaPoints: number, locale: Locale): string {
	const rounded = Math.round(deltaPoints * 10) / 10;
	if (rounded === 0) {
		return choose(locale, 'Same as Transit standard', 'Identique au standard Transit');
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
		`${formatted} percentage points vs. Transit standard`,
		`${formatted}\u00a0points de pourcentage par rapport au standard Transit`,
	);
}

export function formatThresholdRatio(count: number, denominator: number, locale: Locale): string {
	return choose(
		locale,
		`${tally(count, locale)} of ${tally(denominator, locale)} stop arrivals`,
		`${tally(count, locale)} sur ${tally(denominator, locale)} passages aux arrêts`,
	);
}

export function formatThresholdSummary(reading: ThresholdReading, locale: Locale): string {
	const windowText = formatThresholdWindow(reading.boundaries[0], reading.boundaries[1], locale);
	const share = recordPercent(reading.onTimeShare, locale);
	if (reading.cancelledIncluded && reading.cancelled !== null) {
		return choose(
			locale,
			`${share} on time (${windowText}, counting ${countedUnit(reading.cancelled, 'event', locale)} from cancelled trips as not on time)`,
			`${share} à l’heure (${windowText}, en comptant ${countedUnit(reading.cancelled, 'event', locale)} de trajets annulés comme non à l’heure)`,
		);
	}
	return choose(locale, `${share} on time (${windowText})`, `${share} à l’heure (${windowText})`);
}
