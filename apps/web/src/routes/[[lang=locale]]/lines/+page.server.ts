import { frameClock } from '#lib/site/frameState.ts';
import { lineSort } from '#lib/features/lines/linesRecord.ts';
import { loadLinesRecord } from '#lib/server/finderRecord.ts';
import type { PageServerLoad } from './$types';
import { readyAnswers } from '#lib/server/readyAnswers.ts';

export const load = (async ({ parent, url, request }) => {
	const { providerId, provider, routeTypes } = await parent();
	return readyAnswers({
		finderRecord: loadLinesRecord(url, providerId, request, frameClock(provider), routeTypes),
		sort: lineSort(url.searchParams),
	});
}) satisfies PageServerLoad;
