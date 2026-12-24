import { intl, type Locale } from '#lib/i18n/index.ts';
import { routeTypeLabel } from '#lib/search/stopMode.ts';
import { minuteReading } from './format/units.ts';
import { agencyName, cityAgency } from './format/agency.ts';
import { realTimeNotPublishedForType, vehiclesNotTracked } from './format/gaps.ts';

export function providerHasAlerts<T extends { inputs: Record<string, boolean> }>(
	provider: T | null | undefined,
): boolean {
	return !(provider?.inputs.i3_alerts === false && provider.inputs.service_alerts === false);
}

export function vehicleTrackingDisabled(
	provider: { inputs: Record<string, boolean> } | null | undefined,
): boolean {
	return (
		provider?.inputs.vehicle_positions === false || provider?.inputs.stable_vehicle_ids === false
	);
}

/** What a screen says where vehicles are not tracked, naming the city's agency and why. */
export function untrackedVehiclesText(
	provider:
		| (NonNullable<Parameters<typeof cityAgency>[0]> & { inputs: Record<string, boolean> })
		| null
		| undefined,
	locale: Locale,
): string {
	return vehiclesNotTracked(
		cityAgency(provider),
		locale,
		provider?.inputs.vehicle_positions !== false,
	);
}

export function lineIsScheduleOnly(
	provider:
		| {
				lines_without_live_data: readonly {
					route_ids: readonly string[];
					route_types: readonly number[];
				}[];
		  }
		| null
		| undefined,
	id: string,
	type: number | null,
): boolean {
	return (
		provider?.lines_without_live_data.some(
			(gap) => gap.route_ids.includes(id) || (type !== null && gap.route_types.includes(type)),
		) ?? false
	);
}

/**
 * Whether the agency publishes real-time data for at least one of these lines. Without it neither
 * map has anything of them to show: nothing now, and nothing recorded.
 */
export function linesHaveRealTime(
	provider:
		| (NonNullable<Parameters<typeof lineIsScheduleOnly>[0]> & { inputs: Record<string, boolean> })
		| null
		| undefined,
	lines: readonly { readonly id: string; readonly type: number | null }[],
): boolean {
	if (provider?.inputs.vehicle_positions === false && provider.inputs.trip_updates === false)
		return false;
	return lines.some(({ id, type }) => !lineIsScheduleOnly(provider, id, type));
}

/** Whether a city declares any line without live data; unknown cities keep the rail key. */
export function hasScheduleOnlyLines(provider: Parameters<typeof lineIsScheduleOnly>[0]): boolean {
	return (
		provider?.lines_without_live_data.some(
			(gap) => gap.route_ids.length > 0 || gap.route_types.length > 0,
		) ?? true
	);
}

interface LiveGapProvider {
	readonly labels?: Partial<Record<Locale, { operator: string }>>;
	/** Carries the agency's declared French form, for its article. */
	readonly download_licence?: { source?: { fr: string } } | null;
	readonly inputs: Record<string, boolean>;
	readonly lines_without_live_data: readonly {
		route_ids: readonly string[];
		route_types: readonly number[];
		labels?: Partial<Record<Locale, { short: string; long: string }>>;
	}[];
}

/** The declared gap that leaves every line of this vehicle type without live data, if any. */
export function routeTypeLiveGap<P extends LiveGapProvider>(
	provider: P | null | undefined,
	routeType: number | undefined,
): P['lines_without_live_data'][number] | undefined {
	if (routeType === undefined) return undefined;
	return provider?.lines_without_live_data.find((gap) => gap.route_types.includes(routeType));
}

/**
 * Why a Live view has no vehicles of this type: the agency publishes no real-time data for it.
 * Undefined when the type has live data (or no type is chosen).
 */
