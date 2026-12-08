import type { ChartPoint, ChartTick } from '@yesid/ui/chart';
import { intl, type Locale } from '#lib/i18n/index.ts';
import type {
	GpsIntegrityAnswer,
	GpsIntegrityExample,
	MissingDataAnswer,
} from '#lib/server/engine.ts';
import {
	compactServiceDay,
	countedUnit,
	noLineInFeed,
	notInFeed,
	recordDate,
	recordPercent,
	singularCount,
	type AgencyName,
} from '#lib/site/presenter.ts';
import { choose, tally } from '../record/recordText.ts';

const axisPercent = (value: number, locale: Locale) =>
	intl.number(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);

export interface HealthFact {
	id: string;
	label: string;
	value: string;
	detail?: string;
}

export function missingDataFacts(
	answer: MissingDataAnswer,
	locale: Locale,
): {
	facts: HealthFact[];
	notice: string | null;
	sample: string | null;
} {
	const { summary } = answer;
	const stops = summary.stops;
	const trips = summary.trips;
	const facts: HealthFact[] = [];

	if (
		summary.covered_hours != null &&
		summary.scheduled_hours != null &&
		summary.scheduled_hours > 0
	) {
		const share = summary.hours_coverage_share;
		facts.push({
			id: 'hours_covered',
			label: choose(locale, 'Service hours covered', 'Heures de service couvertes'),
			value:
				share == null
					? `${tally(summary.covered_hours, locale)} / ${tally(summary.scheduled_hours, locale)}`
					: `${tally(summary.covered_hours, locale)} / ${tally(summary.scheduled_hours, locale)} (${recordPercent(share, locale)})`,
			detail:
				summary.days_partial > 0
					? choose(
							locale,
							`${tally(summary.days_partial, locale)} of ${tally(summary.days_measured, locale)} measured days under 90% hours covered`,
							`${tally(summary.days_partial, locale)} des ${tally(summary.days_measured, locale)} jours mesurés sous 90\u00a0% d’heures couvertes`,
						)
					: choose(
							locale,
							'Hours when live data kept arriving',
							'Heures où les données en direct arrivaient sans interruption',
						),
		});
	}

	if (stops && stops.scheduled > 0) {
		facts.push({
			id: 'observed',
			label: choose(locale, 'Observed stop arrivals', 'Passages observés aux arrêts'),
			value:
				stops.observed_share == null
					? tally(stops.observed, locale)
					: recordPercent(stops.observed_share, locale),
			detail: choose(
				locale,
				`${tally(stops.observed, locale)} of ${tally(stops.scheduled, locale)} scheduled stop arrivals`,
				`${tally(stops.observed, locale)} des ${tally(stops.scheduled, locale)} passages prévus`,
			),
		});
		const tripSilentNote =
			trips && trips.scheduled > 0
				? choose(
						locale,
						` · ${tally(trips.bus_silent, locale)} trips without a live signal`,
						` · ${tally(trips.bus_silent, locale)} trajets sans signal en direct`,
					)
				: '';
		facts.push({
			id: 'bus_silent',
			label: choose(locale, 'Vehicle reported nothing', 'Véhicule muet'),
			value:
				stops.bus_silent_share == null
					? tally(stops.bus_silent, locale)
					: recordPercent(stops.bus_silent_share, locale),
			detail:
				choose(
					locale,
					`${tally(stops.bus_silent, locale)} stop arrivals while live feeds were up`,
					`${tally(stops.bus_silent, locale)} passages alors que les flux fonctionnaient`,
				) + tripSilentNote,
		});
		const tripDownNote =
			trips && trips.scheduled > 0
				? choose(
						locale,
						` · ${tally(trips.feed_down, locale)} trips during feed gaps`,
						` · ${tally(trips.feed_down, locale)} trajets pendant les pannes de flux`,
					)
				: '';
		facts.push({
			id: 'feed_down',
			label: choose(locale, 'Feed was down', 'Flux indisponible'),
			value:
				stops.feed_down_share == null
					? tally(stops.feed_down, locale)
					: recordPercent(stops.feed_down_share, locale),
			detail:
				choose(
					locale,
					`${tally(stops.feed_down, locale)} stop arrivals with no usable feed received`,
					`${tally(stops.feed_down, locale)} passages sans flux utilisable reçu`,
				) + tripDownNote,
		});
	}

	const notices: string[] = [];
	if (summary.days_partial > 0) {
		notices.push(
			choose(
				locale,
				`${tally(summary.days_partial, locale)} ${summary.days_partial === 1 ? 'day had' : 'days had'} under 90% of scheduled service hours covered.`,
				`${tally(summary.days_partial, locale)} ${summary.days_partial === 1 ? 'jour avait' : 'jours avaient'} moins de 90\u00a0% des heures de service prévues couvertes.`,
			),
		);
	}
	if (summary.days_below_min_coverage > 0) {
		notices.push(
			choose(
				locale,
				`${tally(summary.days_below_min_coverage, locale)} ${summary.days_below_min_coverage === 1 ? 'day fell' : 'days fell'} under 25% of scheduled stops observed and ${summary.days_below_min_coverage === 1 ? 'is' : 'are'} excluded from multi-day on-time totals.`,
				`${tally(summary.days_below_min_coverage, locale)} ${summary.days_below_min_coverage === 1 ? 'jour est tombé' : 'jours sont tombés'} sous 25\u00a0% des passages prévus observés et ${summary.days_below_min_coverage === 1 ? 'est exclu' : 'sont exclus'} des totaux sur plusieurs jours.`,
			),
		);
	}

	const sample =
		stops && stops.scheduled > 0
			? `${countedUnit(stops.scheduled, 'event', locale)}, ${countedUnit(summary.days_measured, 'day', locale)}`
			: summary.days_in_range > 0
				? countedUnit(summary.days_in_range, 'day', locale)
				: null;

	return {
		facts,
		notice: notices.length ? notices.join(' ') : null,
		sample,
	};
}

