import { networkMeasures, type NetworkMeasure } from '#lib/features/network/networkRecordText.ts';
import { networkServiceQueries } from '#lib/server/networkRecord.ts';
import { healthDiagnosticQuery } from '#lib/server/screenQuestions.ts';
import { recordCsvHandler } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = recordCsvHandler(({ section }) => {
	const isService = Object.hasOwn(networkServiceQueries, section);
	const query = Object.hasOwn(networkMeasures, section)
		? healthDiagnosticQuery(section as NetworkMeasure)
		: isService
			? {
					path: '/measure' as const,
					parameters: networkServiceQueries[section as keyof typeof networkServiceQueries],
				}
			: null;
	return query
		? {
				query,
				filename: `network-${section.replaceAll('_', '-')}.csv`,
				options: isService ? { cuts: 'all' } : undefined,
			}
		: null;
});
