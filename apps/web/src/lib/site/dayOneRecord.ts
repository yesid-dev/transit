import type { Locale } from '#lib/i18n/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { providerHasAlerts, vehicleTrackingDisabled } from '#lib/site/providerCapabilities.ts';
import { longDate } from '#lib/site/format/time.ts';
import { frameLink, frameRouteForPath, type FrameRoute } from '#lib/site/frameRoutes.ts';
import { namesFrameMode, setFrameMode } from '#lib/site/frameState.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

/**
 * A city's first capture day: the catalog explicitly reports no complete day yet
 * (`record_through === null`). An omitted `record_through` stays unchanged so older or fixture
 * catalogs without that field are never misclassified as empty. Until that first day closes, a
 * city that publishes live feeds opens on Live now and Record explains when its first day appears.
 */
type DayOneProvider = Pick<PublicCity, 'record_through' | 'record_from' | 'inputs'> & {
	id: string;
};

export function publishesLiveFeeds(provider: Pick<PublicCity, 'inputs'> | null | undefined) {
	return provider?.inputs.vehicle_positions === true || provider?.inputs.trip_updates === true;
}

export function awaitingFirstRecordDay(
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): provider is Pick<PublicCity, 'record_through'> {
	return provider?.record_through === null;
}

/** Whether this screen has a Live view worth opening for the city. */
function screenHasLiveView(route: FrameRoute | null, provider: DayOneProvider): boolean {
	if (!route) return false;
	switch (route.dayOneLive) {
		case 'always':
			return true;
		case 'vehicles':
			// Live vehicles needs positions and stable IDs; otherwise VehicleFleet/VehiclePage show not_tracked.
			return provider.inputs.vehicle_positions === true && !vehicleTrackingDisabled(provider);
		case 'alerts':
			return providerHasAlerts(provider);
		case 'never':
			return false;
	}
}

/**
 * Where a first-day city's screen opens when the link names no view: the same screen in Live now.
 * Null keeps the screen as asked: an explicit `frameMode` (or a Line or Stop `tab`) is the reader's
 * choice, a city with a complete day opens on Record as before, and a city without live feeds has
 * no Live view to open. The map is left alone: it already opens on Live.
 * A server load passes its screen row: reading `url.pathname` there would rerun it on every navigation.
 */
export function dayOneLiveRedirect(
	url: URL,
	provider: DayOneProvider | null | undefined,
	screen?: FrameRoute | null,
): string | null {
	if (!awaitingFirstRecordDay(provider) || !publishesLiveFeeds(provider)) return null;
	if (namesFrameMode(url.searchParams) || url.searchParams.has('tab')) return null;
	if (!screenHasLiveView(screen === undefined ? frameRouteForPath(url.pathname) : screen, provider))
		return null;
	// This runs in a server load, where the address has no hash and reading `url.hash`
	// throws. A copy made from the whole address never touches it.
	const target = new URL(url);
	setFrameMode(target.searchParams, 'live');
	return target.pathname + target.search;
}

const copy = {
	en: {
		title: 'No full day recorded yet',
		started: (date: string) =>
			`${PRODUCT_NAME} started receiving data on ${date}. The first full-day record will appear after that service day closes.`,
		startedUndated: `${PRODUCT_NAME} has started receiving data. The first full-day record will appear after the first service day closes.`,
		viewLive: 'View Live now',
	},
	fr: {
		title: 'Aucune journée complète pour l’instant',
		started: (date: string) =>
			`${PRODUCT_NAME} reçoit des données depuis le ${date}. Le premier bilan quotidien paraîtra après la fin de cette journée de service.`,
		startedUndated: `${PRODUCT_NAME} a commencé à recevoir des données. Le premier bilan quotidien paraîtra après la fin de la première journée de service.`,
		viewLive: 'Voir En direct',
	},
} as const satisfies Record<Locale, unknown>;

export interface DayOneRecordNotice {
	title: string;
	text: string;
	/** Absent when the city publishes no live feeds. */
	live: { href: string; label: string } | null;
}

/**
 * The calm explanation a Record screen shows while its city has no complete day, with the way to
 * Live now: the same screen when it has a Live view, otherwise the Overview in Live now.
 */
export function dayOneRecordNotice(
	url: URL,
	provider: DayOneProvider | null | undefined,
	locale: Locale,
): DayOneRecordNotice | null {
	if (!awaitingFirstRecordDay(provider)) return null;
	const words = copy[locale];
	const from = provider.record_from;
	const text = from ? words.started(longDate(from, locale)) : words.startedUndated;
	return { title: words.title, text, live: dayOneLiveLink(url, provider, locale) };
}

/** The frame facts that decide whether a screen is showing Record. */
interface ShownFrame {
	mode: 'live' | 'record';
	showRail: boolean;
	liveOnly: boolean;
	recordOnly: boolean;
	usesFrameRecord: boolean;
	map: boolean;
}

/** The first-day notice for the screen in view: only Record screens, never reading pages. */
export function screenDayOneNotice(
	url: URL,
	provider: DayOneProvider | null | undefined,
	locale: Locale,
	frame: ShownFrame,
): DayOneRecordNotice | null {
	const route = frameRouteForPath(url.pathname);
	if (route?.id === 'alerts' && !providerHasAlerts(provider)) return null;
	const showsRecord =
		frame.showRail &&
		frame.mode === 'record' &&
		!frame.liveOnly &&
		(frame.usesFrameRecord || frame.recordOnly || frame.map);
	return showsRecord ? dayOneRecordNotice(url, provider, locale) : null;
}

function dayOneLiveLink(url: URL, provider: DayOneProvider, locale: Locale) {
	if (!publishesLiveFeeds(provider)) return null;
	const label = copy[locale].viewLive;
	const map = frameRouteForPath(url.pathname)?.id === 'map';
	if (map || screenHasLiveView(frameRouteForPath(url.pathname), provider)) {
		// frameMode names the view; Line and Stop would otherwise redirect an older `tab` again.
		// The map draws Live when no Record layer is named.
		return {
			href: frameLink(url.pathname + url.search, {
				locale,
				mode: 'live',
				params: { tab: null, ...(map ? { mapLayer: null } : {}) },
			}),
			label,
		};
	}
	return { href: frameLink('/', { locale, city: provider.id, mode: 'live' }), label };
}
