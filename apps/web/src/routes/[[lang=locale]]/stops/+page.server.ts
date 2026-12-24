import { getScheduleEdition } from '#lib/server/engine.ts';
import { layoutScheduleEdition } from '#lib/server/timetable.ts';
import { projectStops } from '#lib/server/stopListing.ts';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import type { PageServerLoad } from './$types';

export const load = (async ({ parent, url, request }) => {
	const { providerId, provider, lang } = await parent();
	const known = layoutScheduleEdition(request);
	const schedule =
		known === undefined && provider
			? await getScheduleEdition(providerId, request.headers.get('cf-connecting-ip'))
			: known;
	return readyAnswers(projectStops(schedule, url, request, providerId, provider, lang));
}) satisfies PageServerLoad;
