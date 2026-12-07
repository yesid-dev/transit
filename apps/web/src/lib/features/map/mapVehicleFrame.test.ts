import { describe, expect, it } from 'vitest';
import { VEHICLE_FRAME_MIN_VEHICLES, vehicleFrame } from './mapVehicleFrame';

const service = [-74, 45.3, -73.3, 45.8] as const;

function grid(
	count: number,
	[west, south, east, north]: readonly [number, number, number, number],
) {
	return Array.from({ length: count }, (_, index) => ({
		lon: west + ((east - west) * (index % 10)) / 9,
		lat:
			south + ((north - south) * Math.floor(index / 10)) / Math.max(1, Math.ceil(count / 10) - 1),
	}));
}

describe('vehicle frame', () => {
	it('frames where the vehicles are inside a wider service area', () => {
		const frame = vehicleFrame(grid(60, [-73.75, 45.45, -73.5, 45.6]), service);
		expect(frame).not.toBeNull();
		const [w, s, e, n] = frame!;
		expect(w).toBeCloseTo(-73.75, 1);
		expect(e).toBeCloseTo(-73.5, 1);
		expect(s).toBeGreaterThanOrEqual(45.44);
		expect(n).toBeLessThanOrEqual(45.61);
	});

	it('keeps the service area with too few vehicles', () => {
		expect(
			vehicleFrame(grid(VEHICLE_FRAME_MIN_VEHICLES - 1, [-73.7, 45.5, -73.6, 45.55]), service),
		).toBeNull();
	});

	it('keeps the service area when the vehicles already cover most of it', () => {
		expect(vehicleFrame(grid(100, service), service)).toBeNull();
	});

	it('ignores a stray vehicle far from the rest', () => {
		const vehicles = [...grid(99, [-73.7, 45.5, -73.55, 45.6]), { lon: -73.95, lat: 45.75 }];
		const [w, , , n] = vehicleFrame(vehicles, service)!;
		expect(w).toBeGreaterThan(-73.8);
		expect(n).toBeLessThan(45.7);
	});

	it('never frames tighter than a third of the service span', () => {
		const [w, s, e, n] = vehicleFrame(grid(40, [-73.6, 45.5, -73.59, 45.51]), service)!;
		expect(e - w).toBeCloseTo(0.7 * 0.3, 5);
		expect(n - s).toBeCloseTo(0.5 * 0.3, 5);
		expect(w).toBeGreaterThanOrEqual(-74);
		expect(e).toBeLessThanOrEqual(-73.3);
	});
});
