import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { stopPageTitle } from '#lib/seo/riderPageTitle.ts';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { canonicalDetailTabLocation } from '#lib/site/detailTabs.ts';
import { subjectPicture } from '#lib/server/cityPicture.ts';
import { loadStopRecord } from '#lib/server/stopRecord.ts';
import { archivedIdentity, validStopId, type EntityIdentity } from '#lib/server/entityIdentity.ts';
import { withinBootBudget } from '#lib/server/timetable.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { stopFrameView, stopViewHref } from '#lib/site/stopFrame.ts';
import {
	lineIsScheduleOnly,
	linesHaveRealTime,
	providerHasAlerts,
} from '#lib/site/providerCapabilities.ts';
import { fetchCaptureSnapshot, fetchCaptureTripScope } from '#lib/live/captureSnapshot.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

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
	const live = frameLive && !outsideCurrentTimetable && provider;
	const signal = event.request.signal;
	const clock = frameClock(provider);
	const answerFrame = !frameLive ? parseAnswerFrameState(url.searchParams, clock) : null;
	const period = answerFrame?.period ?? null;
	const scope = { city: providerId, visitorIp: event.request.headers.get('cf-connecting-ip') };
	let stopIdentity: Promise<EntityIdentity> | undefined;
	if (!scheduledStop) {
		const identity = schedule && archivedIdentity('stop', id, clock, scope);
		const fast = identity ? await withinBootBudget(identity, started) : 'unconfirmed';
		if (fast === 'missing') {
			error(404, {
				code: 'STOP_NOT_FOUND',
				message: lang === 'fr' ? 'Cet arrêt est introuvable.' : 'This stop could not be found.',
			});
		}
		if (fast === 'unconfirmed')
			error(
				503,
				lang === 'fr'
					? `${PRODUCT_NAME} n’a pas pu charger cet arrêt pour le moment.`
					: `${PRODUCT_NAME} could not load this stop right now.`,
				{ code: 'TEMPORARILY_UNAVAILABLE' },
			);
		if (identity && fast === undefined) stopIdentity = identity;
	}
	return readyAnswers({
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
		...(name ? { seoTitle: stopPageTitle(stopDisplayName(name), scheduledStop?.code, lang) } : {}),
		stopIdentity,
		record: period
			? loadStopRecord(
					{
						...scope,
						...period,
						day_type: answerFrame?.day_type,
						time_band: answerFrame?.time_band,
					},
					id,
					undefined,
					stopIdentity,
				)
			: null,
		capture:
			live && (hasAlerts || (tripUpdatesPublished && !scheduleOnly))
				? streamed(fetchCaptureSnapshot(providerId, signal, event.fetch).catch(() => null))
				: null,
		trips:
			live && tripUpdatesPublished && !scheduleOnly
				? streamed(
						fetchCaptureTripScope(providerId, { kind: 'stop', id }, signal, event.fetch).catch(
							() => null,
						),
					)
				: null,
	});
};
