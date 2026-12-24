import type { PageServerLoad } from './$types';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { cityPicture } from '#lib/server/cityPicture.ts';
import { loadNetworkRecord } from '#lib/server/networkRecord.ts';
import { layoutScheduleEdition } from '#lib/server/timetable.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { networkRecordView } from '#lib/site/networkFrame.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId: city, provider, routeTypes } = await event.parent();
	const mapPicture = cityPicture(provider, layoutScheduleEdition(event.request));
	if (!networkRecordView(event.url)) {
		return readyAnswers({
			view: 'live' as const,
			mapPicture,
			capture: provider?.inputs.vehicle_positions
				? streamed(fetchCaptureSnapshot(city, event.request.signal, event.fetch).catch(() => null))
				: Promise.resolve(null),
		});
	}

	const { period, day_type, time_band, route_type } = parseAnswerFrameState(
		event.url.searchParams,
		frameClock(provider),
		routeTypes,
	);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	return readyAnswers({
		view: 'record' as const,
		mapPicture,
		networkRecord:
			period && loadNetworkRecord({ ...period, city, visitorIp, day_type, time_band, route_type }),
	});
};
