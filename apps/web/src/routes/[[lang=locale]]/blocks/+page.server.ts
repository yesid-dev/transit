import type { PageServerLoad } from './$types';
import { getBlockShifts } from '#lib/server/engine.ts';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import { readBlocksSelection } from '#lib/record/selection.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId: city, provider } = await event.parent();
	const selection = readBlocksSelection(event.url.searchParams, provider);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const hasSelector = Boolean(selection.block || selection.vehicle || selection.line);
	const shifts =
		selection.date && hasSelector
			? getBlockShifts(
					city,
					selection.date,
					{
						block: selection.block ?? undefined,
						vehicle: selection.vehicle ?? undefined,
						line: selection.line ?? undefined,
						visitorIp,
					},
					event.request.signal,
				)
			: null;

	return readyAnswers({
		city,
		...selection,
		shifts,
	});
};
