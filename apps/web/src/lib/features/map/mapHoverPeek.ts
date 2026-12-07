import type { NameSeparators } from '#lib/schemas/providers.ts';
import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { notReporting } from './vehicleMotion';
import type { clock } from '@yesid/ui/state';
import { intl, type Locale } from '#lib/i18n/copy.ts';
import type { LiveIndex } from '#lib/live/index.ts';
import { choose, lowCoverageLabel } from '#lib/features/record/recordText.ts';
import { mapRecordDuration, mapRecordReading, searchCount } from '#lib/site/presenter.ts';
import { recordLayerLabels, type RecordLayerKey } from './map.copy';
import { recordMapSampleText, type RecordMark } from './recordMap';
import { MAP_RECORD_STATE } from './recordMapAnswer';
import type {
	Alert,
	OccupancyCode,
	RouteFile,
	RouteIndexEntry,
	StatusCode,
} from '#lib/schemas/index.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';

import { routeDirectionVariants } from '#lib/components/map/index.ts';
import type { AbsenceReasonKey } from '#lib/site/absence.ts';
import {
	alertMatchesRoute,
	alertMatchesStop,
	alertMatchesVehicle,
	type MapSelection,
} from './selectionSession/mapSelection';

type PeekLiveIndex = Pick<LiveIndex, 'byVehicleId' | 'vehiclesByStop' | 'byStopId'>;

export interface MapHoverPeekContext {
	readonly staleCutoffS?: number;
	readonly locale?: Locale;
	readonly nameSeparators?: NameSeparators;
	readonly index: PeekLiveIndex;
	readonly stops: readonly SlimStopEntry[];
	readonly routesIndex: readonly RouteIndexEntry[];
	readonly clock: Pick<typeof clock, 'serverNow'>;
	readonly alerts?: readonly Alert[] | null;
	readonly hoverRoute?: RouteFile | null;
	readonly departuresAvailable?: boolean;
}

export interface MapHoverPeekRouteRef {
	readonly id: string;
	/** Null when the provider publishes no long name; the peek labels it from copy. */
	readonly longName: string | null;
	readonly type: number | null;
	readonly labelInferred: boolean;
}

export interface MapHoverPeekStopRef {
	readonly id: string;
	readonly name: string;
	readonly nameAbsent: boolean;
}

export interface VehicleHoverPeek {
	readonly kind: 'vehicle';
	readonly id: string;
	readonly title: string;
	readonly route: MapHoverPeekRouteRef | null;
	readonly status: StatusCode;
	readonly delayMin: number | null;
	readonly occupancy: OccupancyCode | null;
	readonly nextStop: MapHoverPeekStopRef | null;
	readonly nextStopAbsence: AbsenceReasonKey;
	readonly notReportingAgeS: number | null;
	readonly tripId: string | null;
	readonly alerts: readonly Alert[] | null;
}

export interface RouteHoverPeek {
	readonly kind: 'route';
	readonly id: string;
	readonly title: string;
	/** Null when the provider publishes no long name; the peek labels it from copy. */
	readonly longName: string | null;
	readonly type: number;
	readonly labelInferred: boolean;
	readonly visibleVehicleCount: number;
	readonly directionLabel: string | null;
	readonly alerts: readonly Alert[] | null;
}

export interface StopHoverPeek {
	readonly kind: 'stop';
	readonly id: string;
	readonly title: string;
	readonly nameAbsent: boolean;
	readonly code: string | null;
	readonly vehicleCount: number;
	readonly departureCount: number | null;
	readonly alerts: readonly Alert[] | null;
}

export interface RecordHoverFact {
	readonly label: string;
	readonly value: string;
	readonly detail?: string;
	readonly mono?: boolean;
}

export interface RecordHoverAction {
	readonly href: string;
	readonly label: string;
}

export interface RecordHoverServingLine {
	readonly id: string;
	readonly href: string;
	readonly label: string;
}

export interface RecordHoverPeek {
	readonly kind: 'record';
	readonly id: string;
	readonly kindLabel: string;
	readonly title: string;
	readonly lineCode?: string | null;
	readonly subtitle?: string | null;
	readonly facts: readonly RecordHoverFact[];
	readonly action?: RecordHoverAction | null;
	readonly servingLines?: readonly RecordHoverServingLine[];
	readonly alerts?: null;
}

export type MapHoverPeek = VehicleHoverPeek | RouteHoverPeek | StopHoverPeek | RecordHoverPeek;

export interface MapHoverPoint {
	readonly x: number;
	readonly y: number;
}

export interface MapHoverSize {
	readonly width: number;
	readonly height: number;
}

export interface MapHoverSafeRect {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
}

/**
 * Place a floating hover peek near the cursor without covering the pointer or overlapping panels.
 * Prefers right and below, flips left or above near safe edges, and clamps inside the safe rect.
 */
