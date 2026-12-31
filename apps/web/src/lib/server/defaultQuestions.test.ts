import { afterEach, expect, it, vi } from 'vitest';
import { load as overview } from '../../routes/[[lang=locale]]/+page.server.ts';
import { load as alerts } from '../../routes/[[lang=locale]]/alerts/+page.server.ts';
import { load as rankings } from '../../routes/[[lang=locale]]/rankings/+page.server.ts';
import { load as lines } from '../../routes/[[lang=locale]]/lines/+page.server.ts';
import { load as methods } from '../../routes/[[lang=locale]]/metrics/+page.server.ts';
import { load as network } from '../../routes/[[lang=locale]]/network/+page.server.ts';
import { load as daily } from '../../routes/[[lang=locale]]/receipt/+page.server.ts';
import { load as health } from '../../routes/[[lang=locale]]/status/+page.server.ts';
import { load as stops } from '../../routes/[[lang=locale]]/stops/+page.server.ts';
import { load as vehicles } from '../../routes/[[lang=locale]]/vehicles/+page.server.ts';
import { authenticatedWarmFetch, warmQuestions } from '../../../scripts/warm-default-views.ts';
import {
	defaultCityQuestions,
	defaultPeriod,
	extendedCityQuestions,
	sharedDefaultQuestion,
} from './defaultQuestions.ts';
import { frameClock, frameHref, presetPeriod } from '#lib/site/frameState.ts';
import { rememberRequestEdition } from '#lib/server/timetable.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema } from '#lib/schemas/types.ts';
import { getScheduleEdition } from './engine.ts';
import { GET as mapRecord } from '../../routes/api/map-record/+server.ts';
import { defined } from '../../tests/defined.ts';

const { fetcher } = vi.hoisted(() => ({
	fetcher: vi.fn(async (_request: Request) => new Response(null, { status: 503 })),
}));
vi.mock('cloudflare:workers', () => ({ env: { QUESTION_PROXY: { fetch: fetcher } } }));

afterEach(() => {
	vi.useRealTimers();
	fetcher.mockClear();
});

const providers = [
	{
		id: parseCityId('fixture-north'),
		timezone: 'America/Toronto',
		record_through: '2026-11-20',
		inputs: { i3_alerts: true, service_alerts: false },
	},
	{
		id: parseCityId('fixture-south'),
		timezone: 'America/Los_Angeles',
		record_through: '2026-11-19',
		inputs: { i3_alerts: false, service_alerts: false },
	},
];

