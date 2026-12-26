import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { csvText } from '../../tests/csv.ts';
import { measure, period, ranking, stateText } from '#lib/features/home/overviewRecord.fixture.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema, stopIdSchema } from '#lib/schemas/types.ts';
import {
	getCaptureResponse,
	getDelayDistribution,
	getFinderSeries,
	getMeasure,
	getMethodCatalog,
	getRanking,
	getRecordAnswer,
	getRecordCsv,
	type MeasureAnswer,
} from './engine.ts';
import { getRequestEvent } from '$app/server';
import { citiesQuestion, finderQuestions } from './engineQuestion.ts';
import { engineFetch, LEAD_HEAD_START_MS, QUICK_HEAD_START_MS } from './engineTransport.ts';
import { loadLineRecord } from './lineRecord.ts';
import { loadStopRecord } from './stopRecord.ts';
import { defined } from '../../tests/defined.ts';

const { env } = vi.hoisted(() => ({
	env: {
		QUESTION_PROXY: undefined as { fetch(request: Request): Promise<Response> } | undefined,
		QUESTION_FIXTURE_ORIGIN: undefined as string | undefined,
	},
}));
vi.mock('cloudflare:workers', () => ({ env }));

const STM = parseCityId('stm');
const dates = { ...period, city: STM };
const fetcher = vi.fn<(request: Request) => Promise<Response>>();

beforeEach(() => {
	env.QUESTION_PROXY = { fetch: fetcher };
	env.QUESTION_FIXTURE_ORIGIN = undefined;
	fetcher.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

it('Vite development reads from the public v2 proxy when a local service binding is present', async () => {
	vi.stubEnv('MODE', 'development');
	const direct = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
	await getCaptureResponse(STM, new AbortController().signal);
	expect(fetcher).not.toHaveBeenCalled();
	const request = direct.mock.calls[0]?.[0] as Request;
	expect(request.url).toBe('https://data.yesid.dev/v2/stm/live');
});

it('reads the distribution as a series and treats deploy skew as unavailable', async () => {
	const timing = measure();
	const answer = {
		measure: 'delay_distribution',
		group: 'delay_minute',
		state: timing.state,
		state_text: timing.state_text,
		coverage_note: timing.coverage_note,
		evidence: timing.evidence,
		cells: [
			{
				key: { min_seconds: null, max_seconds: -301, band: 'early' },
				value: { delay_distribution: 0.1, stop_events: 50 },
				state: timing.state,
				state_text: timing.state_text,
				evidence: { counts: { stop_events: 50 }, days_included: timing.evidence.days_included },
			},
		],
	};
	fetcher.mockResolvedValueOnce(Response.json(answer));
	expect(await getDelayDistribution(dates, { stop: 'S1' })).toMatchObject({
		kind: 'answer',
		answer,
	});
	const url = new URL(fetcher.mock.calls[0]![0].url);
	expect(url.searchParams.get('measure')).toBe('delay_distribution');
	expect(url.searchParams.get('stop')).toBe('S1');
	expect(url.searchParams.has('group')).toBe(false);
	fetcher.mockResolvedValueOnce(
		Response.json(
			{ reason: 'delay_distribution_unsupported', message: 'engine unavailable' },
			{ status: 409 },
		),
	);
	expect(await getDelayDistribution(dates)).toEqual({ kind: 'unreachable' });
});

it('asks a record question once, with its deadline on that first request', async () => {
	const limit = new AbortController();
	const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
	fetcher.mockImplementation(
		async ({ signal }) =>
			new Promise<Response>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			}),
	);
	const asked = Date.now();
	const read = getFinderSeries(finderQuestions.stops.punctuality, dates);
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
	// One try with the record limit: no 20-second try whose work is thrown away.
	expect(timeout).toHaveBeenCalledExactlyOnceWith(45_000);
	const deadline = Number(
		defined(fetcher.mock.calls[0])[0].headers.get('x-transit-record-deadline'),
	);
	expect(deadline).toBeGreaterThan(asked + 40_000);
	expect(deadline).toBeLessThanOrEqual(Date.now() + 45_000);
	limit.abort(new DOMException('Timed out', 'TimeoutError'));
	expect(await read).toEqual({ kind: 'timeout' });
	expect(fetcher).toHaveBeenCalledTimes(1);
});