export function placeMapHoverPeek(
	point: MapHoverPoint,
	card: MapHoverSize,
	safe: MapHoverSafeRect,
	offset = 16,
): MapHoverPoint {
	const maxWidth = Math.max(0, safe.right - safe.left);
	const maxHeight = Math.max(0, safe.bottom - safe.top);
	const width = Math.min(Math.max(0, card.width), maxWidth);
	const height = Math.min(Math.max(0, card.height), maxHeight);

	let x = point.x + offset;
	if (x + width > safe.right && point.x - offset - width >= safe.left) {
		x = point.x - offset - width;
	}
	x = Math.min(Math.max(x, safe.left), Math.max(safe.left, safe.right - width));

	let y = point.y + offset;
	if (y + height > safe.bottom && point.y - offset - height >= safe.top) {
		y = point.y - offset - height;
	}
	y = Math.min(Math.max(y, safe.top), Math.max(safe.top, safe.bottom - height));

	return { x: Math.round(x), y: Math.round(y) };
}

function signedDuration(seconds: number, locale: Locale): string {
	if (Math.abs(seconds) < 0.05) return '0\u00a0s';
	const formatted = mapRecordDuration(Math.abs(seconds), locale) ?? '0\u00a0s';
	return seconds > 0 ? `+${formatted}` : `−${formatted}`;
}

function unsignedDuration(seconds: number, locale: Locale): string {
	return mapRecordDuration(Math.round(seconds), locale) ?? '0\u00a0s';
}

function formatTotalLost(seconds: number, locale: Locale): string {
	if (seconds >= 3600) {
		const hours = intl.number(locale, { maximumFractionDigits: 1 }).format(seconds / 3600);
		return choose(locale, `${hours}\u00a0h total`, `${hours}\u00a0h au total`);
	}
	const minutes = intl
		.number(locale, { maximumFractionDigits: 0 })
		.format(Math.round(seconds / 60));
	return choose(locale, `${minutes}\u00a0min total`, `${minutes}\u00a0min au total`);
}

function formatSpeed(kmh: number, locale: Locale): string {
	return `${intl.number(locale, { maximumFractionDigits: 0 }).format(Math.round(kmh))}\u00a0km/h`;
}

function formatLength(metres: number, locale: Locale): string {
	return `${intl.number(locale, { maximumFractionDigits: 0 }).format(Math.round(metres))}\u00a0m`;
}

export interface RecordHoverContext {
	readonly layer: RecordLayerKey;
	readonly locale: Locale;
	readonly stateLabel: string;
	readonly stopCode?: string | null;
	readonly lineBadge?: string | null;
	readonly directionLabel?: string | null;
	readonly action?: RecordHoverAction | null;
	readonly servingLines?: readonly RecordHoverServingLine[];
}

