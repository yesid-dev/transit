import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liveSummary } from '#lib/features/home/liveSummary.ts';
import {
	captureDisplayState,
	type CaptureFeed,
	type CaptureSnapshot,
} from '#lib/live/captureSnapshot.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { READY_WAIT_MS } from '#lib/server/readyAnswers.ts';

const { getRecordAnswer, query } = vi.hoisted(() => ({ getRecordAnswer: vi.fn(), query: vi.fn() }));
vi.mock('#lib/server/engine.ts', () => ({ getRecordAnswer, query }));
import { load } from './+page.server';
import { defined } from '../../../../tests/defined.ts';

const key = 'A-1-0742';
function event(search: string, id = key) {
	const url = new URL(
		`https://transit1.yesid.dev/fr/departure/${encodeURIComponent(id)}?${search}`,
	);
	return {
		params: { key: id },
		url,
		request: new Request(url, { headers: { 'cf-connecting-ip': '192.0.2.24' } }),
		parent: async () => ({ providerId: 'demo', lang: 'fr', v1: null }),
	} as unknown as Parameters<typeof load>[0];
}

const archive = (present: boolean) => ({
	kind: 'answer',
	answer: {
		form: 'series',
		cells: present ? [{ key: { direction: 1, departure: '07:42:00' } }] : [],
		evidence: { days_included: ['2026-11-18'] },
	},
});

beforeEach(() => {
	getRecordAnswer
		.mockReset()
		.mockImplementation(({ parameters }) =>
			Promise.resolve(parameters.group === 'departure' ? archive(true) : { kind: 'unconfigured' }),
		);
});

it('starts all Record sections independently and limits the stop sequence to the chosen day', async () => {
	const result = await load(event('recordFrom=2026-11-16&recordTo=2026-11-19&day=2026-11-18'));
	expect(result).toMatchObject({ day: '2026-11-18', lang: 'fr', mode: 'record' });
	expect(result?.sections.map(({ section }: { section: string }) => section)).toEqual([
		'observed',
		'delay',
		'stops',
		'missed',
	]);
	expect(
		getRecordAnswer.mock.calls
			.slice(1)
			.map(([query, period]) => [query.parameters.group, period.from, period.to]),
	).toEqual([
		['day', '2026-11-16', '2026-11-19'],
		[undefined, '2026-11-16', '2026-11-19'],
		['stop', '2026-11-18', '2026-11-18'],
		['day', '2026-11-16', '2026-11-19'],
	]);
	expect(getRecordAnswer).toHaveBeenCalledWith(
		{
			path: '/measure',
			parameters: {
				group: 'stop',
				measure: 'punctuality',
				line: 'A',
				direction: '1',
				departure: '07:42:00',
			},
		},
		expect.objectContaining({ city: 'demo', visitorIp: '192.0.2.24' }),
	);
});

it('falls back to the last selected date and rejects malformed departure identities', async () => {
	const search = 'recordFrom=2026-11-16&recordTo=2026-11-19&day=2026-11-20';
	await expect(load(event(search))).resolves.toMatchObject({ day: '2026-11-19' });
	getRecordAnswer.mockClear();
	await expect(load(event(search, JSON.stringify(['A', 7, '07:42:00'])))).rejects.toMatchObject({
		status: 404,
	});
	expect(getRecordAnswer).not.toHaveBeenCalled();
});

