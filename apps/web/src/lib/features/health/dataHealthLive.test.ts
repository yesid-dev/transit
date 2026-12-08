import { describe, expect, it } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import {
	captureDisplayState,
	type CaptureFeed,
	type CaptureSnapshot,
} from '#lib/live/captureSnapshot.ts';
import { readDataHealthFeeds } from './dataHealthLive.ts';

const DEMO = parseCityId('demo');
const NOW = Date.parse('2026-06-21T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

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
		version: 2,
		city: DEMO,
		published_at: ago(5),
		stable_vehicle_ids: true,
		feeds: Object.fromEntries(feeds.map((entry, index) => [`f${index}`, entry])),
		vehicle_positions: [],
		alerts: [],
	};
}

describe('Data health capture feed reading', () => {
	// Compare the old captureDisplayState reading beside readDataHealthFeeds on every capture state.
	// Unknown-age feeds say "Update time unknown" without joining the "Late:" headline; unread feeds
	// say "Refresh unavailable" (and join "Late:" only when their held data has a known late age).
	const rows = [
		{
			name: 'never captured',
			input: { captured_at: null, source_at: null },
			old: 'no_live_data',
			enState: 'No live data',
			frState: 'Aucune donnée en direct',
			fresh: 0,
			late: false,
		},
		{
			name: 'captured in the future',
			input: { captured_at: ago(-600), source_at: ago(-600) },
			old: 'unknown',
			enState: 'Update time unknown',
			frState: 'Heure de mise à jour inconnue',
			fresh: 0,
			late: false,
		},
		{
			name: 'fresh capture with future source time',
			input: { captured_at: ago(10), source_at: ago(-60) },
			old: 'unknown',
			enState: 'Update time unknown',
			frState: 'Heure de mise à jour inconnue',
			fresh: 0,
			late: false,
		},
		{
			name: 'unread with unknown age',
			input: { captured_at: ago(10), source_at: ago(-60), read_failed: true },
			old: 'unknown',
			enState: 'Refresh unavailable',
			frState: 'Actualisation indisponible',
			fresh: 0,
			late: false,
		},
		{
			name: 'late',
			input: { captured_at: ago(900), source_at: ago(900) },
			old: 'stale',
			enState: 'Late: last updated 15\u00a0min ago',
			frState: 'En retard\u00a0: dernière mise à jour il y a 15\u00a0min',
			fresh: 0,
			late: true,
		},
		{
			name: 'late and unread',
			input: { captured_at: ago(900), source_at: ago(900), read_failed: true },
			old: 'stale',
			enState: 'Refresh unavailable',
			frState: 'Actualisation indisponible',
			fresh: 0,
			late: true,
		},
		{
			name: 'current but unread',
			input: { read_failed: true },
			old: 'refresh_unavailable',
			enState: 'Refresh unavailable',
			frState: 'Actualisation indisponible',
			fresh: 0,
			late: false,
		},
		{
			name: 'current',
			input: {},
			old: 'live',
			enState: 'Fresh',
			frState: 'À jour',
			fresh: 1,
			late: false,
		},
	] as const;

	for (const [family, enLabel, frLabel] of [
		['vehicle_positions', 'Vehicle positions', 'Positions des véhicules'],
		['trip_updates', 'Trip updates', 'Mises à jour des trajets'],
		['alerts', 'Service alerts', 'Avis de service'],
	] as const) {
		it.each(rows)(
			`reads a $name ${family} feed in English and French`,
			({ input, old, enState, frState, fresh, late }) => {
				const entry = feed(family, input);
				const answer = snapshot([entry]);
				expect(captureDisplayState(entry, NOW, answer.published_at)).toBe(old);

				const en = readDataHealthFeeds(answer, NOW, 'en');
				expect(en.freshCount).toBe(fresh);
				expect(en.lateNames).toEqual(late ? [enLabel] : []);
				expect(en.rows[0]?.state).toBe(enState);

				const fr = readDataHealthFeeds(answer, NOW, 'fr');
				expect(fr.freshCount).toBe(fresh);
				expect(fr.lateNames).toEqual(late ? [frLabel] : []);
				expect(fr.rows[0]?.state).toBe(frState);
			},
		);
	}

	it('keeps Last received and Facts on a fresh capture whose source or publication clock is ahead', () => {
		const futureSource = snapshot([
			feed('vehicle_positions', { captured_at: ago(10), source_at: ago(-60) }),
		]);
		const en = readDataHealthFeeds(futureSource, NOW, 'en');
		expect(en.rows[0]).toMatchObject({
			age: '10\u00a0s ago',
			cadence: 'every 30 s',
			state: 'Update time unknown',
			facts: 'Received 10\u00a0s ago, expected every 30 s',
		});
		expect(en.lateNames).toEqual([]);

		const fr = readDataHealthFeeds(futureSource, NOW, 'fr');
		expect(fr.rows[0]).toMatchObject({
			age: 'il y a 10\u00a0s',
			cadence: 'toutes les 30 s',
			state: 'Heure de mise à jour inconnue',
			facts: 'Reçu il y a 10\u00a0s, prévu toutes les 30 s',
		});
		expect(fr.lateNames).toEqual([]);

		const futurePublished: CaptureSnapshot = {
			...snapshot([feed('vehicle_positions', { captured_at: ago(10), source_at: ago(10) })]),
			published_at: ago(-60),
		};
		expect(readDataHealthFeeds(futurePublished, NOW, 'en').rows[0]?.state).toBe(
			'Update time unknown',
		);
		expect(readDataHealthFeeds(futurePublished, NOW, 'en').lateNames).toEqual([]);
	});

	it('uses feedAge rather than capture age when a vehicle source timestamp froze', () => {
		const frozenSource = snapshot([
			feed('vehicle_positions', { captured_at: ago(10), source_at: ago(900) }),
		]);
		const en = readDataHealthFeeds(frozenSource, NOW, 'en');
		expect(en.rows[0]).toMatchObject({
			age: '10\u00a0s ago',
			cadence: 'every 30 s',
			state: 'Late: last updated 15\u00a0min ago',
		});
		expect(en.lateNames).toEqual(['Vehicle positions']);
	});
});
