import { foldSearchText, tokenMatchScore } from '#lib/search/normalize.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import {
	distinctRouteTypes,
	parseFrameRouteType,
	resolveCityRouteType,
} from '#lib/site/frameState.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { compareLineLabels } from '#lib/site/lineOrder.ts';
import type { FinderCell, FinderSeries } from '#lib/server/engine.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { FinderResult } from '#lib/features/record/finderText.ts';
import {
	recordState,
	recordStateFor,
	type RecordState,
} from '#lib/features/record/recordStates.ts';
import { stopListingView, stopPageSize } from '#lib/features/listing/addressState.ts';

export { stopListingView, stopPageSize };

/** Match only the current timetable, preserving travel order when a line is selected. */
export function listStops(schedule: ScheduleEdition, params: URLSearchParams, locale: Locale) {
	const { query, route, shown } = stopListingView(params);
	const routeType = resolveCityRouteType(
		parseFrameRouteType(params.get('route_type')),
		distinctRouteTypes(schedule.routes),
	);
	const scopedRoutes =
		routeType === undefined
			? schedule.routes
			: schedule.routes.filter((line) => line.type === routeType);
	const allowedRouteIds =
		routeType === undefined ? null : new Set(scopedRoutes.map((line) => line.id));
	const scopedStops = allowedRouteIds
		? schedule.stops.filter((stop) => (stop.routes ?? []).some((id) => allowedRouteIds.has(id)))
		: schedule.stops;
	const folded = foldSearchText(query);
	const lines = new Map(schedule.routes.map((line) => [line.id, line]));
	const order = new Map<string, number>();
	const routeDirections =
		(route && schedule.route_directions && Object.hasOwn(schedule.route_directions, route)
			? schedule.route_directions[route]
			: undefined) ?? [];
	for (const direction of routeDirections) {
		for (const stop of [...(direction.stops ?? [])].sort((a, b) => a.seq - b.seq)) {
			if (!order.has(stop.id)) order.set(stop.id, order.size);
		}
	}
	const compare = compareLineLabels(locale);
	const matching = scopedStops.flatMap((stop) => {
		const ids = stop.routes ?? [];
		if (route && !ids.includes(route) && !order.has(stop.id)) return [];
		const lineCodes = ids.map((id) => lines.get(id)?.short ?? id);
		const lineNames = ids.map((id) => lines.get(id)?.long ?? '');
		const score = folded
			? tokenMatchScore([stop.name, stop.code, stop.id, ...lineCodes, ...lineNames], folded)
			: 0;
		return score == null ? [] : [{ stop, lineCodes, score }];
	});
	matching.sort((a, b) => {
		const direction = (order.get(a.stop.id) ?? Infinity) - (order.get(b.stop.id) ?? Infinity);
		return (
			direction ||
			a.score - b.score ||
			compare(a.stop.name, b.stop.name) ||
			compare(a.stop.id, b.stop.id)
		);
	});
	return {
		total: matching.length,
		count: scopedStops.length,
		rows: matching.slice(0, shown).map(({ stop, lineCodes }) => ({
			id: stop.id,
			name: stop.name,
			code: stop.code,
			routeIds: stop.routes ?? [],
			lineCodes,
		})),
		lines: scopedRoutes,
	};
}

export type StopListing = ReturnType<typeof listStops>;

export function stopReading(cell: FinderCell | undefined, answer?: Pick<FinderSeries, 'info'>) {
	const measured = cell?.state === 'measured';
	const classified = cell?.evidence.counts.classified ?? null;
	return {
		state: cell?.state,
		share: measured ? (cell.value.on_time ?? null) : null,
		events: measured || (classified != null && classified > 0) ? classified : null,
		onTime: measured ? (cell.evidence.counts.on_time ?? null) : null,
		minimum:
			cell?.state === 'too_few_to_judge'
				? ((answer?.info?.find(({ id }) => id === 'on_time') ?? answer?.info?.[0])
						?.minimum_sample ?? null)
				: null,
	};
}

const noRecordedArrival = {
	en: 'No recorded stop arrival on these dates.',
	fr: 'Aucun passage enregistré à ces dates.',
} as const;

/**
 * The state and plain reason for a stop row without an on-time percentage.
 * A stop whose lines have no live data per the city's declaration reads "No live data";
 * a stop absent from a measured answer reads "Not measured" with its reason, never a bare Unknown.
 */
export function stopRowState(
	reading: ReturnType<typeof stopReading>,
	{
		scheduleOnly,
		outcomeKind,
		locale,
		cell,
	}: {
		scheduleOnly: boolean;
		outcomeKind: string;
		locale: Locale;
		cell?: FinderCell;
	},
): { state: RecordState; reason: string | null } {
	if (!reading.state) {
		if (outcomeKind === 'no_record_yet') return { state: 'not_measured', reason: null };
		if (scheduleOnly) return { state: 'no_live_data', reason: null };
		if (
			outcomeKind === 'not_measured' ||
			outcomeKind === 'not_published' ||
			outcomeKind === 'not_tracked'
		)
			return { state: outcomeKind, reason: null };
		return { state: 'not_measured', reason: noRecordedArrival[locale] };
	}
	if (reading.state === 'measured') {
		return {
			state: 'not_measured',
			reason: reading.share === null ? noRecordedArrival[locale] : null,
		};
	}
	const state = recordStateFor(reading.state);
	if (state === 'not_measured' && cell?.evidence.coverage_reason === 'insufficient_coverage') {
		return {
			state,
			reason: locale === 'fr' ? 'Trop peu observé.' : 'Too little observed.',
		};
	}
	const detail = cell?.state_text?.[locale];
	return {
		state,
		reason: detail && detail !== recordState(state)[locale] ? detail : null,
	};
}

export type NearbyStop = SlimStopEntry & {
	routeIds: string[];
	lineCodes: string[];
	reading?: ReturnType<typeof stopReading>;
};

export function stopListingTotals(cells: readonly FinderCell[]) {
	const counts: Record<string, number> = {};
	let observed = 0;
	let scheduled = 0;
	for (const { evidence } of cells) {
		for (const [key, count] of Object.entries(evidence.counts)) {
			if (count != null) counts[key] = (counts[key] ?? 0) + count;
		}
		const denominator = evidence.counts.scheduled ?? evidence.counts.punctuality_scheduled;
		if (denominator && evidence.share_observed != null) {
			scheduled += denominator;
			observed += denominator * evidence.share_observed;
		}
	}
	return { counts, observed: scheduled ? { share: observed / scheduled, scheduled } : null };
}

export type StopListingResult = FinderResult & { totals?: ReturnType<typeof stopListingTotals> };
