import { feedAge, feedIsStale } from '#lib/live/feedHealth.ts';
import { createMemoryLiveReader } from './__fixtures__/reader';
const reader = createMemoryLiveReader();
import { afterEach, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';

import { ManifestSchema, AlertsFileSchema, LiveVehiclesFileSchema } from '#lib/schemas/index.ts';
import { createLiveStore } from './store.svelte';
import { livePresentation } from './livePresentation';
import { configureV1Runtime } from './runtime';

vi.mock('$app/env/public', async () => ({
	...(await import('./../../tests/publicEnv.ts')).PUBLIC_ENV,
}));
afterEach(() => vi.restoreAllMocks());
// The readings and the store share one frozen clock, so every age is exact at any machine speed.
// The setup file's clock keeps its module-load time until a store starts, and none starts here.
const NOW = Date.parse('2026-06-21T12:00:00Z');
configureV1Runtime({
	clock: { serverNow: NOW, noteServerEpochMs() {}, subscribe: () => () => {} },
});
const secondsAgo = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
// An alert capture is late from this age on.
const ALERTS_LATE_S = 900;
const manifest = ManifestSchema.parse({
	provider: 'stm',
	display_name: 'STM',
	dataset_version: 'health-test',
	attribution: 'Test',
	bbox: [-74, 45, -73, 46],
	labels: {},
	surfaces: [],
	files: { live: { generated_utc: '2026-06-21T12:00:00Z', ttl_s: 30 } },
});

it.each(['en', 'fr'] as const)(
	'passes store Feed health through the presentation interface in %s',
	async (locale) => {
		let live!: ReturnType<typeof createLiveStore>;
		const dispose = $effect.root(() => {
			live = createLiveStore(manifest, reader, { families: ['vehicles', 'alerts'] });
			return () => live.stop();
		});
		const present = () =>
			livePresentation({
				familyStates: live.familyStates,
				families: ['vehicles', 'alerts'],
				locale,
				page: 'map',
			});
		try {
			expect(present().notice.kind).toBe('none');
			expect(present().stamp).toMatchObject({ ageSeconds: null, isStale: false });
			vi.spyOn(reader, 'vehicles').mockResolvedValue(
				LiveVehiclesFileSchema.parse({ generated_utc: secondsAgo(0), vehicles: [] }),
			);
			vi.spyOn(reader, 'alerts').mockResolvedValue(
				AlertsFileSchema.parse({
					generated_utc: secondsAgo(0),
					feed_captured_utc: secondsAgo(ALERTS_LATE_S),
					alerts: [],
				}),
			);
			await live.refresh();
			flushSync();
			expect(feedIsStale(live.familyStates.alerts.health)).toBe(true);
			expect(present().notice.kind).toBe('none');
			expect(present().stamp.isStale).toBe(false);
			expect(present().stamp.ageSeconds).not.toBeNull();
			const old = secondsAgo(ALERTS_LATE_S);
			vi.mocked(reader.vehicles).mockResolvedValue(
				LiveVehiclesFileSchema.parse({ generated_utc: old, vehicles: [] }),
			);
			vi.mocked(reader.alerts).mockResolvedValue(
				AlertsFileSchema.parse({ generated_utc: old, alerts: [] }),
			);
			await live.refresh();
			flushSync();
			expect(present().notice.kind).toBe('whole-feed-stall');
			expect(present().notice.message).toContain(
				locale === 'en' ? 'Live data is late.' : 'Les données en direct sont en retard.',
			);
		} finally {
			dispose();
		}
	},
);

it('keeps the notice empty while vehicles are pending and alert capture is stale', async () => {
	let live!: ReturnType<typeof createLiveStore>;
	const dispose = $effect.root(() => {
		live = createLiveStore(manifest, reader, { families: ['vehicles', 'alerts'] });
		return () => live.stop();
	});
	let finish!: (value: ReturnType<typeof LiveVehiclesFileSchema.parse>) => void;
	const vehicle = LiveVehiclesFileSchema.parse({ generated_utc: secondsAgo(0), vehicles: [] });
	vi.spyOn(reader, 'vehicles').mockReturnValue(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	vi.spyOn(reader, 'alerts').mockResolvedValue(
		AlertsFileSchema.parse({
			generated_utc: secondsAgo(0),
			feed_captured_utc: secondsAgo(ALERTS_LATE_S),
			alerts: [],
		}),
	);
	const pending = live.refresh();
	try {
		await Promise.resolve();
		await Promise.resolve();
		flushSync();
		expect(feedIsStale(live.familyStates.alerts.health)).toBe(true);
		expect(
			livePresentation({
				familyStates: live.familyStates,
				families: ['vehicles', 'alerts'],
				locale: 'en',
				page: 'map',
			}).notice.kind,
		).toBe('none');
	} finally {
		finish(vehicle);
		await pending;
		dispose();
	}
});

it.each([
	[ALERTS_LATE_S - 1, false],
	[ALERTS_LATE_S, true],
])('reads an alert capture %i s old as late: %s', async (seconds, late) => {
	let live!: ReturnType<typeof createLiveStore>;
	const dispose = $effect.root(() => {
		live = createLiveStore(manifest, reader, { families: ['alerts'] });
		return () => live.stop();
	});
	vi.spyOn(reader, 'alerts').mockResolvedValue(
		AlertsFileSchema.parse({
			generated_utc: secondsAgo(0),
			feed_captured_utc: secondsAgo(seconds),
			alerts: [],
		}),
	);
	try {
		await live.refresh();
		flushSync();
		const { health } = live.familyStates.alerts;
		expect(feedAge(health)?.seconds).toBe(seconds);
		expect(feedIsStale(health)).toBe(late);
	} finally {
		dispose();
	}
});
