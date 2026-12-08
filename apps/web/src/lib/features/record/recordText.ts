import { intl, type Locale } from '#lib/i18n/index.ts';
import { countedUnit, recordPercent, recordStamp, singularCount } from '#lib/site/presenter.ts';
import { recordState, recordStateFor } from './recordStates.ts';
import type { RecordOutcome } from './recordOutcome.ts';
import type {
	EngineResult,
	HoursCovered,
	RankingsRecord,
	RecordAnswer,
	RecordCell,
	RecordEvidence,
} from '#lib/server/engine.ts';

export function tally(value: number, locale: Locale): string {
	return intl.number(locale, { maximumFractionDigits: 0 }).format(value);
}

const temporarilyUnavailable = {
	en: 'The record is temporarily unavailable.',
	fr: 'Le bilan est temporairement indisponible.',
};

export const recordConnection = {
	unconfigured: {
		en: 'The record is not available.',
		fr: 'Le bilan n’est pas disponible.',
	},
	unreachable: temporarilyUnavailable,
	timeout: temporarilyUnavailable,
	busy: {
		en: 'The record is busy right now.',
		fr: 'Le bilan est très sollicité en ce moment.',
	},
};

/** What a reading that brought no answer says: busy, or why the Engine did not answer. */
export function unansweredText(outcome: RecordOutcome<unknown, unknown>, locale: Locale): string {
	if (outcome.kind === 'unavailable') return recordConnection[outcome.connection][locale];
	return outcome.kind === 'busy' ? recordConnection.busy[locale] : '';
}

export const lastGoodNote = {
	en: 'This is an older answer. The latest answer is temporarily unavailable.',
	fr: 'Ce résultat provient d’un calcul précédent. Le résultat le plus récent est temporairement indisponible.',
};

export const notMeasuredLabel = { en: 'Not measured', fr: 'Non mesuré' };
export const lowCoverageLabel = { en: 'Low coverage', fr: 'Faible couverture' };

export function choose(locale: Locale, en: string, fr: string) {
	return locale === 'fr' ? fr : en;
}

type Counts = RecordCell['evidence']['counts'];
type RateEvidence = Omit<RecordCell['evidence'], 'days_included' | 'counts'> & { counts?: Counts };

export function observedCoverage(
	share: number | null | undefined,
	scheduled: number | null | undefined,
	locale: Locale,
) {
	if (share == null) return '';
	const rate = recordPercent(share, locale);
	return scheduled == null
		? choose(locale, `${rate} of scheduled stops observed`, `${rate} des passages prévus observés`)
		: choose(
				locale,
				`${rate} of ${tally(scheduled, locale)} scheduled stops observed`,
				`${rate} des ${tally(scheduled, locale)} passages prévus observés`,
			);
}

export function lowCoverageText(locale: Locale) {
	return lowCoverageLabel[locale];
}

