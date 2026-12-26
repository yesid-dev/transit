import { getContext, setContext } from 'svelte';
import type { FeedHealthState, LiveFamily } from '#lib/live/store.svelte.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { AbsenceReasonKey as ServiceWindowReasonKey } from './serviceWindow';
import { PRODUCT_NAME } from './deployment.ts';

export type { AbsenceReasonKey as ServiceWindowReasonKey } from './serviceWindow';
export type { AbsenceReason, AbsenceSignals } from './serviceWindow';

export type ValueAbsenceKey =
	| 'paused'
	| 'report-behind'
	| 'refresh-unavailable'
	| 'not-loaded'
	| 'not-reported'
	| 'not-reporting'
	| 'not-in-schedule'
	| 'no-prediction'
	| 'inferred'
	| 'not-published';

export type AbsenceReasonKey = ServiceWindowReasonKey | ValueAbsenceKey;

type ReasonCopy = { readonly short: string; readonly why: string };

export const ABSENCE_COPY: Record<Locale, Record<AbsenceReasonKey, ReasonCopy>> = {
	en: {
		paused: { short: 'Paused', why: 'live data for this network is paused' },
		'report-behind': { short: 'Report behind', why: 'the live report is behind' },
		'refresh-unavailable': {
			short: 'Refresh unavailable',
			why: `${PRODUCT_NAME} could not refresh the live report`,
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
			why: `this detail is missing from the live data ${PRODUCT_NAME} has`,
		},
		'not-reporting': { short: 'Stale', why: 'this vehicle is not reporting' },
		'not-in-schedule': { short: 'Unknown', why: 'not in the schedule' },
		'no-prediction': { short: 'No estimate', why: 'no prediction available' },
		inferred: { short: 'Estimated', why: 'estimated, not published directly' },
		'not-published': {
			short: 'Not published',
			why: 'this family is not listed in the retained history index',
		},
	},
	fr: {
		paused: { short: 'En pause', why: 'les données en direct de ce réseau sont en pause' },
		'report-behind': { short: 'Rapport en retard', why: 'le rapport en direct est en retard' },
		'refresh-unavailable': {
			short: 'Indisponible',
			why: `${PRODUCT_NAME} n’a pas pu actualiser le rapport en direct`,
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
			why: `ce détail manque dans les données en direct dont dispose ${PRODUCT_NAME}`,
		},
		'not-reporting': { short: 'Obsolète', why: 'ce véhicule ne se signale pas' },
		'not-in-schedule': { short: 'Inconnu', why: 'absent de l’horaire' },
		'no-prediction': { short: 'Aucune estimation', why: 'aucune prévision disponible' },
		inferred: { short: 'Estimé', why: 'estimé, non publié directement' },
		'not-published': {
			short: 'Non publiée',
			why: 'cette famille n’apparaît pas dans l’index de l’historique conservé',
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
		Object.hasOwn(params, name) ? String(params[name]) : whole,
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
	if (state === 'paused') return 'paused';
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

export { stopNameFallback } from './nameFallback.ts';
