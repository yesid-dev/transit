import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toSlimStop } from '#lib/providers/repositories/stopsSlim.ts';
import { getCityCatalog, getScheduleEdition } from '#lib/server/engine.ts';
import { validCityId } from '#lib/server/entityIdentity.ts';
import { loadStopsRecord } from '#lib/server/finderRecord.ts';
import {
	distinctRouteTypes,
	frameClock,
	parseFrameRouteType,
	resolveCityRouteType,
} from '#lib/site/frameState.ts';
import { finderCells } from '#lib/features/record/finderText.ts';
import { stopReading, type NearbyStop } from '#lib/features/stops/stopListing.ts';
import { projectStops, stopSearchResult } from '#lib/server/stopListing.ts';

export const prerender = false;

export const GET: RequestHandler = async ({ url, request }) => {
	const visitorIp = request.headers.get('cf-connecting-ip');
	try {
		const requested = url.searchParams.getAll('provider');
		const rawCity = requested[0] || null;
		if (requested.length > 1 || (rawCity !== null && !validCityId(rawCity))) {
			return json({ error: 'invalid_city' }, { status: 400 });
		}
		const requestedCity = rawCity;
		const details = url.searchParams.get('details');
		if (details === 'search') {
			const [catalog, prefetchedEdition] = await Promise.all([
				getCityCatalog(visitorIp),
				requestedCity
					? getScheduleEdition(requestedCity, visitorIp, request.signal).catch(() => null)
					: null,
			]);
			const city = requestedCity || catalog.default_provider;
			const provider = catalog.providers.find(({ id }) => id === city);
			if (!provider) return json({ error: 'invalid_city' }, { status: 400 });
			const edition = requestedCity
				? prefetchedEdition
				: await getScheduleEdition(city, visitorIp, request.signal);
			if (!edition) return json({ error: 'stops_index_unavailable' }, { status: 503 });
			const locale = url.searchParams.get('lang') === 'fr' ? 'fr' : 'en';
			return json(
				await stopSearchResult(projectStops(edition, url, request, city, provider, locale)),
				{
					headers: { 'cache-control': 'no-store' },
				},
			);
		}
		const city = requestedCity || (await getCityCatalog(visitorIp)).default_provider;
		if (details === 'record') {
			// Nearby ordering runs in the browser. This edition is shared by every visitor.
			const pendingEdition = getScheduleEdition(city, visitorIp, request.signal).catch(() => null);
			// The city's own clock says which days its Record holds, if any: a city with no full
			// day is asked nothing.
			const catalog = await getCityCatalog(visitorIp);
			const provider = catalog.providers.find(({ id }) => id === city);
			if (!provider) return json({ error: 'invalid_city' }, { status: 400 });
			const record = loadStopsRecord(url, city, request, frameClock(provider));
			const [edition, result] = await Promise.all([
				pendingEdition,
				record?.punctuality.catch(() => null) ?? Promise.resolve(null),
			]);
			if (!edition) return json({ error: 'stops_index_unavailable' }, { status: 503 });
			const cells = finderCells(result, 'stop');
			const answer = result?.kind === 'answer' ? result.answer : undefined;
			const routeType = resolveCityRouteType(
				parseFrameRouteType(url.searchParams.get('route_type')),
				distinctRouteTypes(edition.routes),
			);
			const allowedRouteIds =
				routeType === undefined
					? null
					: new Set(edition.routes.filter((r) => r.type === routeType).map((r) => r.id));
			const scopedStops = allowedRouteIds
				? edition.stops.filter((stop) => (stop.routes ?? []).some((id) => allowedRouteIds.has(id)))
				: edition.stops;
			const codes = new Map(edition.routes.map(({ id, short }) => [id, short]));
			const stops = scopedStops.map((stop): NearbyStop => {
				const routeIds = stop.routes ?? [];
				const cell = cells.get(stop.id);
				return {
					...toSlimStop(stop),
					routeIds,
					lineCodes: routeIds.map((id) => codes.get(id) ?? id),
					...(cell ? { reading: stopReading(cell, answer) } : {}),
				};
			});
			return json({ generated_utc: `${edition.date}T00:00:00Z`, stops });
		}
		const edition = await getScheduleEdition(city, visitorIp, request.signal);
		if (!edition) return json({ error: 'stops_index_unavailable' }, { status: 503 });
		return json(
			{
				generated_utc: `${edition.date}T00:00:00Z`,
				stops: edition.stops.map(toSlimStop),
			},
			{
				headers: {
					'cache-control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
				},
			},
		);
	} catch {
		return json({ error: 'stops_index_unavailable' }, { status: 503 });
	}
};
