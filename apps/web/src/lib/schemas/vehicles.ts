import { z } from 'zod';
import {
	VehicleSchema as PublishedVehicleSchema,
	VehiclesFileSchema as PublishedVehiclesFileSchema,
} from './generated/live_vehicles';

import { LiveStatusCodeSchema } from './types';

export const VehicleSchema = PublishedVehicleSchema.extend({
	direction_id: z.int().nonnegative().nullable().optional(),
	// GTFS route_type of the vehicle's line; older publications omit it.
	route_type: z.int().nonnegative().nullable().optional(),
	// Optional rider-facing display label when distinct from vehicle id; older snapshots omit it.
	label: z.string().nullable().optional(),
	// Room-on-board states outside the five occupancy levels (GTFS-RT codes 6, 7 and 8).
	occupancy_state: z.enum(['not_accepting', 'no_data', 'not_boardable']).nullable().optional(),
	// GTFS-RT occupancy_percentage, when the feed gives a share instead of (or with) a level.
	occupancy_percentage: z.int().nonnegative().nullable().optional(),
});
export const VehiclesFileSchema = PublishedVehiclesFileSchema.extend({
	vehicles: z.array(VehicleSchema),
});
export const LiveVehicleSchema = VehicleSchema.extend({ status: LiveStatusCodeSchema });
export type Vehicle = z.infer<typeof LiveVehicleSchema>;
export const LiveVehiclesFileSchema = VehiclesFileSchema.extend({
	vehicles: z.array(LiveVehicleSchema),
});
export type VehiclesFile = z.infer<typeof LiveVehiclesFileSchema>;
