import type { Locale } from '#lib/i18n/index.ts';
import { routeTypeLabel } from '#lib/search/stopMode.ts';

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
	const agency = provider?.labels?.[locale]?.operator;
	if (locale === 'fr') {
		return {
			short: `${mode} : temps réel non disponible`,
			long: `${agency ?? 'Cette société de transport'} ne publie pas de données temps réel (GTFS-RT) pour ce type de véhicule (${mode.toLocaleLowerCase('fr')}). Les lignes et les arrêts restent consultables selon l’horaire.`,
		};
	}
	return {
		short: `${mode}: real-time not available`,
		long: `${agency ?? 'This agency'} does not publish real-time data (GTFS-RT) for this vehicle type (${mode.toLocaleLowerCase('en')}). Its lines and stops are still shown from the schedule.`,
	};
}