it.each(
	providers.flatMap((provider) =>
		(['default', '28-days', 'this-month'] as const).map((preset) => ({ provider, preset })),
	),
)('warms the $preset screen questions for $provider.id', async ({ provider, preset }) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	const now = new Date('2026-11-22T06:30:00Z');
	vi.setSystemTime(now);
	const clock = frameClock(provider, now);
	const period = (preset === 'default' ? defaultPeriod(clock) : presetPeriod(preset, clock))!;
	const origin = 'https://transit1.yesid.dev';
	const request = new Request(origin);
	// The root layout ran on this request and found no timetable.
	rememberRequestEdition(request, null);
	const label = { city: 'Fixture', operator: 'Fixture' };
	const parent = async () => ({
		providerId: provider.id,
		provider: { ...provider, labels: { en: label, fr: label }, alert_links: {} },
		lang: 'en',
	});
	const captureFetch = vi.fn(async () => new Response(null, { status: 503 }));
	const visit = <T>(load: (event: T) => unknown, path: string) =>
		load({
			url:
				preset === 'default' || path.includes('frameMode=live')
					? new URL(path, origin)
					: new URL(frameHref(new URL(path, origin), { mode: 'record', period }), origin),
			request,
			parent,
			params: {},
			fetch: captureFetch,
		} as T);
	const receipt =
		preset === 'default'
			? `/receipt?frameMode=record&recordFrom=${period.to}&recordTo=${period.to}`
			: '/receipt';
	await Promise.all([
		visit(overview, '/'),
		visit(lines, '/lines'),
		visit(stops, '/stops'),
		visit(vehicles, '/vehicles'),
		visit(rankings, '/rankings'),
		visit(rankings, '/rankings?kind=stop'),
		visit(rankings, '/rankings?kind=departure'),
		visit(rankings, '/rankings?kind=vehicle'),
		visit(daily, receipt),
		visit(network, '/network'),
		visit(alerts, '/alerts'),
		visit(health, '/status'),
		visit(health, '/status?frameMode=live'),
		visit(methods, '/metrics'),
		getScheduleEdition(provider.id),
		...['', '&layer=corridors'].map((layer) =>
			mapRecord({
				url: new URL(
					`/api/map-record?${new URLSearchParams({ city: provider.id, from: period.from, to: period.to })}${layer}`,
					origin,
				),
				request,
			} as Parameters<typeof mapRecord>[0]),
		),
	]);
	const asked = fetcher.mock.calls.map(([request]) => {
		const url = new URL(request.url);
		url.searchParams.sort();
		return url.href;
	});
	// Data health also reads the city's feed audit: omitted from WARM_ROUTES in data-proxy because
	// it serves a small non-DuckDB file via INDEX_ROUTES on a 10-minute SWR refresh, streams after
	// first paint in both views, and staying out of the warm list avoids 404 churn during deploys.
	const audit = `https://data.yesid.dev/v2/${provider.id}/feed-validation`;
	expect(asked.filter((url) => url === audit)).toHaveLength(2);
	const visitor = asked.filter((url) => url !== audit);
	const dailyPeriod = preset === 'default' ? undefined : period;
	const planned = defaultCityQuestions(provider, period, dailyPeriod);
	// Search and vehicle pages read this list, so no default view asks for it.
	const vehicleList = `https://data.yesid.dev/v2/${provider.id}/search-index`;
	expect(planned).toContain(vehicleList);
	const warm = [...planned.filter((url) => url !== vehicleList), sharedDefaultQuestion];
	expect(captureFetch).toHaveBeenCalledExactlyOnceWith(
		`/api/live?city=${provider.id}`,
		expect.anything(),
	);
	expect(warm.toSorted()).toEqual([...new Set(visitor)].toSorted());
	expect(warm.length).toBeLessThan(visitor.length);
});

it('queries only the last built day when Yesterday is unpublished', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-11-25T05:30:00Z'));
	const url = new URL(
		'https://transit1.yesid.dev/lines?period=yesterday&recordFrom=2026-11-24&recordTo=2026-11-24',
	);
	const request = new Request(url);
	const parent = async () => ({
		providerId: parseCityId('fixture'),
		provider: { timezone: 'America/Toronto', record_through: '2026-11-23' },
	});
	const result = await lines({ url, request, parent } as Parameters<typeof lines>[0]);
	expect(result.finderRecord?.period).toEqual({
		preset: 'yesterday',
		from: '2026-11-23',
		to: '2026-11-23',
	});
	expect(fetcher).toHaveBeenCalledTimes(2);
	for (const [request] of fetcher.mock.calls) {
		const params = new URL(request.url).searchParams;
		expect([params.get('from'), params.get('to')]).toEqual(['2026-11-23', '2026-11-23']);
	}
});

it('warms the same ranges and questions overnight and in the afternoon on the same edition', () => {
	const city = {
		id: parseCityId('fixture'),
		timezone: 'America/Toronto',
		inputs: { i3_alerts: true },
		record_through: '2026-11-23',
	};
	const at = (utc: string) => {
		const now = new Date(utc);
		const period = defaultPeriod(frameClock(city, now))!;
		return { period, questions: defaultCityQuestions(city, period) };
	};
	const overnight = at('2026-11-25T05:30:00Z');
	expect(overnight.period).toMatchObject({ from: '2026-11-17', to: '2026-11-23' });
	expect(at('2026-11-25T18:00:00Z')).toEqual(overnight);
	expect(
		overnight.questions
			.map((url) => new URL(url))
			.find(({ pathname }) => pathname === '/v2/fixture/data-health')
			?.searchParams.get('to'),
	).toBe('2026-11-23');
});

