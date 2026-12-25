import { describe, expect, it } from 'vitest';
import {
	formatDayReceiptStatus,
	formatEditionNotice,
	formatFrequencyPerHour,
	formatGapMinutes,
	formatSignedHours,
	formatSignedInt,
	scheduleDiffStatusLabel,
} from './scheduleDiff.ts';

describe('scheduleDiff helpers', () => {
	it('formats signed counts, hours, frequency, headway gaps, day receipts and bilingual statuses cleanly', () => {
		expect(formatSignedInt(12, 'en')).toBe('+12');
		expect(formatSignedInt(-4, 'en')).toBe('-4');
		expect(formatSignedInt(0, 'en')).toBe('0');
		expect(formatSignedHours(-1.25, 'en')).toBe('-1.3 h');
		expect(formatSignedHours(null, 'fr')).toBe('Inconnu');
		expect(formatFrequencyPerHour(4.4, 'en')).toBe('4.4/h');
		expect(formatGapMinutes(900, 1, 'en')).toBe('15 min');
		expect(formatGapMinutes(null, 1, 'fr')).toBe('Premier départ');
		expect(formatGapMinutes(null, 0, 'en')).toBe('Not scheduled');
		expect(formatGapMinutes(null, 0, 'fr')).toBe('Non prévu');
		expect(scheduleDiffStatusLabel('removed', 'fr')).toBe('Supprimé');
		expect(
			formatDayReceiptStatus(
				{
					service_date: '2026-10-29',
					day_type: 'weekday',
					cleaning_version: '12',
					schedule_sha256: null,
					status: 'missing',
					reason: 'no_manifest',
				},
				'fr',
			),
		).toBe('29 oct. 2026 (semaine)\u00a0: aucun bilan de transitstats.ca');
		expect(
			formatEditionNotice(
				{
					city: 'octranspo',
					before: '2026-10-29',
					after: '2026-11-26',
					cuts: {},
					state: 'measured',
					state_text: { en: 'Measured', fr: 'Mesuré' },
					same_schedule_edition: false,
					before_day: {
						service_date: '2026-10-29',
						day_type: 'weekday',
						cleaning_version: '12',
						schedule_sha256: 'a'.repeat(64),
						status: 'present',
						reason: null,
					},
					after_day: {
						service_date: '2026-11-26',
						day_type: 'weekday',
						cleaning_version: '12',
						schedule_sha256: 'b'.repeat(64),
						status: 'present',
						reason: null,
					},
					summary: null,
					periods: [],
					lines: [],
					departures: [],
					evidence: {
						cleaning_version: '12',
						method_version: 'schedule-diff-v1',
						days_pending: 0,
						query_ms: 5,
					},
				},
				'en',
			),
		).toBe('Different published GTFS timetable editions on the same day type.');
	});
});
