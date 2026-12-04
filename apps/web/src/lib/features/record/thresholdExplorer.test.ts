import { describe, expect, it } from 'vitest';
import type { DelayDistribution } from '#lib/server/engine.ts';
import {
	CANONICAL_EARLY_MINUTES,
	CANONICAL_LATE_MINUTES,
	defaultThresholdSelection,
	evaluateThresholds,
	formatDeltaPoints,
	formatThresholdWindow,
	histogramTicks,
	type ThresholdDistributionInput,
} from './thresholdExplorer.ts';

function makeCells(countsByEdge: Record<number, number>): DelayDistribution['cells'] {
	const total = Object.values(countsByEdge).reduce((sum, n) => sum + n, 0);
	const cells: DelayDistribution['cells'] = [];
	for (let edge = -360; edge <= 900; edge += 60) {
		const count = countsByEdge[edge] ?? 0;
		const nextEdge = edge + 60;
		const lower = edge === 300 ? 301 : edge;
		const upper = nextEdge === 300 ? 300 : nextEdge - 1;
		cells.push({
			key: {
				min_seconds: edge < -300 ? null : lower,
				max_seconds: edge === 900 ? null : upper,
				band: edge < -60 ? 'early' : edge < 300 ? 'on_time' : 'late',
			},
			value: {
				delay_distribution: total > 0 ? count / total : 0,
				stop_events: count,
			},
			state: 'measured',
			state_text: { en: 'Measured', fr: 'Mesuré' },
			evidence: {
				counts: { stop_events: count },
				excluded: {},
				days_included: ['2026-11-20'],
			},
		});
	}
	return cells;
}

function makeDistribution(
	countsByEdge: Record<number, number>,
	options: { state?: DelayDistribution['state']; cancelled?: number | null } = {},
): ThresholdDistributionInput {
	return {
		state: options.state ?? 'measured',
		cells: options.state && options.state !== 'measured' ? [] : makeCells(countsByEdge),
		evidence: {
			excluded: options.cancelled === undefined ? {} : { cancelled: options.cancelled },
		},
	};
}

describe('thresholdExplorer', () => {
	it('matches canonical -1 to +5 min boundaries exactly, including the +300s / +301s cut', () => {
		const dist = makeDistribution(
			{
				[-360]: 5, // < -5 min (early)
				[-120]: 10, // -2..-1 min (early)
				[-60]: 15, // -1..0 min (on time)
				[0]: 20, // 0..+1 min (on time)
				[240]: 25, // +4..+5 min inclusive of +300s (on time)
				[300]: 15, // +5:01..+5:59 (late)
				[900]: 10, // >= +15 min (late)
			},
			{ cancelled: 20 },
		);

		const reading = evaluateThresholds(dist, defaultThresholdSelection());
		expect(reading).not.toBeNull();
		expect(reading).toMatchObject({
			early: 15,
			onTime: 60,
			late: 25,
			classified: 100,
			cancelled: 20,
			cancelledIncluded: false,
			denominator: 100,
			earlyShare: 0.15,
			onTimeShare: 0.6,
			lateShare: 0.25,
			cancelledShare: null,
			canonicalOnTimeShare: 0.6,
			deltaPoints: 0,
			isCanonical: true,
			boundaries: [CANONICAL_EARLY_MINUTES, CANONICAL_LATE_MINUTES],
		});
	});

	it('re-buckets early and late thresholds cleanly and computes delta points vs. canonical', () => {
		const dist = makeDistribution(
			{
				[-120]: 10, // -2..-1
				[-60]: 15, // -1..0
				[0]: 25, // 0..+1
				[180]: 20, // +3..+4
				[240]: 10, // +4..+5
				[300]: 20, // +5:01..+5:59
			},
			{ cancelled: 0 },
		);

		// Tighter window: 0 min early to +3 min late -> only [0] (25) is on time; [-120,-60] (25) early; [180,240,300] (50) late.
		const tighter = evaluateThresholds(dist, {
			earlyMinutes: 0,
			lateMinutes: 3,
			includeCancelled: false,
		});
		expect(tighter).toMatchObject({
			early: 25,
			onTime: 25,
			late: 50,
			onTimeShare: 0.25,
			canonicalOnTimeShare: 0.7,
			isCanonical: false,
			boundaries: [0, 3],
		});
		expect(tighter!.deltaPoints).toBeCloseTo(-45, 5);
	});

	it('includes cancelled stop events in the denominator only when toggled and known', () => {
		const dist = makeDistribution({ [0]: 80, [300]: 20 }, { cancelled: 25 });
		const reading = evaluateThresholds(dist, {
			earlyMinutes: -1,
			lateMinutes: 5,
			includeCancelled: true,
		});
		expect(reading).toMatchObject({
			early: 0,
			onTime: 80,
			late: 20,
			classified: 100,
			cancelled: 25,
			cancelledIncluded: true,
			denominator: 125,
			onTimeShare: 80 / 125,
			lateShare: 20 / 125,
			cancelledShare: 25 / 125,
			isCanonical: false,
		});
		expect(reading!.deltaPoints).toBeCloseTo((80 / 125 - 0.8) * 100, 5);
	});

	it('never treats unknown/missing cancelled counts as zero', () => {
		const dist = makeDistribution({ [0]: 80, [300]: 20 }, { cancelled: null });
		const reading = evaluateThresholds(dist, {
			earlyMinutes: -1,
			lateMinutes: 5,
			includeCancelled: true,
		});
		expect(reading).toMatchObject({
			cancelled: null,
			cancelledIncluded: false,
			denominator: 100,
			cancelledShare: null,
			isCanonical: true,
		});
	});

	it('returns null when distribution is unmeasured or empty', () => {
		expect(
			evaluateThresholds(
				makeDistribution({}, { state: 'not_measured' }),
				defaultThresholdSelection(),
			),
		).toBeNull();
		expect(evaluateThresholds(makeDistribution({}), defaultThresholdSelection())).toBeNull();
	});

	it('preserves canonical histogram ticks and builds non-overlapping ticks for custom bounds', () => {
		expect(histogramTicks([-1, 5]).map(({ label }) => label)).toEqual(['-1', '0', '+5', '+10']);
		const custom = histogramTicks([-2, 3]).map(({ value }) => value);
		expect(custom).toContain(-2);
		expect(custom).toContain(3);
		expect(custom).toContain(0);
		expect(custom).toEqual([...custom].toSorted((a, b) => a - b));
	});

	it('formats bilingual windows and delta points cleanly', () => {
		expect(formatThresholdWindow(0, 3, 'en')).toBe('on schedule to 3 min late');
		expect(formatThresholdWindow(0, 3, 'fr')).toBe('de l’heure prévue à 3 min de retard');
		expect(formatThresholdWindow(-2, 5, 'en')).toBe('2 min early to 5 min late');
		expect(formatDeltaPoints(0, 'en')).toBe('Same as Transit standard');
		expect(formatDeltaPoints(-4.2, 'en')).toBe('-4.2 percentage points vs. Transit standard');
		expect(formatDeltaPoints(3.5, 'fr')).toContain('+3,5');
	});
});
