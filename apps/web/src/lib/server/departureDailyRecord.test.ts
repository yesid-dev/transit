import { describe, expect, it } from 'vitest';
import type { RecordSeries } from './engine.ts';
import {
	departureDay,
	explicitDepartureDay,
	latestDepartureRunDay,
} from './departureDailyRecord.ts';

function dayCell(
	day: string,
	scheduled: number,
	classified: number,
): RecordSeries['cells'][number] {
	return {
		key: { day },
		state: classified > 0 ? 'measured' : 'not_measured',
		state_text:
			classified > 0 ? { en: 'Measured', fr: 'Mesuré' } : { en: 'Not measured', fr: 'Non mesuré' },
		value: { late: classified > 0 ? 0.5 : null },
		evidence: {
			counts: { scheduled, classified, late: Math.floor(classified / 2) },
			days_included: [day],
		},
	};
}

function series(cells: RecordSeries['cells']): RecordSeries {
	return {
		form: 'series',
		coverage_note: null,
		evidence: {
			start_date: '2026-11-30',
			end_date: '2026-12-06',
			days_included: [
				'2026-11-30',
				'2026-12-01',
				'2026-12-02',
				'2026-12-03',
				'2026-12-04',
				'2026-12-05',
				'2026-12-06',
			],
			days_measured: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
			days_not_measured: ['2026-12-05', '2026-12-06'],
			method_version: 'punctuality-v2',
			cleaning_versions: [13],
			query_ms: 4,
		},
		cells,
	};
}

describe('departure day selection', () => {
	const period = { from: '2026-11-30', to: '2026-12-06' };

	it('distinguishes an explicit valid day parameter from an absent or out-of-range one', () => {
		expect(explicitDepartureDay(new URLSearchParams(), period)).toBeNull();
		expect(explicitDepartureDay(new URLSearchParams('day=2026-12-07'), period)).toBeNull();
		expect(explicitDepartureDay(new URLSearchParams('day=2026-02-30'), period)).toBeNull();
		expect(explicitDepartureDay(new URLSearchParams('day=2026-12-04'), period)).toBe('2026-12-04');
		expect(departureDay(new URLSearchParams(), period)).toBe('2026-12-06');
	});

	it('picks the latest day in the period the departure actually ran over an unscheduled Sunday', () => {
		const weekdayDeparture = series([
			dayCell('2026-12-02', 40, 38),
			dayCell('2026-12-04', 40, 35),
			dayCell('2026-12-05', 0, 0),
			dayCell('2026-12-06', 0, 0),
		]);
		expect(latestDepartureRunDay(weekdayDeparture, period)).toBe('2026-12-04');
	});

	it('falls back to the latest scheduled day when no day was observed, or null when unscheduled', () => {
		const unmeasuredScheduled = series([dayCell('2026-12-03', 40, 0), dayCell('2026-12-06', 0, 0)]);
		expect(latestDepartureRunDay(unmeasuredScheduled, period)).toBe('2026-12-03');

		const neverScheduled = series([dayCell('2026-12-05', 0, 0), dayCell('2026-12-06', 0, 0)]);
		expect(latestDepartureRunDay(neverScheduled, period)).toBeNull();
	});
});