it('streams the latest run day and stop sequence without blocking first byte when observed is slow', async () => {
	vi.useFakeTimers();
	let resolveObserved!: (value: unknown) => void;
	const observedPending = new Promise((resolve) => {
		resolveObserved = resolve;
	});
	getRecordAnswer.mockImplementation(({ parameters }) => {
		if (parameters.group === 'departure') return Promise.resolve(archive(true));
		if (parameters.measure === 'late' && parameters.group === 'day') return observedPending;
		if (parameters.measure === 'punctuality' && parameters.group === 'stop') {
			return Promise.resolve({
				kind: 'answer',
				answer: { form: 'series', cells: [], evidence: { days_included: ['2026-11-18'] } },
			});
		}
		return Promise.resolve({ kind: 'unconfigured' });
	});

	const loading = load(event('recordFrom=2026-11-16&recordTo=2026-11-19'));
	await vi.advanceTimersByTimeAsync(READY_WAIT_MS);
	const result = await loading;

	expect(result?.fallbackDay).toBe('2026-11-19');
	expect(result?.day).toBeInstanceOf(Promise);
	expect(getRecordAnswer.mock.calls.some(([query]) => query.parameters.group === 'stop')).toBe(
		false,
	);

	resolveObserved({
		kind: 'answer',
		answer: {
			form: 'series',
			cells: [
				{
					key: { day: '2026-11-18' },
					evidence: { counts: { scheduled: 10, classified: 8 } },
				},
				{
					key: { day: '2026-11-19' },
					evidence: { counts: { scheduled: 0, classified: 0 } },
				},
			],
			evidence: { days_included: ['2026-11-18', '2026-11-19'] },
		},
	});

	await expect(result?.day).resolves.toBe('2026-11-18');
	const stopsSection = result?.sections.find(
		({ section }: { section: string }) => section === 'stops',
	);
	await expect(stopsSection?.answer).resolves.toMatchObject({ kind: 'answer' });
	expect(getRecordAnswer).toHaveBeenCalledWith(
		expect.objectContaining({
			parameters: expect.objectContaining({ group: 'stop', measure: 'punctuality' }),
		}),
		expect.objectContaining({ from: '2026-11-18', to: '2026-11-18' }),
	);
});

it('resolves the same latest run day before first byte when observed settles promptly', async () => {
	getRecordAnswer.mockImplementation(({ parameters }) => {
		if (parameters.group === 'departure') return Promise.resolve(archive(true));
		if (parameters.measure === 'late' && parameters.group === 'day') {
			return Promise.resolve({
				kind: 'answer',
				answer: {
					form: 'series',
					cells: [
						{
							key: { day: '2026-11-18' },
							evidence: { counts: { scheduled: 10, classified: 8 } },
						},
						{
							key: { day: '2026-11-19' },
							evidence: { counts: { scheduled: 0, classified: 0 } },
						},
					],
					evidence: { days_included: ['2026-11-18', '2026-11-19'] },
				},
			});
		}
		if (parameters.measure === 'punctuality' && parameters.group === 'stop') {
			return Promise.resolve({
				kind: 'answer',
				answer: { form: 'series', cells: [], evidence: { days_included: ['2026-11-18'] } },
			});
		}
		return Promise.resolve({ kind: 'unconfigured' });
	});

	const result = await load(event('recordFrom=2026-11-16&recordTo=2026-11-19'));
	expect(result?.day).toBe('2026-11-18');
	expect(getRecordAnswer).toHaveBeenCalledWith(
		expect.objectContaining({
			parameters: expect.objectContaining({ group: 'stop', measure: 'punctuality' }),
		}),
		expect.objectContaining({ from: '2026-11-18', to: '2026-11-18' }),
	);
});

it('keeps Live available without fetching the historical sections', async () => {
	await expect(load(event('frameMode=live'))).resolves.toMatchObject({
		mode: 'live',
		sections: [],
		liveTrips: null,
	});
	expect(getRecordAnswer).toHaveBeenCalledOnce();
	expect(defined(getRecordAnswer.mock.calls[0])[0].parameters.group).toBe('departure');
});

it('redirects a confirmed legacy key before asking for the record sections', async () => {
	const search =
		'provider=demo&period=7-days&recordFrom=2026-11-16&recordTo=2026-11-19&day=2026-11-18';
	await expect(load(event(search, JSON.stringify(['A', 1, '07:42:00'])))).rejects.toMatchObject({
		status: 308,
		location: `/fr/departure/A-1-0742?${search}`,
	});
	expect(getRecordAnswer).toHaveBeenCalledOnce();
});

afterEach(() => vi.useRealTimers());

