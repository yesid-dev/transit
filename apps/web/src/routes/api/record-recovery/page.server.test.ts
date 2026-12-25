import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from './+server.ts';

const engine = vi.hoisted(() => ({
	getRecordAnswer: vi.fn(async () => ({ kind: 'busy' })),
	getVehicleDayAnswers: vi.fn(),
	getDelayDistribution: vi.fn(async () => ({ kind: 'busy' })),
	getMeasure: vi.fn(async () => ({ kind: 'busy' })),
	getRanking: vi.fn(async () => ({ kind: 'busy' })),
	getScheduleEdition: vi.fn(async () => null),
	getCityCatalog: vi.fn(),
	getCachedVehicleIndex: vi.fn(async () => ({ kind: 'busy' })),
	query: vi.fn(async (): Promise<unknown> => ({ kind: 'busy' })),
}));
vi.mock('#lib/server/engine.ts', () => engine);

beforeEach(() => vi.clearAllMocks());

function ask(parameters: string) {
	const url = new URL(`https://test.invalid/api/record-recovery?${parameters}`);
	const request = new Request(url, { headers: { 'cf-connecting-ip': '192.0.2.1' } });
	return GET({ request, url, fetch: liveFetch } as unknown as Parameters<typeof GET>[0]);
}
const liveFetch = vi.fn(async () => new Response(null, { status: 503 }));

const scope = { city: 'demo', from: '2026-11-17', to: '2026-11-23', visitorIp: '192.0.2.1' };

it('re-reads only the selected Departure card and preserves its service day', async () => {
	const params = new URLSearchParams({
		...scope,
		screen: 'departure',
		id: JSON.stringify(['A/B', 1, '07:42:00']),
		page: 'day=2026-11-19',
		readings: 'sections.stops',
	});
	const response = await ask(params.toString());
	expect(await response.json()).toEqual({ 'sections.stops': { kind: 'busy' } });
	expect(engine.getRecordAnswer).toHaveBeenCalledExactlyOnceWith(
		{
			path: '/measure',
			parameters: {
				measure: 'punctuality',
				group: 'stop',
				line: 'A/B',
				direction: '1',
				departure: '07:42:00',
			},
		},
		{ ...scope, from: '2026-11-19', to: '2026-11-19' },
	);
});

it.each([
	['line', '41', { line: '41' }],
	['stop', 'S1', { stop: 'S1' }],
	['vehicle', '101', { vehicle: '101' }],
	['departure', JSON.stringify(['41', 1, '07:42:00']), { departure: '07:42:00', direction: 1 }],
])(
	'asks again whether a %s exists, and reloads its page only when it does',
	async (screen, id, key) => {
		const asked = new URLSearchParams({
			screen,
			id,
			city: 'demo',
			from: scope.from,
			to: scope.to,
			readings: 'identity',
		}).toString();
		const answer = (cells: unknown[]) =>
			({
				kind: 'answer',
				answer: { form: 'series', cells, evidence: { days_included: ['2026-11-18'] } },
			}) as never;
		const edition = { date: '2026-11-23', routes: [], stops: [] } as never;
		// A city with no live positions: only the record can know its vehicles.
		const inputs = { vehicle_positions: false, trip_updates: true };
		engine.getCityCatalog.mockResolvedValue({ providers: [{ id: 'demo', inputs }] });
		expect(await (await ask(asked)).json()).toEqual({ identity: { kind: 'busy' } });

		engine.getRecordAnswer.mockResolvedValueOnce(answer([{ key }]));
		expect(await (await ask(asked)).json()).toEqual({
			identity: { kind: 'answer', answer: { state: 'available', refresh: true } },
		});

		// Proven missing: the page says so where it stands.
		if (screen === 'line' || screen === 'stop')
			engine.getScheduleEdition.mockResolvedValueOnce(edition);
		engine.getRecordAnswer.mockResolvedValueOnce(answer([]));
		expect(await (await ask(asked)).json()).toEqual({
			identity: { kind: 'answer', answer: { state: 'missing' } },
		});

		engine.getCityCatalog.mockRejectedValueOnce(new Error('down'));
		expect(await (await ask(asked)).json()).toEqual({ identity: { kind: 'busy' } });
	},
);

const identityOf = async (id: string, screen: string, page = '') => {
	const parameters = { screen, id, page, city: 'demo', from: scope.from, to: scope.to };
	const asked = new URLSearchParams({ ...parameters, readings: 'identity' });
	return (await ask(asked.toString())).json();
};
const city = (published: boolean) => ({
	providers: [{ id: 'demo', inputs: { vehicle_positions: published, trip_updates: published } }],
});

it('asks again where a trip is, and loads its address again once that is known', async () => {
	engine.getCityCatalog.mockResolvedValueOnce(city(true));
	expect(await identityOf('T1', 'trip')).toEqual({ identity: { kind: 'busy' } });
	engine.getCityCatalog.mockResolvedValueOnce(city(false));
	expect(await identityOf('T1', 'trip')).toEqual({
		identity: { kind: 'answer', answer: { state: 'available', refresh: true } },
	});
});

