import type {
	ChartPoint,
	ChartTick,
	HourGridCell,
	HourGridProps,
	RangeMarkProps,
} from '@yesid/ui/chart';
import type { BandBarProps } from '#lib/components/dataviz/chart/BandBar.svelte';
import type {
	StopLadderProps,
	StopLadderStop,
} from '#lib/components/dataviz/chart/StopLadder.svelte';
import { scaleLinear } from 'd3-scale';
import { intl, type Locale } from '#lib/i18n/index.ts';
import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
import type { DelayDistribution, RecordCell, RecordSeries } from '#lib/server/engine.ts';
import {
	countedLabel,
	countedUnit,
	delayRange,
	delayReading,
	sampleWithMinimum,
	readerClock,
	recordDate,
	presentHourCell,
	recordPercent,
	stopTrendGap,
	stopTrendNone,
} from '#lib/site/presenter.ts';
import { choose, hoursCoveredText, measuredShare, tally } from '../recordText.ts';
import { recordState, type RecordState } from '../recordStates.ts';

const CANONICAL_HISTOGRAM_BOUNDARIES = [-1, 5] as const;

export function histogramTicks(
	boundaries: readonly [number, number] = CANONICAL_HISTOGRAM_BOUNDARIES,
): ChartTick[] {
	const [early, late] = boundaries;
	const values =
		early === CANONICAL_HISTOGRAM_BOUNDARIES[0] && late === CANONICAL_HISTOGRAM_BOUNDARIES[1]
			? [-1, 0, 5, 10]
			: buildCustomHistogramTicks(early, late);
	return values.map((value) => ({
		value,
		label: value > 0 ? `+${value}` : String(value),
	}));
}

function buildCustomHistogramTicks(early: number, late: number): number[] {
	const chosen = new Set<number>([early, late]);
	if (!chosen.has(0) && Math.abs(early) >= 1 && Math.abs(late) >= 1) chosen.add(0);
	for (const anchor of [-5, 5, 10, 15]) {
		const tooClose = [...chosen].some((existing) => Math.abs(existing - anchor) < 2);
		if (!tooClose) chosen.add(anchor);
	}
	return [...chosen].toSorted((a, b) => a - b);
}

export type ChartTable = {
	columns: { label: string; value: string; detail?: string };
	rows: { id: string; label: string; value: string; detail?: string }[];
	pageSize?: number;
};

export type RecordLadderStop = StopLadderStop & { sample?: string; timepoint?: boolean };

type ChartReading<Props> = { props: Props; table: ChartTable };
type SeriesCell = RecordSeries['cells'][number];

const axisPercent = (value: number, locale: Locale) =>
	intl.number(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);

export function chartState(state?: RecordCell['state'] | 'low_coverage'): RecordState {
	switch (state) {
		case 'no_live_data':
		case 'not_measured':
		case 'too_few_to_judge':
		case 'low_coverage':
		case 'not_tracked':
		case 'unknown':
			return state;
		default:
			return state === undefined ? 'not_measured' : 'unknown';
	}
}

export function bandChart(
	cell: RecordCell,
	title: string,
	locale: Locale,
): ChartReading<BandBarProps> {
	const { band } = transitTerms[locale];
	const bands = (
		[
			['early', band.early],
			['on_time', band.onTime],
			['late', band.late],
		] as const
	).flatMap(([id, label]) => {
		const share = measuredShare(cell, id);
		const count = cell.evidence.counts[id];
		return share == null || count == null
			? []
			: [
					{
						id,
						label,
						share,
						status: id,
						valueLabel: recordPercent(share, locale),
						detail: countedUnit(count, 'event', locale),
					},
				];
	});
	return {
		props: {
			label:
				bands
					.map(({ label, valueLabel, detail }) => `${label}: ${valueLabel}, ${detail}`)
					.join('. ') || title,
			bands,
		},
		table: {
			columns: {
				label: choose(locale, 'Status', 'État'),
				value: choose(locale, 'Share', 'Part'),
				detail: choose(locale, 'Stop arrivals', 'Passages aux arrêts'),
			},
			// The column already names the unit, so each cell is a plain count.
			rows: bands.map(({ id, label, valueLabel }) => ({
				id,
				label,
				value: valueLabel,
				detail: tally(cell.evidence.counts[id] ?? 0, locale),
			})),
		},
	};
}

