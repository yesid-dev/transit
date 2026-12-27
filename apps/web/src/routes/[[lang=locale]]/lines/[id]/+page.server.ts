import { directionHeadsigns } from '#lib/features/lines/directions.ts';
import { subjectPicture } from '#lib/server/cityPicture.ts';
import { loadLineRecord, lineDirection } from '#lib/server/lineRecord.ts';
import { validLineId } from '#lib/server/entityIdentity.ts';
import {
	confirmationSignal,
	confirmedHere,
	confirmInBudget,
	listedIdentity,
	logPending,
} from '#lib/server/lateIdentity.ts';
import { lateScheduleEdition } from '#lib/server/timetable.ts';
import { detailNotFoundCopy } from '#lib/site/errorPage.ts';
import { frameClock, parseAnswerFrameState, setFrameMode } from '#lib/site/frameState.ts';
import { lineFrameView } from '#lib/site/lineFrame.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { networkOperatorNames } from '#lib/site/providerDisplay.ts';
import {
	lineIsScheduleOnly,
	linesHaveRealTime,
	providerHasAlerts,
} from '#lib/site/providerCapabilities.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import { linePageTitle } from '#lib/seo/riderPageTitle.ts';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { canonicalDetailTabLocation, detailTabFromSearchParams } from '#lib/site/detailTabs.ts';
import { fetchCaptureSnapshot, fetchCaptureTripScope } from '#lib/live/captureSnapshot.ts';
import { selectMainStops } from '#lib/features/lines/lineLiveReadings.ts';
import { uniqueDirectionHeadsigns } from '#lib/live/stopPrediction.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async (event) => {
	const started = performance.now();
	const { url } = event;
	const canonicalLocation = canonicalDetailTabLocation(url);
	if (canonicalLocation) redirect(308, canonicalLocation);

	const id = event.params.id;
	const locale = event.params.lang === 'fr' ? 'fr' : 'en';
	function missingLine(): never {
		error(404, detailNotFoundCopy.LINE_NOT_FOUND[locale].heading, { code: 'LINE_NOT_FOUND' });
	}
	if (!validLineId(id)) missingLine();
	const tab = detailTabFromSearchParams(url.searchParams);
	if (tab === 'schedule') {
		const target = new URL(url);
		target.searchParams.delete('tab');
		setFrameMode(target.searchParams, 'record');
		redirect(308, target.pathname + target.search + '#schedule');
	}
	const frameLive = lineFrameView(url) === 'live';
	if (tab === 'detail') {
		const target = new URL(url);
		target.searchParams.delete('tab');
		setFrameMode(target.searchParams, 'live');
		redirect(308, target.pathname + target.search);
	}

	const { schedule, lang, providerId, provider, patterns } = await event.parent();
	const knownLine = schedule?.routes.some((route) => route.id === id) ?? false;
	const clock = frameClock(provider);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const { period, day_type, time_band } = parseAnswerFrameState(url.searchParams, clock);
	const subject = knownLine
		? null
		: await confirmInBudget(
				listedIdentity(
					{ kind: 'line', id },
					clock,
					{ city: providerId, visitorIp, signal: confirmationSignal(event.request, started) },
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
	if (subject?.state === 'missing') missingLine();
	// Not confirmed yet: the page is drawn at once and its readings wait for the line.
	const confirming = subject?.state === 'pending' ? subject.confirming : undefined;
	const confirmed = confirming && confirmedHere(confirming.identity);
	if (confirming)
		logPending(
			{ kind: 'line', id },
			providerId,
			provider === null ? 'city_list' : schedule ? 'record' : 'timetable',
		);
	/** A live reading, asked once the page may draw it. */
	const live = <T>(ask: () => Promise<T>) =>
		streamed(
			(confirmed ? confirmed.then((shown) => (shown ? ask() : null)) : ask()).catch(() => null),
		);
	const outsideCurrentTimetable = schedule != null && !knownLine;
	const showLiveReadings = frameLive && !outsideCurrentTimetable;
	const directory = createLineDirectory(schedule?.routes ?? null, {
		line: (routeId) => routeNameFallback(routeId, lang),
		locale: lang,
		nameSeparators: provider?.name_separators,
		patterns,
		networkOperators: networkOperatorNames(provider),
	});
	const name = directory.name(id);
	const directions =
		schedule?.route_directions && Object.hasOwn(schedule.route_directions, id)
			? schedule.route_directions[id]
			: undefined;
	const riderDirections = directions?.map((direction) => ({
		...direction,
		headsign: directory.headsign(id, direction.headsign),
	}));
	const scheduleOnly =
		!outsideCurrentTimetable &&
		(lineIsScheduleOnly(provider, id, directory.type(id)) ||
			(frameLive &&
				provider?.inputs.vehicle_positions === false &&
				provider.inputs.trip_updates === false));
	const stops = (schedule?.stops ?? []).filter((stop) => stop.routes?.includes(id));
	const canPredict = !!provider?.inputs.trip_updates && !scheduleOnly;
	const capture =
		showLiveReadings && !scheduleOnly && provider
			? live(() => fetchCaptureSnapshot(providerId, event.request.signal, event.fetch))
			: null;
	return readyAnswers(
		{
			confirming,
			seed: { id, name: name.label },
			outsideCurrentTimetable,
			scheduleOnly,
			directionHeadsigns: directionHeadsigns(riderDirections),
			predictionHeadsigns: uniqueDirectionHeadsigns(riderDirections),
			stopNames: Object.fromEntries(stops.map((stop) => [stop.id, stop.name])),
			stopCodes: Object.fromEntries(
				stops.flatMap((stop) => (stop.code ? [[stop.id, stop.code]] : [])),
			),
			// The Record map shows a line by its stops, so a line with none left has nothing there.
			realTime:
				(frameLive || stops.length > 0) &&
				linesHaveRealTime(provider, [{ id, type: directory.type(id) }]),
			mapPicture: subjectPicture(provider, stops),
			seoTitle: linePageTitle(name),
			record:
				period && (!frameLive || showLiveReadings)
					? loadLineRecord(
							period,
							providerId,
							id,
							lineDirection(url.searchParams),
							visitorIp,
							scheduleOnly,
							frameLive
								? new Set(
										scheduleOnly
											? ['frequency', 'directionalFrequency', 'boundaries']
											: ['frequency', 'directionalFrequency', 'boundaries', 'punctuality'],
									)
								: undefined,
							frameLive ? undefined : { day_type, time_band },
							confirmed,
						)
					: null,
			frameLive,
			capture,
			canPredict,
			mainStops: showLiveReadings && !scheduleOnly ? selectMainStops(stops, directions ?? []) : [],
			trips:
				showLiveReadings && canPredict
					? live(() =>
							fetchCaptureTripScope(
								providerId,
								{ kind: 'line', id },
								event.request.signal,
								event.fetch,
							),
						)
					: null,
			hasAlerts: providerHasAlerts(provider),
		},
		confirming ? 0 : undefined,
	);
};
