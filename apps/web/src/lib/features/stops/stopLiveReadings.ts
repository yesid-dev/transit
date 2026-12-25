import type { Locale } from '#lib/i18n/index.ts';
import type { transitDisplay } from '#lib/site/transitDisplayContext.ts';
import type { CaptureTripReport } from '#lib/live/captureSnapshot.ts';
import {
	stopPredictions,
	uniqueDirectionHeadsigns,
	type StopPrediction,
} from '#lib/live/stopPrediction.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { LinePattern } from '#lib/site/linePatterns.ts';
import { riderHeadsign } from '#lib/site/presenter.ts';

export type { StopPrediction };

export function stopLiveReadings(
	report: CaptureTripReport,
	id: string,
	now: number,
	directions?: ScheduleEdition['route_directions'],
) {
	const headsigns = new Map(
		Object.entries(directions ?? {}).map(([line, patterns]) => [
			line,
			uniqueDirectionHeadsigns(patterns),
		]),
	);
	const rows = stopPredictions(report, now, headsigns).get(id) ?? [];
	const cutoff = now + 15 * 60_000;
	const count = new Set(rows.filter((row) => row.predictedAt <= cutoff).map((row) => row.instance))
		.size;
	return { rows, count };
}

/**
 * Where a predicted trip goes, in the rider's words: a compass headsign becomes the line's
 * terminus with the agency's word in brackets ("Station Laurier (Est)", "(est)" in French), as
 * on the line pages. The stop page passes its own lines' termini (`patterns`); without them the
 * page's line directory is asked. Without a terminus a compass word reads in the reader's
 * language: "the north" in a sentence, "North" in a table cell (see `directionName`).
 */
export function riderToward(
	display: Pick<ReturnType<typeof transitDisplay>, 'directory' | 'directionName'>,
	row: Pick<StopPrediction, 'line' | 'toward'>,
	locale: Locale,
	place: 'cell' | 'sentence' = 'cell',
	patterns?: Readonly<Record<string, LinePattern>>,
): string | null {
	const toward = row.toward?.trim();
	if (!toward) return null;
	const pattern =
		row.line && patterns && Object.hasOwn(patterns, row.line) ? patterns[row.line] : undefined;
	const sign = pattern
		? riderHeadsign(toward, pattern)
		: display.directory.headsign(row.line, toward);
	return display.directionName(sign ?? toward, locale, place);
}