export function coverageText(evidence: RateEvidence, locale: Locale) {
	const {
		counts,
		excluded,
		share_observed,
		share_eligible,
		share_occupancy_readings,
		low_coverage,
	} = evidence;
	let coverage = observedCoverage(
		share_observed,
		counts?.scheduled ?? counts?.punctuality_scheduled,
		locale,
	);
	if (counts?.frequent_headways != null) {
		const matched = counts.covered_scheduled_headways;
		const planned = counts.frequent_headways;
		coverage = '';
		if (matched != null && planned > 0 && matched <= planned) {
			const rate = recordPercent(matched / planned, locale);
			const sample = tally(matched, locale);
			const total = tally(planned, locale);
			coverage = choose(
				locale,
				`Measured on ${sample} of the ${total} gaps planned when vehicles are due every 10 minutes or less (${rate})`,
				`Mesuré sur ${sample} des ${total} intervalles prévus quand les véhicules passent aux 10 minutes ou moins (${rate})`,
			);
		}
	}
	if (share_eligible != null) {
		const rate = recordPercent(share_eligible, locale);
		const scheduled = counts?.scheduled;
		const withLive =
			scheduled == null ? null : scheduled - (excluded?.route_without_live_data ?? 0);
		const trips = withLive == null ? '' : `${tally(withLive, locale)} `;
		coverage = choose(
			locale,
			`Status known for ${rate} of ${trips}scheduled trips on lines with live data`,
			`État connu pour ${rate} des ${trips}trajets prévus sur les lignes avec données en direct`,
		);
	}
	if (
		share_occupancy_readings != null &&
		counts?.occupancy_readings != null &&
		counts.readings != null
	) {
		const rate = recordPercent(share_occupancy_readings, locale);
		const sample = tally(counts.occupancy_readings, locale);
		const total = tally(counts.readings, locale);
		coverage = choose(
			locale,
			`Occupancy reported in ${rate} of readings (${sample} of ${total})`,
			`Occupation signalée dans ${rate} des relevés (${sample} sur ${total})`,
		);
	}
	return [coverage, low_coverage ? lowCoverageLabel[locale] : ''].filter(Boolean).join(' · ');
}

type EvidenceDays = Pick<RecordEvidence, 'start_date' | 'end_date' | 'days_included'>;

function selectedDays(evidence: EvidenceDays) {
	return (Date.parse(evidence.end_date) - Date.parse(evidence.start_date)) / 86_400_000 + 1;
}

export function countedRecordDays(evidence: EvidenceDays, locale: Locale) {
	const included = evidence.days_included.length;
	if (!included) return '';
	const days = selectedDays(evidence);
	if (included < days) {
		return choose(
			locale,
			`${tally(included, locale)} of the ${tally(days, locale)} days`,
			`${tally(included, locale)} des ${tally(days, locale)} jours`,
		);
	}
	return countedUnit(included, 'day', locale);
}

export function periodCoverage(evidence: EvidenceDays, locale: Locale) {
	const days = tally(selectedDays(evidence), locale);
	const included = tally(evidence.days_included.length, locale);
	return choose(
		locale,
		`${included} of ${days} selected days included`,
		`Jours inclus (${included} sur ${days})`,
	);
}

export function withCoverage(reading: string, evidence: RateEvidence, locale: Locale) {
	const coverage = coverageText(evidence, locale);
	return [reading, coverage].filter(Boolean).join(' · ');
}

export function rateStateText(
	answer: Pick<RecordCell, 'state' | 'state_text'> & { evidence: RateEvidence },
	locale: Locale,
) {
	const status = answer.state_text[locale];
	if (insufficientRecordCoverage(answer)) {
		// Under the minimum the figure is not measured at all; "Low coverage" is only for a figure
		// measured under the warning limit, so it is not said twice.
		const reason = choose(locale, ': too little observed', '\u00a0: trop peu observé');
		return withCoverage(`${status}${reason}`, { ...answer.evidence, low_coverage: false }, locale);
	}
	return answer.evidence.low_coverage ? withCoverage(status, answer.evidence, locale) : status;
}

export function insufficientRecordCoverage(answer: { state: string; evidence: RateEvidence }) {
	return (
		answer.state === 'not_measured' && answer.evidence.coverage_reason === 'insufficient_coverage'
	);
}

export function hoursCoveredText(hours: HoursCovered | undefined, locale: Locale): string {
	if (!hours || hours.scheduled <= 0) return '';
	const covered = tally(hours.covered, locale);
	const scheduled = tally(hours.scheduled, locale);
	const base = choose(
		locale,
		`${covered} of ${scheduled} service hrs covered`,
		`${covered} h sur ${scheduled} couvertes`,
	);
	if (hours.days_evaluated === 1 && hours.partial_day) {
		return choose(locale, `${base} (partial day)`, `${base} (journée partielle)`);
	}
	if (hours.partial_days > 0) {
		const count = tally(hours.partial_days, locale);
		return choose(
			locale,
			`${base} (${count} ${hours.partial_days === 1 ? 'partial day' : 'partial days'})`,
			`${base} (${count} ${hours.partial_days === 1 ? 'journée partielle' : 'journées partielles'})`,
		);
	}
	return base;
}

