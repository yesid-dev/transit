import { afterEach, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
	bucket: vi.fn(),
	legacy: vi.fn(),
	engine: vi.fn<(request: Request) => Promise<Response>>(),
}));
vi.mock('cloudflare:workers', () => ({
	env: {
		SNAPSHOTS: { get: ports.bucket },
		DATA: { fetch: ports.legacy },
		QUESTION_PROXY: { fetch: ports.engine },
	},
}));

import { feedValidationPayload } from '#lib/features/health/feedValidation.fixture.ts';
import { GET as live } from '../../api/live/+server';
import { load } from './+page.server';

it.each(['live', 'record'] as const)(
	'serves Data health %s without the old snapshots bucket or /v1',
	async (mode) => {
		vi.clearAllMocks();
		ports.engine.mockImplementation(async (request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith('/live'))
				return Response.json({
					version: 2,
					city: 'stm',
					published_at: '2026-11-24T12:00:00Z',
					feeds: {},
					stable_vehicle_ids: true,
					vehicle_positions: [],
					alerts: null,
				});
			if (path.endsWith('/how-we-measure')) return Response.json([]);
			return new Response(null, { status: 503, headers: { 'retry-after': '30' } });
		});
		const url = new URL(
			`https://transit.yesid.dev/status?provider=stm&frameMode=${mode}&recordFrom=2026-11-11&recordTo=2026-11-14`,
		);
		const appFetch = vi.fn(async (input: RequestInfo | URL) => {
			const target = new URL(String(input), url);
			if (target.pathname !== '/api/live') throw new Error(`Unexpected app request ${target}`);
			return live({ url: target, request: new Request(target) } as Parameters<typeof live>[0]);
		});
		const data = await load({
			url,
			request: new Request(url),
			fetch: appFetch,
			locals: {},
			parent: async () => ({
				providerId: 'stm',
				lang: 'en',
				provider: { inputs: { i3_alerts: false, service_alerts: false }, alert_links: {} },
				v1: { manifest: { provider: 'stm' } },
			}),
		} as unknown as Parameters<typeof load>[0]);
		expect(data?.view).toBe(mode);
		// The engine is busy with the feed audit too: the page gets no audit, and no error.
		expect(data?.feedValidation).toBeInstanceOf(Promise);
		expect(await data?.feedValidation).toBeNull();
		if (data?.view === 'live') {
			expect(await data.capture).toMatchObject({ city: 'stm', version: 2 });
		}
		if (data?.view === 'record' && data.record) {
			expect(await data.record.methods).toEqual({ kind: 'answer', answer: [] });
			expect(await data.record.health).toEqual({ kind: 'busy', retryAfterMs: 30_000 });
			expect(await data.record.coverage).toEqual({ kind: 'busy', retryAfterMs: 30_000 });
			expect(await data.record.deliveryDays).toEqual({
				kind: 'busy',
				retryAfterMs: 30_000,
			});
			await Promise.all([
				data.record.accessibility,
				data.record.missingData,
				data.record.gpsIntegrity,
				...Object.values(data.record.scorecard),
			]);
			// Alerts are not collected for this fixture, so no alert question is asked.
			expect(data.record.alertEffects).toBeNull();
		}
		expect(ports.bucket).not.toHaveBeenCalled();
		expect(ports.legacy).not.toHaveBeenCalled();
		expect(appFetch.mock.calls.map(([input]) => String(input))).toEqual(
			mode === 'live' ? ['/api/live?city=stm'] : [],
		);
		const questions = ports.engine.mock.calls.map(([request]) => {
			const question = new URL(request.url);
			question.searchParams.delete('from');
			question.searchParams.delete('to');
			question.searchParams.sort();
			return question.pathname + question.search;
		});
		expect(questions.sort()).toEqual(
			mode === 'live'
				? ['/v2/stm/feed-validation', '/v2/stm/live']
				: [
						'/v2/how-we-measure',
						'/v2/stm/data-health',
						'/v2/stm/feed-validation',
						'/v2/stm/gps-integrity',
						'/v2/stm/measure?group=day&measure=service_delivered',
						'/v2/stm/measure?measure=accessible_trips',
						'/v2/stm/measure?measure=feed_age_at_capture',
						'/v2/stm/measure?measure=live_trip_coverage',
						'/v2/stm/measure?measure=poll_success',
						'/v2/stm/measure?measure=prediction_error',
						'/v2/stm/measure?measure=punctuality',
						'/v2/stm/measure?measure=vehicle_field_completeness',
						'/v2/stm/missing-data',
					],
		);
	},
);

afterEach(() => vi.useRealTimers());