describe('questions asked while a page is served', () => {
	function servePage() {
		const leave = new AbortController();
		vi.mocked(getRequestEvent).mockReturnValue({
			request: new Request('https://transit.test/vehicles', { signal: leave.signal }),
		} as ReturnType<typeof getRequestEvent>);
		return leave;
	}
	afterEach(() => {
		vi.mocked(getRequestEvent).mockReset();
		vi.mocked(getRequestEvent).mockImplementation(() => {
			throw new Error('No page is being served');
		});
	});

	it('sends a heavy question at once when the quick ones have already answered', async () => {
		vi.useFakeTimers();
		try {
			servePage();
			fetcher.mockImplementation(async () => Response.json(measure()));
			const heavy = getRecordAnswer(
				{ path: '/measure', parameters: { measure: 'crowding' } },
				dates,
			);
			await getRecordAnswer({ path: '/measure', parameters: { measure: 'punctuality' } }, dates);
			await vi.advanceTimersByTimeAsync(1);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect(new URL(defined(fetcher.mock.calls[0])[0].url).searchParams.get('measure')).toBe(
				'punctuality',
			);
			expect(new URL(defined(fetcher.mock.calls[1])[0].url).searchParams.get('measure')).toBe(
				'crowding',
			);
			expect((await heavy).kind).toBe('answer');
		} finally {
			vi.useRealTimers();
		}
	});

	it('never holds a heavy question on another card that has not answered', async () => {
		vi.useFakeTimers();
		try {
			servePage();
			fetcher.mockImplementation(async (request) =>
				new URL(request.url).searchParams.get('measure') === 'crowding'
					? Response.json(measure())
					: new Promise<Response>(() => {}),
			);
			void getRecordAnswer({ path: '/measure', parameters: { measure: 'on_time' } }, dates);
			const heavy = getRecordAnswer(
				{ path: '/measure', parameters: { measure: 'crowding' } },
				dates,
			);
			// The quick question is sent first; the heavy one follows its short head start.
			await vi.advanceTimersByTimeAsync(1);
			expect(fetcher).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(QUICK_HEAD_START_MS - 1);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect((await heavy).kind).toBe('answer');
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends the page's other quick questions after its lead question", async () => {
		vi.useFakeTimers();
		try {
			servePage();
			fetcher.mockImplementation(async (request) =>
				new URL(request.url).searchParams.get('measure') === 'punctuality'
					? new Promise<Response>(() => {})
					: Response.json(measure()),
			);
			void getRecordAnswer({ path: '/measure', parameters: { measure: 'punctuality' } }, dates, {
				lead: true,
			});
			const other = getRecordAnswer(
				{ path: '/measure', parameters: { measure: 'on_time' } },
				dates,
			);
			// The lead question goes first; the other one follows its short head start.
			await vi.advanceTimersByTimeAsync(1);
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(new URL(defined(fetcher.mock.calls[0])[0].url).searchParams.get('measure')).toBe(
				'punctuality',
			);
			await vi.advanceTimersByTimeAsync(LEAD_HEAD_START_MS - 1);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect((await other).kind).toBe('answer');
		} finally {
			vi.useRealTimers();
		}
	});

	it('sends the other quick questions as soon as the lead one answers', async () => {
		vi.useFakeTimers();
		try {
			servePage();
			fetcher.mockImplementation(async () => Response.json(measure()));
			const lead = getRecordAnswer(
				{ path: '/measure', parameters: { measure: 'punctuality' } },
				dates,
				{ lead: true },
			);
			const other = getRecordAnswer(
				{ path: '/measure', parameters: { measure: 'on_time' } },
				dates,
			);
			await lead;
			await vi.advanceTimersByTimeAsync(1);
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect((await other).kind).toBe('answer');
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		['Line', () => loadLineRecord(period, STM, lineIdSchema().parse('51'), null)],
		['Stop', () => loadStopRecord(dates, stopIdSchema().parse('51229'))],
	])('sends the top readings of the %s page to the engine first', async (_screen, load) => {
		vi.useFakeTimers();
		try {
			servePage();
			fetcher.mockImplementation(() => new Promise<Response>(() => {}));
			load();
			const asked = () =>
				fetcher.mock.calls.map(([request]) => {
					const url = new URL(request.url);
					return [url.searchParams.get('measure'), url.searchParams.get('group')].join(' ');
				});
			await vi.advanceTimersByTimeAsync(1);
			expect(asked().toSorted()).toEqual(['on_time ', 'punctuality ']);
			await vi.advanceTimersByTimeAsync(LEAD_HEAD_START_MS - 1);
			expect(asked().length).toBeGreaterThan(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops asking when the rider leaves the page', async () => {
		const leave = servePage();
		fetcher.mockImplementation(
			async ({ signal }) =>
				new Promise<Response>((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason), { once: true });
				}),
		);
		const read = getRecordAnswer({ path: '/measure', parameters: { measure: 'on_time' } }, dates);
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		leave.abort();
		expect(defined(fetcher.mock.calls[0])[0].signal.aborted).toBe(true);
		expect((await read).kind).toBe('timeout');
	});
});

describe('overview engine requests', () => {
	it('makes no requests when the binding is absent', async () => {
		env.QUESTION_PROXY = undefined;
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'unconfigured' });
		expect(await getRanking('stop', dates)).toEqual({ kind: 'unconfigured' });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it.each(Object.keys(stateText) as MeasureAnswer['state'][])(
		'keeps the %s state and its evidence',
		async (state) => {
			const answer = measure(state);
			fetcher.mockResolvedValue(Response.json(answer));
			expect(await getMeasure('on_time', dates)).toEqual({ kind: 'answer', answer });
			expect(fetcher.mock.calls[0]?.[0].url).toBe(
				'https://data.yesid.dev/v2/stm/measure?from=2026-11-08&to=2026-11-14&measure=on_time',
			);
		},
	);

	it('asks for the three worst lines of every class, the list Rankings opens on', async () => {
		fetcher.mockResolvedValue(Response.json(ranking));
		expect(await getRanking('line', dates)).toEqual({ kind: 'answer', answer: ranking });
		expect(fetcher.mock.calls[0]?.[0].url).toBe(
			'https://data.yesid.dev/v2/stm/ranking?from=2026-11-08&to=2026-11-14&kind=line&measure=on_time&class=all&limit=3',
		);
		fetcher.mockClear();
		await getRanking('stop', dates);
		expect(fetcher.mock.calls[0]?.[0].url).toBe(
			'https://data.yesid.dev/v2/stm/ranking?from=2026-11-08&to=2026-11-14&kind=stop&measure=on_time&limit=3',
		);
	});

	it('returns unavailable when the response is invalid', async () => {
		fetcher.mockResolvedValue(Response.json({ state: 'measured', value: 0 }));
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'unreachable' });
	});

	it('keeps requests at the configured origin when the engine redirects', async () => {
		fetcher.mockResolvedValue(Response.redirect('https://another-origin.test'));
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'unreachable' });
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls[0]?.[0].redirect).toBe('manual');
	});

	it('aborts a timed out request and returns a typed gap', async () => {
		const controller = new AbortController();
		vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
		fetcher.mockImplementation(async ({ signal }) => {
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		});
		const result = getMeasure('on_time', dates);
		controller.abort(new DOMException('Timed out', 'TimeoutError'));
		expect(await result).toEqual({ kind: 'timeout' });
	});

	it('marks a last-good answer and distinguishes proxy backpressure', async () => {
		const answer = measure();
		fetcher.mockResolvedValueOnce(
			Response.json(answer, { headers: { 'x-transit-cache': 'stale' } }),
		);
		expect(await getMeasure('on_time', dates)).toEqual({
			kind: 'answer',
			answer,
			cacheStale: true,
		});

		fetcher.mockResolvedValueOnce(
			Response.json(answer, {
				headers: { 'x-transit-answer': 'last-good' },
			}),
		);
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'answer', answer, lastGood: true });
		fetcher.mockResolvedValueOnce(
			new Response(null, {
				status: 503,
				headers: { 'retry-after': '600' },
			}),
		);
		// The wait is passed on whole; the screen that waits bounds it.
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'busy', retryAfterMs: 600_000 });
		fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
		expect(await getMeasure('on_time', dates)).toEqual({ kind: 'unreachable' });
	});

	it('accepts compact method metadata and preserves explanatory text when supplied', async () => {
		const text = {
			en: { counts: 'Count each alert once.', limits: 'Some dates may be missing.' },
			fr: { counts: 'Compter chaque alerte une fois.', limits: 'Certaines dates peuvent manquer.' },
		};
		fetcher.mockResolvedValueOnce(
			Response.json({ ...measure(), info: [{ minimum_sample: 30 }, { text }] }),
		);
		const result = await getRecordAnswer(
			{ path: '/measure', parameters: { measure: 'on_time' } },
			dates,
		);
		expect(result).toMatchObject({ kind: 'answer', answer: { info: [{}, { text }] } });
	});

	it('maps stop groups and localized CSV, forwarding only the visitor IP to the binding', async () => {
		const query = {
			path: '/measure' as const,
			parameters: { measure: 'on_time', stop: 'S 1', group: 'line' },
		};
		const scope = { ...dates, city: parseCityId('other-city'), visitorIp: '192.0.2.24' };
		const result = { cells: [], evidence: measure().evidence, coverage_note: null };
		fetcher.mockResolvedValueOnce(Response.json(result));
		expect(await getRecordAnswer(query, scope)).toMatchObject({
			kind: 'answer',
			answer: { cells: [], evidence: { start_date: dates.from } },
		});
		expect(fetcher.mock.calls[0]?.[0].headers.get('x-transit-visitor-ip')).toBe('192.0.2.24');
		fetcher.mockResolvedValueOnce(
			new Response('Mesure,Valeur', {
				headers: { 'content-type': 'text/csv', 'x-transit-answer': 'last-good' },
			}),
		);
		const response = await getRecordCsv(query, scope, 'fr');
		expect(response?.headers.get('x-transit-answer')).toBe('last-good');
		expect(csvText(await response!.text())).toBe('Mesure,Valeur');
		expect(fetcher.mock.calls[1]?.[0].url).toBe(
			'https://data.yesid.dev/v2/other-city/measure?from=2026-11-08&to=2026-11-14&measure=on_time&stop=S+1&group=line&format=csv&lang=fr',
		);
	});
});

