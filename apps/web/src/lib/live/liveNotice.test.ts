import { describe, expect, it } from 'vitest';
import { healthFrom } from './__fixtures__/feedHealth.ts';
import type { CaptureFeed, CaptureSnapshot } from './captureSnapshot.ts';
import { CAPTURE_PAGE_FAMILIES, capturePageHealth, lateNotice } from './liveNotice.ts';

const NOW = Date.parse('2026-06-21T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
// Neutral fixture agencies: one with a declared French form, one without.
const declared = { name: 'Société Exemple', frenchOf: 'de la Société Exemple' };
const undeclared = { name: 'Example Transit' };

function feed(family: CaptureFeed['family'], overrides: Partial<CaptureFeed> = {}): CaptureFeed {
	return {
		family,
		captured_at: ago(10),
		source_at: ago(10),
		fresh_for_seconds: 60,
		source_lag_seconds: 0,
		read_failed: false,
		expected_every_seconds: 30,
		...overrides,
	};
}

function snapshot(feeds: CaptureFeed[]): CaptureSnapshot {
	return {
		feeds: Object.fromEntries(feeds.map((entry) => [entry.family, entry])),
		published_at: ago(5),
	} as unknown as CaptureSnapshot;
}

describe('which feed families a capture page shows', () => {
	it('reads vehicle positions on the line and network pages and trip updates on the stop page', () => {
		expect(CAPTURE_PAGE_FAMILIES).toEqual({
			line: ['vehicle_positions'],
			network: ['vehicle_positions'],
			stop: ['trip_updates'],
		});
	});

	it('takes each page family from the answer the page holds', () => {
		const answer = snapshot([
			feed('vehicle_positions', { captured_at: ago(900), source_at: ago(900) }),
			feed('trip_updates'),
		]);
		expect(capturePageHealth('line', { snapshot: answer }, NOW).map((h) => h.state)).toEqual([
			'stale',
		]);
		expect(
			capturePageHealth('stop', { tripFeed: feed('trip_updates') }, NOW).map((h) => h.state),
		).toEqual(['live']);
		expect(capturePageHealth('stop', { tripFeed: null }, NOW).map((h) => h.state)).toEqual([
			'not-tracked',
		]);
	});
});

describe('one Live notice per page', () => {
	const context = { agency: undeclared, locale: 'en' } as const;

	it('says nothing while every family shown is current, or none has loaded', () => {
		expect(lateNotice([healthFrom({ state: 'live', ageSeconds: 10 })], context)).toBeNull();
		expect(lateNotice([healthFrom({ state: 'never-loaded' })], context)).toBeNull();
		expect(lateNotice([], context)).toBeNull();
	});

	it('speaks once for several late families, from the oldest, with its age', () => {
		const notice = lateNotice(
			[
				healthFrom({ state: 'stale', ageSeconds: 120, gap: 'transit' }),
				healthFrom({ state: 'stale', ageSeconds: 600, gap: 'source-unreachable' }),
			],
			context,
		);
		expect(notice).toMatchObject({ gap: 'source-unreachable', ageSeconds: 600, some: false });
		expect(notice?.message).toBe(
			'Example Transit’s live feed is not answering. Showing data last updated 10 minutes ago.',
		);
	});

	it('gives no age when only part of the page is late, or an age is unknown', () => {
		const partial = lateNotice(
			[
				healthFrom({ state: 'live', ageSeconds: 5 }),
				healthFrom({ state: 'stale', ageSeconds: 600 }),
			],
			context,
		);
		expect(partial).toMatchObject({ some: true, ageSeconds: null });
		expect(partial?.message).toBe('Live data is late. Some data shown is late.');
		const unknown = lateNotice([healthFrom({ state: 'stale', ageSeconds: null })], context);
		expect(unknown?.ageSeconds).toBeNull();
	});

	it('counts a failed refresh as late only when the data held is behind', () => {
		expect(
			lateNotice([healthFrom({ state: 'refresh-unavailable', ageSeconds: 10 })], context),
		).toBeNull();
		expect(
			lateNotice(
				[
					healthFrom({
						state: 'refresh-unavailable',
						ageSeconds: 600,
						isStale: true,
						gap: 'transit',
					}),
				],
				context,
			)?.gap,
		).toBe('transit');
	});
});

describe('the Live notice says whose gap late data is', () => {
	const age = 300;
	const cases = [
		{
			gap: 'source-unreadable',
			en: 'Example Transit published a live file that could not be read. Showing the last readable data, updated 5 minutes ago.',
			fr: 'La Société Exemple a publié un fichier en direct illisible. Les dernières données lisibles, mises à jour il y a 5 minutes, restent affichées.',
			enShort: 'unreadable file from Example Transit',
			frShort: 'fichier illisible de la Société Exemple',
		},
		{
			gap: 'source-unreachable',
			en: 'Example Transit’s live feed is not answering. Showing data last updated 5 minutes ago.',
			fr: 'Le flux en direct de la Société Exemple ne répond pas. Les données affichées ont été mises à jour il y a 5 minutes.',
			enShort: 'Example Transit not answering',
			frShort: 'la Société Exemple ne répond pas',
		},
		{
			gap: 'transit',
			en: 'Transit could not refresh live data. Showing data last updated 5 minutes ago.',
			fr: 'Transit n’a pas pu actualiser les données en direct. Les données affichées ont été mises à jour il y a 5 minutes.',
			enShort: 'refresh unavailable',
			frShort: 'actualisation indisponible',
		},
		{
			gap: 'unknown',
			en: 'Live data is late. Showing data last updated 5 minutes ago.',
			fr: 'Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5 minutes.',
			enShort: 'late',
			frShort: 'en retard',
		},
	] as const;

	it.each(cases)(
		'words the $gap case in English and French',
		({ gap, en, fr, enShort, frShort }) => {
			const health = [healthFrom({ state: 'stale', ageSeconds: age, gap })];
			const english = lateNotice(health, { agency: undeclared, locale: 'en' });
			const french = lateNotice(health, { agency: declared, locale: 'fr' });
			expect(english?.message).toBe(en);
			expect(french?.message).toBe(fr);
			expect(english?.short).toBe(enShort);
			expect(french?.short).toBe(frShort);
		},
	);

	it.each([
		[
			'source-unreadable',
			'Example Transit published a live file that could not be read. Showing the last readable data.',
			'La Société Exemple a publié un fichier en direct illisible. Les dernières données lisibles restent affichées.',
		],
		[
			'source-unreachable',
			'Example Transit’s live feed is not answering. Showing the last data received.',
			'Le flux en direct de la Société Exemple ne répond pas. Les dernières données reçues restent affichées.',
		],
		[
			'transit',
			'Transit could not refresh live data. Showing the last data received.',
			'Transit n’a pas pu actualiser les données en direct. Les dernières données reçues restent affichées.',
		],
		[
			'unknown',
			'Live data is late, and its last update time is unknown.',
			'Les données en direct sont en retard et l’heure de leur dernière mise à jour est inconnue.',
		],
	] as const)('words the %s case without a known age', (gap, en, fr) => {
		const health = [healthFrom({ state: 'stale', ageSeconds: null, gap })];
		expect(lateNotice(health, { agency: undeclared, locale: 'en' })?.message).toBe(en);
		expect(lateNotice(health, { agency: declared, locale: 'fr' })?.message).toBe(fr);
	});

	it('uses the French form after "de" for an agency with no declared form', () => {
		const health = [healthFrom({ state: 'stale', ageSeconds: age, gap: 'source-unreachable' })];
		expect(lateNotice(health, { agency: undeclared, locale: 'fr' })?.message).toBe(
			'Le flux en direct d’Example Transit ne répond pas. Les données affichées ont été mises à jour il y a 5 minutes.',
		);
	});

	it('names no one when the city is not known yet', () => {
		const health = [healthFrom({ state: 'stale', ageSeconds: age, gap: 'source-unreadable' })];
		expect(lateNotice(health, { agency: null, locale: 'en' })?.message).toMatch(/^The agency /);
		expect(lateNotice(health, { agency: null, locale: 'fr' })?.message).toMatch(
			/^La société de transport /,
		);
	});

	it('blames no one when the answer carries no attempt fields', () => {
		const late = capturePageHealth(
			'line',
			{
				snapshot: snapshot([
					feed('vehicle_positions', { captured_at: ago(900), source_at: ago(900) }),
				]),
			},
			NOW,
		);
		expect(lateNotice(late, { agency: undeclared, locale: 'en' })?.message).toBe(
			'Live data is late. Showing data last updated 15 minutes ago.',
		);
	});

	it('names the agency from the answer when its source failed', () => {
		const late = capturePageHealth(
			'stop',
			{
				tripFeed: feed('trip_updates', {
					captured_at: ago(900),
					source_at: ago(900),
					attempted_at: ago(20),
					attempt_failure: 'source_unreadable',
				}),
			},
			NOW,
		);
		expect(lateNotice(late, { agency: undeclared, locale: 'en' })?.gap).toBe('source-unreadable');
	});

	it('keeps every message plain: no long dashes, no exclamation marks, no jargon', () => {
		const words: string[] = [];
		for (const gap of ['source-unreadable', 'source-unreachable', 'transit', 'unknown'] as const)
			for (const locale of ['en', 'fr'] as const)
				for (const seconds of [age, null])
					for (const agency of [declared, undeclared, null]) {
						const notice = lateNotice(
							[
								healthFrom({ state: 'stale', ageSeconds: seconds, gap }),
								healthFrom({ state: 'live', ageSeconds: 5 }),
							].slice(0, seconds === null ? 2 : 1),
							{ agency, locale },
						);
						words.push(notice?.message ?? '', notice?.short ?? '');
					}
		const text = words.join(' ');
		expect(text).not.toMatch(/[\u{2014}\u{2013}!]/u);
		expect(text).not.toMatch(/\b(?:bus|feed family|capture|poll|endpoint)\b/iu);
	});
});