export function histogramChart(
	answer: {
		state: DelayDistribution['state'];
		cells: Pick<DelayDistribution['cells'][number], 'key' | 'value'>[];
	},
	title: string,
	locale: Locale,
	boundaries: readonly [number, number] = CANONICAL_HISTOGRAM_BOUNDARIES,
) {
	const bins = answer.state === 'measured' ? answer.cells : [];
	const points = bins.map(({ key: { min_seconds, max_seconds }, value }) => ({
		x: min_seconds === null ? (max_seconds! + 1) / 60 - 0.5 : Math.floor(min_seconds / 60) + 0.5,
		y: value.delay_distribution,
	}));
	const xDomain = [(points[0]?.x ?? 0) - 0.5, (points.at(-1)?.x ?? 0) + 0.5] as const;
	const y = scaleLinear()
		.domain([0, Math.max(0.01, ...points.map(({ y }) => y))])
		.nice(4);
	const [, top = 0.01] = y.domain();
	const yDomain = [0, top] as const;
	const axis = choose(locale, 'Minutes against the timetable', 'Minutes par rapport à l’horaire');
	const { band } = transitTerms[locale];
	const table: ChartTable = {
		columns: {
			label: choose(locale, 'Minute range', 'Tranche de minutes'),
			value: choose(locale, 'Stop arrivals', 'Passages aux arrêts'),
			detail: choose(locale, 'Share', 'Part'),
		},
		rows: bins.map(({ key, value }) => ({
			id: String(key.min_seconds),
			label: delayRange(key.min_seconds, key.max_seconds, locale),
			value: tally(value.stop_events, locale),
			detail: recordPercent(value.delay_distribution, locale),
		})),
	};
	return {
		props: {
			label: `${title}. ${choose(
				locale,
				'Share of recorded stop arrivals by minutes against the timetable.',
				'Part des passages enregistrés aux arrêts selon l’écart à l’horaire en minutes.',
			)}`,
			axis,
			xDomain,
			yDomain,
			points,
			ticks: histogramTicks(boundaries),
			yTicks: y.ticks(4).map((value) => ({ value, label: axisPercent(value, locale) })),
			boundaries,
			bands: [
				{ status: 'early', label: band.early },
				{ status: 'on_time', label: band.onTime },
				{ status: 'late', label: band.late },
			] as const,
		},
		table,
	};
}

export function minimumSample(series: RecordSeries, measure: string) {
	return (
		series.info?.find((info) => info.id === measure)?.minimum_sample ??
		(series.info?.length === 1 ? series.info[0]?.minimum_sample : undefined)
	);
}

function serviceHours(series: RecordSeries) {
	const startHour = 4;
	const active = [
		...new Set(
			series.cells.flatMap((cell) => {
				const { hour } = cell.key;
				const { counts, excluded } = cell.evidence;
				const hasService =
					(counts.scheduled ?? 0) > 0 ||
					(counts.classified ?? 0) > 0 ||
					(excluded?.route_without_live_data ?? 0) > 0 ||
					cell.state === 'no_live_data';
				return hasService &&
					typeof hour === 'number' &&
					Number.isInteger(hour) &&
					hour >= 0 &&
					hour < 24
					? [hour]
					: [];
			}),
		),
	].map((hour) => (hour + 24 - startHour) % 24);
	if (!active.length) return [];

	// Display a service day from 04h and trim only the unused hours at either end.
	const start = Math.min(...active);
	return Array.from(
		{ length: Math.max(...active) - start + 1 },
		(_, i) => (start + i + startHour) % 24,
	);
}

