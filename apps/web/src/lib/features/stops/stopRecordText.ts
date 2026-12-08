import { intl, type Locale } from '#lib/i18n/index.ts';
import type { Ready } from '#lib/site/ready.ts';
import {
	choose,
	countedRecordDays,
	insufficientRecordCoverage,
	lastGoodNote,
	measuredShare,
	presentRecordLead,
	rateStateText,
	withCoverage,
	tally,
} from '#lib/features/record/recordText.ts';
import {
	recordPercent,
	countedUnit,
	citeDates,
	dateRange,
	methodEvidence,
	singularCount,
} from '#lib/site/presenter.ts';
import { answered, recordOutcome } from '../record/recordOutcome.ts';
import { recordState } from '../record/recordStates.ts';
import type {
	EngineResult,
	RecordAnswer,
	RecordCell,
	RecordMeasure,
	RecordSeries,
} from '#lib/server/engine.ts';
import type { loadStopRecord, StopSection } from '#lib/server/stopRecord.ts';

/** A rate too thinly observed here to give: Not measured, with its reason. */
export function stopLowCoverage(answer: RecordAnswer | null) {
	return answer?.form === 'measure' && insufficientRecordCoverage(answer);
}

export async function stopArchiveAvailability(record: Ready<ReturnType<typeof loadStopRecord>>) {
	const results = await Promise.all([...record.sections.map(({ answer }) => answer), record.grid]);
	// A figure or a cell has a reading when it counted something or measured a value; a series
	// has one when any of its cells does. The stop screen asks no ranking or distribution.
	const hasReading = (answer: RecordMeasure | RecordCell) =>
		Object.values(answer.evidence.counts).some((value) => value != null && value > 0) ||
		(answer.state === 'measured' &&
			Object.values(answer.value).some((value) => typeof value === 'number' && value !== 0));
	const hasResult = (result: EngineResult<RecordAnswer>) => {
		const answer = answered(recordOutcome(result))?.answer;
		if (answer?.form === 'measure') return hasReading(answer);
		return answer?.form === 'series' && answer.cells.some(hasReading);
	};
	if (results.some(hasResult)) return 'available';
	// A trip can have a known outcome even when the record has no timing reading here.
	const delivery = await record.delivery;
	if (hasResult(delivery)) return 'available';
	results.push(delivery);
	const outcomes = results.map((result) => recordOutcome(result));
	if (outcomes.some(({ kind }) => kind === 'busy')) return 'busy';
	return outcomes.every((outcome) => answered(outcome)) ? 'empty' : 'unavailable';
}

export const stopSectionTitles = {
	waiting: ['Waiting by line', 'Attente par ligne'],
	punctuality: ['On-time share', 'Ponctualité'],
	byLine: ['By line', 'Par ligne'],
	hourly: ['By hour', 'Par heure'],
	daily: ['Day by day', 'Jour par jour'],
	delay: ['Typical delay', 'Retard typique'],
	accessibility: ['Wheelchair boarding', 'Embarquement en fauteuil roulant'],
	alerts: ['Notices for this stop', 'Avis pour cet arrêt'],
} satisfies Record<StopSection, [string, string]>;

export function stopEvidenceSample(
	answer: RecordMeasure | RecordSeries,
	section: StopSection,
	locale: Locale,
) {
	const unit = section === 'waiting' ? 'observed_headways' : 'classified';
	const counts =
		answer.form === 'series'
			? answer.cells.flatMap(({ evidence }) => evidence.counts[unit] ?? [])
			: [answer.evidence.counts[unit]].filter((count) => count != null);
	const total = counts.length ? counts.reduce((sum, count) => sum + count, 0) : null;
	const trips =
		answer.form === 'measure'
			? (answer.evidence.trip_ids?.length ?? answer.evidence.counts.observed_trips)
			: null;
	const intervals =
		total === null
			? null
			: choose(
					locale,
					`${tally(total, locale)} observed ${singularCount(total, locale) ? 'interval' : 'intervals'}`,
					`${tally(total, locale)} ${singularCount(total, locale) ? 'intervalle observé' : 'intervalles observés'}`,
				);
	const counted = [
		section === 'waiting'
			? intervals
			: section === 'alerts' || total === null
				? null
				: countedUnit(total, 'event', locale),
		section === 'punctuality' || section === 'delay'
			? trips == null
				? null
				: // Trips seen at this stop, named apart from the network's trips that ran.
					countedUnit(trips, 'trip-observed', locale)
			: null,
	].filter(Boolean);
	// A foot says what was counted over the days; the days alone say nothing.
	if (!counted.length) return '';
	return [...counted, countedRecordDays(answer.evidence, locale)].filter(Boolean).join(', ');
}

