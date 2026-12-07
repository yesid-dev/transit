import { z } from 'zod';
import type {
	BlockId,
	CityId,
	LineId,
	StopId,
	TripId,
	VehicleId,
} from '../../../../../contracts/v2.ts';

export type { BlockId, CityId, LineId, StopId, TripId, VehicleId };

export const brandedId = <B extends string>(
	schema: z.ZodString = z.string(),
): z.ZodType<B, string> => schema as unknown as z.ZodType<B, string>;

export const cityIdSchema = (schema?: z.ZodString) => brandedId<CityId>(schema);
export const lineIdSchema = (schema?: z.ZodString) => brandedId<LineId>(schema);
export const stopIdSchema = (schema?: z.ZodString) => brandedId<StopId>(schema);
export const tripIdSchema = (schema?: z.ZodString) => brandedId<TripId>(schema);
export const vehicleIdSchema = (schema?: z.ZodString) => brandedId<VehicleId>(schema);
export const blockIdSchema = (schema?: z.ZodString) => brandedId<BlockId>(schema);

export const StatusCodeSchema = z.enum(['early', 'on_time', 'late', 'severe', 'unknown']);
// The published snapshot vocabulary is frozen. Live uses the capture projection's four statuses.
export const LiveStatusCodeSchema = StatusCodeSchema.exclude(['severe']);
export type StatusCode = z.infer<typeof LiveStatusCodeSchema>;

export const OccupancyCodeSchema = z.enum(['empty', 'many_seats', 'few_seats', 'standing', 'full']);
export type OccupancyCode = z.infer<typeof OccupancyCodeSchema>;

export const SeverityCodeSchema = z.enum(['critical', 'high', 'watch']);
export type SeverityCode = z.infer<typeof SeverityCodeSchema>;

export const GrainSchema = z.enum(['live', 'day', 'week', 'month']);
export type Grain = z.infer<typeof GrainSchema>;

export const STATUS_CODES = LiveStatusCodeSchema.options;
export const OCCUPANCY_CODES = OccupancyCodeSchema.options;
export const SEVERITY_CODES = SeverityCodeSchema.options;
export const GRAINS = GrainSchema.options;

declare const IsoUtcBrand: unique symbol;

export type IsoUtc = string & { readonly [IsoUtcBrand]: true };

export const isoUtc = (): z.ZodType<IsoUtc> =>
	z
		.string()
		.min(1)
		.transform((s) => s as IsoUtc);

export const payloadEnvelopeFields = () => ({
	schema_version: z.number().int().optional(),
	methodology_version: z.string().nullable().optional(),
	publish_generation_id: z.string().nullable().optional(),
});

export type { Manifest } from './manifest';
