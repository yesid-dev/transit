import {
	captureAlerts,
	captureDepartures,
	captureNetwork,
	captureTrips,
	captureVehicles,
} from '#lib/live/captureProjection.ts';
import {
	activeFeedPause,
	captureSnapshotSchema,
	fetchCaptureSnapshot,
	fetchCaptureTripScope,
	type CaptureEvidence,
	type CaptureSnapshot,
	type CaptureTripReport,
} from '#lib/live/captureSnapshot.ts';
import { getV1Runtime } from '#lib/live/runtime.ts';
import type { TripsFile } from '#lib/schemas/trips.ts';
import type { VehiclesFile } from '#lib/schemas/vehicles.ts';
import { providerOf } from './liveTransport.core';
import type { AdapterCtx } from './types';

// The store passes the same abort signal to the families in one poll.
// One city request supplies every family, and a new poll uses a new signal.
const byPoll = new WeakMap<AbortSignal, Map<string, Promise<CaptureSnapshot>>>();
const vehiclesByPoll = new WeakMap<
	AbortSignal,
	Map<string, Promise<VehiclesFile & CaptureEvidence>>
>();
const tripsByPoll = new WeakMap<
	AbortSignal,
	Map<string, Promise<{ report: CaptureTripReport; projected: TripsFile & CaptureEvidence }>>
>();

function pollBucket<T>(
	store: WeakMap<AbortSignal, Map<string, T>>,
	signal: AbortSignal,
): Map<string, T> {
	let bucket = store.get(signal);
	if (!bucket) {
		bucket = new Map();
		store.set(signal, bucket);
	}
	return bucket;
}

async function read(ctx?: AdapterCtx): Promise<CaptureSnapshot> {
	const city = providerOf(ctx);
	if (ctx?.captureFetch) {
		const response = await ctx.captureFetch(city);
		if (!response?.ok) throw new Error('Live capture unavailable');
		const snapshot = captureSnapshotSchema.parse(await response.json());
		if (snapshot.city !== city) throw new Error('Live capture belongs to another city');
		return snapshot;
	}
	const signal = ctx?.signal;
	const load = () => fetchCaptureSnapshot(city, signal, ctx?.fetch, ctx?.requestCache);
	if (!signal) return load();
	const cities = pollBucket(byPoll, signal);
	const prior = cities.get(city);
	if (prior) return prior;
	const pending = load();
	cities.set(city, pending);
	pending.catch(() => {
		if (cities.get(city) === pending) cities.delete(city);
	});
	return pending;
}

const now = () => getV1Runtime().clock.serverNow;

async function readVehicles(ctx?: AdapterCtx): Promise<VehiclesFile & CaptureEvidence> {
	const signal = ctx?.signal;
	const load = async () => captureVehicles(await read(ctx), now());
	if (!signal || ctx?.captureFetch) return load();
	const city = providerOf(ctx);
	const bucket = pollBucket(vehiclesByPoll, signal);
	const prior = bucket.get(city);
	if (prior) return prior;
	const pending = load();
	bucket.set(city, pending);
	pending.catch(() => {
		if (bucket.get(city) === pending) bucket.delete(city);
	});
	return pending;
}

async function fetchScopedTrips(ctx?: AdapterCtx): Promise<CaptureTripReport> {
	const requested = ctx?.tripScope;
	if (!requested) throw new Error('No selected live trip scope');
	const city = providerOf(ctx);
	if (requested.kind !== 'vehicle') {
		return fetchCaptureTripScope(city, requested, ctx?.signal, ctx?.fetch);
	}
	const snapshot = await read(ctx);
	const vehicle = snapshot.vehicle_positions?.find(
		(row) => (row.vehicle_id ?? row.id) === requested.id,
	);
	if (!vehicle?.trip_id) {
		const feed = Object.values(snapshot.feeds).find((entry) => entry.family === 'trip_updates');
		if (feed && activeFeedPause(feed, now()) !== null) {
			return { version: 2 as const, city, feed, trip_updates: [] };
		}
		if (!vehicle || !feed?.captured_at) throw new Error('Vehicle trip unavailable');
		return { version: 2 as const, city, feed, trip_updates: [] };
	}
	return fetchCaptureTripScope(
		city,
		{ kind: 'trip', id: vehicle.trip_id },
		ctx?.signal,
		ctx?.fetch,
	);
}

async function readScopedTrips(ctx?: AdapterCtx) {
	const requested = ctx?.tripScope;
	if (!requested) throw new Error('No selected live trip scope');
	const signal = ctx?.signal;
	const load = async () => {
		const report = await fetchScopedTrips(ctx);
		return { report, projected: captureTrips(report, now()) };
	};
	if (!signal) return load();
	const key = `${providerOf(ctx)}:${requested.kind}:${requested.id}`;
	const bucket = pollBucket(tripsByPoll, signal);
	const prior = bucket.get(key);
	if (prior) return prior;
	const pending = load();
	bucket.set(key, pending);
	pending.catch(() => {
		if (bucket.get(key) === pending) bucket.delete(key);
	});
	return pending;
}

export const livePort = {
	async vehicles(ctx?: AdapterCtx) {
		return readVehicles(ctx);
	},
	async trips(ctx?: AdapterCtx) {
		return (await readScopedTrips(ctx)).projected;
	},
	async stopDepartures(ctx?: AdapterCtx) {
		const { report, projected } = await readScopedTrips(ctx);
		return captureDepartures(report, now(), projected);
	},
	async alerts(ctx?: AdapterCtx) {
		return captureAlerts(await read(ctx), now());
	},
	async network(ctx?: AdapterCtx) {
		const [snapshot, vehicles] = await Promise.all([read(ctx), readVehicles(ctx)]);
		return captureNetwork(snapshot, now(), vehicles);
	},
};
