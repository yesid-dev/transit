import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { engineFetch, headStart, query, retryDelay } from './engineTransport.ts';

const { env } = vi.hoisted(() => ({
	env: {
		QUESTION_PROXY: undefined as { fetch(request: Request): Promise<Response> } | undefined,
		QUESTION_FIXTURE_ORIGIN: undefined as string | undefined,
	},
}));
vi.mock('cloudflare:workers', () => ({ env }));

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