it('answers 404 for a departure absent from the archive', async () => {
	const search = 'recordFrom=2026-11-16&recordTo=2026-11-19';
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	await expect(load(event(search))).rejects.toMatchObject({
		status: 404,
		body: { code: 'DEPARTURE_NOT_FOUND' },
	});
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	await expect(load(event(search, JSON.stringify(['A', 1, '07:42:00'])))).rejects.toMatchObject({
		status: 404,
		body: { code: 'DEPARTURE_NOT_FOUND' },
	});
});

it.each([
	['cut at its limit', { kind: 'timeout' }],
	['busy', { kind: 'busy' }],
	['only a last-good miss', { ...archive(false), lastGood: true }],
])('draws the page at once and waits when the archive is %s', async (_, answer) => {
	getRecordAnswer.mockResolvedValueOnce(answer);
	const data = await load(event('recordFrom=2026-11-16&recordTo=2026-11-19'));
	expect(data).toMatchObject({
		seoTitle: expect.stringMatching(/^Ligne A, départ de 7\sh\s42$/u),
		sections: [],
		confirming: { from: '2026-11-16', to: '2026-11-19', identity: expect.any(Promise) },
	});
	await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	expect(getRecordAnswer).toHaveBeenCalledOnce();
});

const at = '2026-11-27T15:00:00Z';
function loadLiveTrip(inputs = { vehicle_positions: true, trip_updates: true }) {
	const request = event('frameMode=live&trip=T1');
	const parent = async () => ({
		...(await request.parent()),
		v1: { manifest: {} },
		provider: { inputs, record_through: '2026-11-26', lines_without_live_data: [] },
	});
	return Promise.resolve(load({ ...request, parent } as unknown as typeof request));
}
const liveTrips = (captured_at: string, rows: object[] = []) => ({
	kind: 'answer',
	answer: {
		city: 'demo',
		feed: {
			family: 'trip_updates',
			captured_at,
			source_at: null,
			fresh_for_seconds: 60,
			source_lag_seconds: 0,
			read_failed: false,
		},
		trip_updates: rows,
	},
});
const reported = { trip_id: 'T1', route_id: 'A', direction_id: 1, start_time: '07:42:00' };

it('does not ask the live feed about the trip while the archive is busy', async () => {
	query.mockReset();
	getRecordAnswer.mockResolvedValueOnce({ kind: 'busy' });
	await expect((await loadLiveTrip())?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	expect(query).not.toHaveBeenCalled();
});

it.each([
	['busy', { kind: 'busy' }],
	['out of reach', { kind: 'unreachable' }],
	['cut at its limit', { kind: 'timeout' }],
	['only a last-good answer', { ...liveTrips(at), lastGood: true }],
	['late', liveTrips('2026-11-27T14:50:00Z')],
])('waits for a departure the archive lacks while the live feed is %s', async (_, answer) => {
	vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	query.mockReset().mockResolvedValueOnce(answer);
	const data = await loadLiveTrip();
	await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	expect(query).toHaveBeenCalledOnce();
});

it('answers 404 for a departure the archive lacks once a fresh feed lacks its trip too', async () => {
	vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	query.mockReset().mockResolvedValueOnce(liveTrips(at));
	await expect(loadLiveTrip()).rejects.toMatchObject({ status: 404 });
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	query.mockResolvedValue(liveTrips(at, [reported]));
	expect((await loadLiveTrip())?.confirming).toBeUndefined();
});

it('asks no live feed about the trip where the city publishes no trip updates', async () => {
	getRecordAnswer.mockResolvedValueOnce(archive(false));
	query.mockReset();
	await expect(
		loadLiveTrip({ vehicle_positions: true, trip_updates: false }),
	).rejects.toMatchObject({ status: 404 });
	expect(query).not.toHaveBeenCalled();
});

it('asks nothing new once the 20 s are over', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const slow = Promise.withResolvers<unknown>();
	getRecordAnswer.mockReturnValueOnce(slow.promise);
	query.mockReset().mockResolvedValue({ kind: 'busy' });
	const loading = loadLiveTrip();
	await vi.advanceTimersByTimeAsync(1_501);
	const settled = vi.fn();
	void (await loading)?.confirming?.identity.then(settled);
	await vi.advanceTimersByTimeAsync(18_500);
	expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: 'busy' });
	slow.resolve(archive(false));
	await vi.advanceTimersByTimeAsync(5_000);
	expect(query).not.toHaveBeenCalled();
});