export interface MissingDataTrendSeries {
	granularity: 'week' | 'day';
	busSilent: ChartPoint[];
	feedDown: ChartPoint[];
	ticks: ChartTick[];
	yTicks: ChartTick[];
	xDomain: [number, number];
	yDomain: [number, number];
	readings: {
		key: string;
		heading: string;
		rows: { label: string; value: string }[];
	}[];
	tableRows: {
		id: string;
		label: string;
		hours: string;
		busSilent: string;
		feedDown: string;
		totalMissing: string;
	}[];
}

export function missingDataTrend(
	answer: MissingDataAnswer,
	locale: Locale,
): MissingDataTrendSeries | null {
	const useWeeks = answer.weeks.length >= 2;
	const buckets = useWeeks
		? answer.weeks.map((week) => ({
				id: week.week_start,
				label: choose(
					locale,
					`Week of ${recordDate(week.week_start, locale)}`,
					`Semaine du ${recordDate(week.week_start, locale)}`,
				),
				tick: compactServiceDay(week.week_start, locale),
				covered: week.covered_hours,
				scheduled: week.scheduled_hours,
				stops: week.stops,
			}))
		: answer.days.map((day) => ({
				id: day.service_date,
				label: recordDate(day.service_date, locale),
				tick: compactServiceDay(day.service_date, locale),
				covered: day.covered_hours,
				scheduled: day.scheduled_hours,
				stops: day.stops,
			}));

	if (!buckets.length) return null;

	const busSilent: ChartPoint[] = buckets.map((bucket, index) => ({
		x: index,
		y: bucket.stops?.bus_silent_share ?? null,
	}));
	const feedDown: ChartPoint[] = buckets.map((bucket, index) => ({
		x: index,
		y: bucket.stops?.feed_down_share ?? null,
	}));
	const values = [...busSilent, ...feedDown].flatMap(({ y }) => (y === null ? [] : [y]));
	if (!values.length) return null;

	const maxShare = Math.max(...values, 0.05);
	const rawStep = maxShare > 0.6 ? 0.25 : maxShare > 0.3 ? 0.15 : maxShare > 0.12 ? 0.1 : 0.05;
	const yMax = Math.min(1, Math.ceil((maxShare + 1e-9) / rawStep) * rawStep);
	const yTicks: ChartTick[] = [];
	for (let value = 0; value <= yMax + 1e-9; value += rawStep) {
		const rounded = Math.round(value * 1000) / 1000;
		yTicks.push({ value: rounded, label: axisPercent(rounded, locale) });
	}

	const tickStep = Math.max(1, Math.ceil(buckets.length / 5));
	const ticks: ChartTick[] = buckets.flatMap((bucket, index) =>
		index === 0 || index === buckets.length - 1 || index % tickStep === 0
			? [{ value: index, label: bucket.tick }]
			: [],
	);

	const notMeasured = choose(locale, 'Not measured', 'Non mesuré');
	const busSilentLabel = choose(locale, 'Vehicle reported nothing', 'Véhicule muet');
	const feedDownLabel = choose(locale, 'Feed was down', 'Flux indisponible');
	const totalMissingLabel = choose(locale, 'Total missing', 'Total manquant');
	const hoursLabel = choose(locale, 'Hours covered', 'Heures couvertes');

	const formatShare = (value: number | null | undefined) =>
		value == null ? notMeasured : recordPercent(value, locale);
	const formatHours = (covered: number | null, scheduled: number | null) =>
		covered == null || scheduled == null || scheduled <= 0
			? notMeasured
			: choose(
					locale,
					`${tally(covered, locale)}/${tally(scheduled, locale)} hrs`,
					`${tally(covered, locale)}/${tally(scheduled, locale)} h`,
				);

	const tableRows = buckets.map((bucket) => ({
		id: bucket.id,
		label: bucket.label,
		hours: formatHours(bucket.covered, bucket.scheduled),
		busSilent: formatShare(bucket.stops?.bus_silent_share),
		feedDown: formatShare(bucket.stops?.feed_down_share),
		totalMissing: formatShare(bucket.stops?.missing_share),
	}));

	const readings = tableRows.map((row) => ({
		key: row.id,
		heading: row.label,
		rows: [
			{ label: busSilentLabel, value: row.busSilent },
			{ label: feedDownLabel, value: row.feedDown },
			{ label: totalMissingLabel, value: row.totalMissing },
			{ label: hoursLabel, value: row.hours },
		],
	}));

	return {
		granularity: useWeeks ? 'week' : 'day',
		busSilent,
		feedDown,
		ticks,
		yTicks,
		xDomain: [-0.5, Math.max(0.5, buckets.length - 0.5)],
		yDomain: [0, yMax],
		readings,
		tableRows,
	};
}