it('asks the live reports again for a departure known only by its trip', async () => {
	engine.getCityCatalog.mockResolvedValueOnce(city(true));
	expect(await identityOf('trip', 'departure', 'trip=T1&frameMode=live')).toEqual({
		identity: { kind: 'busy' },
	});
	expect(engine.query).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ path: '/demo/live-trips', parameters: { trip: 'T1' } }),
		expect.anything(),
		'192.0.2.1',
		false,
		expect.any(AbortSignal),
	);
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('reads only the missing Vehicle readings with the original cut and visitor', async () => {
	const response = await ask(
		'screen=vehicle&city=demo&id=101&from=2026-11-17&to=2026-11-23&readings=days',
	);
	expect(await response.json()).toEqual({ days: { kind: 'busy' } });
	expect(engine.getVehicleDayAnswers).not.toHaveBeenCalled();
	expect(engine.getRecordAnswer).toHaveBeenCalledExactlyOnceWith(
		{ path: '/measure', parameters: { measure: 'vehicles', group: 'day', vehicle: '101' } },
		scope,
	);
});

it('asks again on a screen that only waited before: Network health', async () => {
	const response = await ask(
		'screen=network&city=demo&from=2026-11-17&to=2026-11-23&readings=crowding,delayDistribution',
	);
	expect(await response.json()).toEqual({
		crowding: { kind: 'busy' },
		delayDistribution: { kind: 'busy' },
	});
	expect(engine.getRecordAnswer).toHaveBeenCalledExactlyOnceWith(
		{ path: '/measure', parameters: { measure: 'crowding' } },
		scope,
	);
	expect(engine.getDelayDistribution).toHaveBeenCalledExactlyOnceWith(scope);
});

it('asks a Line’s delay bands on demand with its direction and the page’s filters', async () => {
	const page = 'direction=1&day_type=weekday';
	const response = await ask(
		`screen=line&city=demo&id=L1&from=2026-11-17&to=2026-11-23&readings=delayDistribution&page=${encodeURIComponent(page)}`,
	);
	expect(await response.json()).toEqual({ delayDistribution: { kind: 'busy' } });
	expect(engine.getDelayDistribution).toHaveBeenCalledExactlyOnceWith(
		{ ...scope, day_type: 'weekday' },
		{ line: 'L1', direction: '1' },
	);
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('asks a Stop’s delay bands on demand and nothing else', async () => {
	const response = await ask(
		'screen=stop&city=demo&id=S1&from=2026-11-17&to=2026-11-23&readings=delayDistribution',
	);
	expect(await response.json()).toEqual({ delayDistribution: { kind: 'busy' } });
	expect(engine.getDelayDistribution).toHaveBeenCalledExactlyOnceWith(scope, { stop: 'S1' });
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('never asks the delay bands when a Line or Stop asks its other readings again', async () => {
	await ask('screen=line&city=demo&id=L1&from=2026-11-17&to=2026-11-23&readings=sections.daily');
	await ask('screen=stop&city=demo&id=S1&from=2026-11-17&to=2026-11-23&readings=network');
	expect(engine.getDelayDistribution).not.toHaveBeenCalled();
});

it('keeps a Stop section in its place and asks the shared answer once', async () => {
	const response = await ask(
		'screen=stop&city=demo&id=S1&from=2026-11-17&to=2026-11-23&readings=sections.delay,network',
	);
	expect(await response.json()).toEqual({
		'sections.delay': { kind: 'busy' },
		network: { kind: 'busy' },
	});
	expect(engine.getRecordAnswer).toHaveBeenCalledTimes(2);
	expect(engine.getRecordAnswer).toHaveBeenCalledWith(
		{ path: '/measure', parameters: { measure: 'punctuality', stop: 'S1' } },
		scope,
		{ lead: true },
	);
});

it('brings the three stops’ names back with the Overview ranking', async () => {
	engine.getRanking.mockResolvedValueOnce({
		kind: 'answer',
		answer: { rows: [{ id: 'S2' }] },
	} as never);
	engine.getScheduleEdition.mockResolvedValueOnce({
		stops: [
			{ id: 'S1', name: 'One' },
			{ id: 'S2', name: 'Two' },
		],
	} as never);
	const response = await ask(
		'screen=overview&city=demo&from=2026-11-17&to=2026-11-23&readings=stops',
	);
	const body = await response.json();
	expect(body.directory).toEqual([{ id: 'S2', name: 'Two' }]);
	expect(engine.getRanking).toHaveBeenCalledTimes(1);
	expect(engine.getMeasure).not.toHaveBeenCalled();
});

it.each([
	'screen=atlas&city=demo&from=2026-11-17&to=2026-11-23&readings=a',
	'screen=line&city=demo&from=2026-11-17&to=2026-11-23&readings=crowding',
	'screen=network&city=demo&id=1&from=2026-11-17&to=2026-11-23&readings=crowding',
	'screen=network&city=demo&from=2026-11-17&to=2026-11-23&readings=a.b.c',
	'screen=network&city=Demo&from=2026-11-17&to=2026-11-23&readings=crowding',
	'screen=network&city=demo&from=2026-11-23&to=2026-11-17&readings=crowding',
])('refuses a malformed request: %s', async (parameters) => {
	expect((await ask(parameters)).status).toBe(400);
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});
