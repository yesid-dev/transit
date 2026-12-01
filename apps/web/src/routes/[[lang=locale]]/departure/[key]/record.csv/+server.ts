import {
	canonicalDepartureHref,
	departureFromKey,
} from '#lib/features/record/departureIdentity.ts';
import {
	departureDay,
	departureQuery,
	identifyDeparture,
} from '#lib/server/departureDailyRecord.ts';
import { missingRecordCsv, recordCsvHandler } from '#lib/server/recordCsv.ts';
import { validEntityId } from '#lib/server/entityIdentity.ts';
import { frameClock } from '#lib/site/frameState.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ params, url, lang, section }) => {
	const identity = departureFromKey(params.key);
	if (!identity || !validEntityId(identity.line))
		return missingRecordCsv(lang, 'DEPARTURE_NOT_FOUND');
	const query = departureQuery(section, identity);
	if (!query) return null;
	return {
		query,
		filename: `departure-${params.key}-${section}.csv`,
		options: {
			identity: {
				code: 'DEPARTURE_NOT_FOUND',
				check: (provider, scope) => identifyDeparture(identity, frameClock(provider), scope),
				canonicalHref: canonicalDepartureHref(url, identity),
			},
			selectPeriod:
				section === 'stops'
					? (period) => {
							const day = departureDay(url.searchParams, period);
							return { from: day, to: day };
						}
					: undefined,
		},
	};
});
