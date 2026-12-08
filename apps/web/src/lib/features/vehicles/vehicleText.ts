import {
	feedCodeNote,
	hoursReading,
	isFeedCode,
	liveStatusWords,
	longDate,
	minuteReading,
	missingVehicleDetail,
	noOccupancyInformation,
	recordDate,
	recordPercent,
	recordRatio,
	serviceWeekday,
	singularCount,
	vehiclesNotTracked,
	type AgencyName,
} from '#lib/site/presenter.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { intl } from '#lib/i18n/index.ts';
import { choose, tally } from '#lib/features/record/recordText.ts';
import type { LateNotice } from '#lib/live/liveNotice.ts';
import type { RecordMeasure, RecordSeries } from '#lib/server/engine.ts';
import { addIsoDays } from '#lib/record/selection.ts';
import { recordState } from '#lib/features/record/recordStates.ts';
import type { Vehicle } from '#lib/schemas/index.ts';
import { OCCUPANCY_LABELS, STATUS_LABELS } from '#lib/providers/enumLabels.ts';

export const assignmentCaution = {
	en: 'A vehicle’s lateness mostly reflects the lines and hours it is assigned to.',
	fr: 'Le retard d’un véhicule reflète surtout les lignes et les heures qu’on lui confie.',
};

/**
 * One vehicle's page title. A published label or a painted number names the vehicle; a feed code
 * does not, so the title stays "Vehicle" and a note says what the code is.
 */
export function vehicleHeading(
	label: string | null | undefined,
	id: string,
	agency: AgencyName | null,
	locale: Locale,
): { title: string; note: { prefix: string; code: string } | null } {
	const shown = label || (isFeedCode(id) ? null : id);
	const vehicle = choose(locale, 'Vehicle', 'Véhicule');
	return shown
		? { title: `${vehicle} ${shown}`, note: null }
		: { title: vehicle, note: { prefix: feedCodeNote(agency, locale), code: id } };
}

export function vehicleBenchmarkText(share: number, locale: Locale) {
	const percent = recordPercent(share, locale);
	return choose(
		locale,
		`Over the same dates, the lines it ran were on time ${percent} of the time.`,
		`Aux mêmes dates, les lignes qu’il a assurées étaient à l’heure ${percent} du temps.`,
	);
}

export function longestSilence(evidence: RecordMeasure['evidence'], locale: Locale) {
	const {
		counts: { longest_silent_seconds: seconds },
		longest_silent_date: day,
	} = evidence;
	if (seconds == null || seconds <= 0 || !day) return null;
	const duration =
		seconds < 120
			? `${tally(seconds, locale)}\u00a0s`
			: seconds >= 3600
				? hoursReading(seconds / 3600, locale)
				: minuteReading(seconds / 60, locale);
	const date = recordDate(day, locale);
	return choose(
		locale,
		`Longest: ${duration} on ${date}`,
		`Plus longue\u00a0: ${duration} le ${date}`,
	);
}

export const sectionTitles = {
	fleet: ['Days in service by vehicle', 'Jours en service par véhicule'],
	service: ['Days and hours in service', 'Jours et heures en service'],
	lines: ['Lines and trips run', 'Lignes et trajets effectués'],
	reporting: ['Stopped reporting', 'Interruptions de signalement'],
	completion: ['Unfinished trips', 'Trajets non terminés'],
	punctuality: ['On-time record', 'Bilan de ponctualité'],
} as const;

/**
 * The vehicle's room on board as its report gives it: a level, a state past the five levels
 * (not accepting passengers, not boardable, or the agency's own "no information"), or a share.
 * Missing, it names the agency only when the declaration says its feed leaves room on board out.
 */