export function buildRecordHoverPeek(
	mark: RecordMark,
	{
		layer,
		locale,
		stateLabel,
		stopCode,
		lineBadge,
		directionLabel,
		action,
		servingLines,
	}: RecordHoverContext,
): RecordHoverPeek {
	const tr = (en: string, fr: string) => choose(locale, en, fr);
	const kindLabel = recordLayerLabels[locale][layer];
	const piecePart =
		mark.pieces && mark.pieces > 1 && mark.piece
			? tr(`Part ${mark.piece} of ${mark.pieces}`, `Tronçon ${mark.piece} sur ${mark.pieces}`)
			: null;
	const stopTag = stopCode ? tr(`Stop ${stopCode}`, `Arrêt ${stopCode}`) : null;
	const subtitle = [stopTag, piecePart, directionLabel || null].filter(Boolean).join(' · ') || null;
	const facts: RecordHoverFact[] = [];
	const measured = mark.state === MAP_RECORD_STATE.measured && mark.value !== null;

	if (layer === 'clear-run' || layer === 'speed') {
		const delay = mark.timeLostSeconds ?? (layer === 'clear-run' ? mark.value : null);
		const cleanSpeed = mark.clearRunSpeedKmh ?? (layer === 'speed' ? mark.value : null);
		const typicalSpeed = mark.typicalSpeedKmh ?? null;
		const cleanSeconds = mark.clearRunSeconds ?? mark.reference ?? null;
		const medianSeconds = mark.medianSeconds ?? mark.median ?? null;
		const totalLost = mark.totalTimeLostSeconds ?? null;

		if (measured) {
			if (layer === 'speed' && cleanSpeed != null) {
				facts.push({
					label: tr('Clean speed', 'Vitesse libre'),
					value: formatSpeed(cleanSpeed, locale),
					detail:
						typicalSpeed != null
							? tr(
									`run speed ${formatSpeed(typicalSpeed, locale)}`,
									`vitesse réelle ${formatSpeed(typicalSpeed, locale)}`,
								)
							: undefined,
					mono: true,
				});
			}
			if (delay != null) {
				facts.push({
					label: tr('Traffic delay', 'Ralentissement'),
					value: signedDuration(delay, locale),
					detail:
						totalLost != null && totalLost >= 60 ? formatTotalLost(totalLost, locale) : undefined,
					mono: true,
				});
			}
			if (layer === 'clear-run' && (typicalSpeed != null || cleanSpeed != null)) {
				const primarySpeed =
					typicalSpeed != null
						? formatSpeed(typicalSpeed, locale)
						: formatSpeed(cleanSpeed!, locale);
				const compareDetail =
					typicalSpeed != null && cleanSpeed != null
						? tr(
								`vs ${formatSpeed(cleanSpeed, locale)} clean`,
								`contre ${formatSpeed(cleanSpeed, locale)} libre`,
							)
						: undefined;
				facts.push({
					label:
						typicalSpeed != null
							? tr('Run speed', 'Vitesse réelle')
							: tr('Clean speed', 'Vitesse libre'),
					value: primarySpeed,
					detail: compareDetail,
					mono: true,
				});
			}
			if (medianSeconds != null && cleanSeconds != null) {
				const lengthNote =
					mark.lengthM && mark.lengthM > 0 ? ` · ${formatLength(mark.lengthM, locale)}` : '';
				facts.push({
					label: tr('Pass time', 'Temps de passage'),
					value: unsignedDuration(medianSeconds, locale),
					detail:
						tr(
							`vs ${unsignedDuration(cleanSeconds, locale)} clean`,
							`contre ${unsignedDuration(cleanSeconds, locale)} fluide`,
						) + lengthNote,
					mono: true,
				});
			}
			if (mark.sample !== null) {
				const passes = searchCount(mark.sample, locale);
				facts.push({
					label: tr('Observed', 'Observé'),
					value: tr(`${passes} observed passes`, `${passes} passages observés`),
				});
			}
		} else {
			facts.push({
				label: tr('Status', 'État'),
				value: stateLabel,
			});
			if (mark.sample !== null) {
				const observed = searchCount(mark.sample, locale);
				const required =
					mark.minimumSample != null ? searchCount(mark.minimumSample, locale) : null;
				facts.push({
					label: tr('Observed', 'Observé'),
					value:
						mark.readingState === 'too_few_to_judge' && required
							? tr(
									`${observed} of ${required} passes needed`,
									`${observed} passages sur ${required} requis`,
								)
							: tr(`${observed} observed passes`, `${observed} passages observés`),
				});
			}
		}
	} else if (layer === 'corridors') {
		if (measured) {
			facts.push({
				label: tr('Schedule delay', 'Retard à l’horaire'),
				value: signedDuration(mark.value!, locale),
				detail: tr('vs timetable', 'par rapport à l’horaire'),
				mono: true,
			});
		} else {
			facts.push({ label: tr('Status', 'État'), value: stateLabel });
		}
		const sample = recordMapSampleText(mark, false, locale);
		if (sample) {
			facts.push({ label: tr('Observed', 'Observé'), value: sample });
		}
	} else if (layer === 'stops') {
		if (measured) {
			facts.push({
				label: tr('Late (>5\u00a0min)', 'En retard (>5\u00a0min)'),
				value: mapRecordReading(mark.value!, true, locale) ?? '',
				mono: true,
			});
		} else {
			facts.push({ label: tr('Status', 'État'), value: stateLabel });
		}
		const sample = recordMapSampleText(mark, true, locale);
		if (sample) {
			facts.push({ label: tr('Observed', 'Observé'), value: sample });
		}
	} else {
		if (measured) {
			facts.push({
				label: tr('Extra wait', 'Attente en plus'),
				value: signedDuration(mark.value!, locale),
				detail: tr('beyond scheduled wait', 'au-delà de l’attente prévue'),
				mono: true,
			});
		} else {
			facts.push({ label: tr('Status', 'État'), value: stateLabel });
		}
		if (mark.sample !== null) {
			const observed = searchCount(mark.sample, locale);
			const required = mark.minimumSample != null ? searchCount(mark.minimumSample, locale) : null;
			const base =
				mark.readingState === 'too_few_to_judge' && required
					? tr(
							`${observed} of ${required} intervals needed`,
							`${observed} intervalles sur ${required} requis`,
						)
					: tr(`${observed} observed intervals`, `${observed} intervalles observés`);
			facts.push({
				label: tr('Observed', 'Observé'),
				value: mark.lowCoverage ? `${lowCoverageLabel[locale]} · ${base}` : base,
			});
		}
	}

	return {
		kind: 'record',
		id: mark.id,
		kindLabel,
		title: mark.name,
		lineCode: lineBadge ?? null,
		subtitle,
		facts,
		action: action ?? null,
		...(servingLines?.length ? { servingLines } : {}),
		alerts: null,
	};
}

