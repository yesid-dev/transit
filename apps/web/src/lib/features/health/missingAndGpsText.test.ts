import { describe, expect, it } from 'vitest';
import type { GpsIntegrityAnswer, MissingDataAnswer } from '#lib/server/engine.ts';
import {
	gpsAnomalyKindLabel,
	gpsIntegritySummary,
	missingDataFacts,
	missingDataTrend,
} from './missingAndGpsText.ts';

const missingFixture: MissingDataAnswer = {
	city: 'octranspo',
	from: '2026-01-05',
	to: '2026-01-18',
	cleaning_version: '13',
	method_version: 'missing-data-v1',
	summary: {
		days_in_range: 14,
		days_measured: 14,
		days_partial: 2,
		days_below_min_coverage: 1,
		days_not_measured: 0,
		days_missing: 0,
		covered_hours: 250,
		scheduled_hours: 280,
		hours_coverage_share: 250 / 280,
		stops: {
			scheduled: 10000,
			observed: 8000,
			bus_silent: 1500,
			feed_down: 500,
			missing: 2000,
			observed_share: 0.8,
			missing_share: 0.2,
			bus_silent_share: 0.15,
			feed_down_share: 0.05,
		},
		trips: {
			scheduled: 1000,
			ran: 820,
			bus_silent: 130,
			missing: 100,
			unconfirmed: 30,
			feed_down: 50,
			total_missing: 180,
			ran_share: 0.82,
			missing_share: 0.18,
			bus_silent_share: 0.13,
			feed_down_share: 0.05,
		},
	},
	days: [
		{
			service_date: '2026-01-05',
			week_start: '2026-01-05',
			status: 'measured',
			reason: null,
			partial_day: false,
			covered_hours: 20,
			scheduled_hours: 20,
			hours_coverage_share: 1,
			missing_hours: [],
			stops: {
				scheduled: 5000,
				observed: 4200,
				bus_silent: 600,
				feed_down: 200,
				missing: 800,
				observed_share: 0.84,
				missing_share: 0.16,
				bus_silent_share: 0.12,
				feed_down_share: 0.04,
			},
			trips: null,
			polls: null,
		},
	],
	weeks: [
		{
			week_start: '2026-01-05',
			week_end: '2026-01-11',
			days_in_range: 7,
			days_measured: 7,
			days_partial: 0,
			days_below_min_coverage: 0,
			covered_hours: 140,
			scheduled_hours: 140,
			hours_coverage_share: 1,
			stops: {
				scheduled: 5000,
				observed: 4200,
				bus_silent: 600,
				feed_down: 200,
				missing: 800,
				observed_share: 0.84,
				missing_share: 0.16,
				bus_silent_share: 0.12,
				feed_down_share: 0.04,
			},
			trips: null,
		},
		{
			week_start: '2026-01-12',
			week_end: '2026-01-18',
			days_in_range: 7,
			days_measured: 7,
			days_partial: 2,
			days_below_min_coverage: 1,
			covered_hours: 110,
			scheduled_hours: 140,
			hours_coverage_share: 110 / 140,
			stops: {
				scheduled: 5000,
				observed: 3800,
				bus_silent: 900,
				feed_down: 300,
				missing: 1200,
				observed_share: 0.76,
				missing_share: 0.24,
				bus_silent_share: 0.18,
				feed_down_share: 0.06,
			},
			trips: null,
		},
	],
	evidence: {
		city: 'octranspo',
		start_date: '2026-01-05',
		end_date: '2026-01-18',
		cleaning_version: '13',
		method_version: 'missing-data-v1',
		min_hour_capture_coverage: 0.8,
		partial_day_hours_ratio: 0.9,
		days_pending: 0,
		query_ms: 12.4,
	},
};

const gpsFixture: GpsIntegrityAnswer = {
	city: 'stm',
	from: '2026-01-05',
	to: '2026-01-11',
	cleaning_version: '13',
	method_version: 'gps-integrity-v1',
	state: 'measured',
	bounds: [-74.1, 45.3, -73.3, 45.8],
	summary: {
		days_in_range: 7,
		days_measured: 7,
		days_not_measured: 0,
		days_missing: 0,
		total_positions: 10050,
		with_coords: 10000,
		missing_coords: 50,
		null_island: 3,
		out_of_bounds: 4,
		teleport_jumps: 2,
		flagged_positions: 9,
		flagged_share: 9 / 10000,
		affected_vehicles: 5,
		affected_routes: 3,
	},
	days: [],
	weeks: [],
	examples: [
		{
			service_date: '2026-01-08',
			kind: 'teleport_jump',
			vehicle_id: 'V-402',
			route_id: '80',
			observed_at_utc: '2026-01-08T14:22:00+00:00',
			latitude: 45.55,
			longitude: -73.6,
			prev_latitude: 45.5,
			prev_longitude: -73.6,
			distance_m: 5560,
			elapsed_seconds: 30,
			implied_speed_kmh: 667.2,
		},
		{
			service_date: '2026-01-09',
			kind: 'null_island',
			vehicle_id: 'V-101',
			route_id: null,
			observed_at_utc: '2026-01-09T09:10:00+00:00',
			latitude: 0,
			longitude: 0,
		},
	],
	evidence: {
		city: 'stm',
		start_date: '2026-01-05',
		end_date: '2026-01-11',
		cleaning_version: '13',
		method_version: 'gps-integrity-v1',
		max_plausible_speed_kmh: 130,
		min_jump_metres: 500,
		days_pending: 0,
		query_ms: 8.5,
	},
};