export function roomOnBoardReading(
	vehicle: Pick<Vehicle, 'occupancy' | 'occupancy_state' | 'occupancy_percentage'>,
	locale: Locale,
	gap: { agency?: AgencyName | null; unpublished?: readonly string[] } = {},
): string {
	if (vehicle.occupancy) return OCCUPANCY_LABELS[locale][vehicle.occupancy];
	if (vehicle.occupancy_state === 'not_accepting')
		return choose(locale, 'Not accepting passengers', 'N’accepte pas de passagers');
	if (vehicle.occupancy_state === 'not_boardable')
		return choose(locale, 'Cannot be boarded', 'Embarquement impossible');
	// A real share wins over the "no data" level sent with it.
	if (vehicle.occupancy_percentage != null) {
		const share = intl.number(locale).format(vehicle.occupancy_percentage);
		return choose(locale, `${share}% full`, `Occupé à ${share}\u00a0%`);
	}
	if (vehicle.occupancy_state === 'no_data')
		return noOccupancyInformation(gap.agency ?? null, locale);
	return missingVehicleDetail('room-on-board', locale, gap);
}

export function vehicleStatus(vehicle: Pick<Vehicle, 'status'>, locale: Locale) {
	return vehicle.status === 'on_time'
		? choose(locale, 'On time', 'À l’heure')
		: STATUS_LABELS[locale][vehicle.status];
}

export function vehicleHeadline(vehicle: Pick<Vehicle, 'status' | 'delay_min'>, locale: Locale) {
	const delay = vehicle.delay_min;
	if (vehicle.status === 'unknown' || delay == null)
		return { value: choose(locale, 'Delay unknown', 'Retard inconnu'), timing: null };
	const { label: value } = liveStatusWords(
		vehicle.status,
		vehicleStatus(vehicle, locale),
		delay * 60,
		locale,
	);
	if (vehicle.status !== 'on_time')
		return { value, timing: choose(locale, 'against the timetable', 'par rapport à l’horaire') };
	if (delay === 0) return { value, timing: choose(locale, 'on the timetable', 'à l’heure prévue') };
	const minutes = tally(Math.abs(delay), locale);
	return {
		value,
		timing:
			delay > 0
				? choose(locale, `${minutes} min behind the timetable`, `${minutes} min après l’horaire`)
				: choose(locale, `${minutes} min ahead of the timetable`, `${minutes} min avant l’horaire`),
	};
}

export function vehicleReading(
	answer: RecordMeasure,
	measure: string,
	locale: Locale,
	agency: AgencyName | null = null,
): string {
	if (answer.state !== 'measured')
		return vehicleRecordState(answer.state, answer.state_text[locale], locale, agency);
	const value = answer.value[measure];
	if (value == null) return choose(locale, 'Unknown', 'Inconnu');
	if (measure === 'vehicle_on_time') return recordPercent(value, locale);
	return intl
		.number(locale, {
			maximumFractionDigits: measure === 'vehicle_reporting_gaps_per_100_hours' ? 1 : 2,
		})
		.format(value);
}

export function vehicleRecordState(
	state: string | undefined,
	text: string,
	locale: Locale,
	agency: AgencyName | null = null,
) {
	return state === 'not_tracked' ? vehiclesNotTracked(agency, locale) : text;
}

export function vehicleLines(answer: RecordSeries) {
	return answer.cells
		.filter(({ key }) => typeof key.line === 'string')
		.sort((a, b) => (b.value.vehicle_trips_run ?? -1) - (a.value.vehicle_trips_run ?? -1));
}

export const didNotReport = {
	en: 'No report that day. That is not the same as out of service.',
	fr: 'Aucun signalement ce jour-là. Cela ne veut pas dire que le véhicule était hors service.',
};

export function vehicleDayState(cell: RecordSeries['cells'][number] | undefined) {
	const service = cell?.value.vehicle_days_in_service;
	if (cell?.state !== 'measured' || service == null) return 'not_measured';
	return service === 0 ? 'not_reporting' : 'in_service';
}

