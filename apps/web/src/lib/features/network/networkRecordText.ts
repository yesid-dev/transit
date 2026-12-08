import { recordPercent } from '#lib/site/presenter.ts';
import { intl, type Locale } from '#lib/i18n/index.ts';
import { healthReading } from '#lib/features/record/dataHealthText.ts';
import { choose, tally } from '#lib/features/record/recordText.ts';
import { readerDate } from '#lib/utils/time.ts';
import type { RecordMeasure, ScorecardAnswer } from '#lib/server/engine.ts';

import type { NetworkMeasure } from './networkMeasures.ts';
export { networkMeasures, type NetworkMeasure } from './networkMeasures.ts';

const crowdingLevels = [
	['empty', 'Empty', 'Vide'],
	['many_seats', 'Many seats available', 'Plusieurs places assises libres'],
	['few_seats', 'Few seats available', 'Peu de places assises libres'],
	['standing', 'Standing room only', 'Places debout seulement'],
	['crushed', 'Limited standing room', 'Peu de places debout'],
	['full', 'Full', 'Plein'],
] as const;

export function networkCrowdingRows(value: RecordMeasure['value'], locale: Locale) {
	return crowdingLevels.flatMap(([id, en, fr]) => {
		const share = value[`crowding_${id}`];
		if (share === 0) return [];
		return [
			{
				id,
				label: choose(locale, en, fr),
				share: share == null ? choose(locale, 'Unknown', 'Inconnu') : recordPercent(share, locale),
			},
		];
	});
}

export const feedLabels = {
	trip_updates: ['Trip updates', 'Mises à jour des trajets'],
	vehicle_positions: ['Vehicle positions', 'Positions des véhicules'],
	alerts: ['Service alerts', 'Avis de service'],
} satisfies Record<string, [string, string]>;

const states = {
	not_measured: ['Not measured', 'Non mesuré'],
	too_few_to_judge: ['Too few to judge', 'Trop peu de données pour conclure'],
	no_live_data: ['No live data', 'Aucune donnée en direct'],
	not_tracked: ['Transit did not track this', 'Transit n’a pas suivi cette donnée'],
	not_published: [
		'Field not published by the agency',
		'Champ non publié par la société de transport',
	],
	unknown: ['Unknown', 'Inconnu'],
} satisfies Record<string, [string, string]>;

function object(value: unknown): Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** Each feed's check outcome: its label, the share of checks that succeeded, and the counts. */
export function networkRows(answer: ScorecardAnswer, locale: Locale, alertsPublished = true) {
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const stateText = (state: keyof typeof states) => t(...states[state]);
	const values = object(answer.value.poll_success);
	const counts = answer.evidence.counts.poll_success ?? {};
	const dimensions = answer.evidence.dimension_states.poll_success ?? {};
	const noMeasuredDays =
		!answer.evidence.days_measured.length && answer.evidence.days_not_measured.length > 0;
	const missing = (key: string) => {
		const state = dimensions[key] ?? answer.state;
		if (state === 'measured') return t('Unknown', 'Inconnu');
		return stateText(noMeasuredDays && state === 'unknown' ? 'not_measured' : state);
	};
	const ratio = (n: unknown, total: unknown) =>
		typeof n === 'number' && typeof total === 'number' && total > 0
			? `${tally(n, locale)} / ${tally(total, locale)}`
			: '';

	return Object.entries(feedLabels).map(([feed, label]) => {
		const value = values[feed];
		const { attempts, successful } = object(counts[feed]);
		const reading =
			dimensions[feed] === 'measured' && typeof value === 'number'
				? recordPercent(value, locale)
				: feed === 'alerts' && !alertsPublished
					? t('Not published', 'Non publié')
					: !Object.hasOwn(values, feed) && !noMeasuredDays
						? stateText('not_tracked')
						: missing(feed);
		return [t(...label), reading, ratio(successful, attempts)];
	});
}

export function networkUnmeasuredDays(
	measure: NetworkMeasure,
	answer: ScorecardAnswer,
	locale: Locale,
) {
	const { days_not_measured, days_not_measured_reasons, capture_gap_days } = answer.evidence;
	const gaps = new Set(capture_gap_days[measure]);
	const date = intl.dateTime(locale, { dateStyle: 'medium', timeZone: 'UTC' });
	return days_not_measured.map((day) => [
		readerDate(date, new Date(day), locale),
		gaps.has(day)
			? choose(locale, 'Data interrupted', 'Réception interrompue')
			: healthReading(
					{ status: 'not_measured', reason: days_not_measured_reasons[day] ?? 'unknown' },
					locale,
				),
	]);
}
