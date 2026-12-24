import type { Locale } from '#lib/i18n/index.ts';
import type { NetworkFile } from '#lib/schemas/network.ts';
import type { StopPrediction } from '#lib/live/stopPrediction.ts';
import type { RecordAnswer } from '#lib/server/engine.ts';
import { mapRecordReading, minuteReading, singularCount } from '#lib/site/presenter.ts';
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
