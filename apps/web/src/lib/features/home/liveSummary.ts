import { z } from 'zod';
import {
	captureAlertsMeta,
	captureNetwork,
	captureVehicles,
	vehicleRouteType,
} from '#lib/live/captureProjection.ts';
import { captureFeedSchema, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { AlertsFileSchema } from '#lib/schemas/alerts.ts';
import { LiveNetworkFileSchema } from '#lib/schemas/network.ts';
import { liveNoticeCount } from '../alerts/alertCards.ts';
import { lateLines } from './overviewRecord.ts';

const evidence = {
	captureFeed: captureFeedSchema.optional(),
	capturePublishedAt: z.string().nullable().optional(),
	captureRevision: z.string().optional(),
};

const lateLine = z.object({
	id: z.string(),
	late: z.int().nonnegative(),
	total: z.int().positive(),
});

/**
 * What the Overview's Live now card reads from a live capture: the network reading with its
 * three late lines, and the count of notices in effect now. The vehicle positions and the alert texts stay on
 * the server. The browser checks the same shapes the full capture's readings have.
 */
export const liveSummarySchema = z.object({
	version: z.literal(1),
	city: z.string(),
	network: LiveNetworkFileSchema.extend({ ...evidence, late_lines: z.array(lateLine) }),
	alerts: AlertsFileSchema.extend({
		...evidence,
		alerts: z.array(z.never()),
		alert_count: z.int().nonnegative(),
	}).nullable(),
});

export type LiveSummary = z.infer<typeof liveSummarySchema>;
export type LateLine = z.infer<typeof lateLine>;

/** Alerts metadata and active notice count directly from the language-keyed capture alerts. */
export function liveAlertsSummary(
	snapshot: CaptureSnapshot,
	now: number,
): NonNullable<LiveSummary['alerts']> {
	return {
		...captureAlertsMeta(snapshot, now),
		alerts: [],
		alert_count: liveNoticeCount(snapshot.alerts ?? [], now),
	};
}

/**
 * The summary, worked out with the same projections the full capture goes through. With a
 * vehicle type (the rail's Mode), the network reading and late lines count only that type.
 */
export function liveSummary(
	snapshot: CaptureSnapshot,
	now: number,
	routeType?: number,
	/** Each line's vehicle type, for publications older than the per-vehicle `route_type`. */
	routeTypesById?: ReadonlyMap<string, number | null | undefined>,
): LiveSummary {
	const projected = captureVehicles(snapshot, now);
	const network = captureNetwork(snapshot, now, projected, { routeType, routeTypesById });
	const vehicles =
		routeType === undefined
			? projected.vehicles
			: projected.vehicles.filter(
					(vehicle) => vehicleRouteType(vehicle, routeTypesById) === routeType,
				);
	let alerts: LiveSummary['alerts'] = null;
	try {
		// The notices in effect now, as Service alerts counts them live, not every published copy.
		alerts = liveAlertsSummary(snapshot, now);
	} catch {
		// No live alerts feed in this capture: the card reads it as unavailable, as before.
	}
	return {
		version: 1,
		city: snapshot.city,
		network: { ...network, late_lines: lateLines(vehicles) },
		alerts,
	};
}
