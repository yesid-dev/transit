import { describe, expect, it } from 'vitest';
import { healthFrom } from './__fixtures__/feedHealth.ts';
import type { CaptureFeed, CaptureSnapshot } from './captureSnapshot.ts';
import { CAPTURE_PAGE_FAMILIES, capturePageHealth, lateNotice, pauseNotice } from './liveNotice.ts';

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

	it('says nothing while every family shown is current, untracked, or not loaded yet', () => {
		expect(lateNotice([healthFrom({ state: 'live', ageSeconds: 10 })], context)).toBeNull();
		expect(lateNotice([healthFrom({ state: 'never-loaded' })], context)).toBeNull();
		expect(lateNotice([healthFrom({ state: 'not-tracked' })], context)).toBeNull();
		expect(lateNotice([], context)).toBeNull();
	});

	it('counts a family with no data on the map, and not on a page that reads the capture answer', () => {
		const noData = healthFrom({ state: 'failed-no-data' });
		const live = healthFrom({ state: 'live', ageSeconds: 10 });
		// The map: a family whose first read failed is part of what the page could not show.
		expect(lateNotice([live, noData], context)).toMatchObject({
			some: true,
			message: 'Some live data shown is late.',
		});
		expect(lateNotice([noData], context)).not.toBeNull();
		// A capture page: a feed that was never captured holds nothing that could be late.
		const capturePage = { ...context, shown: false, countNoData: false } as const;
		expect(lateNotice([noData], capturePage)).toBeNull();
		expect(lateNotice([live, noData], capturePage)).toBeNull();
	});

	it('speaks once for several late families, from the oldest when none is Transit', () => {
		const notice = lateNotice(
			[
				healthFrom({ state: 'stale', ageSeconds: 120, gap: 'unknown' }),
				healthFrom({ state: 'stale', ageSeconds: 600, gap: 'source-unreachable' }),
			],
			context,
		);
		expect(notice).toMatchObject({ gap: 'source-unreachable', ageSeconds: 600, some: false });
		expect(notice?.message).toBe(
			'Example Transit’s live feed is not answering. Showing data last updated 10\u00a0minutes ago.',
		);
	});

	it('names Transit when any late family is Transit’s, even if a source-blamed family is older or of unknown age', () => {
		const olderSource = lateNotice(
			[
				healthFrom({ state: 'stale', ageSeconds: 120, gap: 'transit' }),
				healthFrom({ state: 'stale', ageSeconds: 600, gap: 'source-unreachable' }),
			],
			context,
		);
		expect(olderSource).toMatchObject({ gap: 'transit', ageSeconds: 600, some: false });

		const unknownSource = lateNotice(
			[
				healthFrom({
					state: 'refresh-unavailable',
					ageSeconds: 120,
					isStale: true,
					gap: 'transit',
				}),
				healthFrom({ state: 'stale', ageSeconds: null, gap: 'source-unreadable' }),
			],
			context,
		);
		expect(unknownSource).toMatchObject({ gap: 'transit', ageSeconds: null, some: false });
	});

	it('keeps Transit’s gap while retrying stale retained data', () => {
		const notice = lateNotice(
			[healthFrom({ state: 'retrying', retained: true, isStale: true, ageSeconds: 300 })],
			context,
		);
		expect(notice).toMatchObject({
			gap: 'transit',
			ageSeconds: 300,
			short: 'refresh unavailable',
		});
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
		expect(partial?.message).toBe('Some live data shown is late.');
		const partialFr = lateNotice(
			[
				healthFrom({ state: 'live', ageSeconds: 5 }),
				healthFrom({ state: 'stale', ageSeconds: 600 }),
			],
			{ agency: declared, locale: 'fr' },
		);
		expect(partialFr?.message).toBe('Une partie des données en direct affichées est en retard.');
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
			en: 'Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago.',
			fr: 'La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées.',
			enShort: 'unreadable file from Example Transit',
			frShort: 'données illisibles de la Société Exemple',
		},
		{
			gap: 'source-unreachable',
			en: 'Example Transit’s live feed is not answering. Showing data last updated 5\u00a0minutes ago.',
			fr: 'Le flux en direct de la Société Exemple ne répond pas. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
			enShort: 'Example Transit not answering',
			frShort: 'la Société Exemple ne répond pas',
		},
		{
			gap: 'transit',
			en: 'transitstats.ca could not refresh live data. Showing data last updated 5\u00a0minutes ago.',
			fr: 'transitstats.ca n’a pas pu actualiser les données en direct. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
			enShort: 'refresh unavailable',
			frShort: 'actualisation indisponible',
		},
		{
			gap: 'unknown',
			en: 'Live data is late. Showing data last updated 5\u00a0minutes ago.',
			fr: 'Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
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
			'La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles restent affichées.',
		],
		[
			'source-unreachable',
			'Example Transit’s live feed is not answering. Showing the last data received.',
			'Le flux en direct de la Société Exemple ne répond pas. Les dernières données reçues restent affichées.',
		],
		[
			'transit',
			'transitstats.ca could not refresh live data. Showing the last data received.',
			'transitstats.ca n’a pas pu actualiser les données en direct. Les dernières données reçues restent affichées.',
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
			'Le flux en direct d’Example Transit ne répond pas. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
		);
	});

	it.each([
		{
			gap: 'source-unreadable',
			en: 'Example Transit published a live file that could not be read. Last readable update: 5\u00a0minutes ago.',
			fr: 'La Société Exemple a publié des données en direct illisibles. Dernière mise à jour lisible\u00a0: il y a 5\u00a0minutes.',
			enUnknown: 'Example Transit published a live file that could not be read.',
			frUnknown: 'La Société Exemple a publié des données en direct illisibles.',
		},
		{
			gap: 'source-unreachable',
			en: 'Example Transit’s live feed is not answering. Last update: 5\u00a0minutes ago.',
			fr: 'Le flux en direct de la Société Exemple ne répond pas. Dernière mise à jour\u00a0: il y a 5\u00a0minutes.',
			enUnknown: 'Example Transit’s live feed is not answering.',
			frUnknown: 'Le flux en direct de la Société Exemple ne répond pas.',
		},
		{
			gap: 'transit',
			en: 'transitstats.ca could not refresh live data. Last update: 5\u00a0minutes ago.',
			fr: 'transitstats.ca n’a pas pu actualiser les données en direct. Dernière mise à jour\u00a0: il y a 5\u00a0minutes.',
			enUnknown: 'transitstats.ca could not refresh live data.',
			frUnknown: 'transitstats.ca n’a pas pu actualiser les données en direct.',
		},
		{
			gap: 'unknown',
			en: 'Live data is late. Last update: 5\u00a0minutes ago.',
			fr: 'Les données en direct sont en retard. Dernière mise à jour\u00a0: il y a 5\u00a0minutes.',
			enUnknown: 'Live data is late, and its last update time is unknown.',
			frUnknown:
				'Les données en direct sont en retard et l’heure de leur dernière mise à jour est inconnue.',
		},
	] as const)(
		'never says data is shown when the page hides late data ($gap)',
		({ gap, en, fr, enUnknown, frUnknown }) => {
			const withAge = [healthFrom({ state: 'stale', ageSeconds: age, gap })];
			const withoutAge = [healthFrom({ state: 'stale', ageSeconds: null, gap })];
			expect(lateNotice(withAge, { agency: undeclared, locale: 'en', shown: false })?.message).toBe(
				en,
			);
			expect(lateNotice(withAge, { agency: declared, locale: 'fr', shown: false })?.message).toBe(
				fr,
			);
			expect(
				lateNotice(withoutAge, { agency: undeclared, locale: 'en', shown: false })?.message,
			).toBe(enUnknown);
			expect(
				lateNotice(withoutAge, { agency: declared, locale: 'fr', shown: false })?.message,
			).toBe(frUnknown);
		},
	);

	it('names no one when the city is not known yet, with natural short labels', () => {
		const unreadable = [healthFrom({ state: 'stale', ageSeconds: age, gap: 'source-unreadable' })];
		expect(lateNotice(unreadable, { agency: null, locale: 'en' })?.message).toMatch(/^The agency /);
		expect(lateNotice(unreadable, { agency: null, locale: 'fr' })?.message).toMatch(
			/^La société de transport /,
		);
		expect(lateNotice(unreadable, { agency: null, locale: 'fr' })?.short).toBe(
			'données illisibles de la société de transport',
		);
		const unreachable = [
			healthFrom({ state: 'stale', ageSeconds: age, gap: 'source-unreachable' }),
		];
		expect(lateNotice(unreachable, { agency: null, locale: 'en' })?.short).toBe(
			'agency not answering',
		);
		expect(lateNotice(unreachable, { agency: null, locale: 'fr' })?.short).toBe(
			'la société de transport ne répond pas',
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
			'Live data is late. Showing data last updated 15\u00a0minutes ago.',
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
					for (const some of [false, true])
						for (const shown of [true, false])
							for (const agency of [declared, undeclared, null]) {
								const families = some
									? [
											healthFrom({ state: 'stale', ageSeconds: seconds, gap }),
											healthFrom({ state: 'live', ageSeconds: 5 }),
										]
									: [healthFrom({ state: 'stale', ageSeconds: seconds, gap })];
								const notice = lateNotice(families, { agency, locale, shown });
								expect(notice).not.toBeNull();
								if (!shown) {
									expect(notice?.message).not.toMatch(/\bshowing\b|\bshown\b|affichées/iu);
								}
								words.push(notice?.message ?? '', notice?.short ?? '');
							}
		const text = words.join(' ');
		expect(text).not.toMatch(/[\u{2014}\u{2013}!]/u);
		expect(text).not.toMatch(/\b(?:bus|feed family|capture|poll|endpoint)\b/iu);
	});

	it('formats planned pause notices with place time from network labels in English and French', () => {
		const overnight = healthFrom({
			state: 'paused',
			pause: { from: '2026-12-26T02:00:00-07:00', until: '2026-12-26T04:00:00-07:00' },
		});
		const vancouver = {
			city: 'Metro Vancouver',
			frenchCity: 'Grand Vancouver',
			frenchOf: 'du Grand Vancouver',
		};
		expect(pauseNotice([overnight], 'en', vancouver)).toMatchObject({
			message:
				'Live data for this network pauses from 2 to 4 a.m. Metro Vancouver time. It resumes at 4 a.m.',
			short: 'paused until 4 a.m. Metro Vancouver time',
			status: 'Paused until 4 a.m. Metro Vancouver time',
		});
		expect(pauseNotice([overnight], 'fr', vancouver)).toMatchObject({
			message:
				'Les données en direct de ce réseau font une pause de 2\u00a0h à 4\u00a0h, heure du Grand Vancouver. Elles reprennent à 4\u00a0h.',
			short: 'en pause jusqu’à 4\u00a0h, heure du Grand Vancouver',
			status: 'En pause jusqu’à 4\u00a0h, heure du Grand Vancouver',
		});

		const wrapping = healthFrom({
			state: 'paused',
			pause: { from: '2026-12-25T23:30:00-07:00', until: '2026-12-26T04:15:00-07:00' },
		});
		expect(pauseNotice([wrapping], 'en')).toMatchObject({
			message:
				'Live data for this network pauses from 11:30 p.m. to 4:15 a.m. It resumes at 4:15 a.m.',
			short: 'paused until 4:15 a.m.',
			status: 'Paused until 4:15 a.m.',
		});
		expect(pauseNotice([wrapping], 'fr')).toMatchObject({
			message:
				'Les données en direct de ce réseau font une pause de 23\u00a0h\u00a030 à 4\u00a0h\u00a015. Elles reprennent à 4\u00a0h\u00a015.',
			short: 'en pause jusqu’à 4\u00a0h\u00a015',
			status: 'En pause jusqu’à 4\u00a0h\u00a015',
		});
	});

	it('uses the snapshot on Stop live only to detect a pause when the trip report fails', () => {
		const liveSnapshot = snapshot([
			feed('trip_updates', {
				captured_at: ago(20),
				source_at: ago(20),
				fresh_for_seconds: 90,
			}),
		]);
		// Trip report failed while the snapshot's trip feed is live: must NOT borrow "live" / 20 s ago.
		expect(capturePageHealth('stop', { snapshot: liveSnapshot, tripFeed: null }, NOW)).toEqual([
			{ state: 'not-tracked' },
		]);

		// Trip report failed while the snapshot's trip feed is paused: borrow the declared pause.
		const pausedSnapshot = snapshot([
			feed('trip_updates', {
				captured_at: null,
				source_at: null,
				fresh_for_seconds: 900,
				source_lag_seconds: 60,
				expected_every_seconds: 300,
				paused: {
					from: new Date(NOW - 600_000).toISOString(),
					until: new Date(NOW + 3_600_000).toISOString(),
				},
			}),
		]);
		expect(
			capturePageHealth('stop', { snapshot: pausedSnapshot, tripFeed: null }, NOW)[0],
		).toMatchObject({ state: 'paused' });
	});
});