it('plans every published preset, ranking measure and map reading using the rider question keys', () => {
	const lineA = lineIdSchema().parse('A');
	const lineB = lineIdSchema().parse('B');
	const city = {
		...defined(providers[0]),
		record_through: '2026-11-27',
		lines_without_live_data: [{ route_ids: [lineB], route_types: [] }],
	};
	const clock = frameClock(city, new Date('2026-11-29T10:00:00Z'));
	const plan = extendedCityQuestions(city, clock, [{ id: lineA }, { id: lineB }, { id: lineA }]);
	const screens = plan.screens.map((url) => new URL(url));
	const lines = plan.lines.map((url) => new URL(url));
	const ranges = [
		['2026-11-21', '2026-11-27'],
		['2026-11-27', '2026-11-27'],
		['2026-10-31', '2026-11-27'],
		['2026-11-01', '2026-11-27'],
		['2026-10-13', '2026-10-31'],
	];
	for (const [from, to] of ranges) {
		for (const [measure, group] of [
			['excess_wait_time', 'line_stop'],
			['stretch_time_lost', 'stretch'],
			['stretch_clear_run_speed', 'stretch'],
		]) {
			expect(
				screens.some(
					({ searchParams: p }) =>
						p.get('measure') === measure &&
						p.get('group') === group &&
						p.get('view') === 'map' &&
						p.get('from') === from &&
						p.get('to') === to,
				),
			).toBe(true);
		}
		expect(
			screens.filter(
				({ pathname, searchParams: p }) =>
					pathname.endsWith('/ranking') &&
					p.get('limit') === '500' &&
					p.get('from') === from &&
					p.get('to') === to,
			),
		).toHaveLength(16);
	}
	expect(plan.lines).toHaveLength(2 * (14 + 3));
	expect(new Set(lines.map(({ searchParams: p }) => p.get('from')))).toEqual(
		new Set(['2026-11-21', '2026-11-27']),
	);
	expect(
		lines
			.filter(({ searchParams: p }) => p.get('line') === 'B')
			.every(({ searchParams: p }) =>
				['scheduled_frequency', 'service_delivered'].includes(p.get('measure') ?? ''),
			),
	).toBe(true);
	expect(
		lines.some(
			({ searchParams: p }) =>
				p.get('line') === 'A' &&
				p.get('measure') === 'alert_counts' &&
				p.get('alert_details') === '1',
		),
	).toBe(true);
});

it.each([
	[400, { message: 'invalid dates' }, 'invalid_request'],
	[409, { reason: 'segment_runs_version_required' }, 'choose_line'],
] as const)('preserves the specific map answer for status %i', async (status, payload, state) => {
	fetcher.mockResolvedValueOnce(Response.json(payload, { status }));
	const url = new URL(
		'https://example.test/api/map-record?city=fixture&from=2026-11-15&to=2026-11-21&layer=corridors',
	);
	const response = await mapRecord({ url, request: new Request(url) } as Parameters<
		typeof mapRecord
	>[0]);
	expect(response.status).toBe(status);
	expect(await response.json()).toEqual({ state });
	expect(new URL(fetcher.mock.calls.at(-1)![0].url).searchParams.get('line')).toBeNull();
});

it('keeps the source date in the network corridor response', async () => {
	const evidence = { days_not_measured: [], source_date: '2026-11-20' };
	fetcher.mockResolvedValueOnce(
		Response.json({
			measure: 'mean_time_lost',
			from_stop: ['A'],
			to_stop: ['B'],
			lines: [['1']],
			value: [5],
			sample: [25],
			state: [3],
			evidence,
		}),
	);
	const url = new URL(
		'https://example.test/api/map-record?city=fixture&from=2026-11-15&to=2026-11-21&layer=corridors',
	);
	const response = await mapRecord({ url, request: new Request(url) } as Parameters<
		typeof mapRecord
	>[0]);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ evidence });
});

