import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureDisplayState, type CaptureFeed } from '#lib/live/captureSnapshot.ts';
import { load } from './+page.server';

const query = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/engine.ts', () => ({ query }));

const now = '2026-11-27T15:00:00Z';
const trip = { trip_id: '123', route_id: '24', start_time: '10:00:00', direction_id: 0 };

const setHeaders = vi.fn();
function loadTrip({
	id = '123',
	lang = 'en',
	discoveryError = false,
	known = !discoveryError,
	inputs = { trip_updates: true, vehicle_positions: false },
}: {
	id?: string;
	lang?: 'en' | 'fr';
	discoveryError?: boolean;
	known?: boolean;
	inputs?: { trip_updates: boolean; vehicle_positions: boolean };
} = {}) {
	const url = new URL(`https://transit.yesid.dev${lang === 'fr' ? '/fr' : ''}/trip/${id}`);
	return load({
		params: { id, ...(lang === 'fr' ? { lang } : {}) },
		parent: async () => ({
			providerId: 'stm',
			lang,
			discoveryError,
			provider: known ? { inputs } : null,
		}),
		url,
		request: new Request(url),
		setHeaders,
		locals: {},
	} as unknown as Parameters<typeof load>[0]);
}

beforeEach(() => {
	query.mockReset();
	setHeaders.mockReset();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(now));
});
afterEach(() => vi.useRealTimers());

function tripFeed(overrides: Partial<CaptureFeed> = {}): CaptureFeed {
	return {
		family: 'trip_updates',
		captured_at: now,
		source_at: null,
		fresh_for_seconds: 60,
		source_lag_seconds: 0,
		read_failed: false,
		...overrides,
	};
}

it.each([
	['never captured', { captured_at: null }, [], 'no_live_data', 200],
	['future capture', { captured_at: '2026-11-27T15:10:00Z' }, [trip], 'unknown', 200],
	['stale empty', { captured_at: '2026-11-27T14:55:00Z' }, [], 'stale', 200],
	['stale match', { captured_at: '2026-11-27T14:55:00Z' }, [trip], 'stale', 200],
	['current unread', { captured_at: now, read_failed: true }, [trip], 'refresh_unavailable', 200],
	['current empty', { captured_at: now }, [], 'live', 404],
	['current cancellation', { captured_at: now }, [{ ...trip, relationship: 3 }], 'live', 404],
	['current match', { captured_at: now }, [trip], 'live', 307],
] as const)(
	'serves the correct status for %s observations',
	async (_, overrides, trip_updates, old, status) => {
		const feed = tripFeed(overrides);
		expect(captureDisplayState(feed, Date.parse(now))).toBe(old);
		query.mockResolvedValueOnce({
			kind: 'answer',
			answer: {
				city: 'stm',
				trip_updates,
				feed,
			},
		});
		if (status !== 200) return expect(loadTrip()).rejects.toMatchObject({ status });
		// Not known yet: the page is drawn and waits, it does not fail.
		const data = await loadTrip();
		expect(data).toMatchObject({ id: '123', confirming: { from: '2026-11-27' } });
		await expect(data?.confirming.identity).resolves.toEqual({ kind: 'busy' });
	},
);

it.each([
	['trip reports', { trip_updates: true, vehicle_positions: false }, 'trip_updates'],
	['positions', { trip_updates: false, vehicle_positions: true }, 'vehicle_positions'],
] as const)('does not wait for %s already known to be hours late', async (_, inputs, family) => {
	const captured_at = '2026-11-27T12:00:00Z';
	query.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			city: 'stm',
			published_at: captured_at,
			feeds: { [family]: tripFeed({ family, captured_at }) },
			feed: tripFeed({ family, captured_at }),
			trip_updates: [],
			vehicle_positions: [],
		},
	});
	const data = await loadTrip({ inputs });
	await expect(data?.confirming.identity).resolves.toEqual({
		kind: 'answer',
		answer: { state: 'available', refresh: true, late: true },
	});
});

