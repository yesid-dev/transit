import type { Locale } from '#lib/i18n/index.ts';
import type { StatusCode } from '#lib/schemas/index.ts';
import type { NetworkFile } from '#lib/schemas/network.ts';
import type { StopPrediction } from '#lib/live/stopPrediction.ts';
import type { RecordAnswer } from '#lib/server/engine.ts';
import { mapRecordReading, minuteReading, singularCount } from '#lib/site/presenter.ts';
import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { measuredShare, tally } from '../record/recordText.ts';
import { mapEntryCopy } from './mapEntry.copy.ts';

/** A reading that replaces the door's static line; the card sets the number in bold. */
export interface MapEntryFact {
	readonly lead?: string;
	readonly number?: string;
	readonly words?: string;
}

/**
 * How many vehicles are late now, or null when the reading can't say: none has arrived, the city
 * publishes no positions for the chosen vehicle type, no vehicle is reporting, or no reporting
 * vehicle has a known delay.
 */
export function lateVehiclesFact(
	network: Pick<NetworkFile, 'vehicles_in_service' | 'status_dist'> | null | undefined,
	{ locale, unavailable }: { locale: Locale; unavailable: boolean },
): MapEntryFact | null {
	if (!network || unavailable) return null;
	const { vehicles_in_service: reporting, status_dist: status } = network;
	if (reporting <= 0 || status.unknown >= reporting) return null;
	const t = mapEntryCopy[locale];
	if (status.late === 0) return { words: t.noneLate };
	return {
		number: tally(status.late, locale),
		words: t.late(singularCount(status.late, locale)),
	};
}

/** The Record map leaves out days with too few observed arrivals; a page that didn't can't agree. */
const everyDayCounted = ({ evidence }: Pick<RecordAnswer, 'evidence'>) =>
	!evidence.days_excluded_low_coverage?.length;

/** A share in thousandths, as the map's own answer carries it: a half goes to the even side. */
function thousandths(share: number) {
	const scaled = share * 1000;
	const below = Math.floor(scaled);
	return scaled - below === 0.5 ? below + (below % 2) : Math.round(scaled);
}

/** How often arrivals at this stop were late, as the Record map shows it, or null when unmeasured. */
export function lateArrivalsFact(
	punctuality: RecordAnswer | null | undefined,
	locale: Locale,
): MapEntryFact | null {
	if (punctuality?.form !== 'measure' || !everyDayCounted(punctuality)) return null;
	const share = measuredShare(punctuality, 'late');
	const number = share === null ? null : mapRecordReading(thousandths(share), true, locale);
	return number === null ? null : { number, words: mapEntryCopy[locale].lateHere };
}

/**
 * The line's stop with the largest late share, the one the Record map leads with: both ways pooled,
 * judged by the Engine's own limits, the first in the timetable on a tie. Null when none was late,
 * and when a stop that isn't among the line's current ones is the latest or ties with it: the map
 * may lead with that one, so no other stop is named.
 */
export function latestStop<S extends { readonly id: string }>(
	byStop: RecordAnswer | null | undefined,
	stops: readonly S[],
): { readonly stop: S; readonly late: number } | null {
	if (byStop?.form !== 'series' || !everyDayCounted(byStop)) return null;
	const limits = byStop.info?.[0];
	if (!limits) return null;
	const pooled = new Map<string, { late: number; classified: number; scheduled: number }>();
	for (const { key, evidence } of byStop.cells) {
		if (key.stop == null) continue;
		const id = String(key.stop);
		const sum = pooled.get(id) ?? { late: 0, classified: 0, scheduled: 0 };
		sum.late += evidence.counts.late ?? 0;
		sum.classified += evidence.counts.classified ?? 0;
		sum.scheduled += evidence.counts.scheduled ?? 0;
		pooled.set(id, sum);
	}
	let worst = 0;
	let leaders = new Set<string>();
	for (const [id, { late, classified, scheduled }] of pooled) {
		if (!classified || classified < limits.minimum_sample) continue;
		if (scheduled && classified / scheduled < (limits.minimum_coverage ?? 0)) continue;
		const share = thousandths(late / classified);
		if (share === 0 || share < worst) continue;
		if (share > worst) leaders = new Set();
		worst = share;
		leaders.add(id);
	}
	const named = stops.filter(({ id }) => leaders.has(id));
	const [stop] = named;
	return stop && named.length === leaders.size ? { stop, late: worst } : null;
}

export function latestStopFact(
	latest: { readonly stop: { readonly name: string }; readonly late: number } | null,
	locale: Locale,
): MapEntryFact | null {
	const number = latest && mapRecordReading(latest.late, true, locale);
	if (!latest || !number) return null;
	const t = mapEntryCopy[locale];
	return { lead: t.mostLate, number, words: t.atStop(stopDisplayName(latest.stop.name)) };
}

/** The latest of a line's vehicles as its page lists them, or null when none is late. */
export function furthestBehindFact(
	rows: readonly {
		readonly status: StatusCode;
		readonly delay: number | null;
		readonly nextStop?: { readonly name: string };
	}[],
	locale: Locale,
): MapEntryFact | null {
	const behind = rows.filter(({ status }) => status === 'late');
	const [latest] = behind.toSorted((one, other) => (other.delay ?? 0) - (one.delay ?? 0));
	const number = latest?.delay == null ? null : minuteReading(latest.delay / 60, locale);
	if (!latest || number === null) return null;
	const t = mapEntryCopy[locale];
	return {
		lead: t.furthestBehind,
		number,
		...(latest.nextStop ? { words: t.nextStop(latest.nextStop.name) } : {}),
	};
}

/** The next vehicle the stop's page lists, or null when none is or its line isn't published. */
export function nextVehicleFact(
	next: Pick<StopPrediction, 'line' | 'predictedAt'> | undefined,
	{ now, locale, lineNumber }: { now: number; locale: Locale; lineNumber: (id: string) => string },
): MapEntryFact | null {
	if (!next?.line) return null;
	const t = mapEntryCopy[locale];
	const minutes = Math.max(0, Math.ceil((next.predictedAt - now) / 60_000));
	const number = minutes === 0 ? t.due : minuteReading(minutes, locale);
	return number === null ? null : { lead: t.next(lineNumber(next.line), minutes === 0), number };
}