it('preserves the proxy request and leaves the loopback transport unadorned', async () => {
	const scope = { ...dates, visitorIp: '192.0.2.24' };
	const question = { path: '/measure', parameters: { measure: 'alert_counts' } } as const;
	const fixture = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValue(new Response(null, { status: 503 }));
	env.QUESTION_FIXTURE_ORIGIN = 'http://127.0.0.1:4318';
	env.QUESTION_PROXY = undefined;
	await getRecordAnswer(question, scope);
	const local = fixture.mock.calls[0]?.[0] as Request;
	expect(new URL(local.url).origin).toBe(env.QUESTION_FIXTURE_ORIGIN);
	expect([...local.headers]).toEqual([]);

	env.QUESTION_PROXY = { fetch: fetcher };
	await getRecordAnswer(question, scope);
	const proxied = defined(fetcher.mock.calls[0]?.[0], 'the proxied request');
	// A record question carries its deadline, so the proxy and the engine give it the same time.
	expect([...proxied.headers].map(([name]) => name)).toEqual([
		'x-transit-record-deadline',
		'x-transit-visitor-ip',
	]);
	expect(proxied.headers.get('x-transit-visitor-ip')).toBe('192.0.2.24');
	expect(proxied.url).toBe(
		local.url.replace(env.QUESTION_FIXTURE_ORIGIN, 'https://data.yesid.dev'),
	);
	expect(proxied.redirect).toBe('manual');
});

