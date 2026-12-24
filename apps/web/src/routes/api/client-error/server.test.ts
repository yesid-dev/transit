// @vitest-environment node

const limit = vi.hoisted(() => vi.fn());
vi.mock('cloudflare:workers', () => ({ env: { TELEMETRY_RATE_LIMITER: { limit } } }));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './+server';

type Handler = typeof POST;

const validReport = {
	kind: 'unknown',
	status: 500,
	name: 'TypeError',
	route: '/[[lang=locale]]/lines/[id]',
	where: '/_app/immutable/nodes/18.CVJZF-DV.js:1:26673',
	version: '1798141110099',
};

function event(opts: {
	body?: string | ReadableStream<Uint8Array>;
	contentLength?: string;
	ip?: string;
}): Parameters<Handler>[0] {
	const headers = new Headers({
		'content-type': 'application/json',
		'cf-connecting-ip': opts.ip ?? '192.0.2.14',
	});
	if (opts.contentLength !== undefined) headers.set('content-length', opts.contentLength);
	const request = new Request('https://transit.yesid.dev/api/client-error', {
		method: 'POST',
		headers,
		body: opts.body,
		duplex: 'half',
	} as RequestInit & { duplex: 'half' });
	return { request } as unknown as Parameters<Handler>[0];
}

beforeEach(() => {
	limit.mockReset().mockResolvedValue({ success: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('/api/client-error POST handler', () => {
	it('accepts the shape and logs only the allowed fields', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const res = await POST(
			event({
				body: JSON.stringify({
					...validReport,
					message: 'address=123 private street',
					url: 'https://transit.yesid.dev/search?q=123+private+street',
					stack: 'TypeError: private\n at /_app/immutable/other.js:2:3',
				}),
			}),
		);
		expect(res.status).toBe(204);
		expect(limit).toHaveBeenCalledWith({ key: 'error:192.0.2.14' });
		expect(log.mock.calls).toEqual([
			[
				{
					event: 'client_error',
					...validReport,
				},
			],
		]);
		expect(JSON.stringify(log.mock.calls)).not.toContain('private');

		// Root, hyphenated, nested and bracketed route templates are all accepted.
		for (const route of [
			'/[[lang=locale]]',
			'/[[lang=locale]]/fleet-supply',
			'/[[lang=locale]]/metrics/archive',
			'/[[lang=locale]]/departure/[key]',
		]) {
			log.mockClear();
			const routeRes = await POST(event({ body: JSON.stringify({ ...validReport, route }) }));
			expect(routeRes.status).toBe(204);
			expect(log.mock.calls).toEqual([[{ event: 'client_error', ...validReport, route }]]);
		}

		// A page-data retry omits status and still logs cleanly.
		log.mockClear();
		const retryRes = await POST(
			event({
				body: JSON.stringify({
					kind: 'retry',
					name: 'page_data_lost_connection',
					route: null,
					where: null,
					version: '1798141110099',
				}),
			}),
		);
		expect(retryRes.status).toBe(204);
		expect(log.mock.calls).toEqual([
			[
				{
					event: 'client_error',
					kind: 'retry',
					name: 'page_data_lost_connection',
					route: null,
					where: null,
					version: '1798141110099',
				},
			],
		]);
	});

	it('refuses an oversized body with 413 without logging', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const declared = await POST(
			event({ body: JSON.stringify(validReport), contentLength: '2048' }),
		);
		expect(declared.status).toBe(413);

		const streamed = await POST(
			event({ body: JSON.stringify({ ...validReport, extra: 'x'.repeat(1200) }) }),
		);
		expect(streamed.status).toBe(413);
		expect(log).not.toHaveBeenCalled();
	});

	it.each([
		['invalid JSON', '{not json'],
		['unknown kind', JSON.stringify({ ...validReport, kind: 'custom' })],
		['status below 400', JSON.stringify({ ...validReport, status: 200 })],
		['non-integer status', JSON.stringify({ ...validReport, status: 500.5 })],
		['message in name', JSON.stringify({ ...validReport, name: 'TypeError: secret' })],
		['query in route', JSON.stringify({ ...validReport, route: '/search?q=123+Main' })],
		['path without template prefix', JSON.stringify({ ...validReport, route: '/stop/57135' })],
		[
			'malformed template prefix',
			JSON.stringify({ ...validReport, route: '/[[lang=locale]]extra' }),
		],
		[
			'forged numeric id in route',
			JSON.stringify({ ...validReport, route: '/[[lang=locale]]/stop/57135' }),
		],
		[
			'uppercase segment in route',
			JSON.stringify({ ...validReport, route: '/[[lang=locale]]/stop/Main' }),
		],
		[
			'numeric bracket param in route',
			JSON.stringify({ ...validReport, route: '/[[lang=locale]]/stop/[57135]' }),
		],
		[
			'origin in where',
			JSON.stringify({
				...validReport,
				where: 'https://transit.yesid.dev/_app/immutable/a.js:1:1',
			}),
		],
		['non-immutable where', JSON.stringify({ ...validReport, where: '/src/app.js:1:1' })],
		['oversized version', JSON.stringify({ ...validReport, version: 'v'.repeat(33) })],
	])('refuses an invalid body (%s) with 400 without logging', async (_label, body) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const res = await POST(event({ body }));
		expect(res.status).toBe(400);
		expect(log).not.toHaveBeenCalled();
	});

	it('answers 429 when the limiter refuses without reading the body or logging', async () => {
		limit.mockResolvedValueOnce({ success: false });
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const pull = vi.fn();
		const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });

		const res = await POST(event({ body }));
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('60');
		expect(pull).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});
});