export function hourGridNote(series: RecordSeries, locale: Locale) {
	const { start_date, end_date } = series.evidence;
	const serviceDay = choose(
		locale,
		'Hours after midnight belong to the service day that began the evening before.',
		'Les heures après minuit appartiennent à la journée de service commencée la veille au soir.',
	);
	if (Date.parse(end_date) - Date.parse(start_date) !== 6 * 86_400_000) return serviceDay;
	return `${serviceDay} ${choose(
		locale,
		'One day per cell. Choose 28 days for a steadier picture.',
		'Un jour par case. Choisissez 28 jours pour un portrait plus stable.',
	)}`;
}

/**
 * A grid with no hour to judge says its state once instead of drawing empty cells: too few when
 * some hour had stop arrivals under the minimum, not measured when no hour had a reading at all.
 */
export function hourGridEmpty(series: RecordSeries): 'too_few_to_judge' | 'not_measured' | null {
	if (!series.cells.length || series.cells.some((cell) => measuredShare(cell, 'late') !== null))
		return null;
	return series.cells.some(({ state }) => state === 'too_few_to_judge')
		? 'too_few_to_judge'
		: 'not_measured';
}

/**
 * The ISO weekdays (Monday 1) a period covers. A week or more covers all seven; a shorter period
 * (Yesterday) only its own days, so the grid draws no row for a weekday outside the dates.
 */
export function periodWeekdays(start: string, end: string): Set<number> {
	const first = Date.parse(`${start}T00:00:00Z`);
	const last = Date.parse(`${end}T00:00:00Z`);
	const all = new Set([1, 2, 3, 4, 5, 6, 7]);
	if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return all;
	const days = Math.round((last - first) / 86_400_000) + 1;
	if (days >= 7) return all;
	return new Set(
		Array.from(
			{ length: days },
			(_, i) => ((new Date(first + i * 86_400_000).getUTCDay() + 6) % 7) + 1,
		),
	);
}