export function presentStopLead(
	answer: RecordMeasure,
	lastGood: true | undefined,
	sentence: string,
	locale: Locale,
) {
	const { classified, observed_trips } = answer.evidence.counts;
	const trips = answer.evidence.trip_ids?.length ?? observed_trips;
	const lead = presentRecordLead(
		lastGood ? { kind: 'answer', answer, lastGood } : { kind: 'answer', answer },
		'on_time',
		{
			sentence,
			sample: [
				classified == null ? null : countedUnit(classified, 'event', locale),
				trips == null ? null : countedUnit(trips, 'trip-observed', locale),
			],
		},
		locale,
	);
	if (!lead.insufficientCoverage) return lead;
	const minimum = (answer.info?.find(({ id }) => id === 'on_time') ?? answer.info?.[0])
		?.minimum_coverage;
	return {
		...lead,
		sentence: stopCoverageGap(answer, locale, false, minimum) ?? lead.sentence,
	};
}

export function stopAnswer(answer: RecordMeasure, locale: Locale, withDates = true): string {
	if (answer.state !== 'measured') return rateStateText(answer, locale);
	const share = answer.value.on_time;
	const { on_time, classified } = answer.evidence.counts;
	if (share == null || on_time == null || !classified) return choose(locale, 'Unknown', 'Inconnu');
	const dates = dateRange(
		{ from: answer.evidence.start_date, to: answer.evidence.end_date },
		locale,
	);
	const value = recordPercent(share, locale);
	const onTime = tally(on_time, locale);
	const total = tally(classified, locale);
	const reading = choose(
		locale,
		`${value} of recorded stop arrivals here were on time (${onTime} of ${total})`,
		`${value} des passages enregistrés à cet arrêt étaient à l’heure (${onTime} sur ${total})`,
	);
	const dated = withDates ? `${dates}, ${reading}` : reading;
	return `${withCoverage(dated, answer.evidence, locale)}.`;
}

export function stopCoverageGap(
	answer: Pick<RecordCell, 'state' | 'evidence'>,
	locale: Locale,
	waiting = false,
	minimum?: number,
) {
	if (answer.state === 'measured' || answer.evidence.coverage_reason !== 'insufficient_coverage')
		return null;

	const { counts } = answer.evidence;
	const observed = waiting ? counts.observed_headways : counts.classified;
	const scheduled = waiting ? counts.frequent_headways : counts.scheduled;
	if (!waiting && observed != null && scheduled)
		return stopEventGap(observed, scheduled, minimum, locale);
	const sample =
		observed != null && scheduled
			? choose(
					locale,
					`${tally(observed, locale)} of ${tally(scheduled, locale)}`,
					`${tally(observed, locale)} sur ${tally(scheduled, locale)}`,
				)
			: null;
	const floor =
		minimum == null
			? null
			: choose(
					locale,
					`minimum ${recordPercent(minimum, locale)}`,
					`minimum de ${recordPercent(minimum, locale)}`,
				);
	const detail = [sample, floor].filter(Boolean).join(', ');
	const sentence = waiting
		? choose(
				locale,
				'Too few scheduled intervals were observed',
				'Trop peu d’intervalles prévus ont été observés',
			)
		: choose(
				locale,
				'Too few stop arrivals were observed here on these dates',
				'Trop peu de passages ont été observés ici à ces dates',
			);
	return detail ? `${sentence} (${detail}).` : `${sentence}.`;
}

