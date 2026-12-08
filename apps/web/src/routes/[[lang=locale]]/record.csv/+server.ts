import { recordCsvHandler } from '#lib/server/recordCsv.ts';
import type { RecordQuery } from '#lib/server/engine.ts';
import { overviewRankingParameters } from '#lib/server/engineQuestion.ts';
import { overviewTrendQuery } from '#lib/server/screenQuestions.ts';
import { previousPeriod } from '#lib/features/home/periodComparison.ts';
import { asksForLive } from '#lib/site/frameState.ts';
import type { RequestHandler } from './$types';

const sections = {
	punctuality: { path: '/measure', parameters: { measure: 'punctuality' } },
	previous: { path: '/measure', parameters: { measure: 'on_time' } },
	delivery: { path: '/measure', parameters: { measure: 'trips_run' } },
	trend: overviewTrendQuery,
	lines: { path: '/ranking', parameters: overviewRankingParameters('line') },
	stops: { path: '/ranking', parameters: overviewRankingParameters('stop') },
} satisfies Record<string, RecordQuery>;

export const GET: RequestHandler = recordCsvHandler(({ url, section }) =>
	Object.hasOwn(sections, section)
		? {
				query: sections[section as keyof typeof sections],
				filename: `overview-${section}.csv`,
				options: {
					selectPeriod: section === 'previous' ? previousPeriod : undefined,
					cuts: asksForLive(url.searchParams) ? undefined : 'all',
				},
			}
		: null,
);
