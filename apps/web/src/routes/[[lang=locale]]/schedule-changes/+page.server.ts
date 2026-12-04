import type { PageServerLoad } from './$types';
import { getScheduleDiff } from '#lib/server/engine.ts';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import { parseScheduleDiffQuery } from '#lib/features/scheduleDiff/scheduleDiff.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId: city, provider } = await event.parent();
	const selection = parseScheduleDiffQuery(event.url.searchParams, provider);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const diff =
		selection.before && selection.after
			? getScheduleDiff(city, selection.before, selection.after, {
					line: selection.line ?? undefined,
					direction: selection.direction ?? undefined,
					visitorIp,
				})
			: null;

	return readyAnswers({
		city,
		...selection,
		diff,
	});
};
