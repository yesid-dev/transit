import { browser } from '$app/env';
import { getV1Runtime } from '#lib/live/runtime.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { BasemapFileSchema } from '#lib/schemas/basemap.ts';
import { RouteFileSchema } from '#lib/schemas/route.ts';
import { RoutesIndexSchema } from '#lib/schemas/routes_index.ts';
import { StopFileSchema } from '#lib/schemas/stop.ts';
import { StopsIndexSchema } from '#lib/schemas/stops_index.ts';
import { browserAdapterManifest } from './browserManifest';
import { fetchOf, providerOf } from './liveTransport.core';
import type { AdapterCtx } from './types';

const EDITION_CACHE_TTL_MS = 5 * 60_000;

interface CachedEdition {
	readonly epoch: number;
	readonly expiresAt: number;
	readonly promise: Promise<ScheduleEdition>;
}

interface EditionLookup {
	readonly routesById: Map<string, ScheduleEdition['routes'][number]>;
	readonly stopsById: Map<string, ScheduleEdition['stops'][number]>;
	readonly stopNames: Map<string, string>;
}

const browserEditions = new Map<string, CachedEdition>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `/api/schedule-edition` is this app's own endpoint and sends an edition the server already
 * validated against `scheduleIndexSchema`. Re-running that schema over every stop and direction
 * blocked a phone's main thread for the whole timetable, so the browser checks only the envelope;
 * each route or stop is still parsed against its own schema when a screen reads it.
 */
function editionFromBody(body: unknown): ScheduleEdition | null {
	if (!isRecord(body) || !('schedule' in body)) throw new Error('Schedule edition malformed');
	const { schedule } = body;
	if (schedule === null) return null;
	if (
		!isRecord(schedule) ||
		typeof schedule.date !== 'string' ||
		!Array.isArray(schedule.routes) ||
		!Array.isArray(schedule.stops) ||
		(schedule.route_directions !== undefined && !isRecord(schedule.route_directions))
	) {
		throw new Error('Schedule edition malformed');
	}
	return schedule as ScheduleEdition;
}
const editionLookups = new WeakMap<ScheduleEdition, EditionLookup>();

function lookupFor(edition: ScheduleEdition): EditionLookup {
	let lookup = editionLookups.get(edition);
	if (lookup) return lookup;
	const routesById = new Map<string, ScheduleEdition['routes'][number]>();
	for (const route of edition.routes) routesById.set(route.id, route);
	const stopsById = new Map<string, ScheduleEdition['stops'][number]>();
	const stopNames = new Map<string, string>();
	for (const stop of edition.stops) {
		stopsById.set(stop.id, stop);
		stopNames.set(stop.id, stop.name);
	}
	lookup = { routesById, stopsById, stopNames };
	editionLookups.set(edition, lookup);
	return lookup;
}

async function editionFor(ctx?: AdapterCtx): Promise<ScheduleEdition> {
	const city = providerOf(ctx);
	const key = `schedule-edition:${city}`;
	const pending = ctx?.cache?.get(key) as Promise<ScheduleEdition> | undefined;
	if (pending) return pending;
	const request = async () => {
		const response = await fetchOf(ctx)(`/api/schedule-edition?${new URLSearchParams({ city })}`);
		if (!response.ok) throw new Error('Schedule edition unavailable');
		const schedule = editionFromBody(await response.json());
		if (!schedule) throw new Error('Schedule edition unavailable');
		return schedule;
	};
	if (!browser || ctx?.fetch || ctx?.cache) {
		const result = request();
		const cache = ctx?.cache;
		if (cache) {
			cache.set(key, result);
			void result.catch(() => {
				if (cache.get(key) === result) cache.delete(key);
			});
		}
		return result;
	}
	const epoch = getV1Runtime().refresh.epoch;
	const now = Date.now();
	const prior = browserEditions.get(city);
	if (prior && prior.epoch === epoch && prior.expiresAt > now) {
		return prior.promise;
	}
	const promise = request();
	const entry: CachedEdition = { epoch, expiresAt: now + EDITION_CACHE_TTL_MS, promise };
	browserEditions.set(city, entry);
	void promise.catch(() => {
		if (browserEditions.get(city) === entry) browserEditions.delete(city);
	});
	return promise;
}

const generated = (edition: ScheduleEdition) => `${edition.date}T00:00:00Z`;

function stopFileFromSchedule(stop: ScheduleEdition['stops'][number], date: string) {
	return StopFileSchema.parse({
		...stop,
		generated_utc: `${date}T00:00:00Z`,
		routes_served: stop.routes,
		scheduled: [],
	});
}

export async function getMapRouteDirections(
	ctx?: AdapterCtx,
): Promise<ScheduleEdition['route_directions']> {
	return (await editionFor(ctx)).route_directions;
}

export const staticPort = {
	async routesIndex(ctx?: AdapterCtx) {
		const edition = await editionFor(ctx);
		return RoutesIndexSchema.parse({ generated_utc: generated(edition), routes: edition.routes });
	},
	async route(routeId: string, ctx?: AdapterCtx) {
		const edition = await editionFor(ctx);
		const { routesById, stopNames } = lookupFor(edition);
		const route = routesById.get(routeId);
		if (!route) return null;
		// Geometry belongs to the map's shape reader, not to a route file.
		const rawDirections =
			(edition.route_directions && Object.hasOwn(edition.route_directions, route.id)
				? edition.route_directions[route.id]
				: undefined) ?? [];
		const directions = rawDirections.map((entry) => {
			const { shape: _shape, ...direction } = entry as typeof entry & { shape?: unknown };
			return {
				...direction,
				stops: (direction.stops ?? []).map((stop) => ({ ...stop, name: stopNames.get(stop.id) })),
			};
		});
		return RouteFileSchema.parse({
			...route,
			generated_utc: generated(edition),
			directions,
			service_periods: [],
		});
	},
	async stopsIndex(ctx?: AdapterCtx) {
		const edition = await editionFor(ctx);
		return StopsIndexSchema.parse({ generated_utc: generated(edition), stops: edition.stops });
	},
	async stop(stopId: string, ctx?: AdapterCtx) {
		const edition = await editionFor(ctx);
		const stop = lookupFor(edition).stopsById.get(stopId);
		return stop ? stopFileFromSchedule(stop, edition.date) : null;
	},
};

export const basemapPort = {
	async get(ctx?: AdapterCtx) {
		const manifest = ctx?.manifest ?? browserAdapterManifest();
		if (!manifest?.basemap) return null;
		return BasemapFileSchema.parse({
			url: manifest.basemap,
			generated_utc: manifest.files.static?.generated_utc ?? manifest.files.live.generated_utc,
			attribution: '© OpenStreetMap contributors, © Protomaps',
			format: 'pmtiles',
			min_zoom: 0,
			max_zoom: 15,
		});
	},
};