describe('missingAndGpsText', () => {
	it('builds EN and FR missing-data facts and partial-day notice', () => {
		const en = missingDataFacts(missingFixture, 'en');
		expect(en.facts.map((f) => f.id)).toEqual([
			'hours_covered',
			'observed',
			'bus_silent',
			'feed_down',
		]);
		expect(en.facts[2]?.value).toBe('15.0%');
		expect(en.facts[3]?.value).toBe('5.0%');
		expect(en.notice).toContain('2 days had under 90%');
		expect(en.notice).toContain('1 day fell under 25%');

		const fr = missingDataFacts(missingFixture, 'fr');
		expect(fr.facts[2]?.label).toBe('Véhicule muet');
		const english = JSON.stringify(
			missingDataFacts(missingFixture, 'en').facts.map(({ label, detail }) => [label, detail]),
		);
		expect(english).toContain('Vehicle reported nothing');
		expect(english).not.toMatch(/\bbus(es)?\b/i);
		expect(fr.facts[3]?.label).toBe('Flux indisponible');
		expect(fr.notice).toContain('90\u00a0%');
	});

	it('uses weekly buckets when at least 2 weeks are present', () => {
		const trend = missingDataTrend(missingFixture, 'en');
		expect(JSON.stringify(trend)).toContain('Vehicle reported nothing');
		expect(JSON.stringify(trend)).not.toMatch(/\bBus\b/);
		expect(trend?.granularity).toBe('week');
		expect(trend?.busSilent).toHaveLength(2);
		expect(trend?.feedDown).toHaveLength(2);
		expect(trend?.tableRows[0]?.busSilent).toBe('12.0%');
		expect(trend?.tableRows[1]?.feedDown).toBe('6.0%');
	});

	it('summarizes GPS integrity anomalies neutrally in EN and FR', () => {
		const en = gpsIntegritySummary(gpsFixture, 'en');
		expect(en.sentence).toContain('0.1%');
		expect(en.facts.map((f) => f.id)).toEqual([
			'checked',
			'null_island',
			'out_of_bounds',
			'teleport_jumps',
			'affected',
		]);
		expect(en.examples[0]?.kind).toBe(gpsAnomalyKindLabel('teleport_jump', 'en'));
		expect(en.examples[0]?.detail).toContain('667 km/h');
		// A reading whose vehicle came with no line names whose feed left it out, never "Unknown".
		expect(en.examples[1]?.line).toBe('Not in the feed');
		expect(en.examples[1]?.linePhrase).toBe('No line in the feed');

		const fr = gpsIntegritySummary(gpsFixture, 'fr');
		expect(fr.examples[0]?.kind).toBe('Saut impossible');
		expect(fr.examples[1]?.line).toBe('Absent du flux');

		const agency = { name: 'Example Transit' };
		const named = gpsIntegritySummary(gpsFixture, 'en', agency);
		expect(named.examples[1]?.line).toBe('Not in Example Transit’s feed');
		expect(named.examples[1]?.linePhrase).toBe('No line in Example Transit’s feed');
		const namedFr = gpsIntegritySummary(gpsFixture, 'fr', agency);
		expect(namedFr.examples[1]?.line).toBe('Absent du flux d’Example Transit');
		expect(namedFr.examples[1]?.linePhrase).toBe('Aucune ligne dans le flux d’Example Transit');
		expect(named.examples[0]?.linePhrase).toMatch(/^Line /);
	});

	it('displays optional vehicle_label on GPS anomaly examples while keeping id keyed by vehicle_id', () => {
		const labelled = {
			...gpsFixture,
			examples: [{ ...gpsFixture.examples[0]!, vehicle_label: '2204' }, gpsFixture.examples[1]!],
		};
		const summary = gpsIntegritySummary(labelled, 'en');
		expect(summary.examples[0]?.vehicle).toBe('2204');
		expect(summary.examples[0]?.id).toBe('2026-01-08-V-402-0');
		expect(summary.examples[1]?.vehicle).toBe('V-101');
	});
});

describe('counts of one and of several', () => {
	const excluded = (days_below_min_coverage: number, locale: 'en' | 'fr') =>
		missingDataFacts(
			{ ...missingFixture, summary: { ...missingFixture.summary, days_below_min_coverage } },
			locale,
		).notice;

	it('agrees both verbs of the excluded days note', () => {
		expect(excluded(1, 'en')).toContain('and is excluded');
		expect(excluded(2, 'en')).toContain('and are excluded');
		expect(excluded(1, 'fr')).toContain('1 jour est tombé');
		expect(excluded(1, 'fr')).toContain('et est exclu');
		expect(excluded(2, 'fr')).toContain('2 jours sont tombés');
		expect(excluded(2, 'fr')).toContain('et sont exclus');
	});

	it('speaks of one flagged position and one report without coordinates in the singular', () => {
		const one = {
			...gpsFixture,
			summary: {
				...gpsFixture.summary,
				flagged_positions: 1,
				flagged_share: null,
				missing_coords: 1,
			},
		} as unknown as typeof gpsFixture;
		expect(JSON.stringify(gpsIntegritySummary(one, 'en'))).toContain(
			'1 vehicle position was flagged',
		);
		expect(JSON.stringify(gpsIntegritySummary(one, 'en'))).toContain(
			'1 additional report had no coordinates',
		);
		const french = JSON.stringify(gpsIntegritySummary(one, 'fr'));
		expect(french).toContain('1 position de véhicule a été relevée');
		expect(french).toContain('1 autre signalement n’avait pas de coordonnées');
	});
});
