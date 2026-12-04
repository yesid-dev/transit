import { describe, expect, it } from 'vitest';
import {
	defaultScheduleDiffDates,
	formatDayReceiptStatus,
	formatEditionNotice,
	formatFrequencyPerHour,
	formatGapMinutes,
	formatSignedHours,
	formatSignedInt,
	isIsoDate,
	parseScheduleDiffQuery,
	scheduleDiffStatusLabel,
	shiftIsoDate,
} from './scheduleDiff.ts';

describe('scheduleDiff helpers', () => {
	it('picks same-weekday 28 days prior when history allows, and returns null for 1-day history', () => {
		expect(
			defaultScheduleDiffDates({ record_from: '2026-09-01', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-10-29', after: '2026-11-26' });

		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-15', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-11-19', after: '2026-11-26' });

		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-25', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-11-25', after: '2026-11-26' });

		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-26', record_through: '2026-11-26' }),
		).toBeNull();

		expect(defaultScheduleDiffDates(undefined)).toBeNull();
	});

	it('validates ISO dates and ignores direction without line', () => {
		expect(isIsoDate('2026-11-26')).toBe(true);
		expect(isIsoDate('2026-02-30')).toBe(false);
		expect(shiftIsoDate('2026-11-26', -28)).toBe('2026-10-29');

		const parsed = parseScheduleDiffQuery(
			new URLSearchParams({ before: '2026-10-01', after: '2026-11-01', direction: '0' }),
			{ record_from: '2026-09-01', record_through: '2026-11-26' },
		);
		expect(parsed).toEqual({
			before: '2026-10-01',
			after: '2026-11-01',
			line: null,
			direction: null,
		});

		const withLine = parseScheduleDiffQuery(
			new URLSearchParams({
				before: '2026-10-01',
				after: '2026-11-01',
				line: '88',
				direction: '1',
			}),
			{ record_from: '2026-09-01', record_through: '2026-11-26' },
		);
		expect(withLine).toEqual({
			before: '2026-10-01',
			after: '2026-11-01',
			line: '88',
			direction: '1',
		});
	});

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
		).toBe('2026-10-29 (Semaine)\u00a0: pas encore construit');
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