it('sends its first byte after 1.5 s and stops waiting after 20 s, whatever the archive does', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	getRecordAnswer.mockReturnValueOnce(new Promise(() => {}));
	const loaded = vi.fn();
	const loading = Promise.resolve(load(event('recordFrom=2026-11-16&recordTo=2026-11-19')));
	void loading.then(loaded);
	await vi.advanceTimersByTimeAsync(1_499);
	expect(loaded).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(2);
	expect(loaded).toHaveBeenCalledOnce();
	const settled = vi.fn();
	void (await loading)?.confirming?.identity.then(settled);
	await vi.advanceTimersByTimeAsync(18_500);
	expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: 'busy' });
});

it('waits for the city list before asking anything', async () => {
	const request = event('recordFrom=2026-11-16&recordTo=2026-11-19');
	const parent = async () => ({ ...(await request.parent()), provider: null });
	const data = await load({ ...request, parent } as unknown as typeof request);
	await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	expect(getRecordAnswer).not.toHaveBeenCalled();
});

it('has the browser load the page again when a slow archive holds the departure', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const slow = Promise.withResolvers<unknown>();
	getRecordAnswer.mockReturnValueOnce(slow.promise);
	const loading = load(event('recordFrom=2026-11-16&recordTo=2026-11-19'));
	await vi.advanceTimersByTimeAsync(1500);
	const data = await loading;
	slow.resolve(archive(true));
	await expect(data?.confirming?.identity).resolves.toEqual({
		kind: 'answer',
		answer: { state: 'available', refresh: true },
	});
	expect(getRecordAnswer).toHaveBeenCalledOnce();
});

it('answers 404 without naming a schedule when the city has no recorded day to ask about', async () => {
	const request = event('frameMode=live');
	const provider = {
		record_through: null,
		inputs: { vehicle_positions: true, trip_updates: true },
	};
	const parent = async () => ({ ...(await request.parent()), provider });
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
	await expect(load({ ...request, parent } as unknown as typeof request)).rejects.toMatchObject({
		status: 404,
		body: { code: 'DEPARTURE_NOT_FOUND', message: 'Ce départ est introuvable' },
	});
	expect(getRecordAnswer).not.toHaveBeenCalled();
});

it.each([
	['never captured', { captured_at: null }, 'no_live_data', 'waits'],
	['future capture', { captured_at: '2026-11-27T15:10:00Z' }, 'unknown', 'waits'],
	['late', { captured_at: '2026-11-27T14:55:00Z' }, 'stale', 'waits'],
	['current unread', { read_failed: true }, 'refresh_unavailable', 'waits'],
	['current', {}, 'live', 'drawn'],
] as const)(
	'gates a trip-only live departure load on capture health (%s)',
	async (_name, overrides, old, expected) => {
		const now = '2026-11-27T15:00:00Z';
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(now));
		const feed: CaptureFeed = {
			family: 'trip_updates',
			captured_at: now,
			source_at: now,
			fresh_for_seconds: 60,
			source_lag_seconds: 0,
			read_failed: false,
			...overrides,
		};
		expect(captureDisplayState(feed, Date.parse(now))).toBe(old);
		query.mockReset().mockResolvedValueOnce({
			kind: 'answer',
			answer: { city: 'demo', feed, trip_updates: [reported] },
		});
		const data = await load(event('frameMode=live&trip=T1', 'trip'));
		expect(data).toMatchObject({ mode: 'live' });
		if (expected === 'drawn') expect(data?.confirming).toBeUndefined();
		else await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	},
);