export function hourChart(
	series: RecordSeries,
	title: string,
	locale: Locale,
): ChartReading<HourGridProps> {
	const minimum = minimumSample(series, 'late');
	const few = recordState('too_few_to_judge')[locale];
	const none = choose(locale, 'No service at that hour', 'Aucun service à cette heure');
	const stateLabels = {
		few:
			choose(locale, 'few: too few to judge', 'peu\u00a0: trop peu de données pour conclure') +
			(minimum == null
				? ''
				: choose(
						locale,
						`, under ${countedUnit(minimum, 'event', locale)}`,
						`, moins de ${countedUnit(minimum, 'event', locale)}`,
					)),
		none: choose(
			locale,
			'none: no service at that hour',
			'aucun\u00a0: aucun service à cette heure',
		),
		unmeasured: recordState('not_measured')[locale],
	};
	const cells = new Map(series.cells.map((cell) => [`${cell.key.weekday}/${cell.key.hour}`, cell]));
	const columns = serviceHours(series).map((hour) => ({
		id: String(hour),
		label: choose(locale, String(hour).padStart(2, '0'), `${hour} h`),
	}));
	const tableRows: ChartTable['rows'] = [];
	// A weekday outside a short period (Yesterday) is an empty row: drop it. A weekday that holds
	// a reading always keeps its row, and a week or more keeps all seven.
	const weekdays = periodWeekdays(series.evidence.start_date, series.evidence.end_date);
	const read = new Set(
		series.cells.flatMap((cell) =>
			measuredShare(cell, 'late') === null ? [] : [Number(cell.key.weekday)],
		),
	);
	const rows = Array.from({ length: 7 }, (_, index) => index + 1)
		.filter((isoDay) => weekdays.has(isoDay) || read.has(isoDay))
		.map((isoDay) => {
			const index = isoDay - 1;
			const id = String(isoDay);
			const monday = new Date(Date.UTC(2024, 0, index + 1));
			const weekday = (width: 'short' | 'long') =>
				intl.dateTime(locale, { weekday: width, timeZone: 'UTC' }).format(monday);
			const day = weekday('long');
			return {
				id,
				label: weekday('short'),
				cells: columns.map(({ id: hour }): HourGridCell => {
					const reading = cells.get(`${id}/${hour}`);
					const counts = reading?.evidence.counts;
					const value = measuredShare(reading, 'late');
					const context = `${day}, ${readerClock(Number(hour), 0, locale)}`;
					const count = counts?.classified;
					const detail = count == null ? undefined : countedUnit(count, 'event', locale);
					// The table's column names the unit; its cells and the tooltip rows give the count alone.
					const tableDetail = count == null ? undefined : tally(count, locale);
					const separator = choose(locale, ': ', '\u00a0: ');
					if (value !== null) {
						const { text, share, level } = presentHourCell(value, locale);
						const status = choose(locale, `${share} late`, `${share} en retard`);
						tableRows.push({ id: context, label: context, value: share, detail: tableDetail });
						return {
							text,
							level,
							name: [context + separator + status, detail].filter(Boolean).join(', '),
						};
					}
					const tooFew = reading?.state === 'too_few_to_judge';
					const noService =
						reading?.state === 'unknown' &&
						counts?.scheduled === 0 &&
						!reading.evidence.excluded?.route_without_live_data;
					const state = tooFew ? 'few' : noService ? 'none' : 'unmeasured';
					const status =
						state === 'unmeasured'
							? recordState(chartState(reading?.state))[locale]
							: tooFew
								? few
								: none;
					const text = tooFew
						? choose(locale, 'few', 'peu')
						: noService
							? choose(locale, 'none', 'aucun')
							: '□';
					tableRows.push({
						id: context,
						label: context,
						value: status,
						detail: tooFew ? tableDetail : undefined,
					});
					return {
						text,
						level: null,
						state,
						name:
							context +
							separator +
							status.toLocaleLowerCase(locale) +
							(tooFew && detail ? ` (${detail})` : ''),
					};
				}),
			};
		});
	const shownStates = new Set(rows.flatMap(({ cells }) => cells.map(({ state }) => state)));
	return {
		props: {
			label: title,
			rows,
			columns,
			stateLabels: {
				few: shownStates.has('few') ? stateLabels.few : '',
				none: shownStates.has('none') ? stateLabels.none : '',
				unmeasured: shownStates.has('unmeasured') ? stateLabels.unmeasured : '',
			},
			scale: {
				label: choose(locale, 'Late share, in percent:', 'Part en retard, en pourcentage\u00a0:'),
				steps:
					locale === 'fr'
						? ['moins de 10', '10 à 15', '15 à 20', '20 à 25', '25 et plus']
						: ['under 10', '10 to 15', '15 to 20', '20 to 25', '25 and over'],
			},
		},
		table: {
			columns: {
				label: choose(locale, 'Weekday and hour', 'Jour et heure'),
				value: choose(locale, 'Late share', 'Part en retard'),
				detail: choose(locale, 'Stop arrivals', 'Passages aux arrêts'),
			},
			rows: tableRows,
			pageSize: 12,
		},
	};
}

type TrendProps = {
	label: string;
	points: ChartPoint[];
	reference: ChartPoint[];
	ticks: ChartTick[];
	yTicks: ChartTick[];
	xDomain: [number, number];
	yDomain: [number, number];
	samples: { label: string; value: string }[][];
	last?: { x: number; y: number; label: string };
	gapNote?: string;
};

export type TrendBucket = 'day' | 'week' | 'month';

const dayMs = 86_400_000;

export function trendBuckets({ start_date, end_date }: RecordSeries['evidence']): TrendBucket[] {
	const days = (Date.parse(end_date) - Date.parse(start_date)) / dayMs + 1;
	return days >= 60 ? ['day', 'week', 'month'] : days >= 21 ? ['day', 'week'] : ['day'];
}

function trendBucketKey(day: string, bucket: TrendBucket) {
	if (bucket === 'month') return `${day.slice(0, 7)}-01`;
	if (bucket === 'week') {
		const date = new Date(day);
		const offset = (date.getUTCDay() + 6) % 7;
		return new Date(date.getTime() - offset * dayMs).toISOString().slice(0, 10);
	}
	return day;
}

