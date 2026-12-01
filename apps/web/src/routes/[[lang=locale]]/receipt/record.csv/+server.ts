import { dailyQuery } from '#lib/server/departureDailyRecord.ts';
import { recordCsvHandler } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ section }) => {
	const query = dailyQuery(section);
	return query
		? {
				query,
				filename: `daily-${section}.csv`,
				options: { requireAlertDetails: section === 'messages' },
			}
		: null;
});
