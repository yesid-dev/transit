import type { PageServerLoad } from './$types';
import { getBlockShifts } from '#lib/server/engine.ts';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import { blocksSelector, readBlocksSelection } from '#lib/record/selection.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId: city, provider } = await event.parent();
	const selection = readBlocksSelection(event.url.searchParams, provider);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const selector = blocksSelector(selection);
	const shifts =
		selection.date && selector
			? getBlockShifts(city, selection.date, { ...selector, visitorIp }, event.request.signal)
			: null;

	return readyAnswers({
		city,
		...selection,
		shifts,
	});
};
