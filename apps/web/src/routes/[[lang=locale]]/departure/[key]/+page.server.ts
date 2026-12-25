import { directionHeadsigns } from '#lib/features/lines/directions.ts';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
	canonicalDepartureHref,
	departureFromKey,
	isDepartureTripId,
} from '#lib/features/record/departureIdentity.ts';
import {
	explicitDepartureDay,
	identifyDeparture,
	latestDepartureRunDay,
	loadDepartureLive,
	loadDepartureRecord,
	publishedDepartureTrip,
} from '#lib/server/departureDailyRecord.ts';
import { scheduledClock } from '#lib/site/presenter.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { detailNotFoundCopy } from '#lib/site/errorPage.ts';
import { localizeHref } from '#lib/i18n/index.ts';
import { subjectPicture } from '#lib/server/cityPicture.ts';
import { validTripId } from '#lib/server/entityIdentity.ts';
import { linesHaveRealTime } from '#lib/site/providerCapabilities.ts';
import { READY_WAIT_MS, readyAnswers, streamed } from '#lib/server/readyAnswers.ts';
import { fetchCaptureTripScope } from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';

export const load: PageServerLoad = async (event) => {
	const { providerId, lang, v1, schedule, provider } = await event.parent();
	const identity = departureFromKey(event.params.key);
	const requestedTrip = event.url.searchParams.get('trip');
	const onlyTrip =
		event.params.key === 'trip' && isDepartureTripId(requestedTrip) ? requestedTrip : null;
	if (!identity && !onlyTrip)
		error(404, detailNotFoundCopy.DEPARTURE_NOT_FOUND[lang].heading, {
			code: 'DEPARTURE_NOT_FOUND',
		});
	const clock = frameClock(provider);
	const { today } = clock;
	const { period, mode } = parseAnswerFrameState(event.url.searchParams, clock);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const explicitDay = period ? explicitDepartureDay(event.url.searchParams, period) : null;
	const fallbackDay = explicitDay ?? period?.to ?? today;
	let day: string | Promise<string> = fallbackDay;
	const scope = { city: providerId, visitorIp };
	const line = identity
		? schedule?.routes.find(({ id }) => id === identity.line)?.short || identity.line
		: null;
	const time = identity ? scheduledClock(identity.departure, lang) : null;
	const unavailable = () =>
		error(
			503,
			lang === 'fr'
				? 'Transit n’a pas pu charger ce départ pour le moment.'
				: 'Transit could not load this departure right now.',
			{ code: 'TEMPORARILY_UNAVAILABLE' },
		);
	if (onlyTrip) {
		if (mode !== 'live')
			error(404, detailNotFoundCopy.DEPARTURE_NOT_FOUND[lang].heading, {
				code: 'DEPARTURE_NOT_FOUND',
			});
		const report = await fetchCaptureTripScope(
			providerId,
			{ kind: 'trip', id: onlyTrip },
			event.request.signal,
			event.fetch,
		).catch(() => null);
		if (!report || captureFeedHealth(report.feed, Date.now()).state !== 'live')
			return unavailable();
		if (!report.trip_updates.some(({ trip_id }) => trip_id === onlyTrip))
			error(404, detailNotFoundCopy.DEPARTURE_NOT_FOUND[lang].heading, {
				code: 'DEPARTURE_NOT_FOUND',
			});
	}
	if (identity) {
		const state = await identifyDeparture(identity, clock, scope);
		const liveMatch =
			state !== 'available' &&
			mode === 'live' &&
			requestedTrip &&
			v1 &&
			(await publishedDepartureTrip(providerId, requestedTrip, identity, visitorIp));
		if (state === 'missing' && !liveMatch)
			error(
				404,
				lang === 'fr'
					? `Aucun départ de ${time} n’est prévu sur la ligne ${line}.`
					: `No ${time} departure is scheduled on line ${line}.`,
				{
					code: 'DEPARTURE_NOT_FOUND',
					line: localizeHref(`/lines/${encodeURIComponent(identity.line)}`, lang, providerId),
				},
			);
		if (state === 'unconfirmed' && !liveMatch) return unavailable();
		const canonical = canonicalDepartureHref(event.url, identity);
		if (canonical) redirect(308, canonical);
	}
	let sections: ReturnType<typeof loadDepartureRecord> = [];
	if (identity && mode === 'record' && period) {
		const recordPeriod = { ...scope, ...period };
		if (explicitDay) {
			sections = loadDepartureRecord(recordPeriod, identity, explicitDay);
		} else {
			// Start the period-wide queries immediately and stream the chosen day and Stop by stop
			// answer once observed settles, so first byte never blocks beyond READY_WAIT_MS.
			const initial = loadDepartureRecord(
				recordPeriod,
				identity,
				fallbackDay,
				new Set(['observed', 'delay', 'missed']),
			);
			const observedSection = initial.find(({ section }) => section === 'observed');
			const resolvedDay = observedSection
				? observedSection.answer.then(
						(result) =>
							result.kind === 'answer'
								? (latestDepartureRunDay(result.answer, period) ?? fallbackDay)
								: fallbackDay,
						() => fallbackDay,
					)
				: Promise.resolve(fallbackDay);
			day = resolvedDay;
			const stopsAnswer = resolvedDay.then((targetDay) => {
				const [entry] = loadDepartureRecord(recordPeriod, identity, targetDay, new Set(['stops']));
				return entry ? entry.answer : ({ kind: 'unconfigured' } as const);
			});
			const bySection = new Map(initial.map((entry) => [entry.section, entry]));
			bySection.set('stops', { section: 'stops', answer: stopsAnswer });
			sections = (['observed', 'delay', 'stops', 'missed'] as const).flatMap((section) => {
				const entry = bySection.get(section);
				return entry ? [entry] : [];
			});
		}
	}

	const route = schedule?.routes.find(({ id }) => id === identity?.line);
	const lineMissing = identity !== null && schedule != null && !route;

	// Record answers ready by the first byte are drawn on the server, so the head and cards are in
	// the first paint instead of growing under the reader.
	return readyAnswers(
		{
			identity,
			seoTitle: identity
				? lang === 'fr'
					? `Ligne ${line}, départ de ${time}`
					: `Line ${line}, ${time} departure`
				: lang === 'fr'
					? 'Départ'
					: 'Departure',
			lineMissing,
			realTime:
				identity !== null &&
				!lineMissing &&
				linesHaveRealTime(provider, [{ id: identity.line, type: route?.type ?? null }]),
			lang,
			city: providerId,
			period,
			day,
			fallbackDay,
			mode,
			// The layout sends this screen the stops of its own line.
			mapPicture:
				identity && mode === 'live' ? subjectPicture(provider, schedule?.stops ?? []) : null,
			headsigns: directionHeadsigns(
				identity &&
					schedule?.route_directions &&
					Object.hasOwn(schedule.route_directions, identity.line)
					? schedule.route_directions[identity.line]
					: undefined,
			),
			stopNames: Object.fromEntries(
				(schedule?.stops ?? [])
					.filter((stop) => identity && stop.routes?.includes(identity.line))
					.map((stop) => [stop.id, stop.name]),
			),
			stopCodes: Object.fromEntries(
				(schedule?.stops ?? []).flatMap((stop) => (stop.code ? [[stop.id, stop.code]] : [])),
			),
			sections,
			liveTrips:
				mode === 'live' && v1 && onlyTrip
					? streamed(Promise.resolve({ trips: [], selected: onlyTrip }))
					: identity && mode === 'live' && v1
						? streamed(
								loadDepartureLive({ ...scope, from: today, to: today }, identity).then(
									async (trips) => {
										const selected = !requestedTrip
											? null
											: validTripId(requestedTrip) && trips.includes(requestedTrip)
												? requestedTrip
												: await publishedDepartureTrip(
														providerId,
														requestedTrip,
														identity,
														visitorIp,
													);
										return { trips, selected };
									},
								),
							)
						: null,
		},
		READY_WAIT_MS,
		// The departure asks an unreachable answer again from the browser: it stays a promise.
		(value) => (value as { kind?: unknown } | null)?.kind === 'unreachable',
	);
};
