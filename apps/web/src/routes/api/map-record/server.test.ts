import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from './+server';

const { query, getCityCatalog } = vi.hoisted(() => ({
	query: vi.fn(),
	getCityCatalog: vi.fn(),
}));
vi.mock('#lib/server/engine.ts', () => ({ query, getCityCatalog }));

function request(search: string, layer = 'corridors', city = 'stm') {
	const url = new URL(
		`https://transit.yesid.dev/api/map-record?city=${city}&layer=${layer}&${search}`,
	);
	return GET({ url, request: new Request(url) } as Parameters<typeof GET>[0]);
}

const dates = 'from=2026-11-01&to=2026-11-02';

beforeEach(() => {
	query.mockReset();
	getCityCatalog.mockReset().mockRejectedValue(new Error('offline'));
});
afterEach(() => vi.useRealTimers());

it.each([
	'from=2026-11-02&to=2026-11-01',
	'from=2026-02-30&to=2026-03-02',
	'from=2024-01-01&to=2026-11-02',
	dates + '&from=2026-11-01',
	dates + '&layer=invalid',
	dates + '&hour_from=7',
	dates + '&hour_from=7&hour_to=7',
	dates + '&route_type=1703',
	dates + '&day_type=holiday',
])('rejects invalid map parameters before querying the engine: %s', async (search) => {
	const response = await request(search);
	expect(response.status).toBe(400);
	expect(query).not.toHaveBeenCalled();
});

it.each([
	[
		{ kind: 'unreachable', status: 409, reason: 'network_corridors_unsupported' },
		409,
		'choose_line',
	],
	[{ kind: 'unreachable', status: 400 }, 400, 'invalid_request'],
	[{ kind: 'unreachable', status: 409 }, 503, 'unavailable'],
	[{ kind: 'unreachable' }, 503, 'unavailable'],
	[{ kind: 'busy' }, 503, 'busy'],
	[{ kind: 'timeout' }, 503, 'busy'],
])(
	'distinguishes map capability from invalid or busy answers: %j',
	async (result, status, state) => {
		query.mockResolvedValueOnce(result);
		const response = await request(dates);
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ state });
		// A 503 answer is never kept, so the next ask reaches the Record again.
		if (status === 503) expect(response.headers.get('cache-control')).toBe('no-store');
	},
);

it('says busy with the Record’s own wait so the map asks again on its turn', async () => {
	query.mockResolvedValueOnce({ kind: 'busy', retryAfterMs: 11_400 });
	const response = await request(dates);
	expect(response.status).toBe(503);
	expect(response.headers.get('retry-after')).toBe('12');
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(await response.json()).toEqual({ state: 'busy' });

	query.mockResolvedValueOnce({ kind: 'busy' });
	expect((await request(dates)).headers.get('retry-after')).toBeNull();
});

it('passes the complete selected map scope to the engine', async () => {
	query.mockResolvedValueOnce({ kind: 'busy' });
	const lines = encodeURIComponent('["51","24","51"]');
	await request(
		dates + `&lines=${lines}&route_type=0&day_type=weekend&direction=1&hour_from=22&hour_to=06`,
	);
	expect(query).toHaveBeenCalledWith(
		expect.objectContaining({
			parameters: expect.objectContaining({
				lines: '["24","51"]',
				route_type: '0',
				day_type: 'weekend',
				direction: '1',
				hour_from: '22',
				hour_to: '6',
			}),
		}),
		expect.anything(),
		null,
		true,
		expect.any(AbortSignal),
	);

	// Legacy saturday/sunday URLs stay accepted.
	query.mockResolvedValueOnce({ kind: 'busy' });
	await request(dates + '&day_type=saturday');
	expect(query).toHaveBeenLastCalledWith(
		expect.objectContaining({
			parameters: expect.objectContaining({ day_type: 'saturday' }),
		}),
		expect.anything(),
		null,
		true,
		expect.any(AbortSignal),
	);
});

const emptyStretch = {
	from_stop: [],
	to_stop: [],
	pieces: [],
	piece: [],
	length_m: [],
	from_lat: [],
	from_lon: [],
	to_lat: [],
	to_lon: [],
	passes: [],
	clear_run_seconds: [],
	median_seconds: [],
	time_lost_seconds: [],
	total_time_lost_seconds: [],
	clear_run_speed_kmh: [],
};

