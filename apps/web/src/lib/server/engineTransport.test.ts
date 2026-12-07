import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequestEvent } from '$app/server';
import { z } from 'zod';
import {
	engineFetch,
	headStart,
	LEAD_HEAD_START_MS,
	query,
	QUICK_HEAD_START_MS,
	recordQuery,
	retryDelay,
} from './engineTransport.ts';
import { READY_WAIT_MS, readyAnswers } from './readyAnswers.ts';
import { defined } from '../../tests/defined.ts';

const { env } = vi.hoisted(() => ({
	env: {
		QUESTION_PROXY: undefined as { fetch(request: Request): Promise<Response> } | undefined,
		QUESTION_FIXTURE_ORIGIN: undefined as string | undefined,
		QUESTION_PROXY_ORIGIN: undefined as string | undefined,
	},
}));
vi.mock('cloudflare:workers', () => ({ env }));

const fetcher = vi.fn<(request: Request) => Promise<Response>>();

beforeEach(() => {
	env.QUESTION_PROXY = { fetch: fetcher };
	env.QUESTION_FIXTURE_ORIGIN = undefined;
	env.QUESTION_PROXY_ORIGIN = undefined;
	fetcher.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe('retryDelay', () => {
	it('parses integer seconds and clamps to 60 seconds', () => {
		expect(retryDelay('0')).toBe(0);
		expect(retryDelay('12')).toBe(12_000);
		expect(retryDelay('900')).toBe(60_000);
	});

	it('parses HTTP dates, floors past dates at zero, and defaults invalid headers to 60 seconds', () => {
		vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 30, 12, 0, 0));
		expect(retryDelay('Mon, 30 Nov 2026 12:00:15 GMT')).toBe(15_000);
		expect(retryDelay('Mon, 30 Nov 2026 11:59:00 GMT')).toBe(0);
		expect(retryDelay('not-a-date')).toBe(60_000);
	});
});