type TrendReduction =
	| { count: string }
	| { numerator: string; denominator: string; scale?: number };

/** Group published daily readings without changing which samples the engine could measure. */
export function aggregateTrend(
	series: RecordSeries,
	measure: string,
	bucket: TrendBucket,
	reduction: TrendReduction,
) {
	const groups = new Map<
		string,
		{
			total: number;
			sample: number;
			readings: number;
			state?: SeriesCell['state'];
			coveredHours: number;
			scheduledHours: number;
			partialDays: number;
			hoursEvaluated: number;
		}
	>();
	const groupFor = (day: string) => {
		const key = trendBucketKey(day, bucket);
		const group = groups.get(key) ?? {
			total: 0,
			sample: 0,
			readings: 0,
			coveredHours: 0,
			scheduledHours: 0,
			partialDays: 0,
			hoursEvaluated: 0,
		};
		groups.set(key, group);
		return group;
	};
	for (const day of series.evidence.days_not_measured) groupFor(day);
	for (const cell of series.cells) {
		if (typeof cell.key.day !== 'string') continue;
		const group = groupFor(cell.key.day);
		const hours = cell.evidence.hours_covered;
		if (hours && hours.scheduled > 0) {
			group.coveredHours += hours.covered;
			group.scheduledHours += hours.scheduled;
			group.partialDays += hours.partial_days;
			group.hoursEvaluated += hours.days_evaluated;
		}
		const counts = cell.evidence.counts;
		const value = cell.state === 'measured' ? (cell.value[measure] ?? null) : null;
		const sample = 'denominator' in reduction ? counts[reduction.denominator] : null;
		if (
			value === null ||
			(bucket !== 'day' && 'denominator' in reduction && !(sample && sample > 0))
		) {
			if (!group.state || cell.state === 'too_few_to_judge') group.state = cell.state;
			if (bucket === 'day') group.sample = sample ?? 0;
			continue;
		}
		const numerator =
			'count' in reduction
				? (counts[reduction.count] ?? value)
				: (counts[reduction.numerator] ?? (value * (sample ?? 0)) / (reduction.scale ?? 1));
		group.total += bucket === 'day' ? value : numerator;
		group.sample += sample ?? 0;
		group.readings++;
	}
	return new Map(
		[...groups]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([date, group]) => [
				date,
				{
					value: group.readings
						? bucket !== 'day' && 'denominator' in reduction
							? (group.total / group.sample) * (reduction.scale ?? 1)
							: group.total
						: null,
					sample: group.sample || undefined,
					state: group.state,
					hours:
						group.scheduledHours > 0
							? {
									covered: group.coveredHours,
									scheduled: group.scheduledHours,
									share: group.coveredHours / group.scheduledHours,
									partial_day: group.partialDays > 0,
									partial_days: group.partialDays,
									days_evaluated: group.hoursEvaluated,
								}
							: undefined,
				},
			]),
	);
}

function trendDate(day: string, bucket: TrendBucket, locale: Locale, compact = false) {
	if (bucket === 'month')
		return intl
			.dateTime(locale, {
				month: compact ? 'short' : 'long',
				year: compact ? undefined : 'numeric',
				timeZone: 'UTC',
			})
			.format(new Date(day));
	const date = recordDate(day, locale);
	if (compact) return date.replace(/ \d{4}$/u, '');
	return bucket === 'week' ? choose(locale, `Week of ${date}`, `Semaine du ${date}`) : date;
}

