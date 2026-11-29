import { afterEach, expect, it, vi } from 'vitest';
import { formatDateKey } from '#lib/utils/time.ts';
import { liveStamp, stampDate, stampText, type RecordStamp } from './stamp';
import { stampCopy } from './stamp.copy';

afterEach(() => vi.useRealTimers());

function makeRecordStamp(overrides: Partial<RecordStamp> = {}): RecordStamp {
	return {
		form: 'record',
		scope: 'window',
		dataThrough: null,
		publishedOn: '2026-11-11',
		nextUpdateUtc: null,
		warning: false,
		...overrides,
	};
}

it.each(['en', 'fr'] as const)('prints the publication date as a calendar date in %s', (locale) => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-12T12:00:00Z'));
	expect(stampText(makeRecordStamp(), locale, 'America/Toronto')).toBe(
		stampCopy[locale].record(null, formatDateKey('2026-11-11', locale), 'window'),
	);
});

it('says the day for a one-day record', () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-12T12:00:00Z'));
	const stamp = makeRecordStamp({ scope: 'day', dataThrough: '2026-11-10' });
	expect(stampText(stamp, 'en', 'America/Toronto')).toContain(
		stampCopy.en.record(
			formatDateKey('2026-11-10', 'en'),
			formatDateKey('2026-11-11', 'en'),
			'day',
		),
	);
});

it('prints nothing when neither record date is known', () => {
	expect(stampText(makeRecordStamp({ publishedOn: null }), 'en', 'America/Toronto')).toBe('');
});

it('uses the network time zone to choose the current year', () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2027-01-01T00:30:00Z'));
	const stamp = makeRecordStamp();
	expect(stampText(stamp, 'en', 'America/Toronto')).toBe(
		stampCopy.en.record(null, formatDateKey('2026-11-11', 'en'), 'window'),
	);
	expect(stampText(stamp, 'en', 'Pacific/Auckland')).toBe(
		stampCopy.en.record(null, formatDateKey('2026-11-11', 'en', true), 'window'),
	);
});

it.each(['en', 'fr'] as const)('uses the network current year for dates in %s', (locale) => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2027-01-01T00:30:00Z'));
	for (const [date, includeYear] of [
		['2026-11-04', false],
		['2025-11-04', true],
	] as const) {
		expect(stampDate(date, locale, 'America/Toronto')).toBe(
			formatDateKey(date, locale, includeYear),
		);
	}
});

it.each([
	['en', 'Live · updated 30\u00a0s ago'],
	['fr', 'En direct · mis à jour il y a 30\u00a0s'],
] as const)('prints a current live stamp in %s', (locale, text) => {
	expect(stampText(liveStamp({ ageSeconds: 30 }), locale, undefined)).toBe(text);
});

it.each([
	[
		'says live data is not current when it is behind',
		{ ageSeconds: 240, isStale: true },
		'Live · updated 4\u00a0minutes ago · not current',
		'En direct · mis à jour il y a 4\u00a0minutes · pas à jour',
	],
	[
		'says the update time is unknown',
		{ ageSeconds: null, isStale: true },
		'Live · update time unknown',
		'En direct · heure de mise à jour inconnue',
	],
	[
		'says the feed is not responding',
		{ ageSeconds: null, notResponding: true },
		'Live · not responding',
		'En direct · ne répond pas',
	],
	[
		'names alerts as the subject',
		{ ageSeconds: 720, subject: 'alerts' },
		'Live notices · updated 12\u00a0minutes ago',
		'Avis en direct · mis à jour il y a 12\u00a0minutes',
	],
	[
		'keeps a relative age past one day',
		{ ageSeconds: 172800 },
		'Live · updated 2\u00a0days ago',
		'En direct · mis à jour avant-hier',
	],
] as const)('%s', (_name, input, en, fr) => {
	expect(stampText(liveStamp(input), 'en', undefined)).toBe(en);
	expect(stampText(liveStamp(input), 'fr', undefined)).toBe(fr);
});

it('reads the state from a page presentation', () => {
	for (const [facts, state] of [
		[{ ageSeconds: 30, notResponding: true }, 'not-responding'],
		[{ ageSeconds: null, isStale: true }, 'unknown'],
		[{ ageSeconds: 30, isStale: true }, 'behind'],
		[{ ageSeconds: 30 }, 'current'],
	] as const)
		expect(liveStamp({ ...facts }).state).toBe(state);
});