export function excludedLowCoverageText(
	days: readonly string[] | undefined,
	locale: Locale,
): string {
	if (!days?.length) return '';
	const count = tally(days.length, locale);
	return choose(
		locale,
		`${count} ${days.length === 1 ? 'day' : 'days'} excluded (under 25% of scheduled stops observed).`,
		`${count} ${days.length === 1 ? 'jour exclu' : 'jours exclus'} (moins de 25\u00a0% des passages prévus observés).`,
	);
}

export function partialDayNotice(
	evidence: {
		hours_covered?: HoursCovered;
		days_excluded_low_coverage?: readonly string[];
	},
	locale: Locale,
): string {
	const parts: string[] = [];
	const hours = evidence.hours_covered;
	if (hours && hours.scheduled > 0) {
		if (hours.days_evaluated === 1 && hours.partial_day) {
			parts.push(
				choose(
					locale,
					`Partial day: ${tally(hours.covered, locale)} of ${tally(hours.scheduled, locale)} scheduled service hours had live data.`,
					`Journée partielle\u00a0: ${tally(hours.covered, locale)} des ${tally(hours.scheduled, locale)} heures de service prévues ${singularCount(hours.covered, locale) ? 'avait' : 'avaient'} des données en direct.`,
				),
			);
		} else if (hours.partial_days > 0) {
			parts.push(
				choose(
					locale,
					`${tally(hours.partial_days, locale)} of ${tally(hours.days_evaluated, locale)} measured days had partial live data (under 90% of scheduled service hours).`,
					`${tally(hours.partial_days, locale)} des ${tally(hours.days_evaluated, locale)} jours mesurés ${singularCount(hours.partial_days, locale) ? 'avait' : 'avaient'} des données en direct partielles (moins de 90\u00a0% des heures de service prévues).`,
				),
			);
		}
	}
	const excluded = excludedLowCoverageText(evidence.days_excluded_low_coverage, locale);
	if (excluded) parts.push(excluded);
	return parts.join(' ');
}

type LeadAnswer = Pick<RecordCell, 'state' | 'state_text' | 'value'> & {
	evidence: RateEvidence &
		EvidenceDays & {
			counts: Counts;
			hours_covered?: HoursCovered;
			days_excluded_low_coverage?: readonly string[];
		};
};

export function presentRecordLead(
	result: EngineResult<LeadAnswer>,
	measure: 'on_time' | 'trips_run',
	scope: {
		sentence: string;
		sample?: readonly (string | null)[];
		countsInFooter?: boolean;
		coverageInAbout?: boolean;
	},
	locale: Locale,
) {
	if (result.kind !== 'answer')
		return {
			value: null,
			sentence: recordConnection[result.kind][locale],
			state: undefined,
			time: undefined,
			evidence: undefined,
			countedDays: '',
			insufficientCoverage: false,
		};
	const { answer, lastGood } = result;
	const { evidence } = answer;
	const share =
		measure === 'on_time'
			? measuredShare(answer, measure)
			: answer.state === 'measured'
				? (answer.value[measure] ?? null)
				: null;
	const countedDays = countedRecordDays(evidence, locale);
	const items = (scope.sample ?? []).filter((item): item is string => Boolean(item));
	const sample =
		scope.countsInFooter || !items.length ? '' : [...items, countedDays].filter(Boolean).join(', ');
	const coverage =
		share !== null && evidence.low_coverage && !scope.coverageInAbout
			? coverageText(evidence, locale)
			: '';
	const hours =
		measure === 'on_time' && share !== null ? hoursCoveredText(evidence.hours_covered, locale) : '';
	const notice = measure === 'on_time' ? partialDayNotice(evidence, locale) : '';
	return {
		value: share === null ? null : recordPercent(share, locale),
		sentence:
			share !== null
				? scope.sentence
				: answer.state === 'measured'
					? recordState('unknown')[locale]
					: rateStateText(answer, locale),
		state: share === null ? recordStateFor(answer.state) : undefined,
		time: {
			kind: 'record' as const,
			label: recordStamp({ from: evidence.start_date, to: evidence.end_date }, locale),
		},
		evidence:
			sample || coverage || hours || notice || lastGood
				? {
						sample,
						coverage,
						...(hours ? { hours } : {}),
						...(notice ? { notice } : {}),
						lastGood,
					}
				: undefined,
		countedDays,
		insufficientCoverage: insufficientRecordCoverage(answer),
	};
}