export function gpsAnomalyKindLabel(kind: GpsIntegrityExample['kind'], locale: Locale): string {
	switch (kind) {
		case 'null_island':
			return choose(locale, 'At (0, 0)', 'À (0, 0)');
		case 'out_of_bounds':
			return choose(locale, 'Outside service area', 'Hors de la zone de service');
		case 'teleport_jump':
			return choose(locale, 'Impossible jump', 'Saut impossible');
	}
}

/** `agency` names whose feed a flagged reading's missing line is missing from. */
export function gpsIntegritySummary(
	answer: GpsIntegrityAnswer,
	locale: Locale,
	agency: AgencyName | null = null,
): {
	sentence: string | null;
	facts: HealthFact[];
	examples: {
		id: string;
		label: string;
		kind: string;
		vehicle: string;
		/** The line, or whose feed left it out. */
		line: string;
		/** The line as a phrase in a sentence: "Line 51", or "No line in … feed". */
		linePhrase: string;
		detail: string;
	}[];
	sample: string | null;
} {
	const { summary } = answer;
	if (answer.state !== 'measured' || !summary) {
		return {
			sentence: null,
			facts: [],
			examples: [],
			sample: null,
		};
	}

	const sentence =
		summary.flagged_positions === 0
			? choose(
					locale,
					'No implausible vehicle coordinates or speed jumps were flagged in this period.',
					'Aucune coordonnée invraisemblable ni aucun saut de vitesse n’a été relevé pendant cette période.',
				)
			: summary.flagged_share == null
				? choose(
						locale,
						`${tally(summary.flagged_positions, locale)} ${summary.flagged_positions === 1 ? 'vehicle position was' : 'vehicle positions were'} flagged for implausible coordinates or jumps.`,
						`${tally(summary.flagged_positions, locale)} ${singularCount(summary.flagged_positions, locale) ? 'position de véhicule a été relevée' : 'positions de véhicules ont été relevées'} pour des coordonnées ou sauts invraisemblables.`,
					)
				: choose(
						locale,
						`${recordPercent(summary.flagged_share, locale)} of vehicle positions with coordinates had an implausible location or speed jump (${tally(summary.flagged_positions, locale)} flagged).`,
						`${recordPercent(summary.flagged_share, locale)} des positions de véhicules avec coordonnées présentaient un emplacement ou un saut de vitesse invraisemblable (${tally(summary.flagged_positions, locale)} ${singularCount(summary.flagged_positions, locale) ? 'relevée' : 'relevées'}).`,
					);

	const facts: HealthFact[] = [
		{
			id: 'checked',
			label: choose(locale, 'Positions with coordinates', 'Positions avec coordonnées'),
			value: tally(summary.with_coords, locale),
			detail:
				summary.missing_coords > 0
					? choose(
							locale,
							`${tally(summary.missing_coords, locale)} additional ${summary.missing_coords === 1 ? 'report' : 'reports'} had no coordinates`,
							`${tally(summary.missing_coords, locale)} ${singularCount(summary.missing_coords, locale) ? 'autre signalement n’avait' : 'autres signalements n’avaient'} pas de coordonnées`,
						)
					: undefined,
		},
		{
			id: 'null_island',
			label: choose(locale, 'Reported near (0, 0)', 'Signalées près de (0, 0)'),
			value: tally(summary.null_island, locale),
		},
		{
			id: 'out_of_bounds',
			label: choose(locale, 'Outside the service area', 'Hors de la zone de service'),
			value: tally(summary.out_of_bounds, locale),
		},
		{
			id: 'teleport_jumps',
			label: choose(locale, 'Impossible speed jumps', 'Sauts de vitesse impossibles'),
			value: tally(summary.teleport_jumps, locale),
			detail: choose(
				locale,
				`At least ${tally(answer.evidence.min_jump_metres, locale)} m at over ${tally(answer.evidence.max_plausible_speed_kmh, locale)} km/h`,
				`Au moins ${tally(answer.evidence.min_jump_metres, locale)} m à plus de ${tally(answer.evidence.max_plausible_speed_kmh, locale)} km/h`,
			),
		},
	];

	if (summary.flagged_positions > 0) {
		facts.push({
			id: 'affected',
			label: choose(locale, 'Vehicles and lines affected', 'Véhicules et lignes touchés'),
			value: choose(
				locale,
				`${tally(summary.affected_vehicles, locale)} ${summary.affected_vehicles === 1 ? 'vehicle' : 'vehicles'}, ${tally(summary.affected_routes, locale)} ${summary.affected_routes === 1 ? 'line' : 'lines'}`,
				`${tally(summary.affected_vehicles, locale)} ${summary.affected_vehicles === 1 ? 'véhicule' : 'véhicules'}, ${tally(summary.affected_routes, locale)} ${summary.affected_routes === 1 ? 'ligne' : 'lignes'}`,
			),
		});
	}

	const formatNumber = (value: number, digits = 1) =>
		intl.number(locale, { maximumFractionDigits: digits }).format(value);

	const examples = answer.examples.slice(0, 10).map((ex, index) => {
		const coord = `${ex.latitude.toFixed(4)}, ${ex.longitude.toFixed(4)}`;
		const detail =
			ex.kind === 'teleport_jump' && ex.distance_m != null && ex.implied_speed_kmh != null
				? choose(
						locale,
						`${formatNumber(ex.distance_m / 1000, 1)} km in ${formatNumber(ex.elapsed_seconds ?? 0, 0)} s (${formatNumber(ex.implied_speed_kmh, 0)} km/h)`,
						`${formatNumber(ex.distance_m / 1000, 1)} km en ${formatNumber(ex.elapsed_seconds ?? 0, 0)} s (${formatNumber(ex.implied_speed_kmh, 0)} km/h)`,
					)
				: coord;
		return {
			id: `${ex.service_date}-${ex.vehicle_id}-${index}`,
			label: recordDate(ex.service_date, locale),
			kind: gpsAnomalyKindLabel(ex.kind, locale),
			vehicle: ex.vehicle_label ?? ex.vehicle_id,
			line: ex.route_id ?? notInFeed(agency, locale),
			linePhrase:
				ex.route_id === null
					? noLineInFeed(agency, locale)
					: choose(locale, `Line ${ex.route_id}`, `Ligne ${ex.route_id}`),
			detail,
		};
	});

	const sample = choose(
		locale,
		`${tally(summary.with_coords, locale)} positions, ${countedUnit(summary.days_measured, 'day', locale)}`,
		`${tally(summary.with_coords, locale)} positions, ${countedUnit(summary.days_measured, 'day', locale)}`,
	);

	return { sentence, facts, examples, sample };
}
