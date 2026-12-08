import { missingRecordCsv, recordCsvHandler } from '#lib/server/recordCsv.ts';
import { lineIdentity, validLineId } from '#lib/server/entityIdentity.ts';
import { frameClock } from '#lib/site/frameState.ts';
import {
	lineDirection,
	lineRecordQueries,
	lineRecordQuery,
	type LineSection,
} from '#lib/server/lineRecord.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ params, url, lang, section }) => {
	const id = params.id;
	if (!validLineId(id)) return missingRecordCsv(lang, 'LINE_NOT_FOUND');
	if (!Object.hasOwn(lineRecordQueries, section)) return null;
	return {
		query: lineRecordQuery(section as LineSection, id, lineDirection(url.searchParams)),
		filename: `line-${id}-${section}.csv`,
		options: {
			cuts: 'all',
			identity: {
				code: 'LINE_NOT_FOUND',
				needsSchedule: true,
				check: (provider, scope, schedule) =>
					lineIdentity(id, frameClock(provider), scope, schedule),
			},
		},
	};
});
