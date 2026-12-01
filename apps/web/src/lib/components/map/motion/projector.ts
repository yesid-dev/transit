import type { VehicleFeature } from '../vehicleLayer';
import { type Coord, walkAlong } from '../polyline';
import { fixAgeS, projectVehicle, type ProjectVehicleResult } from '../vehicleProjection';

export const BLEND_MS = 1500;
export const MIN_RENDER_INTERVAL_MS = 1000 / 30;

function roundCoordinate(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}

function normalizeBearing(value: number): number {
	return ((value % 360) + 360) % 360;
}

function blendBearing(from: number, to: number, t: number): number {
	const delta = ((to - from + 540) % 360) - 180;
	return Math.round(normalizeBearing(from + delta * t));
}

export function power1Out(t: number): number {
	const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
	return 1 - (1 - u) * (1 - u);
}

export interface VehicleFix {
	reportedUtc: string | null | undefined;
	updatedUtc: string;
	speedMps: number | null;
	horizon?: number;
	cutoff?: number;
	nextStop?: Coord | null;
}

export type FixResolver = (id: string) => VehicleFix | null;

export type ShapeResolver = (feature: VehicleFeature) => readonly Coord[] | null;

export interface BlendState {
	fromCoord: Coord;
	fromBearing: number;
	startMs: number;
	fromS?: number;
	activation?: boolean;
}

export interface VehicleEntry {
	feature: VehicleFeature;
	fix: VehicleFix | null;
	drawnS?: number;
}

export type { ProjectionInvariants } from '../vehicleProjection';
import type { ProjectionInvariants } from '../vehicleProjection';

export function projectEntry(
	entry: VehicleEntry,
	serverNow: number,
	nowMs: number,
	shapeFor: ShapeResolver | undefined,
	blend: BlendState | undefined,
	invariants?: ProjectionInvariants,
): { feature: VehicleFeature; result: ProjectVehicleResult } {
	const { feature, fix } = entry;
	const coord = feature.geometry.coordinates as Coord;
	const result = projectVehicle({
		coord,
		shape: invariants?.shape ?? shapeFor?.(feature) ?? null,
		invariants,
		horizon: fix?.horizon,
		cutoff: fix?.cutoff,
		nextStop: fix?.nextStop,
		speedMps: fix?.speedMps ?? null,
		ageS: invariants
			? fix && !Number.isNaN(invariants.fixEpochMs)
				? Math.max(0, (serverNow - invariants.fixEpochMs) / 1000)
				: Infinity
			: fix
				? fixAgeS(fix.reportedUtc, fix.updatedUtc, serverNow)
				: Infinity,
		bearing: feature.properties.bearing,
	});

	let lon = result.coord[0];
	let lat = result.coord[1];
	let bearing = Math.round(normalizeBearing(result.bearing));
	if (invariants && (result.s != null || entry.drawnS != null) && !result.stale) {
		const targetS = result.s ?? invariants.s0;
		const e = blend ? power1Out((nowMs - blend.startMs) / BLEND_MS) : 1;
		const s = Math.max(
			entry.drawnS ?? 0,
			blend?.fromS != null ? blend.fromS + Math.max(0, targetS - blend.fromS) * e : targetS,
		);
		entry.drawnS = s;
		const sample = walkAlong(invariants.shape, s, invariants.lengths, invariants.shape[0]?.[1])!;
		lon = sample.coord[0];
		lat = sample.coord[1];
		bearing = Math.round(sample.bearing);
	}

	if (blend && blend.fromS == null) {
		const e = power1Out((nowMs - blend.startMs) / BLEND_MS);
		lon = blend.fromCoord[0] + (lon - blend.fromCoord[0]) * e;
		lat = blend.fromCoord[1] + (lat - blend.fromCoord[1]) * e;
		bearing = blendBearing(blend.fromBearing, bearing, e);
	}

	return {
		feature: {
			...feature,
			geometry: { type: 'Point', coordinates: [roundCoordinate(lon), roundCoordinate(lat)] },
			properties: { ...feature.properties, bearing, stale: result.stale ? 1 : 0 },
		},
		result,
	};
}