it.each([
	['a verified crawler', { verifiedBotCategory: 'Search Engine Crawler' }, '1'],
	['a person', { country: 'CA' }, null],
	['a visitor without a category', { verifiedBotCategory: '' }, null],
])('tells the proxy that the page goes to %s', async (_, cf, mark) => {
	const request = Object.assign(new Request('https://transit.test/lines/51'), { cf });
	vi.mocked(getRequestEvent).mockReturnValue({ request } as unknown as ReturnType<
		typeof getRequestEvent
	>);
	try {
		fetcher.mockResolvedValue(Response.json(measure()));
		await getRecordAnswer({ path: '/measure', parameters: { measure: 'punctuality' } }, dates);
		const asked = defined(fetcher.mock.calls[0]?.[0], 'the proxied request');
		expect(asked.headers.get('x-transit-crawler')).toBe(mark);
	} finally {
		vi.mocked(getRequestEvent).mockReset();
		vi.mocked(getRequestEvent).mockImplementation(() => {
			throw new Error('No page is being served');
		});
	}
});

it('records each answer for the page that asked, for its Server-Timing', async () => {
	const { documentServerTiming } = await import('./questionTiming.ts');
	const page = { request: new Request('https://transit.test/lines/51') };
	vi.mocked(getRequestEvent).mockReturnValue({ ...page } as ReturnType<typeof getRequestEvent>);
	try {
		fetcher.mockResolvedValue(
			Response.json(measure(), {
				headers: { 'server-timing': 'src;desc=engine, cache;desc=miss, engine;dur=250' },
			}),
		);
		expect(
			(await getRecordAnswer({ path: '/measure', parameters: { measure: 'punctuality' } }, dates))
				.kind,
		).toBe('answer');
		expect(documentServerTiming(page.request)).toMatch(
			/^questions;desc="answered 1 \(engine 1\), waiting 0", engine;dur=250\.0, slowest;desc="punctuality";dur=/,
		);
	} finally {
		vi.mocked(getRequestEvent).mockReset();
		vi.mocked(getRequestEvent).mockImplementation(() => {
			throw new Error('No page is being served');
		});
	}
});

