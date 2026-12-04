import type { PageServerLoad } from './$types';
import { getFleetSupply } from '#lib/server/engine.ts';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import { parseFleetSupplyQuery } from '#lib/features/fleetSupply/fleetSupply.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId: city, provider } = await event.parent();
	const selection = parseFleetSupplyQuery(event.url.searchParams, provider);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const supply = selection.date
		? getFleetSupply(
				city,
				selection.date,
				{
					step: selection.step,
					visitorIp,
				},
				event.request.signal,
			)
		: null;

	return readyAnswers({
		city,
		...selection,
		supply,
	});
};
