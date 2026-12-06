import { getContext, setContext } from 'svelte';
import type { FeedHealthState, LiveFamily } from '#lib/live/store.svelte.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { AbsenceReasonKey as ServiceWindowReasonKey } from './serviceWindow';

export type { AbsenceReasonKey as ServiceWindowReasonKey } from './serviceWindow';
export type { AbsenceReason, AbsenceSignals } from './serviceWindow';
export { inferAbsenceReason } from './serviceWindow';

export type ValueAbsenceKey =
	| 'report-behind'
	| 'refresh-unavailable'
	| 'not-loaded'
	| 'not-reported'
	| 'not-reporting'
	| 'not-in-schedule'
	| 'window-not-supplied'
	| 'no-prediction'
	| 'end-of-route'
	| 'inferred'
	| 'no-observations'
	| 'crowding-not-available'
	| 'thin-coverage'
	| 'histogram-not-published'
	| 'not-published'
	| 'no-retained-dates'
	| 'no-gap-inventory'
	| 'no-declared-gaps'
	| 'no-metric-inventory'
	| 'no-retained-data';

export type AbsenceReasonKey = ServiceWindowReasonKey | ValueAbsenceKey;

export type Maybe<T> =
	| { readonly known: true; readonly value: T }
	| {
			readonly known: false;
			readonly reason: AbsenceReasonKey;
			readonly params?: Readonly<Record<string, string | number>>;
	  };

export function known<T>(value: T): Maybe<T> {
	return { known: true, value };
}

export function absent<T>(
	reason: AbsenceReasonKey,
	params?: Readonly<Record<string, string | number>>,
): Maybe<T> {
	return params ? { known: false, reason, params } : { known: false, reason };
}

type ReasonCopy = { readonly short: string; readonly why: string };

export const ABSENCE_COPY: Record<Locale, Record<AbsenceReasonKey, ReasonCopy>> = {
	en: {
		'report-behind': { short: 'Report behind', why: 'the live report is behind' },
		'refresh-unavailable': {
			short: 'Refresh unavailable',
			why: 'Transit could not refresh the live report',
		},
		'not-loaded': { short: 'No live data', why: 'the live report has not loaded yet' },
		'metro-no-realtime': {
			short: 'No live data',
			why: 'the agency does not publish the required live data here',
		},
		'closed-opens-at': { short: 'Closed', why: 'service is closed, opens at {first}' },
		'overnight-opens-at': { short: 'No service', why: 'no service at this hour, opens at {first}' },
		'before-open': { short: 'Not started', why: 'service has not started yet, opens at {first}' },
		'scheduled-silent': { short: 'No signal', why: 'scheduled, but nothing is reporting live' },
		'last-seen': { short: 'No recent position', why: 'last seen {age}' },
		'not-reported': {
			short: 'Unknown',
			why: 'this detail is missing from the live data Transit has',
		},
		'not-reporting': { short: 'Stale', why: 'this vehicle is not reporting' },
		'not-in-schedule': { short: 'Unknown', why: 'not in the schedule' },
		'window-not-supplied': { short: 'Unknown', why: 'time window not supplied' },
		'no-prediction': { short: 'No estimate', why: 'no prediction available' },
		'end-of-route': { short: 'End of line', why: 'no next stop, the trip has ended' },
		inferred: { short: 'Estimated', why: 'estimated, not published directly' },
		'no-observations': { short: 'No data', why: 'not enough readings yet' },
		'crowding-not-available': {
			short: 'No data',
			why: 'Transit has no occupancy reading for this view',
		},
		'thin-coverage': {
			short: 'Not enough readings',
			why: 'delay readings for only {n} of {total} vehicles',
		},
		'histogram-not-published': {
			short: 'No histogram',
			why: 'the selected view does not publish a delay histogram',
		},
		'not-published': {
			short: 'Not published',
			why: 'this family is not listed in the retained history index',
		},
		'no-retained-dates': {
			short: 'No retained dates',
			why: 'the history index reports no published date range',
		},
		'no-gap-inventory': {
			short: 'No gap inventory',
			why: 'the history index does not publish gap details',
		},
		'no-declared-gaps': {
			short: 'No declared gaps',
			why: 'the history index reports no known gaps',
		},
		'no-metric-inventory': {
			short: 'No metric inventory',
			why: 'the history index does not publish per-metric coverage',
		},
		'no-retained-data': {
			short: 'No retained data',
			why: 'no data is retained for this range',
		},
	},
	fr: {
		'report-behind': { short: 'Rapport en retard', why: 'le rapport en direct est en retard' },
		'refresh-unavailable': {
			short: 'Indisponible',
			why: 'Transit n’a pas pu actualiser le rapport en direct',
		},
		'not-loaded': {
			short: 'Aucune donnée en direct',
			why: 'le rapport en direct n’est pas encore chargé',
		},
		'metro-no-realtime': {
			short: 'Aucune donnée en direct',
			why: 'la société de transport ne publie pas les données en direct nécessaires ici',
		},
		'closed-opens-at': { short: 'Fermé', why: 'service terminé, reprise à {first}' },
		'overnight-opens-at': {
			short: 'Aucun service',
			why: 'aucun service à cette heure, reprise à {first}',
		},
		'before-open': { short: 'Pas commencé', why: 'service pas encore commencé, début à {first}' },
		'scheduled-silent': {
			short: 'Aucun signal',
			why: 'prévu à l’horaire, mais rien ne se signale',
		},
		'last-seen': { short: 'Aucune position récente', why: 'dernière position {age}' },
		'not-reported': {
			short: 'Inconnu',
			why: 'ce détail manque dans les données en direct dont dispose Transit',
		},
		'not-reporting': { short: 'Obsolète', why: 'ce véhicule ne se signale pas' },
		'not-in-schedule': { short: 'Inconnu', why: 'absent de l’horaire' },
		'window-not-supplied': { short: 'Inconnu', why: 'plage horaire non fournie' },
		'no-prediction': { short: 'Aucune estimation', why: 'aucune prévision disponible' },
		'end-of-route': { short: 'Terminus', why: 'aucun arrêt suivant, le trajet est terminé' },
		inferred: { short: 'Estimé', why: 'estimé, non publié directement' },
		'no-observations': { short: 'Aucune donnée', why: 'pas assez de mesures' },
		'crowding-not-available': {
			short: 'Aucune donnée',
			why: 'Transit n’a aucun relevé d’occupation pour cette vue',
		},
		'thin-coverage': {
			short: 'Pas assez de relevés',
			why: 'relevés de retard pour seulement {n} véhicules sur {total}',
		},
		'histogram-not-published': {
			short: 'Aucun histogramme',
			why: 'la vue sélectionnée ne publie pas d’histogramme des retards',
		},
		'not-published': {
			short: 'Non publiée',
			why: 'cette famille n’apparaît pas dans l’index de l’historique conservé',
		},
		'no-retained-dates': {
			short: 'Aucune date conservée',
			why: 'l’index historique ne signale aucune plage de dates publiée',
		},
		'no-gap-inventory': {
			short: 'Aucun inventaire',
			why: 'l’index historique ne publie pas le détail des lacunes',
		},
		'no-declared-gaps': {
			short: 'Aucune lacune déclarée',
			why: 'l’index historique ne signale aucune lacune connue',
		},
		'no-metric-inventory': {
			short: 'Aucun détail métrique',
			why: 'l’index historique ne publie pas la couverture par métrique',
		},
		'no-retained-data': {
			short: 'Aucune donnée conservée',
			why: 'aucune donnée n’est conservée pour cette plage',
		},
	},
};

