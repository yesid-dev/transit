import { describe, expect, it } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { captureDepartures } from '#lib/live/captureProjection.ts';
import { captureTripScopeSchema, type CaptureTripReport } from '#lib/live/captureSnapshot.ts';
import { lineIdSchema, stopIdSchema, tripIdSchema } from '#lib/schemas/types.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { directionName, stopNextVehicleSentence } from '#lib/site/presenter.ts';
import { riderToward, stopLiveReadings } from './stopLiveReadings.ts';
import { defined } from '../../../tests/defined.ts';

const now = Date.parse('2026-11-25T13:12:00Z');
const captured = new Date(now).toISOString();
function trip(
	id: string,
	minutes: number,
	changes: Partial<CaptureTripReport['trip_updates'][number]> = {},
): CaptureTripReport['trip_updates'][number] {
	return {
		trip_id: tripIdSchema().parse(id),
		route_id: lineIdSchema().parse('51'),
		direction_id: 1,
		start_date: '20261125',
		start_time: '08:00:00',
		relationship: 0,
		delay: null,
		stops: [
			{
				stop_id: stopIdSchema().parse('52847'),
				sequence: 15,
				arrival: null,
				departure: now / 1000 + minutes * 60,
				arrival_delay: null,
				departure_delay: 120,
				relationship: 0,
			},
		],
		...changes,
	};
}
function report(...trips: CaptureTripReport['trip_updates']): CaptureTripReport {
	return {
		version: 2,
		city: parseCityId('stm'),
		feed: {
			family: 'trip_updates',
			captured_at: captured,
			source_at: captured,
			fresh_for_seconds: 90,
			source_lag_seconds: 0,
			read_failed: false,
		},
		trip_updates: trips,
	};
}

describe('Stop trip predictions', () => {
	it('orders future stop calls, counts distinct trip instances inside fifteen minutes, and omits cancelled calls', () => {
		const near = trip('near', 5);
		const recurring = trip('near', 0);
		defined(recurring.stops[0]).sequence = 12;
		const skipped = trip('skip', 3);
		defined(skipped.stops[0]).relationship = 1;
		const otherStop = trip('other', 3);
		defined(otherStop.stops[0]).stop_id = stopIdSchema().parse('other');
		const readings = stopLiveReadings(
			report(
				trip('later', 17),
				skipped,
				near,
				recurring,
				trip('boundary', 15),
				near,
				otherStop,
				trip('past', -1),
				trip('cancelled', 5, { relationship: 3 }),
			),
			'52847',
			now,
		);
		expect(readings.count).toBe(2);
		expect(readings.rows.map(({ trip }) => trip)).toEqual(['near', 'near', 'boundary', 'later']);
		expect(defined(readings.rows[1], 'the second reading').scheduledAt).toBeNull();
	});

	it('lists the same departures as the map from one report', () => {
		const skipped = trip('skipped', 4);
		defined(skipped.stops[0]).relationship = 1;
		const expected = trip('expected', 5);
		const updates = report(
			trip('later', 17),
			trip('cancelled', 3, { relationship: 3 }),
			trip('deleted', 3, { relationship: 7 }),
			skipped,
			expected,
			expected,
			trip('expected', 9, { start_time: '09:00:00' }),
			trip('past', -1),
		);
		const page = stopLiveReadings(updates, '52847', now).rows;
		const map = captureDepartures(updates, now).stops?.['52847'] ?? [];
		expect(page.map(({ trip, start }) => [trip, start])).toEqual([
			['expected', '08:00:00'],
			['expected', '09:00:00'],
			['later', '08:00:00'],
		]);
		expect(
			map.map(({ route, trip, start_time, eta_utc }) => [
				route,
				trip,
				start_time,
				Date.parse(eta_utc),
			]),
		).toEqual(page.map(({ line, trip, start, predictedAt }) => [line, trip, start, predictedAt]));
	});

	it('uses published departure and arrival calls, and falls back only to a single headsign', () => {
		const departure = trip('departure', 5, { trip_headsign: ' Montréal-Ouest ', delay: 120 });
		Object.assign(defined(departure.stops[0]), {
			arrival: now / 1000 + 280,
			scheduled_arrival: now / 1000 + 155,
			scheduled_departure: now / 1000 + 180,
		});
		const arrival = trip('arrival', 6, {
			route_id: lineIdSchema().parse('165'),
			trip_headsign: null,
		});
		Object.assign(defined(arrival.stops[0]), {
			departure: null,
			arrival: now / 1000 + 360,
			arrival_delay: 60,
			scheduled_arrival: now / 1000 + 300,
			scheduled_departure: now / 1000 + 390,
		});
		const unmatched = trip('unmatched', 7, { trip_headsign: ' ' });
		Object.assign(defined(unmatched.stops[0]), {
			scheduled_departure: null,
			scheduled_arrival: now / 1000 + 300,
		});
		const updates = captureTripScopeSchema.parse(
			report(departure, arrival, unmatched, trip('older', 8)),
		);
		const readings = stopLiveReadings(updates, '52847', now, {
			51: [
				{ dir: 1, headsign: 'Laurier' },
				{ dir: 1, headsign: 'Montréal-Ouest' },
			],
			165: [
				{ dir: 1, headsign: 'Station Guy-Concordia' },
				{ dir: 1, headsign: ' Station Guy-Concordia ' },
				{ dir: 0, headsign: 'Côte-Vertu' },
			],
		});
		expect(
			readings.rows.map(({ toward, scheduledAt, delay }) => ({ toward, scheduledAt, delay })),
		).toEqual([
			{ toward: 'Montréal-Ouest', scheduledAt: now + 180_000, delay: 120 },
			{ toward: 'Station Guy-Concordia', scheduledAt: now + 300_000, delay: 60 },
			{ toward: null, scheduledAt: null, delay: 120 },
			{ toward: null, scheduledAt: null, delay: 120 },
		]);
	});
});