it('runs one question at a time and waits only on engine or transport backpressure', async () => {
	let clock = 0;
	let busyAnswers = 0;
	const starts: number[] = [];
	const urls = Array.from({ length: 64 }, (_, index) => `https://example.test/v2/${index}`);
	const { requests } = await warmQuestions(urls, {
		now: () => clock,
		wait: async (ms) => void (clock += ms ?? 0),
		fetcher: async (url) => {
			starts.push(clock);
			const index = urls.indexOf(String(url));
			if (index === 0) {
				clock += 5_000;
				return Response.json({});
			}
			// Busy once: the same question is asked again after the engine's Retry-After.
			if (index === 1 && busyAnswers++ === 0)
				return new Response(null, { status: 503, headers: { 'Retry-After': '60' } });
			if (index === 2) return Response.json({}, { headers: { 'X-Transit-Answer': 'last-good' } });
			if (index === 3) throw new Error('connection error');
			if (index === 4)
				return Response.json({ reason: 'segment_runs_version_required' }, { status: 409 });
			if (index === 5) return Response.json({ reason: 'segment_runs_missing' }, { status: 409 });
			if (index === 6)
				return Response.json({ reason: 'delay_distribution_unsupported' }, { status: 409 });
			return Response.json({});
		},
	});
	expect(starts.slice(0, 7)).toEqual([0, 5_000, 65_000, 65_000, 65_000, 80_000, 80_000]);
	expect(starts.at(-1)).toBe(80_000);
	expect(requests.slice(0, 7).map(({ outcome }) => outcome)).toEqual([
		'answered',
		'answered',
		'failed',
		'failed',
		'deferred',
		'failed',
		'deferred',
	]);
	expect(requests).toHaveLength(urls.length);
	expect(requests[1]).toMatchObject({ outcome: 'answered', busyRetries: 1 });
	expect(starts).toHaveLength(urls.length + 1);
});

it('sends the existing bearer only to the protected route on the Transit proxy', async () => {
	const upstream = vi.fn(async (_url: string | URL, _options?: RequestInit) => Response.json({}));
	const fetchWarm = authenticatedWarmFetch('example-token', upstream);
	await fetchWarm('https://data.yesid.dev/v2/demo/measure?measure=punctuality');
	const [address, options] = upstream.mock.calls[0]!;
	expect(String(address)).toBe(
		'https://data.yesid.dev/v2/internal/warm/demo/measure?measure=punctuality',
	);
	expect(new Headers(options?.headers).get('authorization')).toBe('Bearer example-token');
	expect(options?.redirect).toBe('error');
	expect(() => fetchWarm('https://example.test/v2/demo/measure')).toThrow();
	expect(upstream).toHaveBeenCalledOnce();
});

it('lets a dated warm answer finish within the proxy budget and keeps undated reads at 30 seconds', async () => {
	const timeout = vi.spyOn(AbortSignal, 'timeout');
	try {
		const upstream = vi.fn(async (_url: string | URL, _options?: RequestInit) => Response.json({}));
		const urls = [
			'https://data.yesid.dev/v2/demo/measure?measure=on_time&from=2026-11-01&to=2026-11-27',
			'https://data.yesid.dev/v2/how-we-measure',
		];
		const { requests } = await warmQuestions(urls, {
			fetcher: authenticatedWarmFetch('example-token', upstream),
		});
		expect(requests.map(({ outcome }) => outcome)).toEqual(['answered', 'answered']);
		expect(timeout.mock.calls).toEqual([[50_000], [30_000]]);
		expect(upstream).toHaveBeenCalledTimes(2);
	} finally {
		timeout.mockRestore();
	}
});