function routeRef(
	routeId: string | null | undefined,
	routes: readonly RouteIndexEntry[],
): MapHoverPeekRouteRef | null {
	if (!routeId) return null;
	const route = routes.find((candidate) => candidate.id === routeId);
	const publishedLongName = route?.long?.trim();
	return {
		id: routeId,
		longName: publishedLongName || null,
		type: route?.type ?? null,
		labelInferred: !publishedLongName,
	};
}

function stopRef(
	stopId: string | null | undefined,
	stops: readonly SlimStopEntry[],
): MapHoverPeekStopRef | null {
	if (!stopId) return null;
	const stop = stops.find((candidate) => candidate.id === stopId);
	if (!stop) return null;
	const publishedName = stop.name.trim();
	return {
		id: stop.id,
		name: stopDisplayName(publishedName) || stop.id,
		nameAbsent: publishedName.length === 0,
	};
}

export function resolveMapHoverPeek(
	selection: MapSelection | null,
	context: MapHoverPeekContext,
): MapHoverPeek | null {
	if (!selection) return null;

	if (selection.kind === 'vehicle') {
		const vehicle = context.index.byVehicleId.get(selection.id);
		if (!vehicle) return null;
		const hasNextStop = vehicle.next_stop != null && vehicle.next_stop !== '';
		return {
			kind: 'vehicle',
			id: vehicle.id,
			title: vehicle.label ?? vehicle.id,
			route: routeRef(vehicle.route, context.routesIndex),
			status: vehicle.status,
			delayMin: vehicle.delay_min ?? null,
			occupancy: vehicle.occupancy ?? null,
			nextStop: stopRef(vehicle.next_stop, context.stops),
			nextStopAbsence: hasNextStop ? 'not-in-schedule' : 'not-reported',
			notReportingAgeS:
				notReporting(vehicle, context.clock.serverNow, context.staleCutoffS)?.ageS ?? null,
			tripId: vehicle.trip ?? null,
			alerts:
				context.alerts == null
					? null
					: context.alerts.filter((alert) => alertMatchesVehicle(alert, vehicle)),
		};
	}

	if (selection.kind === 'route') {
		const route = context.routesIndex.find((candidate) => candidate.id === selection.id);
		if (!route) return null;
		const publishedLongName = route.long?.trim();
		let visibleVehicleCount = 0;
		for (const vehicle of context.index.byVehicleId.values()) {
			if (vehicle.route === route.id) visibleVehicleCount += 1;
		}
		const hoverRoute = context.hoverRoute?.id === route.id ? context.hoverRoute : null;
		const variants = hoverRoute
			? routeDirectionVariants(hoverRoute, context.locale, context.nameSeparators)
			: [];
		const variant =
			selection.variantKey != null
				? (variants.find((candidate) => candidate.key === selection.variantKey) ?? null)
				: selection.direction != null
					? (variants.find((candidate) => candidate.dir === selection.direction) ?? null)
					: (variants[0] ?? null);
		return {
			kind: 'route',
			id: route.id,
			title: route.short || route.id,
			longName: publishedLongName || null,
			type: route.type,
			labelInferred: !publishedLongName,
			visibleVehicleCount,
			directionLabel: variant?.label ?? null,
			alerts:
				context.alerts == null
					? null
					: context.alerts.filter((alert) => alertMatchesRoute(alert, route.id)),
		};
	}

	const stop = context.stops.find((candidate) => candidate.id === selection.id);
	if (!stop) return null;
	const publishedName = stop.name.trim();
	return {
		kind: 'stop',
		id: stop.id,
		title: stopDisplayName(publishedName) || `Stop ${stop.id}`,
		nameAbsent: publishedName.length === 0,
		code: stop.code ?? null,
		vehicleCount: context.index.vehiclesByStop.get(stop.id)?.size ?? 0,
		departureCount:
			context.departuresAvailable === true
				? (context.index.byStopId.get(stop.id)?.length ?? 0)
				: null,
		alerts:
			context.alerts == null
				? null
				: context.alerts.filter((alert) => alertMatchesStop(alert, stop.id)),
	};
}

/**
 * The open detail panel already shows everything the peek would say about its
 * own selection, so the peek steps aside for it. Direction and variant are
 * ignored: hovering any part of the selected line is still the same line.
 */
export function peekRepeatsDetail(
	peek: Pick<MapHoverPeek, 'kind' | 'id'> | null,
	detailSelection: Pick<MapSelection, 'kind' | 'id'> | null,
): boolean {
	return (
		peek != null &&
		detailSelection != null &&
		peek.kind === detailSelection.kind &&
		peek.id === detailSelection.id
	);
}
