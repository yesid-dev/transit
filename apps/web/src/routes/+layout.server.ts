import { withFeedLanguages } from '#lib/site/providerDisplay.ts';
import type { LayoutServerLoad } from './$types';
import { waitUntil } from 'cloudflare:workers';
import { redirect } from '@sveltejs/kit';
import { DEFAULT_LOCALE, type Locale } from '#lib/i18n/index.ts';
import { bootProvider } from '#lib/live/boot.ts';
import { captureContext } from '#lib/live/captureContext.ts';
import { providerSummary } from '#lib/providers/providers.ts';
import { getRecordDataHealth } from '#lib/server/engine.ts';
import { questionProxyOrigin } from '#lib/server/engineTransport.ts';
import { distinctRouteTypes, frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import {
	frameRouteForId,
	routeNeedsRecordSourceDate,
	routeNeedsSchedule,
	routeUsesLiveSnapshots,
} from '#lib/site/frameRoutes.ts';
import { dayOneLiveRedirect } from '#lib/site/dayOneRecord.ts';
import { rememberRequestEdition, readTimetable } from '#lib/server/timetable.ts';
import { sliceSchedule, terminiLines } from '#lib/server/scheduleSlice.ts';
import { linePatterns } from '#lib/site/linePatterns.ts';

/**
 * Reads only the parts of `event.url` that change this layout's data: `provider`, plus the search
 * params the screen's frame, slice and termini name. Whole-address reads (`href`, `pathname`,
 * `search`) would make every client navigation rerun this load and resend its data.
 */
export const load: LayoutServerLoad = async (event) => {
	const { params, locals } = event;
	const lang = (params.lang as Locale | undefined) ?? locals.locale ?? DEFAULT_LOCALE;

	const route = event.route.id;
	const screen = frameRouteForId(route);
	const needsSchedule = routeNeedsSchedule(route);
	const loadSnapshots = routeUsesLiveSnapshots(route, event.url);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const timetable = readTimetable({
		url: event.url,
		location: locals.approximateLocation,
		visitorIp,
		needsSchedule,
		waitUntil,
	});
	const selection = await bootProvider(
		event.url,
		timetable.loadCatalog,
		locals.approximateLocation,
		timetable.lastCatalog,
	);
	if (selection.redirectHref) redirect(307, selection.redirectHref);
	// A city on its first capture day has no Record yet: a link that names no view opens Live now.
	// Redirecting before any HTML keeps the server render and hydration on the same view.
	const dayOneLive =
		route !== null ? dayOneLiveRedirect(event.url, selection.provider, screen) : null;
	if (dayOneLive) redirect(307, dayOneLive);
	if (selection.discoveryError) event.setHeaders({ 'cache-control': 'no-store' });
	const schedule =
		needsSchedule && selection.provider ? await timetable.loadEdition(selection.providerId) : null;
	// Page loaders that need the whole timetable (Overview, Stops, Rankings) read it after parent().
	// A detail page can still wait for a read the layout gave up on, after its first byte.
	if (needsSchedule)
		rememberRequestEdition(event.request, schedule, () =>
			timetable.lateEdition(selection.providerId),
		);
	const v1 =
		loadSnapshots && selection.provider
			? captureContext(selection.provider, lang, schedule, questionProxyOrigin())
			: null;
	const provider = withFeedLanguages(selection.provider);
	const address = { params, url: event.url };
	const lines = schedule ? terminiLines(schedule, screen?.termini, address) : null;
	const patterns = schedule && lines ? linePatterns(schedule, lines) : undefined;
	const sourceFrame =
		!loadSnapshots &&
		routeNeedsRecordSourceDate(route) &&
		provider?.download_licence?.source_date_required
			? parseAnswerFrameState(event.url.searchParams, frameClock(provider))
			: null;
	const period = sourceFrame?.mode === 'record' ? sourceFrame.period : null;
	const recordSourceDate = period
		? getRecordDataHealth({ ...period, city: selection.providerId, visitorIp }).then((result) =>
				result.kind === 'answer'
					? (result.answer.days
							.flatMap((day) => day.source_date ?? [])
							.sort()
							.at(-1) ?? null)
					: null,
			)
		: null;
	const routeTypes = schedule ? distinctRouteTypes(schedule.routes) : [];
	return {
		schedule: schedule ? sliceSchedule(schedule, screen?.scheduleSlice ?? 'routes', address) : null,
		routeTypes,
		...(patterns ? { patterns } : {}),
		lang,
		...selection,
		providers: selection.providers.map(providerSummary),
		provider,
		v1,
		...(recordSourceDate ? { recordSourceDate } : {}),
		loadSnapshots,
		serverBoot: v1 ? ('succeeded' as const) : ('failed' as const),
	};
};
