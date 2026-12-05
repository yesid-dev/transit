import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from './+server';

const engine = vi.hoisted(() => ({
	getCaptureResponse: vi.fn<(city: string) => Promise<Response | null>>(),
	getScheduleEdition: vi.fn<(city: string) => Promise<unknown>>(),
}));
vi.mock('#lib/server/engine.ts', () => engine);

const stamp = new Date().toISOString();
const feed = {
	family: 'vehicle_positions',
	captured_at: stamp,
	source_at: stamp,
	fresh_for_seconds: 60,
	source_lag_seconds: 0,
	read_failed: false,
};
const vehicle = (id: string, route: string | null, routeType?: number | null) => ({
	id,
	vehicle_id: id,
	trip_id: null,
	start_date: null,
	start_time: null,
	route_id: route,
	direction_id: null,
	latitude: 45.5,
	longitude: -73.6,
	bearing: null,
	speed_mps: null,
	stop_id: null,
	stop_sequence: null,
	status: null,
	occupancy: null,
	occupancy_percentage: null,
	observed_at: stamp,
	delay: null,
	route_type: routeType,
});
const capture = {
	version: 2,
	city: 'stm',
	published_at: stamp,
	stable_vehicle_ids: true,
	feeds: { vehicles: feed },
	vehicle_positions: [vehicle('1', '24', 3), vehicle('2', '51', 3), vehicle('3', '1', 1)],
	alerts: null,
	scheduled_now: 5,
	non_responding: 1,
	cancelled_now: 0,
	by_route_type: {
		'1': { scheduled_now: 1, non_responding: 0, cancelled_now: 0 },
		'3': { scheduled_now: 4, non_responding: 1, cancelled_now: 0 },
	},
};

function get(query: string) {
	const url = new URL(`/api/live-summary?${query}`, 'https://transit.example');
	return GET({ url, request: new Request(url) } as Parameters<typeof GET>[0]);
}

beforeEach(() => {
	engine.getCaptureResponse.mockReset();
	engine.getCaptureResponse.mockImplementation(async () => Response.json(capture));
	engine.getScheduleEdition.mockReset();
	engine.getScheduleEdition.mockResolvedValue(null);
});

// A publication from before per-vehicle types: vehicles carry no route_type.
const olderCapture = {
	...capture,
	vehicle_positions: [vehicle('1', '24'), vehicle('2', '51'), vehicle('3', '1')],
};

it('types an older publication from the schedule when a vehicle type is chosen', async () => {
	engine.getCaptureResponse.mockImplementation(async () => Response.json(olderCapture));
	engine.getScheduleEdition.mockResolvedValue({
		routes: [
			{ id: '24', type: 3 },
			{ id: '51', type: 3 },
			{ id: '1', type: 1 },
		],
	});
	const bus = await get('city=stm&route_type=3');
	expect(bus.status).toBe(200);
	expect((await bus.json()).network.vehicles_in_service).toBe(2);
	expect(engine.getScheduleEdition).toHaveBeenCalledWith('stm', null, expect.any(AbortSignal));
});

it('says an older publication is unavailable by type when the schedule is missing', async () => {
	engine.getCaptureResponse.mockImplementation(async () => Response.json(olderCapture));
	const bus = await get('city=stm&route_type=3');
	expect(bus.status).toBe(503);
	expect(await bus.json()).toEqual({ state: 'unavailable' });
	// The whole network needs no types.
	const all = await get('city=stm');
	expect(all.status).toBe(200);
	expect((await all.json()).network.vehicles_in_service).toBe(3);
});

it('reads no schedule when the publication types its vehicles', async () => {
	await get('city=stm&route_type=3');
	expect(engine.getScheduleEdition).not.toHaveBeenCalled();
});

it('ignores unassigned deadheading vehicles with null route_id and route_type', async () => {
	const withDeadhead = {
		...capture,
		vehicle_positions: [...capture.vehicle_positions, vehicle('deadhead', null, null)],
	};
	engine.getCaptureResponse.mockImplementation(async () => Response.json(withDeadhead));
	const bus = await get('city=stm&route_type=3');
	expect(bus.status).toBe(200);
	expect((await bus.json()).network.vehicles_in_service).toBe(2);
	expect(engine.getScheduleEdition).not.toHaveBeenCalled();
});

it('narrows the Live now summary to the chosen vehicle type', async () => {
	const all = await (await get('city=stm')).json();
	expect(all.network.vehicles_in_service).toBe(3);
	const metro = await get('city=stm&route_type=1');
	expect(metro.status).toBe(200);
	const body = await metro.json();
	expect(body.network.vehicles_in_service).toBe(1);
	expect(body.network.scheduled_now).toBe(1);
});

it.each([
	'city=stm&route_type=bus',
	'city=stm&route_type=99',
	'city=stm&route_type=1&route_type=3',
])('refuses an invalid vehicle type (%s)', async (query) => {
	const response = await get(query);
	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({ state: 'invalid_route_type' });
	expect(engine.getCaptureResponse).not.toHaveBeenCalled();
});

it.each(['city=stm&other=1', 'city=stm&city=sto', 'route_type=3'])(
	'still refuses other parameters (%s)',
	async (query) => {
		const response = await get(query);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ state: 'invalid_city' });
	},
);