export const punctualityWeighting = {
	en: 'Long trips and frequent lines weigh more because we count stop arrivals, open feeds do not report ridership, and lines without live data are outside the rate.',
	fr: 'Les longs trajets et les lignes fréquentes pèsent davantage parce que nous comptons les passages aux arrêts, les flux ouverts ne donnent pas le nombre de passagers et les lignes sans données en direct sont exclues du taux.',
};

export const pooledDays = {
	en: 'Figures over several days pool events, so busy weekdays weigh more.',
	fr: 'Les chiffres sur plusieurs jours regroupent les passages, donc les jours de semaine chargés pèsent davantage.',
};

export function timingBasis(counts: Counts | undefined, locale: Locale) {
	if (!counts) return '';
	const bases = [
		['vehicle_stopped', 'vehicle reported stopped', 'véhicule signalé à l’arrêt'],
		['vehicle_nearby', 'vehicle GPS near the stop', 'GPS du véhicule près de l’arrêt'],
		[
			'trip_update_reported',
			'time reported by the agency',
			'heure signalée par la société de transport',
		],
		[
			'trip_update_passed',
			'last prediction before the vehicle passed',
			'dernière prévision avant le passage du véhicule',
		],
	] as const;
	const read = (key: string) => counts[key] ?? counts[`punctuality_${key}`] ?? 0;
	const total = bases.reduce((sum, [key]) => sum + read(key), 0);
	if (!total) return '';
	const parts = bases.flatMap(([key, en, fr]) =>
		read(key) ? [`${recordPercent(read(key) / total, locale)} ${choose(locale, en, fr)}`] : [],
	);
	const caution =
		read('trip_update_passed') > total / 2
			? choose(
					locale,
					' Most times come from predictions.',
					' La plupart de ces heures proviennent de prévisions.',
				)
			: '';
	return (
		choose(locale, 'Observed times: ', 'Heures observées\u00a0: ') +
		parts.join(', ') +
		'.' +
		caution
	);
}

export function recordMessage(
	result: EngineResult<RecordAnswer | RankingsRecord>,
	locale: Locale,
): string | null {
	if (result.kind !== 'answer') return recordConnection[result.kind][locale];
	return answerMessage(result.answer, locale);
}

/** The sentence an answer says instead of a figure, or null when it has a figure to show. */
export function answerMessage(
	answer: RecordAnswer | RankingsRecord,
	locale: Locale,
): string | null {
	switch (answer.form) {
		case 'ranking': {
			if (answer.rows.length) return null;
			if (
				answer.kind === 'departure' &&
				answer.excluded.some((row) => row.reason === 'too_few_to_judge')
			) {
				const floors = answer.info[0]?.ranking_floors?.departure;
				if (floors) return departureRankingFloor(floors, locale, true);
			}
			if (answer.state_text) return answer.state_text[locale];
			const first = answer.excluded[0];
			if (first && answer.excluded.every((entry) => entry.reason === first.reason))
				return first.reason_text[locale];
			break;
		}
		case 'series':
		case 'distribution':
			if (answer.cells.length) return null;
			if (answer.state_text) return answer.state_text[locale];
			break;
		case 'measure':
			return answer.state === 'measured' ? null : rateStateText(answer, locale);
	}
	return emptyRecord(answer.evidence, locale);
}