export function liveModeUnavailableNotice(
	provider: LiveGapProvider | null | undefined,
	routeType: number | undefined,
	locale: Locale,
): { short: string; long: string } | undefined {
	if (routeType === undefined) return undefined;
	const gap = routeTypeLiveGap(provider, routeType);
	const noPositions = provider?.inputs.vehicle_positions === false;
	if (!gap && !noPositions) return undefined;
	const declared = gap?.labels?.[locale];
	if (declared) return declared;
	const mode = routeTypeLabel(routeType, locale);
	const operator = provider?.labels?.[locale]?.operator;
	const agency = operator ? agencyName(operator, provider) : null;
	return {
		short:
			locale === 'fr'
				? `${mode}\u00a0: temps réel non disponible`
				: `${mode}: real-time not available`,
		long: realTimeNotPublishedForType(agency, mode.toLocaleLowerCase(locale), locale),
	};
}

export type CapabilityState = 'published' | 'partial' | 'not_published' | 'not_stated';
export type CapabilityKey =
	| 'vehicle_positions'
	| 'trip_updates'
	| 'service_alerts'
	| 'occupancy'
	| 'live_lines';

export interface AgencyCapability {
	readonly key: CapabilityKey;
	readonly label: string;
	readonly state: CapabilityState;
	/** Concrete facts behind the state, in the reader's language. */
	readonly detail?: string;
}

export interface CapabilityProvider extends LiveGapProvider {
	readonly live_source_lag_seconds?: number;
	readonly max_gap_seconds?: number;
	readonly unpublished_vehicle_fields?: readonly string[];
}

const VEHICLE_FIELD_LABELS: Record<string, Record<Locale, string>> = {
	trip: { en: 'trip', fr: 'trajet' },
	route: { en: 'line', fr: 'ligne' },
	stop: { en: 'stop', fr: 'arrêt' },
	current_status: { en: 'stop status', fr: 'état d’arrêt' },
	position: { en: 'coordinates', fr: 'coordonnées' },
};

const CAPABILITY_LABELS: Record<CapabilityKey, Record<Locale, string>> = {
	vehicle_positions: { en: 'Vehicle positions', fr: 'Positions des véhicules' },
	trip_updates: { en: 'Arrival predictions', fr: 'Prévisions de passage' },
	service_alerts: { en: 'Service alerts', fr: 'Avis de service' },
	occupancy: { en: 'Room on board', fr: 'Places à bord' },
	live_lines: { en: 'Live data on every line', fr: 'Données en direct sur toutes les lignes' },
};

export const CAPABILITY_STATE_LABELS: Record<CapabilityState, Record<Locale, string>> = {
	published: { en: 'Published', fr: 'Publié' },
	partial: { en: 'Partial', fr: 'Partiel' },
	not_published: { en: 'Not published', fr: 'Non publié' },
	not_stated: { en: 'Not stated', fr: 'Non précisé' },
};

function spanText(seconds: number, locale: Locale): string {
	return seconds < 90
		? `${intl.number(locale).format(seconds)} s`
		: (minuteReading(seconds / 60, locale) ?? `${seconds} s`);
}

function liveTimingDetail(provider: CapabilityProvider, locale: Locale): string | undefined {
	const lag = provider.live_source_lag_seconds;
	const gap = provider.max_gap_seconds;
	const parts = [
		lag
			? locale === 'fr'
				? `La source accuse environ ${spanText(lag, locale)} de retard sur le temps réel.`
				: `The source runs about ${spanText(lag, locale)} behind real time.`
			: null,
		gap
			? locale === 'fr'
				? `Une interruption compte après ${spanText(gap, locale)} sans relevé.`
				: `A gap counts after ${spanText(gap, locale)} without a reading.`
			: null,
	].filter(Boolean);
	return parts.length ? parts.join(' ') : undefined;
}

function scheduleOnlyDetail(provider: CapabilityProvider, locale: Locale): string | undefined {
	const named = provider.lines_without_live_data.flatMap((gap) => [
		...gap.route_types.map((type) => routeTypeLabel(type, locale)),
		...(gap.route_ids.length
			? [
					locale === 'fr'
						? `${gap.route_ids.length} ligne${gap.route_ids.length > 1 ? 's' : ''} nommée${gap.route_ids.length > 1 ? 's' : ''}`
						: `${gap.route_ids.length} named line${gap.route_ids.length > 1 ? 's' : ''}`,
				]
			: []),
	]);
	const unique = [...new Set(named)];
	if (!unique.length) return undefined;
	const list = new Intl.ListFormat(locale).format(unique);
	return locale === 'fr' ? `Horaire seulement\u00a0: ${list}.` : `Schedule only: ${list}.`;
}

