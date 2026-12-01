import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from './+server';

const { getSearchIndex, getScheduleEdition } = vi.hoisted(() => ({
	getSearchIndex: vi.fn(),
	getScheduleEdition: vi.fn(),
}));
vi.mock('#lib/server/engine.ts', () => ({ getSearchIndex, getScheduleEdition }));

const url = new URL('https://transit.test/api/search-index?city=demo');
const event = { url, request: new Request(url) } as Parameters<typeof GET>[0];
const answer = { schedule: null, vehicles: null, vehicle_state: 'not_tracked' };

beforeEach(() => {
	getSearchIndex.mockReset();
	getScheduleEdition.mockResolvedValue(null);
});

it('lets the browser reuse a checked index for five minutes, including the last copy', async () => {
	getSearchIndex.mockResolvedValue({ kind: 'answer', lastGood: true, answer });
	const response = await GET(event);
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('private, max-age=300');
	await expect(response.json()).resolves.toEqual(answer);
});

it('does not cache an unavailable index', async () => {
	getSearchIndex.mockResolvedValue({ kind: 'busy' });
	const response = await GET(event);
	expect(response.status).toBe(503);
	expect(response.headers.get('cache-control')).toBeNull();
});

it('attaches computed line patterns when schedule dates match and rejects invalid cities', async () => {
	const edition = {
		date: '2026-11-25',
		routes: [{ id: '51', short: '51', long: 'Edouard-Montpetit', type: 3 }],
		stops: [
			{ id: 'S1', name: 'Station Laurier', lat: 45.5, lon: -73.6 },
			{ id: 'S2', name: 'Station Snowdon', lat: 45.48, lon: -73.62 },
		],
		route_directions: {
			'51': [
				{
					dir: 0,
					headsign: 'Est',
					stops: [
						{ id: 'S2', seq: 1 },
						{ id: 'S1', seq: 2 },
					],
				},
				{
					dir: 1,
					headsign: 'Ouest',
					stops: [
						{ id: 'S1', seq: 1 },
						{ id: 'S2', seq: 2 },
					],
				},
			],
		},
	};
	getSearchIndex.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			...answer,
			schedule: { date: '2026-11-25', routes: edition.routes, stops: edition.stops },
		},
	});
	getScheduleEdition.mockResolvedValueOnce(edition);
	const ok = await GET(event);
	expect(ok.status).toBe(200);
	const body = await ok.json();
	expect(body.patterns['51']).toEqual({
		ends: ['Station Snowdon', 'Station Laurier'],
		termini: { est: 'Station Laurier', ouest: 'Station Snowdon' },
	});

	const badUrl = new URL('https://transit.test/api/search-index?city=BAD!');
	const bad = await GET({ url: badUrl, request: new Request(badUrl) } as Parameters<typeof GET>[0]);
	expect(bad.status).toBe(400);
});
