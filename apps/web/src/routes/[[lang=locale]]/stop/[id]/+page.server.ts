import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { stopPageTitle } from '#lib/seo/riderPageTitle.ts';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { canonicalDetailTabLocation } from '#lib/site/detailTabs.ts';
import { subjectPicture } from '#lib/server/cityPicture.ts';
import { loadStopRecord } from '#lib/server/stopRecord.ts';
import { validStopId } from '#lib/server/entityIdentity.ts';
import {
	confirmationSignal,
	confirmedHere,
	confirmInBudget,
	listedIdentity,
	logPending,
} from '#lib/server/lateIdentity.ts';
import { lateScheduleEdition } from '#lib/server/timetable.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { stopFrameView, stopViewHref } from '#lib/site/stopFrame.ts';
import {
	lineIsScheduleOnly,
	linesHaveRealTime,
	providerHasAlerts,
} from '#lib/site/providerCapabilities.ts';
import { fetchCaptureSnapshot, fetchCaptureTripScope } from '#lib/live/captureSnapshot.ts';
import { servedToCrawler } from '#lib/server/questionTiming.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async (event) => {
	const started = performance.now();
	const { url } = event;
	const canonicalLocation = canonicalDetailTabLocation(url);
	if (canonicalLocation) redirect(308, canonicalLocation);

	const frameLive = stopFrameView(url) === 'live';
	if (url.searchParams.get('tab') === 'detail') {
		const live = stopViewHref(url, 'live');
		redirect(308, live.pathname + live.search);
	}

	const id = event.params.id;
	if (!validStopId(id)) error(404);
	const { lang, providerId, schedule, provider, patterns } = await event.parent();
	const scheduledStop = schedule?.stops.find((stop) => stop.id === id);
	const outsideCurrentTimetable = schedule != null && !scheduledStop;
	const name = scheduledStop?.name.trim();
	const lines = scheduledStop?.routes ?? [];
	const servedBy = lines.map((line) => ({
		id: line,
		type: schedule?.routes.find((route) => route.id === line)?.type ?? null,
	}));
	const scheduleOnly =
		servedBy.length > 0 &&
		servedBy.every(({ id: line, type }) => lineIsScheduleOnly(provider, line, type));
	const hasAlerts = providerHasAlerts(provider);
	const tripUpdatesPublished = provider?.inputs.trip_updates !== false;
	const crawler = servedToCrawler();
	const live = frameLive && !outsideCurrentTimetable && !crawler && provider;
	const signal = event.request.signal;
	const clock = frameClock(provider);
	const answerFrame = !frameLive ? parseAnswerFrameState(url.searchParams, clock) : null;
	const period = answerFrame?.period ?? null;
	const scope = { city: providerId, visitorIp: event.request.headers.get('cf-connecting-ip') };
	const subject = scheduledStop
		? null
		: await confirmInBudget(
				listedIdentity(
					{ kind: 'stop', id },
					clock,
					{ ...scope, signal: confirmationSignal(event.request, started) },
					{
						current: schedule,
						late: lateScheduleEdition(event.request),
						cityKnown: provider !== null,
					},
				),
				started,
				period,
				clock,
			);
	if (subject?.state === 'missing')
		error(404, {
			code: 'STOP_NOT_FOUND',
			message: lang === 'fr' ? 'Cet arrêt est introuvable.' : 'This stop could not be found.',
		});
	// Not confirmed yet: the page is drawn at once and its readings wait for the stop.
	const confirming = subject?.state === 'pending' ? subject.confirming : undefined;
	const confirmed = confirming && confirmedHere(confirming.identity);
	if (confirming)
		logPending(
			{ kind: 'stop', id },
			providerId,
			provider === null ? 'city_list' : schedule ? 'record' : 'timetable',
		);
	/** A live reading, asked once the page may draw it. */
	const whenShown = <T>(ask: () => Promise<T>) =>
		streamed(
			(confirmed ? confirmed.then((shown) => (shown ? ask() : null)) : ask()).catch(() => null),
		);
	return readyAnswers(
		{
			seed: { id, name: name || id },
			stopCode: scheduledStop?.code,
			stopLines: lines,
			// Only this stop's lines, read by the layout from the whole timetable: their termini name
			// where a compass headsign goes.
			linePatterns: patterns,
			outsideCurrentTimetable,
			frameLive,
			scheduleOnly,
			tripUpdatesPublished,
			hasAlerts,
			realTime: linesHaveRealTime(provider, servedBy),
			mapPicture: subjectPicture(provider, scheduledStop ? [scheduledStop] : []),
			// Without its name a stop is titled by its ID, as its heading is.
			seoTitle: name
				? stopPageTitle(stopDisplayName(name), scheduledStop?.code, lang)
				: lang === 'fr'
					? `Arrêt ${id}`
					: `Stop ${id}`,
			confirming,
			// Verified crawlers and link previews only need the page metadata and schedule shell;
			// skip the stop's multi-question Record fan-out so bot traffic cannot hammer the Engine.
			record:
				period && !crawler
					? loadStopRecord(
							{
								...scope,
								...period,
								day_type: answerFrame?.day_type,
								time_band: answerFrame?.time_band,
							},
							id,
							undefined,
							confirmed,
						)
					: null,
			capture:
				live && (hasAlerts || (tripUpdatesPublished && !scheduleOnly))
					? whenShown(() => fetchCaptureSnapshot(providerId, signal, event.fetch))
					: null,
			trips:
				live && tripUpdatesPublished && !scheduleOnly
					? whenShown(() =>
							fetchCaptureTripScope(providerId, { kind: 'stop', id }, signal, event.fetch),
						)
					: null,
		},
		confirming ? 0 : undefined,
	);
};