export function vehicleReportDays(
	series: RecordSeries,
	period: { from: string; to: string },
	locale: Locale,
) {
	const byDay = new Map(series.cells.map((cell) => [cell.key.day, cell]));
	// A day the network was measured and this vehicle has no row is a day it sent no report.
	const measuredDays = new Set(series.evidence.days_measured ?? series.evidence.days_included);
	const peak = Math.max(
		0,
		...series.cells.map((cell) =>
			vehicleDayState(cell) === 'in_service' ? (cell.value.vehicle_hours_in_service ?? 0) : 0,
		),
	);
	const entries = [];
	for (let day = period.from; day <= period.to; day = addIsoDays(day, 1)) {
		const cell = byDay.get(day);
		// On a day the network was measured, a missing row or an "unknown" row with no reading
		// means this vehicle sent no report, not that the day went unmeasured.
		const silent =
			!cell || (cell.state === 'unknown' && cell.value.vehicle_days_in_service == null);
		const state = silent && measuredDays.has(day) ? 'not_reporting' : vehicleDayState(cell);
		const hours = cell?.value.vehicle_hours_in_service ?? null;
		const date = longDate(day, locale);
		const report =
			state === 'not_measured'
				? null
				: state === 'not_reporting'
					? { value: recordState('not_reporting').glyph, fraction: 0 }
					: {
							value: hours == null ? recordState('unknown')[locale] : hoursReading(hours, locale),
							fraction: hours != null && peak > 0 ? hours / peak : 0,
						};
		entries.push({
			id: day,
			label: serviceWeekday(day, locale),
			dateLabel: state === 'not_reporting' ? `${date}, ${didNotReport[locale]}` : date,
			report,
			state,
		});
	}
	return entries;
}

type VehicleReportDay = ReturnType<typeof vehicleReportDays>[number];

/**
 * The days a vehicle sent no report, said once under its record answer. It counts with the day
 * strip's rule, so the sentence and the strip always name the same days.
 */
export function vehicleSilentDaysNote(days: readonly VehicleReportDay[], locale: Locale) {
	const silent = days.filter(({ state }) => state === 'not_reporting').length;
	const measured = days.filter(({ state }) => state !== 'not_measured').length;
	if (!silent) return null;
	const caution = choose(
		locale,
		'That is not the same as out of service.',
		'Cela ne veut pas dire qu’il était hors service.',
	);
	const said =
		silent === measured
			? choose(
					locale,
					'It did not report on any of these days.',
					'Il n’a transmis aucun signalement ces jours-là.',
				)
			: silent === 1
				? choose(
						locale,
						'On the other day it did not report.',
						'Le jour restant, il n’a transmis aucun signalement.',
					)
				: choose(
						locale,
						`On the other ${tally(silent, locale)} days it did not report.`,
						`Les ${tally(silent, locale)} autres jours, il n’a transmis aucun signalement.`,
					);
	return `${said} ${caution}`;
}

export function vehicleServiceDays(answer: RecordMeasure, locale: Locale) {
	const active = answer.value.vehicle_days_in_service;
	const { start_date, end_date, days_included } = answer.evidence;
	const total = new Set(days_included).size;
	const selectedDays = (Date.parse(end_date) - Date.parse(start_date)) / 86_400_000 + 1;
	return {
		total,
		partial: total < selectedDays,
		ratio:
			active != null && total > 0 && active <= total
				? recordRatio(active, tally(total, locale), locale)
				: null,
	};
}

/**
 * Notice under a reporting vehicle's live answer while the feed is late: the shared Live notice,
 * followed by one short sentence for this vehicle's position.
 */
export function vehicleLastPositionNotice(notice: LateNotice, locale: Locale): string {
	return `${notice.message} ${choose(
		locale,
		'This is the last position received.',
		'Voici la dernière position reçue.',
	)}`;
}

/**
 * Notice for a vehicle page whose feed is late while no live reading is shown for this vehicle:
 * the shared hidden-data Live notice (`shown: false`), followed by this vehicle's state.
 */
export function vehicleNoReportNotice(notice: LateNotice, locale: Locale): string {
	return `${notice.message} ${choose(
		locale,
		'No report from this vehicle yet.',
		'Aucun signalement de ce véhicule pour l’instant.',
	)}`;
}

/**
 * Answer sentence for the live vehicle fleet list while the feed is late: names the count from the
 * held report, followed by the shared Live notice.
 */
export function fleetLateSentence(count: number, notice: LateNotice, locale: Locale): string {
	const lead = singularCount(count, locale)
		? choose(locale, 'vehicle in the last report.', 'véhicule dans le dernier relevé.')
		: choose(locale, 'vehicles in the last report.', 'véhicules dans le dernier relevé.');
	return `${lead} ${notice.message}`;
}
