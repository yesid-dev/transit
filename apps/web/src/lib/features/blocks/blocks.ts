import { intl, type Locale } from '#lib/i18n/index.ts';
import type { BlockShifts } from '#lib/server/engine.ts';
import { choose } from '#lib/features/record/recordText.ts';
import {
	blocksNotKept,
	blocksNotPublished,
	serviceDateGap,
	type AgencyName,
} from '#lib/site/presenter.ts';

export function formatDelaySeconds(seconds: number | null, locale: Locale): string {
	if (seconds === null) return choose(locale, 'Not observed', 'Non observé');
	const minutes = Math.round(seconds / 60);
	if (minutes === 0) return choose(locale, 'On time', 'À l’heure');
	const formatted = intl
		.number(locale, { maximumFractionDigits: 0, signDisplay: 'exceptZero' })
		.format(minutes);
	return choose(locale, `${formatted} min`, `${formatted}\u00a0min`);
}

export function formatDelaySpan(first: number | null, last: number | null, locale: Locale): string {
	if (first === null && last === null) return choose(locale, 'Not observed', 'Non observé');
	if (first === null) return formatDelaySeconds(last, locale);
	if (last === null || first === last) return formatDelaySeconds(first, locale);
	return `${formatDelaySeconds(first, locale)} → ${formatDelaySeconds(last, locale)}`;
}

export function formatLayoverSeconds(seconds: number | null, locale: Locale): string {
	if (seconds === null) return choose(locale, 'No earlier trip', 'Aucun trajet précédent');
	const minutes = Math.round(seconds / 60);
	const formatted = intl.number(locale, { maximumFractionDigits: 0 }).format(minutes);
	if (minutes < 0) {
		return choose(locale, `Overlap (${formatted} min)`, `Chevauchement (${formatted}\u00a0min)`);
	}
	return choose(locale, `${formatted} min`, `${formatted}\u00a0min`);
}

export function formatTripState(state: string, locale: Locale): string {
	const labels: Record<string, [string, string]> = {
		ran: ['Ran', 'Effectué'],
		cancelled: ['Cancelled', 'Annulé'],
		missing: ['Missing', 'Manquant'],
		unconfirmed: ['Unconfirmed', 'Non confirmé'],
		not_measured: ['Not measured', 'Non mesuré'],
		added: ['Added', 'Ajouté'],
	};
	const pair = Object.hasOwn(labels, state) ? labels[state] : undefined;
	return pair ? choose(locale, ...pair) : state;
}

export function formatDayType(dayType: BlockShifts['day_type'], locale: Locale): string {
	const labels: Record<typeof dayType, [string, string]> = {
		weekday: ['Weekday', 'Semaine'],
		saturday: ['Saturday', 'Samedi'],
		sunday: ['Sunday', 'Dimanche'],
	};
	return choose(locale, ...labels[dayType]);
}

/** Why a day has no blocks to show; a gap of the agency names it. */
export function formatBlocksReason(
	reason: string | null,
	locale: Locale,
	agency: AgencyName | null = null,
): string {
	if (reason === 'blocks_not_published') return blocksNotPublished(agency, locale, 'lookup');
	if (reason === 'requires_v13') return blocksNotKept(locale, 'lookup');
	if (reason === 'entity_not_found')
		return choose(
			locale,
			'No scheduled trips matched this block or vehicle on this service date.',
			'Aucun trajet prévu ne correspond à ce bloc ou véhicule à cette date de service.',
		);
	return (
		serviceDateGap(reason, locale) ??
		choose(
			locale,
			'Block and shift data could not be loaded for this service date.',
			'Les données de blocs et de quarts n’ont pas pu être chargées pour cette date de service.',
		)
	);
}

export function formatBlockTrackingBanner(
	tracking: BlockShifts['block_tracking'],
	locale: Locale,
	agency: AgencyName | null = null,
): string | null {
	if (tracking === 'not_tracked') return blocksNotKept(locale, 'shifts');
	if (tracking === 'not_published') return blocksNotPublished(agency, locale, 'shifts');
	return null;
}
