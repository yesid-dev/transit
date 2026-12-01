import { alertQuery } from '#lib/server/alertRecord.ts';
import { recordCsvHandler } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ section }) => {
	const query = alertQuery(section);
	return query
		? {
				query,
				filename: `alerts-${section}.csv`,
				options: { requireAlertDetails: section === 'messages' },
			}
		: null;
});