export function departureRankingFloor(
	{ observed_service_dates, classified }: { observed_service_dates: number; classified: number },
	locale: Locale,
	empty = false,
) {
	const dates = tally(observed_service_dates, locale);
	const stops = tally(classified, locale);
	const floor = choose(
		locale,
		`Each departure needs at least ${dates} observed service dates and ${stops} recorded stop arrivals to rank.`,
		`Chaque départ doit compter au moins ${dates} dates de service observées et ${stops} passages enregistrés pour être classé.`,
	);
	return empty
		? `${choose(locale, 'No departures qualified.', 'Aucun départ ne répond aux critères.')} ${floor}`
		: floor;
}

export const cautiousRanking = {
	en: 'Share rankings use the cautious end of the 95% range. The displayed share is the exact observed rate.',
	fr: 'Le classement des parts utilise la borne prudente de l’intervalle à 95\u00a0%. La part affichée est le taux exact observé.',
};

/** One line above a table ranked on the cautious end of each row's range. */
export const cautiousOrder = {
	en: 'Ordered by the cautious end of each row’s 95% range, so a smaller sample with a lower rate can sit below a larger one.',
	fr: 'Classé selon la borne prudente de l’intervalle à 95\u00a0%\u00a0: un petit échantillon au taux plus bas peut donc suivre un plus grand.',
};

export function emptyRecord(evidence: RecordEvidence, locale: Locale) {
	return evidence.days_included.length
		? choose(locale, 'Unknown', 'Inconnu')
		: notMeasuredLabel[locale];
}

export function punctualityBands(cell: RecordCell, locale: Locale) {
	const data = [
		['early', choose(locale, 'Early', 'En avance')],
		['on_time', choose(locale, 'On time', 'À l’heure')],
		['late', choose(locale, 'Late', 'En retard')],
	] as const;
	return data.map(([id, label]) => ({ id, label, reading: shareReading(cell, id, locale, false) }));
}

export function measuredShare(
	cell: (Pick<RecordCell, 'state' | 'value'> & { evidence: { counts: Counts } }) | undefined,
	id: string,
): number | null {
	if (
		cell?.state !== 'measured' ||
		cell.evidence.counts[id] == null ||
		!cell.evidence.counts.classified
	)
		return null;
	return cell.value[id] ?? null;
}

export function shareReading(
	cell: Pick<RecordCell, 'state' | 'state_text' | 'value'> & {
		evidence: RateEvidence & { counts: Counts };
	},
	id: string,
	locale: Locale,
	includeBasis = true,
): string {
	if (cell.state !== 'measured') return rateStateText(cell, locale);
	const share = cell.value[id];
	const n = cell.evidence.counts[id];
	const total = cell.evidence.counts.classified;
	if (share == null || n == null || !total) return choose(locale, 'Unknown', 'Inconnu');
	const reading = withCoverage(
		`${recordPercent(share, locale)} (${tally(n, locale)}/${tally(total, locale)})`,
		cell.evidence,
		locale,
	);
	const basis = includeBasis ? timingBasis(cell.evidence.counts, locale) : '';
	return basis ? `${reading}. ${basis}` : reading;
}

/**
 * The delay readings count recorded stop arrivals, not vehicles: one wording on screen and paper
 * wherever a median and the latest 1 in 10 are shown.
 */
export const delayReadingNotes = {
	median: {
		label: ['Median delay', 'Retard médian'],
		note: [
			'About half of the recorded stop arrivals were later than this.',
			'Environ la moitié des passages enregistrés aux arrêts ont eu lieu plus tard.',
		],
	},
	latest: {
		label: ['Latest 1 in 10', 'Le dixième le plus en retard'],
		note: [
			'About 1 in 10 recorded stop arrivals was later than this.',
			'Environ 1 passage enregistré sur 10 a eu lieu plus tard.',
		],
	},
} as const;