describe('riderToward', () => {
	const directory = createLineDirectory([{ id: '24', short: '24' }], {
		line: (id) => id,
		patterns: { 24: { termini: { nord: 'Station Laurier' } } },
	});
	const display = {
		directory,
		directionName: (
			name: string | null | undefined,
			lang: 'en' | 'fr',
			place?: 'sentence' | 'cell',
		) => directionName(name, lang, undefined, place),
	};

	it.each([
		['en', 'Station Laurier (Nord)'],
		['fr', 'Station Laurier (nord)'],
	] as const)(
		'names a compass headsign by its terminus, as the line pages do, in %s',
		(locale, said) => {
			expect(riderToward(display, { line: '24', toward: 'Nord' }, locale)).toBe(said);
			expect(
				stopNextVehicleSentence(
					{
						line: '24',
						toward: riderToward(display, { line: '24', toward: 'Nord' }, locale, 'sentence'),
						scheduled: '04:32',
					},
					locale,
				),
			).toContain(
				locale === 'fr'
					? 'vers Station Laurier (nord), prévu à 04:32.'
					: 'toward Station Laurier (Nord), scheduled 04:32.',
			);
		},
	);

	it('keeps any other headsign as published and says nothing without one', () => {
		expect(riderToward(display, { line: '24', toward: 'Gare Montréal-Ouest' }, 'en')).toBe(
			'Gare Montréal-Ouest',
		);
		expect(riderToward(display, { line: '24', toward: null }, 'en')).toBeNull();
		expect(riderToward(display, { line: '80', toward: 'Nord' }, 'fr', 'sentence')).toBe('le nord');
	});

	it.each([
		['en', 'North', 'West'],
		['fr', 'Nord', 'Ouest'],
	] as const)(
		'names a compass word with no terminus in the reader’s language in %s',
		(locale, north, west) => {
			expect(riderToward(display, { line: '80', toward: 'Nord' }, locale)).toBe(north);
			expect(riderToward(display, { line: '80', toward: 'Ouest' }, locale)).toBe(west);
		},
	);

	it.each([
		[
			'en',
			'Station Henri-Bourassa (Ouest)',
			'toward Station Henri-Bourassa (Ouest), scheduled 11:15.',
		],
		[
			'fr',
			'Station Henri-Bourassa (ouest)',
			'vers Station Henri-Bourassa (ouest), prévu à 11\u00a0h\u00a015.',
		],
	] as const)(
		'takes the stop’s own line termini when the page directory has none in %s',
		(locale, cell, sentence) => {
			// The stop page loads its lines' termini itself; the agency's cross street is dropped.
			const patterns = {
				197: { termini: { ouest: 'Station Henri-Bourassa (Lajeunesse / Henri-Bourassa)' } },
			};
			const row = { line: '197', toward: 'Ouest' };
			expect(riderToward(display, row, locale, 'cell', patterns)).toBe(cell);
			expect(
				stopNextVehicleSentence(
					{
						line: '197',
						toward: riderToward(display, row, locale, 'sentence', patterns),
						scheduled: locale === 'fr' ? '11\u00a0h\u00a015' : '11:15',
					},
					locale,
				),
			).toContain(sentence);
		},
	);
});
