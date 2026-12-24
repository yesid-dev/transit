import { getScheduleEdition } from '#lib/server/engine.ts';
import { cityPicture } from '#lib/server/cityPicture.ts';
import { layoutScheduleEdition } from '#lib/server/timetable.ts';
import { questionProxyOrigin } from '#lib/server/engineTransport.ts';
import { captureContext } from '#lib/live/captureContext.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { Complete } from '#lib/server/readingFilter.ts';
import { readOverviewRecord, readScheduleTotals } from '#lib/server/overviewRecord.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import type { PageServerLoad } from './$types';
import { readyAnswers } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async ({ url, parent, request }) => {
	const { providerId: city, provider, lang, schedule, routeTypes } = await parent();
	const { mode, period, day_type, time_band, route_type } = parseAnswerFrameState(
		url.searchParams,
		frameClock(provider),
		routeTypes,
	);
	const visitorIp = request.headers.get('cf-connecting-ip');
	// Overview combines schedule totals with ranked stop names from the untrimmed timetable.
	const known = layoutScheduleEdition(request);
	const edition = (): ScheduleEdition | Promise<ScheduleEdition | null> | null =>
		known === undefined && provider ? getScheduleEdition(city, visitorIp) : (known ?? null);
	const mapPicture = cityPicture(provider, known);
	// No record period yet, as on a city's first capture day: the page shows Live now and the
	// timetable's size, and asks the engine for no reading.
	if (!period) {
		return readyAnswers({
			mode,
			mapPicture,
			record: null,
			live: provider
				? {
						manifest: captureContext(provider, lang, schedule, questionProxyOrigin()).manifest,
						totals: readScheduleTotals(edition(), route_type),
					}
				: null,
		});
	}
	const readings = readOverviewRecord(
		{
			...period,
			city,
			visitorIp,
			// The vehicle type applies in both views; days and hours are Record cuts.
			...(route_type !== undefined ? { route_type } : {}),
			...(mode === 'record' ? { day_type, time_band } : {}),
		},
		edition,
	) as Complete<ReturnType<typeof readOverviewRecord>>;
	return readyAnswers({
		mode,
		mapPicture,
		record: {
			period,
			...readings,
			manifest: provider
				? captureContext(provider, lang, schedule, questionProxyOrigin()).manifest
				: null,
		},
	});
};
