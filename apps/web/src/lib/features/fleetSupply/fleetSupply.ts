import { intl, type Locale } from '#lib/i18n/index.ts';
import type { FleetSupply } from '#lib/server/engine.ts';
import { choose, tally } from '#lib/features/record/recordText.ts';
import {
	serviceDateGap,
	vehicleNumbersNotStable,
	vehiclePositionsNotPublished,
	vehiclePositionsNotReceived,
	type AgencyName,
} from '#lib/site/presenter.ts';

export function formatConcurrency(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Not measured', 'Non mesuré');
	return intl.number(locale, { maximumFractionDigits: 1 }).format(value);
}

export function formatSignedGap(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Not measured', 'Non mesuré');
	if (Math.abs(value) < 0.05) return '0';
	return intl.number(locale, { maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(value);
}

export function formatSupplyRatio(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Not measured', 'Non mesuré');
	return intl.number(locale, { style: 'percent', maximumFractionDigits: 0 }).format(value);
}

export function formatFleetHours(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Unknown', 'Inconnu');
	const formatted = intl
		.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
		.format(value);
	return choose(locale, `${formatted} h`, `${formatted}\u00a0h`);
}

export function formatCoveragePercent(value: number, locale: Locale): string {
	return intl.number(locale, { style: 'percent', maximumFractionDigits: 0 }).format(value);
}

export function formatSlotClock(slot: string, locale: Locale): string {
	const [hoursRaw, minutesRaw = '00'] = slot.split(':');
	const hours = Number(hoursRaw);
	if (!Number.isFinite(hours)) return slot;
	if (locale === 'fr') return `${hours}\u00a0h\u00a0${minutesRaw}`;
	return `${String(hours).padStart(2, '0')}:${minutesRaw}`;
}

export function formatDayType(dayType: FleetSupply['day_type'], locale: Locale): string {
	const labels: Record<typeof dayType, [string, string]> = {
		weekday: ['Weekday', 'Semaine'],
		saturday: ['Saturday', 'Samedi'],
		sunday: ['Sunday', 'Dimanche'],
	};
	return choose(locale, ...labels[dayType]);
}

export function formatFleetSupplyReason(
	reason: string | null,
	locale: Locale,
	agency: AgencyName | null = null,
): string {
	if (reason === 'no_vehicle_positions_feed') return vehiclePositionsNotPublished(agency, locale);
	if (reason === 'unstable_vehicle_ids') return vehicleNumbersNotStable(agency, locale);
	if (reason === 'capture_gap') return vehiclePositionsNotReceived(locale);
	return (
		serviceDateGap(reason, locale) ??
		choose(
			locale,
			'Fleet supply could not be measured for this service date.',
			'L’offre de véhicules n’a pas pu être mesurée pour cette date de service.',
		)
	);
}

export interface FleetSupplyChartModel {
	xDomain: [number, number];
	yDomain: [number, number];
	xTicks: Array<{ value: number; label: string }>;
	yTicks: Array<{ value: number; label: string }>;
	activePoints: Array<{ x: number; y: number | null }>;
	scheduledPoints: Array<{ x: number; y: number | null }>;
	positions: number[];
	details: Array<{
		key: string;
		heading: string;
		rows: Array<{ label: string; value: string }>;
	}>;
}

/**
 * Project time-bucketed fleet supply slots onto @yesid/ui ChartFrame coordinates.
 * Capture-gap slots emit `y: null` for active vehicles so ChartLineSeries breaks honestly.
 */
export function fleetSupplyChart(answer: FleetSupply, locale: Locale): FleetSupplyChartModel {
	const slots = answer.slots;
	const maxHour = Math.max(24, ...slots.map((slot) => Math.ceil(slot.end_seconds / 3600)));
	const peakValue = Math.max(
		1,
		...slots.map((slot) => Math.max(slot.scheduled_trips_active, slot.vehicles_in_service ?? 0)),
	);
	const yStep = peakValue <= 10 ? 2 : peakValue <= 50 ? 10 : peakValue <= 200 ? 50 : 100;
	const yTop = Math.ceil(peakValue / yStep) * yStep;

	const xTicks: Array<{ value: number; label: string }> = [];
	for (let hour = 0; hour <= maxHour; hour += 4) {
		xTicks.push({
			value: hour,
			label: locale === 'fr' ? `${hour}\u00a0h` : `${String(hour).padStart(2, '0')}:00`,
		});
	}
	const yTicks: Array<{ value: number; label: string }> = [];
	const tickStep = Math.max(1, Math.ceil(yTop / 4 / yStep) * yStep);
	for (let value = 0; value <= yTop; value += tickStep) {
		yTicks.push({ value, label: tally(value, locale) });
	}
	if (yTicks[yTicks.length - 1]?.value !== yTop) {
		yTicks.push({ value: yTop, label: tally(yTop, locale) });
	}

	const activePoints: Array<{ x: number; y: number | null }> = [];
	const scheduledPoints: Array<{ x: number; y: number | null }> = [];
	const positions: number[] = [];
	const details: FleetSupplyChartModel['details'] = [];

	for (const slot of slots) {
		const x = slot.start_seconds / 3600;
		positions.push(x);
		activePoints.push({
			x,
			y: slot.state === 'measured' ? slot.vehicles_in_service : null,
		});
		scheduledPoints.push({
			x,
			y: slot.scheduled_trips_active,
		});
		const clock = formatSlotClock(slot.slot, locale);
		if (slot.state === 'measured' && slot.vehicles_in_service !== null) {
			details.push({
				key: slot.slot,
				heading: clock,
				rows: [
					{
						label: choose(locale, 'Vehicles in service', 'Véhicules en service'),
						value: formatConcurrency(slot.vehicles_in_service, locale),
					},
					{
						label: choose(locale, 'Scheduled trips', 'Trajets prévus'),
						value: formatConcurrency(slot.scheduled_trips_active, locale),
					},
					{
						label: choose(locale, 'Supply gap', 'Écart d’offre'),
						value: formatSignedGap(slot.supply_gap, locale),
					},
					{
						label: choose(locale, 'Out of service', 'Hors service'),
						value: formatConcurrency(slot.vehicles_out_of_service ?? 0, locale),
					},
				],
			});
		} else {
			details.push({
				key: slot.slot,
				heading: clock,
				rows: [
					{
						label: choose(locale, 'Vehicles in service', 'Véhicules en service'),
						value: choose(
							locale,
							'Not measured (data interrupted)',
							'Non mesuré (réception interrompue)',
						),
					},
					{
						label: choose(locale, 'Scheduled trips', 'Trajets prévus'),
						value: formatConcurrency(slot.scheduled_trips_active, locale),
					},
				],
			});
		}
	}

	return {
		xDomain: [0, maxHour],
		yDomain: [0, yTop],
		xTicks,
		yTicks,
		activePoints,
		scheduledPoints,
		positions,
		details,
	};
}