it.each([
	['corridors', 'mean_time_lost', { from_stop: [], to_stop: [], lines: [], sample: [] }],
	['clear-run', 'stretch_time_lost', { minimum_sample: 20, ...emptyStretch }],
	['speed', 'stretch_clear_run_speed', { minimum_sample: 20, ...emptyStretch }],
	[
		'waits',
		'excess_wait_time',
		{ minimum_sample: 20, line: [], direction: [], low_coverage: [], sample: [], stop: [] },
	],
] as const)('keeps the engine’s dated gap evidence for %s', async (layer, measure, idColumns) => {
	const evidence = {
		days_measured: [],
		days_not_measured: ['2026-10-13'],
		days_not_measured_reasons: { '2026-10-13': 'no_schedule_edition' },
	};
	query.mockImplementationOnce(async (_question, schema) => ({
		kind: 'answer',
		answer: schema.parse({
			measure,
			...idColumns,
			state: [],
			value: [],
			evidence,
		}),
	}));
	const response = await request('from=2026-10-13&to=2026-10-13', layer);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ measure, evidence });
	expect(query.mock.lastCall?.[0].parameters).toMatchObject({
		from: '2026-10-13',
		to: '2026-10-13',
	});
	expect(query.mock.lastCall?.slice(2)).toEqual([null, true, expect.any(AbortSignal)]);
});

it.each([
	[{ days_included: [], days_excluded_low_coverage: ['2026-11-01', '2026-11-02'] }],
	// An engine from before the rule reached the map sends neither field.
	[{}],
])('passes on the days late stops leave out for low coverage: %j', async (coverage) => {
	const evidence = {
		days_measured: ['2026-11-01', '2026-11-02'],
		days_not_measured: [],
		...coverage,
	};
	query.mockImplementationOnce(async (_question, schema) => ({
		kind: 'answer',
		answer: schema.parse({ measure: 'late', stop: [], state: [], value: [], sample: [], evidence }),
	}));
	const url = new URL(`https://transit.yesid.dev/api/map-record?city=demo&${dates}`);
	const response = await GET({ url, request: new Request(url) } as Parameters<typeof GET>[0]);
	expect(response.status).toBe(200);
	expect(((await response.json()) as { evidence: unknown }).evidence).toEqual(evidence);
	expect(query.mock.lastCall?.slice(2)).toEqual([null, false, expect.any(AbortSignal)]);
});

it('uses the selected city timezone from catalog metadata for date validation', async () => {
	vi.useFakeTimers();
	// 2026-11-22 01:30 in America/Toronto, 2026-11-21 22:30 in America/Los_Angeles.
	vi.setSystemTime(new Date('2026-11-22T06:30:00Z'));
	getCityCatalog.mockResolvedValue({
		providers: [
			{ id: 'stm', timezone: 'America/Toronto' },
			{ id: 'translink', timezone: 'America/Los_Angeles' },
			{ id: 'tokyo', timezone: 'Asia/Tokyo' },
		],
	});
	query.mockResolvedValue({ kind: 'busy' });

	const westRejected = await request('from=2026-11-21&to=2026-11-22', 'corridors', 'translink');
	expect(westRejected.status).toBe(400);
	expect(await westRejected.json()).toEqual({ state: 'invalid_period' });
	expect(query).not.toHaveBeenCalled();

	const eastAllowed = await request('from=2026-11-21&to=2026-11-22', 'corridors', 'stm');
	expect(eastAllowed.status).toBe(503);
	expect(query).toHaveBeenCalledTimes(1);

	// 2026-11-22 15:00 in America/Toronto, 2026-11-23 05:00 in Asia/Tokyo.
	vi.setSystemTime(new Date('2026-11-22T20:00:00Z'));
	const tokyoAllowed = await request('from=2026-11-22&to=2026-11-23', 'corridors', 'tokyo');
	expect(tokyoAllowed.status).toBe(503);
	expect(query).toHaveBeenCalledTimes(2);
});

it('falls back to America/Toronto when catalog lookup fails on a timezone boundary', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-22T06:30:00Z'));
	getCityCatalog.mockRejectedValue(new Error('catalog down'));
	query.mockResolvedValue({ kind: 'busy' });

	const allowed = await request('from=2026-11-21&to=2026-11-22', 'corridors', 'stm');
	expect(allowed.status).toBe(503);
	expect(query).toHaveBeenCalledTimes(1);

	const rejected = await request('from=2026-11-22&to=2026-11-23', 'corridors', 'stm');
	expect(rejected.status).toBe(400);
	expect(await rejected.json()).toEqual({ state: 'invalid_period' });
	expect(query).toHaveBeenCalledTimes(1);
});

it('rejects invalid line entity IDs with invalid_line', async () => {
	const response = await request(`${dates}&line=%2051`);
	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({ state: 'invalid_line' });
	expect(query).not.toHaveBeenCalled();
});
