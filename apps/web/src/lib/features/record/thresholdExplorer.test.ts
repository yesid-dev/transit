import { describe, expect, it } from 'vitest';
import type { DelayDistribution } from '#lib/server/engine.ts';
import { histogramTicks } from './charts/recordCharts.ts';
import {
	CANONICAL_EARLY_MINUTES,
	CANONICAL_LATE_MINUTES,
	defaultThresholdSelection,
	evaluateThresholds,
	formatCancelledStopsCount,
	formatDeltaPoints,
	formatThresholdRatio,
	formatThresholdWindow,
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
				[-360]: 5,
				[-120]: 10,
				[-60]: 15,
				[0]: 20,
				[240]: 25,
				[300]: 15,
				[900]: 10,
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
			isDefaultSelection: true,
			boundaries: [CANONICAL_EARLY_MINUTES, CANONICAL_LATE_MINUTES],
		});
	});

	it('treats custom late bin edge (+180s for +3 min) as late and computes delta points vs. canonical band', () => {
		const dist = makeDistribution(
			{
				[-120]: 10,
				[-60]: 15,
				[0]: 25,
				[180]: 20, // min_seconds = 180 (+3:00..+3:59) -> late under "under 3 min late"
				[240]: 10,
				[300]: 20,
			},
			{ cancelled: 0 },
		);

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
			isDefaultSelection: false,
			boundaries: [0, 3],
		});
		expect(tighter!.deltaPoints).toBeCloseTo(-45, 5);
	});

	it('includes cancelled stops in the denominator only when toggled and known', () => {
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
			isDefaultSelection: false,
		});
		expect(reading!.deltaPoints).toBeCloseTo((80 / 125 - 0.8) * 100, 5);
	});

	it('never treats unknown/missing cancelled counts as zero and keeps isDefaultSelection false so reset stays available', () => {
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
			isDefaultSelection: false,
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

	it('formats bilingual windows, cancelled stop counts, ratios and delta points honestly', () => {
		expect(formatThresholdWindow(0, 3, 'en')).toBe('on schedule to under 3 min late');
		expect(formatThresholdWindow(0, 3, 'fr')).toBe('de l’heure prévue à moins de 3 min de retard');
		expect(formatThresholdWindow(-1, 5, 'en')).toBe('1 min early to 5 min late');
		expect(formatCancelledStopsCount(25, 'en')).toBe('25 cancelled stops in this period.');
		expect(formatCancelledStopsCount(1, 'fr')).toBe('1 arrêt annulé pendant cette période.');
		expect(formatThresholdRatio(60, 125, 'en', true)).toBe(
			'60 of 125 stops (recorded + cancelled)',
		);
		expect(formatThresholdRatio(60, 100, 'en', false)).toBe('60 of 100 stop arrivals');
		expect(formatDeltaPoints(0, 'en')).toBe('Same as the transitstats.ca standard');
		expect(formatDeltaPoints(-4.2, 'en')).toBe(
			'-4.2 percentage points vs. the transitstats.ca standard',
		);
		expect(formatDeltaPoints(3.5, 'fr')).toContain('+3,5');
	});
});
