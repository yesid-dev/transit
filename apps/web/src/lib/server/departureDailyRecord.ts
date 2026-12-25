import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import {
	getRecordAnswer,
	query,
	type EngineResult,
	type EnginePeriod,
	type RecordAnswer,
	type RecordMeasure,
	type RecordQuery,
} from './engine.ts';
import { cityQuestion } from './engineQuestion.ts';
import { captureTripScopeSchema, fetchCaptureTripScope } from '#lib/live/captureSnapshot.ts';
import type { DepartureIdentity } from '#lib/features/record/departureIdentity.ts';
import type { Locale } from '#lib/i18n/copy.ts';
import { sortAgencyMessages } from '#lib/site/agencyMessages.ts';
import { groupAlertCards, recordAlertCards } from '#lib/features/alerts/alertCards.ts';
import { readingFilter } from './readingFilter.ts';
import { dailyQuestions, type DailySection } from './screenQuestions.ts';
import {
	absentFrom,
	archivePeriod,
	validTripId,
	type EntityIdentity,
	type IdentityScope,
} from './entityIdentity.ts';
import type { FrameClock } from '#lib/site/frameState.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { identityReading, type IdentityReading } from './lateIdentity.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';
export { dailyQuery, type DailySection } from './screenQuestions.ts';

const departure = {
	observed: { measure: 'late', group: 'day' },
	delay: { measure: 'punctuality' },
	stops: { measure: 'punctuality', group: 'stop' },
	missed: { measure: 'trips_run', group: 'day' },
} as const;

export type DepartureSection = keyof typeof departure;

function departureCut({ line, direction, departure }: DepartureIdentity) {
	return { line, direction: String(direction), departure };
}

export async function identifyDeparture(
	identity: DepartureIdentity,
	clock: FrameClock,
	scope: IdentityScope,
): Promise<EntityIdentity> {
	const period = archivePeriod(clock, scope);
	// A city whose catalog reports no complete day has no published Record that could hold it.
	if (!period) return clock.noPublishedRecord === true ? 'missing' : 'unconfirmed';
	const result = await getRecordAnswer(
		{
			path: '/measure',
			parameters: { measure: 'trips_run', group: 'departure', ...departureCut(identity) },
		},
		period,
		undefined,
		scope.signal,
	);
	if (result.kind !== 'answer' || result.answer.form !== 'series') return 'unconfirmed';
	if (
		result.answer.cells.some(
			({ key }) => key.departure === identity.departure && key.direction === identity.direction,
		)
	)
		return 'available';
	return absentFrom(result, result.answer.evidence);
}

/**
 * Whether a departure can be shown: the Record holds it, or in Live the trip its address names is
 * reported for it. A departure known only by its trip ("/departure/trip") needs a current feed.
 */
export async function departureReading(
	asked: {
		identity: DepartureIdentity | null;
		trip: string | null;
		live: boolean;
		provider: Pick<PublicCity, 'inputs'> | null | undefined;
	},
	clock: FrameClock,
	scope: IdentityScope,
	fetcher: typeof fetch,
): Promise<IdentityReading> {
	const { identity, trip, live, provider } = asked;
	const tripUpdatesPublished = provider?.inputs.trip_updates !== false;
	if (identity) {
		const state = await identifyDeparture(identity, clock, scope);
		// Only a departure the Record does not hold needs the live feed to vouch for it.
		const asksLive = state === 'missing' && live && trip !== null && tripUpdatesPublished;
		return identityReading(asksLive ? await reportedDeparture(trip, identity, scope) : state);
	}
	if (!live || !validTripId(trip) || !tripUpdatesPublished) return identityReading('missing');
	const report = await fetchCaptureTripScope(
		scope.city,
		{ kind: 'trip', id: trip },
		scope.signal,
		fetcher,
	).catch(() => null);
	if (!report || captureFeedHealth(report.feed, Date.now()).state !== 'live')
		return identityReading('unconfirmed');
	return identityReading(
		report.trip_updates.some(({ trip_id }) => trip_id === trip) ? 'available' : 'missing',
	);
}

export function departureQuery(section: string, identity: DepartureIdentity): RecordQuery | null {
	if (!Object.hasOwn(departure, section)) return null;
	return {
		path: '/measure',
		parameters: { ...departure[section as DepartureSection], ...departureCut(identity) },
	};
}

export function explicitDepartureDay(
	params: URLSearchParams,
	{ from, to }: { from: string; to: string },
): string | null {
	const day = params.get('day');
	if (!day || day < from || day > to) return null;
	const date = new Date(`${day}T00:00:00Z`);
	return Number.isFinite(+date) && date.toISOString().slice(0, 10) === day ? day : null;
}

export function departureDay(params: URLSearchParams, period: { from: string; to: string }) {
	return explicitDepartureDay(params, period) ?? period.to;
}

/**
 * The latest service date inside `period` when this departure actually ran (or was scheduled),
 * so "Stop by stop" opens on a day with service rather than an unscheduled weekend day.
 */
