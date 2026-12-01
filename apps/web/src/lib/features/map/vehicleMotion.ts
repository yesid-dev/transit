import type { Vehicle, VehiclesFile, RouteFile } from '#lib/schemas/index.ts';
import type { FilterState } from '#lib/filters/index.ts';
import { toVehicleFeatures } from '#lib/components/map/index.ts';
import { inVehicleScope } from '#lib/components/map/vehicleLayer.ts';
import type { VehicleMotionController } from '#lib/components/map/motion/controller.ts';
import { createShapeCacheManager } from './mapShapeCache';
import { liveTimingFor } from '#lib/components/map/liveTiming.ts';

export { notReporting } from '#lib/components/map/vehicleProjection.ts';

export interface MotionIntent {
	preference: 'raw' | 'smooth';
	reducedMotion: boolean;
	ready: boolean;
	stale: boolean;
	ttlS?: number;
	sourceLagS?: number;
	stops?: readonly { id: string; lon: number; lat: number }[];
	filter?: FilterState;
}

export interface VehicleMotionFrame {
	readonly items: readonly Vehicle[];
	readonly tickKey: string | null;
	readonly stale: boolean;
	readonly motionKey: boolean;
	draw(
		controller: VehicleMotionController,
		filter: FilterState,
		alerts: ReadonlySet<string> | undefined,
		selected: string | null | undefined,
	): void;
}

// The map runtime owns the overlay lifetime; this module owns what it draws.
const stopCoordMaps = new WeakMap<
	readonly { id: string; lon: number; lat: number }[],
	Map<string, readonly [number, number]>
>();

function stopCoordsFor(
	stops: readonly { id: string; lon: number; lat: number }[] | undefined,
): Map<string, readonly [number, number]> | null {
	if (!stops?.length) return null;
	let cached = stopCoordMaps.get(stops);
	if (!cached) {
		cached = new Map(stops.map((stop) => [stop.id, [stop.lon, stop.lat] as const]));
		stopCoordMaps.set(stops, cached);
	}
	return cached;
}

export function createVehicleMotion(
	getRoutes: (ids: readonly string[]) => Promise<(RouteFile | null)[]>,
	clock: { now(): number; continuous(): number },
) {
	const shapes = createShapeCacheManager(getRoutes);
	return {
		remember: shapes.remember,
		read(snapshot: VehiclesFile | null | undefined, intent: MotionIntent): VehicleMotionFrame {
			const timing = liveTimingFor({
				files: { live: { ttl_s: intent.ttlS, source_lag_s: intent.sourceLagS } },
			});
			const items = snapshot?.vehicles ?? [];
			const filter = intent.filter;
			if (intent.preference === 'smooth') {
				shapes.prefetch(
					filter ? items.filter((vehicle) => inVehicleScope(vehicle, filter)) : items,
				);
			}
			const animate = intent.preference === 'smooth' && !intent.reducedMotion && intent.ready;
			const byId = animate ? new Map(items.map((vehicle) => [vehicle.id, vehicle])) : null;
			const stops = animate ? stopCoordsFor(intent.stops) : null;
			return {
				items,
				tickKey: snapshot?.generated_utc ?? null,
				stale: intent.stale,
				motionKey: animate,
				draw(controller, filter, alerts, selected) {
					const serverNow = clock.now();
					controller.set(
						toVehicleFeatures(items, filter, alerts, selected, {
							serverNow,
							staleCutoffS: timing.staleCutoffS,
						}),
						{
							tickKey: snapshot?.generated_utc ?? null,
							stale: intent.stale,
							animate,
							shapeFor: animate ? shapes.shapeFor : undefined,
							subscribeShapes: animate ? shapes.subscribe : undefined,
							serverNowFn: clock.continuous,
							fixFor: byId
								? (id) => {
										const vehicle = byId.get(id);
										return vehicle
											? {
													reportedUtc: vehicle.reported_utc,
													updatedUtc: vehicle.updated_utc,
													speedMps: vehicle.speed_kmh != null ? vehicle.speed_kmh / 3.6 : null,
													horizon: timing.horizonS,
													cutoff: timing.staleCutoffS,
													nextStop:
														vehicle.next_stop_lon != null && vehicle.next_stop_lat != null
															? [vehicle.next_stop_lon, vehicle.next_stop_lat]
															: vehicle.next_stop
																? (stops?.get(vehicle.next_stop) ?? null)
																: null,
												}
											: null;
									}
								: undefined,
						},
					);
				},
			};
		},
	};
}
