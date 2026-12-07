import { describe, expect, it } from 'vitest';
import {
	dayOfMonth,
	formatClock,
	formatLocalClock,
	formatRelativeSeconds,
	readerDate,
} from './time';
import { serviceWeekday } from '../site/format/time';

const at = (iso: string) => new Date(iso);

describe('French first of the month', () => {
	it('writes "1er" from a number or an ISO day and keeps a day that is already written', () => {
		expect(dayOfMonth('01', 'fr')).toBe('1er');
		expect(dayOfMonth(1, 'en')).toBe('1');
		expect(dayOfMonth('05', 'fr')).toBe('5');
		expect(dayOfMonth('1er', 'fr')).toBe('1er');
	});

	it('keeps two-digit padding on other days and writes the first as "1er"', () => {
		const padded = new Intl.DateTimeFormat('fr-CA', {
			day: '2-digit',
			month: 'short',
			timeZone: 'UTC',
		});
		expect(readerDate(padded, at('2026-12-02T12:00:00Z'), 'fr')).toBe(
			padded.format(at('2026-12-02T12:00:00Z')),
		);
		expect(readerDate(padded, at('2026-12-01T12:00:00Z'), 'fr')).toMatch(/^1er /u);
	});

	it('keeps a runtime that already writes "1er" as it is', () => {
		const ordinal = {
			formatToParts: () => [
				{ type: 'day', value: '1er' },
				{ type: 'literal', value: ' ' },
				{ type: 'month', value: 'décembre' },
			],
		} as unknown as Intl.DateTimeFormat;
		expect(readerDate(ordinal, at('2026-12-01T12:00:00Z'), 'fr')).toBe('1er décembre');
	});

	it('writes the weekday strip as "1er" in French only', () => {
		expect(serviceWeekday('2026-12-01', 'fr')).toMatch(/ 1er$/u);
		expect(serviceWeekday('2026-12-02', 'fr')).toMatch(/ 2$/u);
		expect(serviceWeekday('2026-12-01', 'en')).toMatch(/ 1$/u);
	});
});

describe('formatLocalClock', () => {
	it.each([
		['2026-07-14T23:21:00Z', 'America/Toronto', '7:21 p.m.', '19 h 21'],
		['2026-07-14T23:21:00Z', 'America/Vancouver', '4:21 p.m.', '16 h 21'],
		['2026-11-14T17:00:00Z', 'America/Toronto', '12:00 p.m.', '12 h 00'],
		['2026-11-14T05:00:00Z', 'America/Toronto', '12:00 a.m.', '0 h 00'],
		['2026-03-08T06:59:00Z', 'America/Toronto', '1:59 a.m.', '1 h 59'],
		['2026-03-08T07:00:00Z', 'America/Toronto', '3:00 a.m.', '3 h 00'],
	])('reads %s in %s as %s and %s', (iso, zone, en, fr) => {
		expect(formatLocalClock(at(iso), 'en', zone)).toBe(en);
		expect(formatLocalClock(at(iso), 'fr', zone)).toBe(fr);
	});

	it('uses the host zone when no network zone is given', () => {
		const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const date = at('2026-07-14T23:21:00Z');
		expect(formatLocalClock(date, 'fr')).toBe(formatLocalClock(date, 'fr', host));
	});

	it('shows a dot for an invalid date and refuses an unknown zone', () => {
		expect(formatLocalClock(at('not a date'), 'en', 'America/Toronto')).toBe('·');
		expect(() => formatLocalClock(at('2026-07-14T23:21:00Z'), 'en', 'Not/AZone')).toThrow(
			RangeError,
		);
	});

	it('leaves the machine clock as parseable 24-hour HH:mm', () => {
		expect(formatClock(at('2026-07-14T23:21:00Z'), 'en', 'America/Toronto')).toBe('19:21');
		expect(formatClock(at('2026-11-14T05:00:00Z'), 'fr', 'America/Toronto')).toBe('00:00');
	});
});

describe('formatRelativeSeconds', () => {
	it.each([
		['en', 41, '41\u00a0s'],
		['fr', 41, 'il y a 41\u00a0s'],
		['fr', 120, 'il y a 2\u00a0minutes'],
	] as const)('keeps the number with its unit in %s (%i s)', (lang, seconds, part) => {
		expect(formatRelativeSeconds(seconds, lang)).toContain(part);
	});
});