export interface AbsenceDescription {
	readonly label: string;
	readonly why: string;
	readonly tone: 'unknown';
}

function interpolate(template: string, params?: Readonly<Record<string, string | number>>): string {
	if (!params) return template;
	return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
		name in params ? String(params[name]) : whole,
	);
}

export function describeAbsence(
	reason: AbsenceReasonKey,
	locale: Locale,
	params?: Readonly<Record<string, string | number>>,
): AbsenceDescription {
	const table = ABSENCE_COPY[locale] ?? ABSENCE_COPY.en;
	const copy = table[reason] ?? table['not-reported'];
	return {
		label: copy.short,
		why: interpolate(copy.why, params),
		tone: 'unknown',
	};
}

export function absenceShort(reason: AbsenceReasonKey, locale: Locale): string {
	return describeAbsence(reason, locale).label;
}

export function absenceSentence(
	reason: AbsenceReasonKey,
	locale: Locale,
	params?: Readonly<Record<string, string | number>>,
): string {
	const description = describeAbsence(reason, locale, params);
	return `${description.label} · ${description.why}`;
}

export type LiveAbsenceField = keyof typeof LIVE_FIELD_FAMILY;
const LIVE_FIELD_FAMILY = {
	position: 'vehicles',
	'vehicle-delay': 'vehicles',
	occupancy: 'vehicles',
	'next-stop': 'vehicles',
	'vehicle-route': 'vehicles',
	'vehicle-trip': 'vehicles',
	'trip-prediction': 'trips',
	'trip-prediction-delay': 'trips',
	'trip-delay': 'trips',
	'trip-route': 'trips',
	prediction: 'departures',
	'prediction-delay': 'departures',
} as const satisfies Record<string, LiveFamily>;
export interface LiveAbsenceContext {
	readonly providerId?: string;
	readonly staleCutoffS?: number;
	readonly familyStates?: Readonly<
		Partial<Record<LiveFamily, { readonly health: { readonly state: FeedHealthState } }>>
	>;
	readonly notReporting?: boolean;
	readonly unsupported?: boolean;
	readonly scheduleMissing?: boolean;
}
/** Feed health takes precedence over an individual vehicle's silence. */
export function liveAbsenceReason(
	field: LiveAbsenceField,
	context: LiveAbsenceContext = {},
): AbsenceReasonKey {
	if (context.unsupported) return 'metro-no-realtime';
	if (context.scheduleMissing) return 'not-in-schedule';
	const state = context.familyStates?.[LIVE_FIELD_FAMILY[field]]?.health.state;
	if (state === 'retrying' || state === 'failed-no-data') return 'refresh-unavailable';
	if (state === 'stale' || state === 'refresh-unavailable') return 'report-behind';
	if (state === 'never-loaded') return 'not-loaded';
	if (context.notReporting) return 'not-reporting';
	return field === 'prediction' || field === 'trip-prediction' ? 'no-prediction' : 'not-reported';
}
const LIVE_ABSENCE_CONTEXT = Symbol('live-absence');
export function provideLiveAbsenceContext(reader: () => LiveAbsenceContext): void {
	setContext(LIVE_ABSENCE_CONTEXT, reader);
}
export function readLiveAbsenceContext(): () => LiveAbsenceContext {
	return getContext<(() => LiveAbsenceContext) | undefined>(LIVE_ABSENCE_CONTEXT) ?? (() => ({}));
}

export { routeNameFallback, stopNameFallback } from './nameFallback.ts';