export function trendChart(
	series: RecordSeries,
	title: string,
	locale: Locale,
	network?: RecordSeries,
	stop = false,
	bucket: TrendBucket = 'day',
): ChartReading<TrendProps> {
	const reduction = { numerator: 'on_time', denominator: 'classified' };
	const readings = aggregateTrend(series, 'on_time', bucket, reduction);
	const referenceReadings = network && aggregateTrend(network, 'on_time', bucket, reduction);
	const dates = [...readings.keys()];
	const points = dates.map((day, x) => ({ x, y: readings.get(day)?.value ?? null }));
	const reference = network
		? dates.map((day, x) => ({ x, y: referenceReadings?.get(day)?.value ?? null }))
		: [];
	const reading = (value: number | null, cell?: { state?: SeriesCell['state'] }) =>
		value === null ? recordState(chartState(cell?.state))[locale] : recordPercent(value, locale);
	const rows = dates.map((day, index) => ({
		id: day,
		label: trendDate(day, bucket, locale),
		value: reading(points[index]?.y ?? null, readings.get(day)),
		detail: network ? reading(reference[index]?.y ?? null, referenceReadings?.get(day)) : undefined,
	}));
	const values = [...points, ...reference].flatMap(({ y }) => (y === null ? [] : [y]));
	const low = Math.min(...values, 1);
	const high = Math.max(...values, 0);
	const span = (high - low) * 100;
	const step = span > 60 ? 25 : span > 30 ? 20 : span > 15 ? 10 : 5;
	let start = Math.max(0, Math.floor((low * 100 + 1e-9) / step) * step);
	let end = Math.min(100, Math.ceil((high * 100 - 1e-9) / step) * step);
	if (end <= start) {
		start = Math.max(0, end - step);
		end = Math.min(100, end + step);
	}
	const last = points.findLast((point): point is { x: number; y: number } => point.y !== null);
	const minimum = stop ? minimumSample(series, 'on_time') : undefined;
	const gapNote =
		minimum != null && series.cells.some(({ state }) => state === 'too_few_to_judge')
			? stopTrendGap(
					minimum,
					series.cells.every(({ state }) => state === 'too_few_to_judge'),
					locale,
				)
			: stop && !points.some(({ y }) => y !== null)
				? stopTrendNone(Boolean(network), locale)
				: undefined;
	const networkLabel = network ? choose(locale, 'Network', 'Réseau') : undefined;
	return {
		props: {
			label: [
				title,
				...rows.map(
					(row) =>
						`${row.label}: ${row.value}${networkLabel ? `, ${networkLabel} ${row.detail}` : ''}`,
				),
			].join('. '),
			points,
			reference,
			samples: dates.map((date) => {
				const own = readings.get(date)?.sample;
				const ownHours = readings.get(date)?.hours;
				const compare = referenceReadings?.get(date)?.sample;
				return [
					...(own == null
						? []
						: [{ label: countedLabel(locale), value: countedUnit(own, 'event', locale) }]),
					...(ownHours
						? [
								{
									label: choose(locale, 'Hours covered:', 'Heures couvertes\u00a0:'),
									value: hoursCoveredText(ownHours, locale),
								},
							]
						: []),
					...(compare == null
						? []
						: [
								{
									label: choose(locale, 'Network count:', 'Compté dans le réseau\u00a0:'),
									value: countedUnit(compare, 'event', locale),
								},
							]),
				];
			}),
			ticks: dates.flatMap((day, index) =>
				index === 0 || index === dates.length - 1
					? [
							{
								value: index,
								label: trendDate(day, bucket, locale, true),
							},
						]
					: [],
			),
			yDomain: values.length ? [start / 100, end / 100] : [0, 1],
			yTicks: Array.from(
				{ length: Math.max(0, Math.floor((end - start) / step) + 1) },
				(_, index) => {
					const value = (start + index * step) / 100;
					return { value, label: axisPercent(value, locale) };
				},
			),
			last: last ? { ...last, label: recordPercent(last.y, locale) } : undefined,
			gapNote,
			xDomain: [-0.5, Math.max(0.5, dates.length - 0.5)],
		},
		table: {
			columns: {
				label: {
					day: choose(locale, 'Service date', 'Date de service'),
					week: choose(locale, 'Service week', 'Semaine de service'),
					month: choose(locale, 'Service month', 'Mois de service'),
				}[bucket],
				value: choose(locale, 'On-time share', 'Part à l’heure'),
				detail: networkLabel,
			},
			rows,
			pageSize: 12,
		},
	};
}