const both = { trip_updates: true, vehicle_positions: true };
const ago = (seconds: number) => new Date(Date.parse(now) - seconds * 1000).toISOString();
interface Published {
	age: number;
	rows?: readonly object[];
	/** What the proxy says of an answer that is not new. */
	kept?: { cacheStale?: true; lastGood?: true };
}
/** The city's two feeds: `null` is a feed that did not answer. */
function publish(trips: (Published & { fresh?: number }) | null, positions: Published | null) {
	query.mockImplementation(async ({ path }: { path: string }) => {
		const asked = path.endsWith('/live-trips') ? trips : positions;
		if (!asked) return { kind: 'busy' };
		const captured_at = ago(asked.age);
		if (asked === trips)
			return {
				kind: 'answer',
				...asked.kept,
				answer: {
					city: 'stm',
					feed: tripFeed({ captured_at, fresh_for_seconds: trips.fresh ?? 60 }),
					trip_updates: trips.rows ?? [],
				},
			};
		const feed = tripFeed({ family: 'vehicle_positions', captured_at, expected_every_seconds: 30 });
		return {
			kind: 'answer',
			...asked.kept,
			answer: {
				city: 'stm',
				published_at: captured_at,
				feeds: { vehicle_positions: feed },
				vehicle_positions: asked.rows ?? [],
			},
		};
	});
}
const hours = 3 * 3600;
const seen = {
	id: 'v1',
	vehicle_id: 'v1',
	trip_id: '123',
	route_id: '24',
	observed_at: ago(hours),
};
const waits = { kind: 'busy' };
const stops = { kind: 'answer', answer: { state: 'available', refresh: true, late: true } };

it.each([
	['the positions did not answer', { age: 0 }, null, waits],
	[
		'the positions are hours late and still name it',
		{ age: 0 },
		{ age: hours, rows: [seen] },
		stops,
	],
	['the trip reports are hours late and the positions did not answer', { age: hours }, null, waits],
	['the trip reports are hours late and the positions lack it', { age: hours }, { age: 0 }, stops],
	['both are hours late', { age: hours }, { age: hours }, stops],
	['a feed read every 5 minutes has just gone stale', { age: 901, fresh: 900 }, { age: 0 }, waits],
	['that feed is 10 more minutes late', { age: 1501, fresh: 900 }, { age: 0 }, stops],
] as const)('does not call a trip gone when %s', async (_, trips, positions, reading) => {
	publish(trips, positions);
	const data = await loadTrip({ inputs: both });
	await expect(data?.confirming.identity).resolves.toEqual(reading);
});

// The proxy keeps a live answer a few seconds past its time while it reads the next one.
const kept = { cacheStale: true } as const;
const running = '301452207';
const onVehicle = {
	...seen,
	id: '39076',
	vehicle_id: '39076',
	trip_id: running,
	observed_at: ago(10),
};

it('says no at once from kept answers whose feeds are current', async () => {
	publish({ age: 20, kept }, { age: 20, kept });
	await expect(
		loadTrip({ id: 'no-such-trip-777777', lang: 'fr', inputs: both }),
	).rejects.toMatchObject({ status: 404, body: { code: 'TRIP_UNAVAILABLE' } });
});

it('opens the vehicle of a running trip from a kept answer', async () => {
	publish({ age: 5, rows: [{ ...trip, trip_id: running }] }, { age: 10, rows: [onVehicle], kept });
	await expect(loadTrip({ id: running, inputs: both })).rejects.toMatchObject({
		status: 307,
		location: expect.stringContaining('/vehicle/39076'),
	});
});

it.each([
	['kept answers whose feeds are late', 300, kept],
	['answers left from before an outage', 10, { lastGood: true }],
] as const)('does not call a trip gone from %s', async (_, age, kept) => {
	publish({ age, kept }, { age, kept });
	const data = await loadTrip({ inputs: both });
	await expect(data?.confirming.identity).resolves.toEqual(waits);
});

it('says a trip ended once both feeds are current and only an old position names it', async () => {
	publish({ age: 0 }, { age: 0, rows: [seen] });
	await expect(loadTrip({ inputs: both })).rejects.toMatchObject({
		status: 404,
		body: { code: 'TRIP_ENDED', line: expect.stringContaining('/lines/24') },
	});
});