it('preserves ranking_floors on method catalog entries', async () => {
	const catalogFixture = (await import('../../../e2e/method-catalog.json')).default;
	fetcher.mockResolvedValue(Response.json(catalogFixture));
	const result = await getMethodCatalog();
	expect(result.kind).toBe('answer');
	if (result.kind !== 'answer') return;
	const onTime = result.answer.find((entry) => entry.id === 'on_time');
	expect(onTime?.ranking_floors).toEqual({
		line: { classified: 100, observed_trips: 20 },
		stop: { classified: 50 },
		departure: { observed_service_dates: 5, classified: 30 },
	});
});

it('preserves cell.evidence.timepoint across true, false, null and omitted values', async () => {
	const timing = measure();
	const body = {
		state: timing.state,
		state_text: timing.state_text,
		coverage_note: timing.coverage_note,
		evidence: timing.evidence,
		cells: [
			{
				key: { stop: 'S1', stop_sequence: 1 },
				value: { median_delay: 15 },
				state: timing.state,
				state_text: timing.state_text,
				evidence: { counts: { classified: 50 }, days_included: ['2026-11-08'], timepoint: true },
			},
			{
				key: { stop: 'S2', stop_sequence: 2 },
				value: { median_delay: 45 },
				state: timing.state,
				state_text: timing.state_text,
				evidence: { counts: { classified: 50 }, days_included: ['2026-11-08'], timepoint: false },
			},
			{
				key: { stop: 'S3', stop_sequence: 3 },
				value: { median_delay: 60 },
				state: timing.state,
				state_text: timing.state_text,
				evidence: { counts: { classified: 50 }, days_included: ['2026-11-08'], timepoint: null },
			},
			{
				key: { stop: 'S4', stop_sequence: 4 },
				value: { median_delay: 75 },
				state: timing.state,
				state_text: timing.state_text,
				evidence: { counts: { classified: 50 }, days_included: ['2026-11-08'] },
			},
		],
	};
	fetcher.mockResolvedValueOnce(Response.json(body));
	const result = await getRecordAnswer(
		{ path: '/measure', parameters: { measure: 'punctuality', line: '24', group: 'stop' } },
		dates,
	);
	expect(result.kind).toBe('answer');
	if (result.kind !== 'answer' || !('cells' in result.answer)) return;
	expect(result.answer.cells.map((entry) => entry.evidence.timepoint)).toEqual([
		true,
		false,
		null,
		undefined,
	]);
});

it('sends cache-control: max-stale=0 on /cities only when revalidation is requested', async () => {
	fetcher.mockResolvedValueOnce(Response.json({ default_provider: 'stm', providers: [] }));
	const normal = await engineFetch(citiesQuestion, AbortSignal.timeout(5_000));
	expect(normal?.status).toBe(200);
	const normalAsked = defined(fetcher.mock.calls[0]?.[0], 'the normal cities request');
	expect(normalAsked.url).toBe('https://data.yesid.dev/v2/cities');
	expect(normalAsked.headers.get('cache-control')).toBeNull();

	fetcher.mockResolvedValueOnce(Response.json({ default_provider: 'stm', providers: [] }));
	const revalidated = await engineFetch(
		{ ...citiesQuestion, revalidate: true },
		AbortSignal.timeout(5_000),
	);
	expect(revalidated?.status).toBe(200);
	const revalidatedAsked = defined(fetcher.mock.calls[1]?.[0], 'the revalidated cities request');
	expect(revalidatedAsked.headers.get('cache-control')).toBe('max-stale=0');
});