export function rangeChart(
	reading: { value: number; range: { lower: number; upper: number } },
	title: string,
	locale: Locale,
	network?: number,
): ChartReading<RangeMarkProps> {
	const {
		value,
		range: { lower: low, upper: high },
	} = reading;
	const interval = choose(
		locale,
		`${recordPercent(low, locale)} to ${recordPercent(high, locale)}`,
		`${recordPercent(low, locale)} à ${recordPercent(high, locale)}`,
	);
	const comparison =
		network == null
			? undefined
			: choose(
					locale,
					`network at ${recordPercent(network, locale)}`,
					`réseau à ${recordPercent(network, locale)}`,
				);
	const figure = recordPercent(value, locale);
	return {
		props: {
			low,
			high,
			value,
			domain: [0, 1],
			label: `${title}: ${figure}, ${interval}${comparison ? `; ${comparison}` : ''}.`,
			caption: interval,
			reference: network != null && comparison ? { value: network, label: comparison } : undefined,
		},
		table: {
			columns: {
				label: title,
				value: transitTerms[locale].reading,
				detail: transitTerms[locale].uncertaintyRange,
			},
			rows: [
				{
					id: title,
					label: title,
					value: figure,
					detail: comparison ? `${interval}, ${comparison}` : interval,
				},
			],
		},
	};
}

export function timingPointText(locale: Locale) {
	return choose(locale, 'Scheduled timing point', 'Point de régulation prévu à l’horaire');
}

export function stopLadderChart(
	series: RecordSeries,
	title: string,
	locale: Locale,
	stop: (id: string) => Pick<StopLadderStop, 'name' | 'code' | 'href' | 'timingPoint'>,
	observed = false,
): ChartReading<Omit<StopLadderProps, 'stops'> & { stops: readonly RecordLadderStop[] }> {
	const stops = series.cells.flatMap((cell, index) => {
		if (typeof cell.key.stop !== 'string') return [];
		const stopInfo = stop(cell.key.stop);
		const timepoint = Boolean(cell.evidence.timepoint ?? stopInfo.timingPoint);
		const median = cell.state === 'measured' ? (cell.value.median_delay ?? null) : null;
		const value = observed ? (cell.evidence.observed_delay_seconds ?? median) : median;
		const mark = recordState(chartState(cell.state));
		const minimum = minimumSample(series, 'punctuality');
		const count = cell.evidence.counts.classified;
		const sample =
			observed && cell.state === 'too_few_to_judge' && count != null && minimum != null
				? sampleWithMinimum(countedUnit(count, 'event', locale), minimum, locale)
				: null;
		const state =
			value === null
				? [observed ? `${mark.glyph} ${mark[locale]}` : mark[locale], sample]
						.filter(Boolean)
						.join(' · ')
				: undefined;
		return [
			{
				...stopInfo,
				timepoint,
				timingPoint: timepoint,
				id: `${cell.key.stop}/${index}`,
				// A stop that reads "On schedule" (under a quarter minute either way) draws no bar.
				value: value !== null && Math.abs(value) < 15 ? 0 : value,
				valueLabel: state ?? delayReading(value, locale),
				sample: count == null || sample ? undefined : countedUnit(count, 'event', locale),
				state,
			},
		];
	});
	const columns = {
		stop: observed ? '' : choose(locale, 'Stop', 'Arrêt'),
		value: observed
			? choose(locale, 'Delay', 'Retard')
			: choose(locale, 'Median delay', 'Retard médian'),
	};
	const timingPoint = timingPointText(locale);
	return {
		props: {
			label: title,
			columns,
			stops,
			max: Math.max(observed ? 360 : 1, ...stops.map(({ value }) => value ?? 0)),
			threshold: observed
				? { value: 300, label: choose(locale, '5 min late', '5 min de retard') }
				: undefined,
		},
		table: {
			columns: { label: choose(locale, 'Stop', 'Arrêt'), value: columns.value },
			rows: stops.map(({ id, name, valueLabel, timingPoint: isTimingPoint }) => ({
				id,
				label: name,
				value: valueLabel,
				...(isTimingPoint ? { detail: timingPoint } : {}),
			})),
			pageSize: 12,
		},
	};
}