it.each([
	['a last-good answer', { lastGood: true }, 'waits'],
	['an answer the proxy kept a few seconds', { cacheStale: true }, '404'],
	['a new answer', {}, '404'],
])('decides on a trip-only live departure by the feed’s own times: %s', async (_, kept, no) => {
	vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
	const answer = { ...liveTrips(at), ...kept };
	query.mockReset().mockResolvedValueOnce(answer);
	// The endpoint of the browser's own live reads does not say that an answer was a kept one.
	const fetch = async () => Response.json({ version: 2, ...answer.answer });
	const loading = Promise.resolve(
		load({ ...event('frameMode=live&trip=T1', 'trip'), fetch } as never),
	);
	if (no === '404') await expect(loading).rejects.toMatchObject({ status: 404 });
	else await expect((await loading)?.confirming?.identity).resolves.toEqual({ kind: 'busy' });

	query.mockReset().mockResolvedValueOnce({ ...liveTrips(at, [reported]), ...kept });
	const data = await load(event('frameMode=live&trip=T1', 'trip'));
	if (no === '404') expect(data?.confirming).toBeUndefined();
	else await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
});

it('knows whether the live map can show the departure’s line', async () => {
	const routes = [
		{ id: 'A', short: 'A', type: 3 },
		{ id: 'M', short: 'M', type: 1 },
	];
	const realTime = async (line: string, published = true) => {
		const request = event('recordFrom=2026-11-16&recordTo=2026-11-19', `${line}-1-0742`);
		const provider = {
			inputs: { vehicle_positions: published, trip_updates: published },
			lines_without_live_data: [{ route_ids: [], route_types: [1] }],
		};
		const schedule = { date: '2026-11-19', routes, stops: [] };
		const parent = async () => ({ ...(await request.parent()), provider, schedule });
		return (await load({ ...request, parent } as unknown as typeof request))?.realTime;
	};
	expect(await realTime('A')).toBe(true);
	expect(await realTime('A', false)).toBe(false);
	expect(await realTime('M')).toBe(false);
	expect(await realTime('GONE')).toBe(false);
});

it('reads live pause metadata from /api/live-summary instead of fetching the full city snapshot', async () => {
	const pausedFeed: CaptureFeed = {
		family: 'vehicle_positions',
		captured_at: null,
		source_at: null,
		fresh_for_seconds: 450,
		source_lag_seconds: 60,
		read_failed: false,
		expected_every_seconds: 150,
		paused: {
			from: '2026-12-26T02:00:00-07:00',
			until: '2026-12-26T04:00:00-07:00',
		},
	};
	const summary = liveSummary(
		{
			version: 2,
			city: parseCityId('demo'),
			published_at: '2026-12-26T09:14:00Z',
			stable_vehicle_ids: true,
			feeds: { vehicle_positions: pausedFeed },
			vehicle_positions: null,
			alerts: null,
			scheduled_now: null,
			non_responding: null,
			cancelled_now: null,
			non_responding_by_route: null,
			silent_trips: null,
			by_route_type: null,
			schedule: null,
		} satisfies CaptureSnapshot,
		Date.parse('2026-12-26T09:14:00Z'),
	);
	const fetched: string[] = [];
	const fetch = vi.fn(async (input: string | URL | Request) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		fetched.push(url);
		return Response.json(summary);
	});
	const request = event('frameMode=live');
	const parent = async () => ({
		...(await request.parent()),
		provider: {
			inputs: { vehicle_positions: true, trip_updates: true },
			lines_without_live_data: [],
		},
	});
	const result = await load({ ...request, parent, fetch } as unknown as typeof request);
	expect(fetched).toEqual(['/api/live-summary?city=demo']);
	expect(fetched.some((url) => url.startsWith('/api/live?'))).toBe(false);
	await expect(Promise.resolve(result?.livePauseFeed)).resolves.toEqual({
		feed: pausedFeed,
		publishedAt: '2026-12-26T09:14:00Z',
	});
});
