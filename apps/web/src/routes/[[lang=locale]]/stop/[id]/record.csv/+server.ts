import { missingRecordCsv, recordCsvHandler } from '#lib/server/recordCsv.ts';
import { stopIdentity, validEntityId } from '#lib/server/entityIdentity.ts';
import { frameClock } from '#lib/site/frameState.ts';
import { stopRecordQueries, stopRecordQuery, type StopSection } from '#lib/server/stopRecord.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ params, lang, section }) => {
	// The same identity check as the stop page: an unknown stop gets no file of zeros.
	if (!validEntityId(params.id)) return missingRecordCsv(lang, 'STOP_NOT_FOUND');
	if (section !== 'delay' && !Object.hasOwn(stopRecordQueries, section)) return null;
	return {
		query: stopRecordQuery(section as StopSection, params.id),
		filename: `stop-${params.id}-${section}.csv`,
		options: {
			cuts: 'all',
			identity: {
				code: 'STOP_NOT_FOUND',
				needsSchedule: true,
				check: (provider, scope, schedule) =>
					stopIdentity(params.id, frameClock(provider), scope, schedule),
			},
		},
	};
});