export function latestDepartureRunDay(
	answer: RecordAnswer,
	{ from, to }: { from: string; to: string },
): string | null {
	if (answer.form !== 'series') return null;
	let bestObserved: string | null = null;
	let bestScheduled: string | null = null;
	for (const cell of answer.cells) {
		const day = cell.key.day;
		if (typeof day !== 'string' || day < from || day > to) continue;
		const classified = cell.evidence.counts.classified ?? 0;
		const scheduled = cell.evidence.counts.scheduled ?? 0;
		if (classified > 0 && (bestObserved === null || day > bestObserved)) {
			bestObserved = day;
		}
		if (scheduled > 0 && (bestScheduled === null || day > bestScheduled)) {
			bestScheduled = day;
		}
	}
	return bestObserved ?? bestScheduled;
}

export function loadDailyRecord(
	period: EnginePeriod,
	tracked: boolean,
	locale: Locale,
	lineNumber: (id: string) => string,
	only?: ReadonlySet<string>,
) {
	const include = readingFilter(only);
	const { questions, messagesLimited } = dailyQuestions(period);
	// Past the details window the report still counts the notices, without their text.
	const limitedMessages = {
		section: 'messages',
		query: { path: '/measure', parameters: { measure: 'alert_counts' } },
	} as const;
	const sections = (messagesLimited ? [...questions, limitedMessages] : questions)
		.filter(({ section }) => (tracked || section !== 'messages') && include(section))
		// The report draws each section as any Record answer, so it keeps them as one type.
		.map(
			({
				section,
				query,
			}): { section: DailySection; answer: Promise<EngineResult<RecordAnswer>> } => {
				const answer = getRecordAnswer(query, period);
				if (section !== 'messages') return { section, answer };
				return {
					section,
					answer: answer.then((result) => {
						if (result.kind !== 'answer' || result.answer.form !== 'measure') return result;
						const notices: RecordMeasure = result.answer;
						const { evidence } = notices;
						if (!evidence.alert_messages?.length) return result;
						return {
							...result,
							answer: {
								...notices,
								evidence: {
									...evidence,
									// The report shows a few notices; it names how many there were in all.
									notice_total: groupAlertCards(recordAlertCards(evidence.alert_messages)).length,
									alert_messages: sortAgencyMessages(
										evidence.alert_messages,
										locale,
										lineNumber,
									).slice(0, 5),
								},
							},
						};
					}),
				};
			},
		);
	return { sections, messagesLimited };
}

/** The Daily report's three stops, with their names from the timetable. */
export function dailyDirectory(
	ranking: Promise<EngineResult<RecordAnswer>> | undefined,
	schedule: () => Promise<ScheduleEdition | null>,
) {
	return ranking?.then(async (result) => {
		if (result.kind !== 'answer' || result.answer.form !== 'ranking' || !result.answer.rows.length)
			return [];
		const edition = await schedule();
		const ids = new Set(result.answer.rows.map(({ id }) => id));
		return edition?.stops.filter(({ id }) => ids.has(id)) ?? [];
	});
}

export function loadDepartureRecord(
	period: EnginePeriod,
	identity: DepartureIdentity,
	day: string,
	only?: ReadonlySet<string>,
) {
	return (Object.keys(departure) as DepartureSection[])
		.filter(readingFilter(only))
		.map((section) => ({
			section,
			answer: getRecordAnswer(
				departureQuery(section, identity)!,
				section === 'stops' ? { ...period, from: day, to: day } : period,
			),
		}));
}

export async function loadDepartureLive(period: EnginePeriod, identity: DepartureIdentity) {
	const result = await getRecordAnswer(
		{ path: '/measure', parameters: { measure: 'trips_run', ...departureCut(identity) } },
		period,
	);
	if (result.kind !== 'answer' || result.answer.form !== 'measure' || result.lastGood) return [];
	return result.answer.evidence.trip_ids ?? [];
}

export async function reportedDeparture(
	trip: string,
	identity: DepartureIdentity,
	{ city, visitorIp, signal }: IdentityScope,
): Promise<EntityIdentity> {
	if (!validTripId(trip)) return 'missing';
	if (signal?.aborted) return 'unconfirmed';
	const question = cityQuestion(city, '/live-trips');
	question.parameters.trip = trip;
	const result = await query(question, captureTripScopeSchema, visitorIp, false, signal);
	if (result.kind !== 'answer' || result.answer.city !== city) return 'unconfirmed';
	const { feed, trip_updates } = result.answer;
	const reported = trip_updates.some(
		(row) =>
			row.trip_id === trip &&
			row.route_id === identity.line &&
			row.direction_id === identity.direction &&
			row.start_time === identity.departure,
	);
	if (reported) return 'available';
	const current =
		!result.lastGood && !result.cacheStale && captureFeedHealth(feed, Date.now()).state === 'live';
	return current ? 'missing' : 'unconfirmed';
}