it.each([
	['en', 'Trip 123'],
	['fr', 'Trajet 123'],
] as const)('names the trip in the title of its waiting page (%s)', async (lang, seoTitle) => {
	await expect(loadTrip({ lang, discoveryError: true })).resolves.toMatchObject({ seoTitle });
});

it('stops its questions when the 20 s are over', async () => {
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
	query.mockReturnValue(new Promise(() => {}));
	const loading = Promise.resolve(loadTrip());
	await vi.advanceTimersByTimeAsync(1_501);
	await loading;
	const signal = query.mock.calls[0]?.at(-1) as AbortSignal | undefined;
	expect(signal?.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(18_500);
	expect(signal?.aborted).toBe(true);
});

it('waits for the city list instead of failing, and sets the cache header once', async () => {
	const data = await loadTrip({ discoveryError: true });
	await expect(data?.confirming.identity).resolves.toEqual({ kind: 'busy' });
	expect(query).not.toHaveBeenCalled();
	// The layout set it already: setting it twice would throw.
	expect(setHeaders).not.toHaveBeenCalled();
});

it('finds a trip with the last good city list when its refresh failed', async () => {
	query.mockResolvedValueOnce({
		kind: 'answer',
		answer: { city: 'stm', trip_updates: [trip], feed: tripFeed() },
	});
	await expect(loadTrip({ discoveryError: true, known: true })).rejects.toMatchObject({
		status: 307,
		location: expect.stringContaining('/departure/24-0-1000'),
	});
});

it('opens the reports of a trip the feed names without its timetable key', async () => {
	query.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			city: 'stm',
			trip_updates: [{ ...trip, start_time: null, direction_id: null }],
			feed: tripFeed(),
		},
	});
	await expect(loadTrip()).rejects.toMatchObject({
		status: 307,
		location: expect.stringMatching(/\/departure\/trip\?.*trip=123/),
	});
});

it('answers 404 at once when the city publishes no live feed to ask', async () => {
	await expect(
		loadTrip({ inputs: { trip_updates: false, vehicle_positions: false } }),
	).rejects.toMatchObject({ status: 404, body: { code: 'TRIP_UNAVAILABLE' } });
	expect(query).not.toHaveBeenCalled();
});

it('sends its first byte after 1.5 s and stops waiting after 20 s, whatever the feeds do', async () => {
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
	query.mockReturnValue(new Promise(() => {}));
	const loaded = vi.fn();
	const loading = Promise.resolve(loadTrip());
	void loading.then(loaded);
	await vi.advanceTimersByTimeAsync(1_501);
	expect(loaded).toHaveBeenCalledOnce();
	const settled = vi.fn();
	void (await loading)?.confirming.identity.then(settled);
	await vi.advanceTimersByTimeAsync(18_500);
	expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: 'busy' });
});

it('has the browser load the address again when slow feeds find the trip', async () => {
	vi.useFakeTimers({
		toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'],
		now: new Date(now),
	});
	const slow = Promise.withResolvers<unknown>();
	query.mockReturnValueOnce(slow.promise);
	const loading = loadTrip();
	await vi.advanceTimersByTimeAsync(1500);
	const data = await loading;
	vi.setSystemTime(new Date(now));
	slow.resolve({
		kind: 'answer',
		answer: { city: 'stm', trip_updates: [trip], feed: tripFeed() },
	});
	await expect(data?.confirming.identity).resolves.toEqual({
		kind: 'answer',
		answer: { state: 'available', refresh: true },
	});
});

it.each([
	['an ID the live feed never held', [], 'TRIP_UNAVAILABLE'],
	['a trip the agency cancelled', [{ ...trip, relationship: 3 }], 'TRIP_ENDED'],
] as const)('says the trip ended only with evidence: %s', async (_, trip_updates, code) => {
	query.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			city: 'stm',
			trip_updates,
			feed: {
				family: 'trip_updates',
				captured_at: now,
				fresh_for_seconds: 60,
				source_lag_seconds: 0,
			},
		},
	});
	await expect(loadTrip()).rejects.toMatchObject({ status: 404, body: { code } });
});
