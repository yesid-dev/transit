import type { Locale } from '#lib/i18n/index.ts';
import type { NetworkFile } from '#lib/schemas/network.ts';
import { singularCount } from '#lib/site/presenter.ts';
import { tally } from '../record/recordText.ts';
import { mapEntryCopy } from './mapEntry.copy.ts';

/** A live reading that replaces the first door's static line; the card sets the number in bold. */
export interface MapEntryFact {
	readonly number?: string;
	readonly words: string;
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