describe('headStart', () => {
	it('resolves as soon as pending readings settle', async () => {
		vi.useFakeTimers();
		try {
			let finish!: () => void;
			const pending = new Promise<void>((resolve) => {
				finish = resolve;
			});
			let done = false;
			const wait = headStart([pending], 300).then(() => {
				done = true;
			});
			await vi.advanceTimersByTimeAsync(10);
			expect(done).toBe(false);
			finish();
			await wait;
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('releases after the head-start window when readings remain pending', async () => {
		vi.useFakeTimers();
		try {
			const never = new Promise<void>(() => {});
			let done = false;
			const wait = headStart([never], 150).then(() => {
				done = true;
			});
			await vi.advanceTimersByTimeAsync(149);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await wait;
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('engineFetch and query status handling', () => {
	it('returns null when neither service binding nor origin is configured', () => {
		env.QUESTION_PROXY = undefined;
		expect(
			engineFetch({ path: '/health', parameters: {} }, new AbortController().signal),
		).toBeNull();
	});

	it('asks the bound proxy under the address it names, so staging never shares production cache keys', async () => {
		fetcher.mockResolvedValue(new Response(null, { status: 204 }));
		const signal = new AbortController().signal;
		await engineFetch({ path: '/health', parameters: {} }, signal);
		env.QUESTION_PROXY_ORIGIN = 'https://data1.yesid.dev';
		await engineFetch({ path: '/health', parameters: {} }, signal);
		expect(fetcher.mock.calls.map(([request]) => new URL(request.url).origin)).toEqual([
			'https://data.yesid.dev',
			'https://data1.yesid.dev',
		]);
	});

	it('preserves typed 409 corridor reasons for network segment map queries', async () => {
		fetcher.mockResolvedValueOnce(
			Response.json({ reason: 'segment_runs_missing' }, { status: 409 }),
		);
		const result = await query(
			{ path: '/stm/measure', parameters: { view: 'map', group: 'segment' } },
			z.object({ ok: z.boolean() }),
		);
		expect(result).toEqual({
			kind: 'unreachable',
			status: 409,
			reason: 'segment_runs_missing',
		});
	});

	it('preserves status 400 for map and include_overall queries', async () => {
		fetcher.mockResolvedValueOnce(new Response(null, { status: 400 }));
		const result = await query(
			{ path: '/stm/measure', parameters: { include_overall: '1' } },
			z.object({ ok: z.boolean() }),
		);
		expect(result).toEqual({ kind: 'unreachable', status: 400 });
	});
});

describe('recordQuery request-scoped coordination', () => {
	afterEach(() => {
		vi.mocked(getRequestEvent).mockReset();
		vi.mocked(getRequestEvent).mockImplementation(() => {
			throw new Error('No page is being served');
		});
		vi.useRealTimers();
	});

	it('shares pageReadings across distinct RequestEvent wrappers carrying the same Request', async () => {
		vi.useFakeTimers();
		const sharedRequest = new Request('https://transit.test/lines/51');
		const eventA = { request: sharedRequest } as ReturnType<typeof getRequestEvent>;
		const eventB = { request: sharedRequest } as ReturnType<typeof getRequestEvent>;
		const schema = z.object({ ok: z.boolean() });
		let resolveQuick!: (response: Response) => void;
		fetcher.mockImplementation((request) => {
			const measure = new URL(request.url).searchParams.get('measure');
			if (measure === 'on_time') {
				return new Promise<Response>((resolve) => {
					resolveQuick = resolve;
				});
			}
			return Promise.resolve(Response.json({ ok: true }));
		});

		vi.mocked(getRequestEvent).mockReturnValueOnce(eventA);
		const quick = recordQuery(
			{ path: '/stm/measure', parameters: { measure: 'on_time' } },
			schema,
			null,
		);
		vi.mocked(getRequestEvent).mockReturnValueOnce(eventB);
		const heavy = recordQuery(
			{ path: '/stm/measure', parameters: { measure: 'crowding' } },
			schema,
			null,
		);

		await vi.advanceTimersByTimeAsync(1);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(new URL(defined(fetcher.mock.calls[0])[0].url).searchParams.get('measure')).toBe(
			'on_time',
		);

		resolveQuick(Response.json({ ok: true }));
		await quick;
		await vi.advanceTimersByTimeAsync(1);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(new URL(defined(fetcher.mock.calls[1])[0].url).searchParams.get('measure')).toBe(
			'crowding',
		);
		expect(await heavy).toEqual({ kind: 'answer', answer: { ok: true } });
	});

	it('launches proxy-cached heavy questions well before READY_WAIT_MS when a quick question misses cache', async () => {
		expect(LEAD_HEAD_START_MS).toBeLessThan(QUICK_HEAD_START_MS);
		expect(QUICK_HEAD_START_MS).toBeLessThan(READY_WAIT_MS);
		vi.useFakeTimers();
		const request = new Request('https://transit.test/lines/51');
		vi.mocked(getRequestEvent).mockReturnValue({ request } as ReturnType<typeof getRequestEvent>);
		const schema = z.object({ ok: z.boolean() });
		fetcher.mockImplementation((req) => {
			const measure = new URL(req.url).searchParams.get('measure');
			if (measure === 'on_time') return new Promise<Response>(() => {});
			return new Promise<Response>((resolve) => {
				setTimeout(() => resolve(Response.json({ ok: true })), 40);
			});
		});

		const quick = recordQuery(
			{ path: '/stm/measure', parameters: { measure: 'on_time' } },
			schema,
			null,
		);
		const heavy = recordQuery(
			{ path: '/stm/measure', parameters: { measure: 'crowding' } },
			schema,
			null,
		);

		const page = readyAnswers({ quick, heavy });
		await vi.advanceTimersByTimeAsync(READY_WAIT_MS);
		const resolved = await page;
		expect(resolved.quick).toBe(quick);
		expect(resolved.heavy).toEqual({ kind: 'answer', answer: { ok: true } });
	});
});
