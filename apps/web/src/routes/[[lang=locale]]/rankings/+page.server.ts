import { rankingPath, rankingTitle } from '#lib/features/rankings/rankingSelection.ts';
import { loadRankingsRecord } from '#lib/server/rankingsRecord.ts';
import type { PageServerLoad } from './$types';
import { readyAnswers } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async (event) => {
	const record = await loadRankingsRecord(rankingPath, event);
	const locale = event.params.lang === 'fr' ? 'fr' : 'en';
	return readyAnswers({
		record,
		seoTitle: rankingTitle(record.selection.kind, record.selection.measure, locale, record.city),
	});
};