/** Low coverage at a stop, in plain words: what was observed, what was scheduled, the limit. */
function stopEventGap(
	observed: number,
	scheduled: number,
	minimum: number | undefined,
	locale: Locale,
) {
	const seen = tally(observed, locale);
	const planned = tally(scheduled, locale);
	const one = singularCount(scheduled, locale);
	const reading =
		observed === 0
			? choose(
					locale,
					`No stop arrival was observed here on these dates: ${planned} ${one ? 'was' : 'were'} scheduled.`,
					`Aucun passage n’a été observé ici à ces dates\u00a0: ${planned} ${one ? 'était prévu' : 'étaient prévus'}.`,
				)
			: choose(
					locale,
					`${seen} of ${planned} scheduled stop arrivals ${observed === 1 ? 'was' : 'were'} observed here on these dates.`,
					`${seen} des ${planned} passages prévus ${singularCount(observed, locale) ? 'a été observé' : 'ont été observés'} ici à ces dates.`,
				);
	if (minimum == null) return reading;
	const share = recordPercent(minimum, locale);
	return `${reading} ${choose(
		locale,
		`At least ${share} of scheduled stop arrivals must be observed.`,
		`Il faut observer au moins ${share} des passages prévus.`,
	)}`;
}

export const stopAccessibilityDescription = {
	en: 'This is what the agency declared for this stop in the schedule on its latest service date in the selection.',
	fr: 'Il s’agit de la déclaration de la société de transport dans l’horaire pour cet arrêt à sa dernière date de service dans la période choisie.',
};

/**
 * Why a stop has no accessibility reading, when the timetable is the reason: it carries no value
 * at all ("not_published"), or its value says it has no information.
 */
export function stopBoardingGap(answer: RecordMeasure) {
	if (answer.state === 'not_published') return 'not_published' as const;
	return answer.state === 'measured' && answer.evidence.counts.stops_no_information === 1
		? ('no_information' as const)
		: null;
}

export function stopAccessibility(answer: RecordMeasure, locale: Locale): string {
	const gap = stopBoardingGap(answer);
	if (gap) return recordState(gap)[locale];
	if (answer.state !== 'measured') return answer.state_text[locale];
	const { stops_accessible, stops_not_accessible } = answer.evidence.counts;
	if (stops_accessible === 1) return choose(locale, 'Accessible', 'Accessible');
	if (stops_not_accessible === 1) return choose(locale, 'Not accessible', 'Non accessible');
	return choose(locale, 'Unknown', 'Inconnu');
}

export function stopCitation(
	subject: string,
	section: StopSection,
	answer: RecordAnswer,
	locale: Locale,
	href: string,
	lastGood?: true,
): string {
	const { evidence } = answer;
	const dates = citeDates({ from: evidence.start_date, to: evidence.end_date }, locale);
	return [
		`Transit · ${subject}. ${choose(locale, ...stopSectionTitles[section])}. ${dates}.`,
		section === 'punctuality' && answer.form === 'measure' ? stopAnswer(answer, locale, false) : '',
		section === 'accessibility' && answer.form === 'measure'
			? `${stopAccessibilityDescription[locale]} ${stopAccessibility(answer, locale)}.`
			: '',
		methodEvidence(evidence, locale),
		lastGood ? lastGoodNote[locale] : '',
		href,
	]
		.filter(Boolean)
		.join(' ');
}

/** The network's answer, when it brought one, is the baseline; without it there is no comparison. */
export function stopComparison(stop: RecordMeasure, network: RecordAnswer | null, locale: Locale) {
	if (network?.form !== 'measure') return undefined;
	if (
		stop.evidence.start_date !== network.evidence.start_date ||
		stop.evidence.end_date !== network.evidence.end_date
	)
		return undefined;
	const stopShare = measuredShare(stop, 'on_time');
	const networkShare = measuredShare(network, 'on_time');
	if (stopShare == null || networkShare == null) return undefined;
	// From the shares as shown (one decimal), so the reader's own subtraction matches: 64.1% and
	// 54.9% are 9.2 points apart, never 9.1 from the unrounded shares.
	const difference = Math.abs(Math.round(stopShare * 1000) - Math.round(networkShare * 1000)) / 10;
	const points = intl.number(locale, { maximumFractionDigits: 1 }).format(difference);
	const baseline = recordPercent(networkShare, locale);
	if (difference === 0)
		return choose(
			locale,
			`The network was also at ${baseline} over the same dates.`,
			`Le réseau était aussi à ${baseline} sur les mêmes dates.`,
		);
	const relation = stopShare < networkShare ? ['below', 'sous'] : ['above', 'au-dessus de'];
	const unit = singularCount(difference, locale) ? 'point' : 'points';
	return choose(
		locale,
		`${points} ${unit} ${relation[0]} the network, which was at ${baseline} over the same dates.`,
		`${points} ${unit} ${relation[1]} la part du réseau, qui était de ${baseline} sur les mêmes dates.`,
	);
}
