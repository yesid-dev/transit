import { liveReader } from '#lib/live/adapter/index.ts';
import { captureNetwork, captureVehicles, vehicleRouteType } from '#lib/live/captureProjection.ts';
import { fetchCaptureSnapshot, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { getV1Runtime } from '#lib/live/runtime.ts';
import { providerOf } from '#lib/live/adapter/liveTransport.core.ts';
import { DEFAULT_LIVE_TTL_S } from '#lib/live/freshness.ts';
import { livePollDelayMs } from '#lib/live/polling.ts';
import { noteServerTime } from '#lib/live/serverTime.ts';
import type { LiveReadContext, LiveReader } from '#lib/live/store.svelte.ts';
import {
	liveAlertsSummary,
	liveSummarySchema,
	type LateLine,
	type LiveSummary,
} from './liveSummary.ts';
import { lateLines } from './overviewRecord.ts';

async function fetchSummary(context: LiveReadContext, routeType?: number): Promise<LiveSummary> {
	const city = providerOf({ manifest: context.manifest });
	const query = new URLSearchParams({ city });
	if (routeType !== undefined) query.set('route_type', String(routeType));
	const response = await fetch(`/api/live-summary?${query}`, {
		signal: context.signal,
		cache: context.requestCache,
	});
	if (!response.ok) throw new Error('Live summary unavailable');
	noteServerTime(response);
	const ttlMs = Math.max(1, context.manifest.files.live.ttl_s ?? DEFAULT_LIVE_TTL_S) * 1000;
	context.onPollDelayMs?.(livePollDelayMs(response.headers, ttlMs));
	const summary = liveSummarySchema.parse(await response.json());
	if (summary.city !== city) throw new Error('Live summary belongs to another city');
	return summary;
}

/** The late lines the summary carries, or none while it has not arrived. */
export function summaryLateLines(network: unknown): LateLine[] {
	const lines = (network as { late_lines?: LateLine[] } | null | undefined)?.late_lines;
	return Array.isArray(lines) ? lines : [];
}

/** The count of alerts the summary carries, or the length of a full alerts list. */
export function summaryAlertCount(alerts: { alerts: readonly unknown[] } | null | undefined) {
	if (!alerts) return undefined;
	const count = (alerts as { alert_count?: number }).alert_count;
	return typeof count === 'number' ? count : alerts.alerts.length;
}

/**
 * The Overview's Live now card reads the light summary. When the summary is missing (an older
 * worker, a failed read), it reads the full capture and works out the same figures from it.
 * With a vehicle type (the rail's Mode), every figure counts only that type; `routeTypesById`
 * places vehicles of a capture published before vehicles carried their own type.
 */
export function liveSummaryReaderFor(
	routeType?: number,
	routeTypesById?: ReadonlyMap<string, number | null | undefined>,
): LiveReader {
	// One summary per poll: the store asks each family with the same abort signal.
	const byPoll = new WeakMap<AbortSignal, Promise<LiveSummary>>();
	const fallbackByPoll = new WeakMap<AbortSignal, Promise<CaptureSnapshot>>();
	function summaryOf(context: LiveReadContext) {
		const signal = context.signal;
		if (!signal) return fetchSummary(context, routeType);
		let pending = byPoll.get(signal);
		if (!pending) {
			pending = fetchSummary(context, routeType);
			byPoll.set(signal, pending);
		}
		return pending;
	}
	function fallbackSnapshotOf(context: LiveReadContext) {
		const city = providerOf({ manifest: context.manifest });
		const load = () => fetchCaptureSnapshot(city, context.signal, undefined, context.requestCache);
		const signal = context.signal;
		if (!signal) return load();
		let pending = fallbackByPoll.get(signal);
		if (!pending) {
			pending = load();
			fallbackByPoll.set(signal, pending);
			pending.catch(() => {
				if (fallbackByPoll.get(signal) === pending) fallbackByPoll.delete(signal);
			});
		}
		return pending;
	}
	async function fullNetwork(context: LiveReadContext) {
		const snapshot = await fallbackSnapshotOf(context);
		const now = getV1Runtime().clock.serverNow;
		const vehicles = captureVehicles(snapshot, now);
		const network = captureNetwork(snapshot, now, vehicles, { routeType, routeTypesById });
		return {
			...network,
			late_lines: lateLines(
				routeType === undefined
					? vehicles.vehicles
					: vehicles.vehicles.filter(
							(vehicle) => vehicleRouteType(vehicle, routeTypesById) === routeType,
						),
			),
		};
	}
	return {
		...liveReader,
		async network(context) {
			try {
				return (await summaryOf(context)).network;
			} catch {
				return fullNetwork(context);
			}
		},
		async alerts(context) {
			let summary: LiveSummary | undefined;
			try {
				summary = await summaryOf(context);
			} catch {
				return liveAlertsSummary(await fallbackSnapshotOf(context), getV1Runtime().clock.serverNow);
			}
			// The capture holds no alerts feed: the same outcome as reading it in full.
			if (!summary.alerts) throw new Error('Alerts unavailable');
			return summary.alerts;
		},
	};
}

export const liveSummaryReader: LiveReader = liveSummaryReaderFor();