/** Loads Data health with the engine answering the feed audit as given. */
async function loadWithAudit(mode: 'live' | 'record', audit: () => Response | Promise<Response>) {
	vi.clearAllMocks();
	ports.engine.mockImplementation(async (request) =>
		new URL(request.url).pathname.endsWith('/feed-validation')
			? audit()
			: new Response(null, { status: 503, headers: { 'retry-after': '30' } }),
	);
	const url = new URL(
		`https://transit.yesid.dev/status?provider=stm&frameMode=${mode}&recordFrom=2026-11-11&recordTo=2026-11-14`,
	);
	const data = await load({
		url,
		request: new Request(url),
		fetch: vi.fn(async () => new Response(null, { status: 503 })),
		locals: {},
		parent: async () => ({
			providerId: 'stm',
			lang: 'en',
			provider: { inputs: { service_alerts: false }, alert_links: {} },
		}),
	} as unknown as Parameters<typeof load>[0]);
	if (!data) throw new Error('Expected Data health to load');
	return data;
}

it.each(['live', 'record'] as const)(
	'streams the published feed audit to Data health %s',
	async (mode) => {
		const validation = { ...feedValidationPayload(), city: 'stm' };
		const data = await loadWithAudit(mode, () => Response.json({ city: 'stm', validation }));
		expect(data.view).toBe(mode);
		// It always streams: the page is never held back for the audit.
		expect(data.feedValidation).toBeInstanceOf(Promise);
		const report = await data.feedValidation;
		expect(report).toMatchObject({ city: 'stm', service_date: '2026-12-05' });
		expect(report?.schedule.counts?.errors).toBe(21);
	},
);

it.each([
	['a city without an audit', () => Response.json({ city: 'stm', validation: null })],
	['an engine that is deploying', () => new Response(null, { status: 503 })],
	['an engine that does not know the question yet', () => new Response('{}', { status: 404 })],
	['an audit of another city', () => Response.json({ city: 'other', validation: null })],
	['an audit the page cannot read', () => Response.json({ city: 'stm', validation: { a: 1 } })],
	['an answer that is not JSON', () => new Response('<html>', { status: 200 })],
	[
		'a connection that fails',
		() => {
			throw new TypeError('fetch failed');
		},
	],
] as const)('loads Data health without an audit for %s', async (_, audit) => {
	for (const mode of ['live', 'record'] as const) {
		const data = await loadWithAudit(mode, audit);
		expect(data.view).toBe(mode);
		expect(await data.feedValidation).toBeNull();
	}
});

it('asks for no audit when the city is unknown', async () => {
	vi.clearAllMocks();
	const url = new URL('https://transit.yesid.dev/status?frameMode=live');
	const data = await load({
		url,
		request: new Request(url),
		fetch: vi.fn(),
		locals: {},
		parent: async () => ({ providerId: 'stm', lang: 'en', provider: null }),
	} as unknown as Parameters<typeof load>[0]);
	expect(data?.feedValidation).toBeNull();
	expect(ports.engine).not.toHaveBeenCalled();
});

it('reads the same last complete days as every other screen', async () => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	// 26 November in Montréal; the newest built day is 24 November.
	vi.setSystemTime(new Date('2026-11-26T15:00:00Z'));
	ports.engine.mockImplementation(
		async () => new Response(null, { status: 503, headers: { 'retry-after': '30' } }),
	);
	const url = new URL('https://transit.yesid.dev/status?provider=stm&frameMode=record');
	const data = await load({
		url,
		request: new Request(url),
		fetch: vi.fn(),
		locals: {},
		parent: async () => ({
			providerId: 'stm',
			lang: 'fr',
			provider: {
				timezone: 'America/Toronto',
				record_through: '2026-11-24',
				inputs: { service_alerts: true },
				alert_links: {},
			},
		}),
	} as unknown as Parameters<typeof load>[0]);
	if (data?.view !== 'record' || !data.record) throw new Error('Expected the Record view');
	await Promise.all([
		data.record.coverage,
		data.record.health,
		data.record.missingData,
		data.record.gpsIntegrity,
		data.record.accessibility,
		data.record.deliveryDays,
		data.record.alertEffects,
		...Object.values(data.record.scorecard),
	]);
	expect(data.record.period).toEqual({
		from: '2026-11-18',
		to: '2026-11-24',
	});
	const asked = ports.engine.mock.calls.map(([request]) => new URL(request.url));
	expect(asked.length).toBeGreaterThan(0);
	// The method catalogue and the feed audit are not about a period: the audit is the newest one.
	const undated = ['/v2/how-we-measure', '/v2/stm/feed-validation'];
	expect(asked.map(({ pathname }) => pathname)).toContain('/v2/stm/feed-validation');
	for (const question of asked.filter(({ pathname }) => !undated.includes(pathname)))
		expect([question.searchParams.get('from'), question.searchParams.get('to')]).toEqual([
			'2026-11-18',
			'2026-11-24',
		]);
	// A city whose alerts Transit collects also asks which effects its alerts state.
	expect(asked.some((question) => question.searchParams.get('group') === 'effect')).toBe(true);
});
