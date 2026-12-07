import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from './+server';
import { isNearbyStopsIndex, isStopSearchResult } from '#lib/features/stops/stopsAnswers.ts';

const { getCityCatalog, getScheduleEdition, getFinderSeries } = vi.hoisted(() => ({
	getCityCatalog: vi.fn(),
	getScheduleEdition: vi.fn(),
	getFinderSeries: vi.fn(),
}));
vi.mock('#lib/server/engine.ts', () => ({
	getCityCatalog,
	getScheduleEdition,
	getFinderSeries,
}));

const provider = {
	id: 'stm',
	timezone: 'America/Toronto',
	record_through: '2026-11-24',
	labels: {
		en: { city: 'Montreal', operator: 'STM' },
		fr: { city: 'Montreal', operator: 'STM' },
	},
	bounds: null,
	alert_links: {},
	inputs: {},
	lines_without_live_data: [],
};
const catalog = { default_provider: 'stm', providers: [provider] };
const edition = {
	date: '2026-11-24',
	routes: [{ id: '51', short: '51', long: 'Edouard-Montpetit', type: 3 }],
	stops: [
		{ id: 'S1', code: '50110', name: 'Station Laurier', lat: 45.5, lon: -73.6, routes: ['51'] },
	],
};

function request(search: string) {
	const url = new URL(`https://transit.yesid.dev/api/stops/slim?${search}`);
	return GET({ url, request: new Request(url) } as Parameters<typeof GET>[0]);
}

beforeEach(() => {
	getCityCatalog.mockReset().mockResolvedValue(catalog);
	getScheduleEdition.mockReset().mockResolvedValue(edition);
	getFinderSeries.mockReset().mockResolvedValue({ kind: 'unreachable' });
});

it('rejects invalid or repeated provider IDs', async () => {
	expect((await request('provider=BAD!')).status).toBe(400);
	expect((await request('provider=stm&provider=octranspo')).status).toBe(400);
	expect(getCityCatalog).not.toHaveBeenCalled();
	expect(getScheduleEdition).not.toHaveBeenCalled();
});

it('fetches catalog and schedule edition in parallel for details=search when provider is given', async () => {
	const pendingCatalog = Promise.withResolvers<typeof catalog>();
	getCityCatalog.mockReturnValueOnce(pendingCatalog.promise);

	const pending = request('provider=stm&details=search&recordFrom=2026-11-18&recordTo=2026-11-24');
	expect(getCityCatalog).toHaveBeenCalledTimes(1);
	expect(getScheduleEdition).toHaveBeenCalledTimes(1);
	pendingCatalog.resolve(catalog);

	const response = await pending;
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('no-store');
	const body = await response.json();
	expect(body.listing.rows).toHaveLength(1);
});

it('fetches the readings without waiting for the schedule edition for details=record', async () => {
	const pendingEdition = Promise.withResolvers<typeof edition>();
	getScheduleEdition.mockReturnValueOnce(pendingEdition.promise);

	const pending = request('provider=stm&details=record&recordFrom=2026-11-18&recordTo=2026-11-24');
	// The edition starts with the catalog; the readings start once the catalog names the city.
	expect(getScheduleEdition).toHaveBeenCalledTimes(1);
	expect(getCityCatalog).toHaveBeenCalledTimes(1);
	await vi.waitFor(() => expect(getFinderSeries).toHaveBeenCalledTimes(1));
	pendingEdition.resolve(edition);

	const response = await pending;
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.stops[0]).toMatchObject({ id: 'S1', routeIds: ['51'], lineCodes: ['51'] });
});

it('asks no reading for nearby stops in a city with no full day', async () => {
	getCityCatalog.mockResolvedValue({
		default_provider: 'stm',
		providers: [{ ...provider, record_from: '2026-12-05', record_through: null }],
	});
	for (const search of ['provider=stm&details=record', 'details=record']) {
		const response = await request(search);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(isNearbyStopsIndex(body)).toBe(true);
		expect(body.stops[0]).not.toHaveProperty('reading');
	}
	expect(getFinderSeries).not.toHaveBeenCalled();
});

it('reads nearby stops of a recorded city up to its last full day', async () => {
	expect((await request('provider=stm&details=record')).status).toBe(200);
	expect(getFinderSeries).toHaveBeenCalledTimes(1);
	expect(getFinderSeries.mock.calls[0]?.[1]).toMatchObject({
		city: 'stm',
		from: '2026-11-18',
		to: '2026-11-24',
	});
});

it('reads nothing for nearby stops in a city the catalog does not name', async () => {
	expect((await request('provider=elsewhere&details=record')).status).toBe(400);
	expect(getFinderSeries).not.toHaveBeenCalled();
});

it('answers in the shapes the Stops page accepts, and an error body does not pass', async () => {
	const period = `provider=${provider.id}&recordFrom=2026-11-18&recordTo=2026-11-24`;
	const search = await (await request(`${period}&details=search`)).json();
	const nearby = await (await request(`${period}&details=record`)).json();
	expect(isStopSearchResult(search)).toBe(true);
	expect(isNearbyStopsIndex(nearby)).toBe(true);
	const failed = await (await request('provider=BAD!')).json();
	expect(isStopSearchResult(failed)).toBe(false);
	expect(isNearbyStopsIndex(failed)).toBe(false);
});