function omittedVehicleFieldsDetail(fields: readonly string[], locale: Locale): string | undefined {
	const unique = [...new Set(fields.filter((field) => field !== 'occupancy'))];
	if (!unique.length) return undefined;
	const labels = unique.map((field) => VEHICLE_FIELD_LABELS[field]?.[locale] ?? field);
	const list = new Intl.ListFormat(locale).format(labels);
	return locale === 'fr' ? `N’inclut pas\u00a0: ${list}.` : `Omits ${list}.`;
}

function alertsState(inputs: Record<string, boolean>): CapabilityState {
	if (inputs.service_alerts === true || inputs.i3_alerts === true) return 'published';
	if (inputs.service_alerts === false && inputs.i3_alerts === false) return 'not_published';
	return 'not_stated';
}

/**
 * What the agency's open feeds publish, from its catalog entry. Every city answers the same five
 * questions, so the checklist reads the same from one city to the next.
 */
export function agencyCapabilities(
	provider: CapabilityProvider,
	locale: Locale,
): AgencyCapability[] {
	const { inputs } = provider;
	const positions = inputs.vehicle_positions === true;
	const predictions = inputs.trip_updates === true;
	const anyLive = positions || predictions;
	const item = (key: CapabilityKey, state: CapabilityState, detail?: string) => ({
		key,
		label: CAPABILITY_LABELS[key][locale],
		state,
		...(detail ? { detail } : {}),
	});
	const steadyIds = inputs.stable_vehicle_ids !== false;
	const omittedDetail = omittedVehicleFieldsDetail(
		provider.unpublished_vehicle_fields ?? [],
		locale,
	);
	const positionsComplete = steadyIds && !omittedDetail;
	const scheduleOnly = hasScheduleOnlyLines(provider);
	return [
		item(
			'vehicle_positions',
			positions ? (positionsComplete ? 'published' : 'partial') : 'not_published',
			positions
				? [
						steadyIds
							? null
							: locale === 'fr'
								? 'Sans numéro de véhicule stable.'
								: 'Without a steady vehicle number.',
						omittedDetail ?? null,
						liveTimingDetail(provider, locale),
					]
						.filter(Boolean)
						.join(' ') || undefined
				: undefined,
		),
		item('trip_updates', predictions ? 'published' : 'not_published'),
		item('service_alerts', alertsState(inputs)),
		item(
			'occupancy',
			!positions || inputs.occupancy === false
				? 'not_published'
				: inputs.occupancy === true
					? 'published'
					: 'not_stated',
		),
		item(
			'live_lines',
			!anyLive ? 'not_published' : scheduleOnly ? 'partial' : 'published',
			anyLive && scheduleOnly ? scheduleOnlyDetail(provider, locale) : undefined,
		),
	];
}

function summaryName(entry: AgencyCapability, locale: Locale): string {
	if (entry.state === 'partial' && entry.key === 'live_lines') {
		return locale === 'fr'
			? 'données en direct (certaines lignes seulement)'
			: 'live data (some lines only)';
	}
	return entry.label.toLocaleLowerCase(locale);
}

/** Compact summary for About these figures: what is published, partial, and not published. */
export function capabilitySummary(items: readonly AgencyCapability[], locale: Locale): string {
	const names = (state: CapabilityState) =>
		items.filter((entry) => entry.state === state).map((entry) => summaryName(entry, locale));
	const published = names('published');
	const partial = names('partial');
	const missing = names('not_published');
	const list = (values: string[]) => new Intl.ListFormat(locale).format(values);
	const sentences = [
		published.length
			? locale === 'fr'
				? `Publie\u00a0: ${list(published)}.`
				: `Publishes ${list(published)}.`
			: null,
		partial.length
			? locale === 'fr'
				? `Partiel\u00a0: ${list(partial)}.`
				: `Partial: ${list(partial)}.`
			: null,
		missing.length
			? locale === 'fr'
				? `Ne publie pas\u00a0: ${list(missing)}.`
				: `Does not publish ${list(missing)}.`
			: null,
	].filter(Boolean);
	return sentences.join(' ');
}
