import { json, type RequestHandler } from '@sveltejs/kit';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { getScheduleEdition, getSearchIndex } from '#lib/server/engine.ts';
import { validCityId } from '#lib/server/entityIdentity.ts';
import { linePatterns, type LinePattern } from '#lib/site/linePatterns.ts';

const patternsByEdition = new WeakMap<ScheduleEdition, Record<string, LinePattern>>();

function cachedPatterns(edition: ScheduleEdition) {
	let patterns = patternsByEdition.get(edition);
	if (!patterns) patternsByEdition.set(edition, (patterns = linePatterns(edition)));
	return patterns;
}

export const GET: RequestHandler = async ({ url, request }) => {
	const city = url.searchParams.get('city') ?? '';
	if (!validCityId(city) || url.searchParams.size !== 1) {
		return json({ message: 'Invalid city' }, { status: 400 });
	}
	const visitorIp = request.headers.get('cf-connecting-ip');
	// /search-index omits route_directions; getScheduleEdition reuses the Worker timetable cache.
	const [result, edition] = await Promise.all([
		getSearchIndex(city, visitorIp, request.signal),
		getScheduleEdition(city, visitorIp, request.signal),
	]);
	return result.kind === 'answer'
		? json(
				{
					...result.answer,
					patterns:
						!result.lastGood &&
						!result.cacheStale &&
						edition &&
						edition.date === result.answer.schedule?.date
							? cachedPatterns(edition)
							: undefined,
				},
				{ headers: { 'cache-control': 'private, max-age=300' } },
			)
		: json({ message: 'Search index unavailable' }, { status: 503 });
};
