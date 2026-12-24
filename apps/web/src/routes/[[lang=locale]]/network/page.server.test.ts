import { expect, it, vi } from 'vitest';
import providers from '../../../../e2e/providers.json';
import { WHOLE_POSTER } from '#lib/features/mapEntry/posterProjection.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { rememberRequestEdition } from '#lib/server/timetable.ts';
import { defined } from '../../../tests/defined.ts';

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

import { GET as live } from '../../api/live/+server';
import { load } from './+page.server';

it.each(['live', 'record'] as const)(
	'serves Network %s without the old snapshots bucket or /v1',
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
			return new Response(null, { status: 503 });
		});
		const url = new URL(
			`https://transit.yesid.dev/network?provider=stm&frameMode=${mode}&recordFrom=2026-11-08&recordTo=2026-11-14`,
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
				provider: { inputs: { vehicle_positions: true } },
				v1: { manifest: { provider: 'stm' } },
			}),
		} as unknown as Parameters<typeof load>[0]);
		expect(data?.view).toBe(mode);
		if (data?.view === 'live')
			expect(await data.capture).toMatchObject({ city: 'stm', version: 2 });
		if (data?.view === 'record' && data.networkRecord)
			await Promise.all(Object.values(data.networkRecord));
		expect(ports.bucket).not.toHaveBeenCalled();
		expect(ports.legacy).not.toHaveBeenCalled();
		expect(appFetch.mock.calls.map(([input]) => String(input))).toEqual(
			mode === 'live' ? ['/api/live?city=stm'] : [],
		);
		const urls = ports.engine.mock.calls.map(([request]) => new URL(request.url));
		expect(urls.map(({ pathname }) => pathname)).toEqual(
			mode === 'live' ? ['/v2/stm/live'] : Array(8).fill('/v2/stm/measure'),
		);
		if (mode === 'record')
			expect(
				urls.filter((request) => request.searchParams.get('measure') === 'delay_distribution'),
			).toHaveLength(1);
	},
);

it.each(['live', 'record'] as const)(
	'frames the city picture from the layout timetable in Network %s',
	async (mode) => {
		ports.engine.mockResolvedValue(new Response(null, { status: 503 }));
		const provider = defined(providers.providers[0]);
		const url = new URL(
			`https://transit.yesid.dev/network?provider=${provider.id}&frameMode=${mode}`,
		);
		const request = new Request(url);
		rememberRequestEdition(request, {
			date: '2026-11-14',
			routes: [],
			stops: Array.from({ length: 60 }, (_, i) => ({
				id: `S${i}`,
				name: `Stop ${i}`,
				lon: -75.7 + i / 1000,
				lat: 45.4 + i / 2000,
			})),
		} as unknown as ScheduleEdition);
		const data = await load({
			url,
			request,
			fetch: vi.fn(async () => new Response(null, { status: 503 })),
			locals: {},
			parent: async () => ({
				providerId: provider.id,
				provider: { ...provider, bounds: provider.max_bounds },
			}),
		} as unknown as Parameters<typeof load>[0]);
		expect(data?.mapPicture?.posters.light).toMatch(/-light-mobile-/u);
		expect(data?.mapPicture?.frame).not.toEqual(WHOLE_POSTER);
	},
);
