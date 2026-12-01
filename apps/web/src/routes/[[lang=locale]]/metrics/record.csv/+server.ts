import { recordCsvHandler } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ section }) =>
	/^[a-z][a-z0-9_]*$/.test(section)
		? {
				query: { path: '/measure', parameters: { measure: section } },
				filename: `measure-${section}.csv`,
			}
		: null,
);
