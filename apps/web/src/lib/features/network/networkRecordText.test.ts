import { expect, it } from 'vitest';
import { measure } from '#lib/features/home/overviewRecord.fixture.ts';
import type { ScorecardAnswer } from '#lib/server/engine.ts';
import {
	networkCrowdingRows,
	networkMeasures,
	networkRows,
	networkUnmeasuredDays,
} from './networkRecordText.ts';

const base: ScorecardAnswer = {
	...measure(),
	form: 'scorecard',
	value: {},
	info: [],
	evidence: {
		...measure().evidence,
		counts: {},
		dimension_states: {},
		capture_gap_days: {},
		days_not_measured_reasons: {},
	},
};

it.each([
	['en', ['Many seats available', 'Few seats available', 'Standing room only', 'Full']],
	[
		'fr',
		[
			'Plusieurs places assises libres',
			'Peu de places assises libres',
			'Places debout seulement',
			'Plein',
		],
	],
] as const)('shows the occupancy levels reported in %s', (locale, labels) => {
	const rows = networkCrowdingRows(
		{
			crowding_empty: 0,
			crowding_many_seats: 0.556,
			crowding_few_seats: 0.276,
			crowding_standing: 0.159,
			crowding_crushed: 0,
			crowding_full: 0.009,
		},
		locale,
	);
	expect(rows.map(({ label }) => label)).toEqual(labels);
	expect(rows.find(({ id }) => id === 'full')?.share).toBe(locale === 'en' ? '0.9%' : '0,9\u00a0%');
});

it('shows per-feed results, counts and too-few and untracked states', () => {
	const data: ScorecardAnswer = {
		...base,
		value: { poll_success: { trip_updates: 0.8, vehicle_positions: null } },
		evidence: {
			...base.evidence,
			counts: {
				poll_success: {
					trip_updates: { successful: 20, attempts: 25 },
					vehicle_positions: { successful: 3, attempts: 5 },
				},
			},
			dimension_states: {
				poll_success: { trip_updates: 'measured', vehicle_positions: 'too_few_to_judge' },
			},
		},
	};
	expect(networkRows(data, 'en')).toEqual([
		['Trip updates', '80.0%', '20 / 25'],
		['Vehicle positions', 'Too few to judge', '3 / 5'],
		['Service alerts', 'Transit did not track this', ''],
	]);
	expect(networkRows(data, 'en', false)[2]).toEqual(['Service alerts', 'Not published', '']);
});

it('shows dates and separate reasons when live coverage could not be measured', () => {
	const data: ScorecardAnswer = {
		...base,
		state: 'not_measured',
		value: { live_trip_coverage: null },
		evidence: {
			...base.evidence,
			days_measured: [],
			days_not_measured: ['2026-11-13', '2026-11-14'],
			days_not_measured_reasons: { '2026-11-13': 'no_raw_captures' },
			capture_gap_days: { live_trip_coverage: ['2026-11-14'] },
			counts: { live_trip_coverage: { scheduled: 100, never_seen: 5, never_seen_share: 0.05 } },
		},
	};
	expect(networkUnmeasuredDays('live_trip_coverage', data, 'en')).toEqual([
		['Nov 13, 2026', 'Not measured (Transit received no source data)'],
		['Nov 14, 2026', 'Data interrupted'],
	]);
});

it('provides a bilingual rider explanation for each reading', () => {
	for (const { title, description } of Object.values(networkMeasures)) {
		expect(title[0]).not.toBe(title[1]);
		expect(description[0]).not.toBe(description[1]);
		for (const sentence of description) expect(sentence).toMatch(/^[^—]+\.$/);
	}
});
