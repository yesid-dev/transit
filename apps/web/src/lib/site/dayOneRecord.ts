import { localizeHref, type Locale } from '#lib/i18n/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { providerHasAlerts, vehicleTrackingDisabled } from '#lib/site/providerCapabilities.ts';
import { longDate } from '#lib/site/format/time.ts';
import { classifyFrameRoute } from '#lib/site/routes.ts';

/**
 * A city's first capture day: the catalog explicitly reports no complete day yet
 * (`record_through === null`). An omitted `record_through` stays unchanged so older or fixture
 * catalogs without that field are never misclassified as empty. Until that first day closes, a
 * city that publishes live feeds opens on Live now and Record explains when its first day appears.
 */
type DayOneProvider = Pick<PublicCity, 'id' | 'record_through' | 'record_from' | 'inputs'>;

export function publishesLiveFeeds(provider: Pick<PublicCity, 'inputs'> | null | undefined) {
	return provider?.inputs.vehicle_positions === true || provider?.inputs.trip_updates === true;
}

export function awaitingFirstRecordDay(
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): provider is Pick<PublicCity, 'record_through'> {
	return provider?.record_through === null;
}

/** Whether this screen has a Live view worth opening for the city. */
function screenHasLiveView(url: URL, provider: DayOneProvider): boolean {
	const route = classifyFrameRoute(url.pathname);
	if (route.recordOnly || route.liveOnly || route.reading || !route.usesFrameRecord) return false;
	// Live vehicles needs positions and stable IDs; otherwise VehicleFleet/VehiclePage show not_tracked.
	if (
		route.vehicle &&
		(provider.inputs.vehicle_positions !== true || vehicleTrackingDisabled(provider))
	) {
		return false;
	}
	if (route.path === '/alerts' && !providerHasAlerts(provider)) return false;
	return true;
}

/**
 * Where a first-day city's screen opens when the link names no view: the same screen in Live now.
 * Null keeps the screen as asked: an explicit `frameMode` (or a Line or Stop `tab`) is the reader's
 * choice, a city with a complete day opens on Record as before, and a city without live feeds has
 * no Live view to open. The map is left alone: it already opens on Live.
 */
export function dayOneLiveRedirect(
	url: URL,
	provider: DayOneProvider | null | undefined,
): string | null {
	if (!awaitingFirstRecordDay(provider) || !publishesLiveFeeds(provider)) return null;
	if (url.searchParams.has('frameMode') || url.searchParams.has('tab')) return null;
	if (!screenHasLiveView(url, provider)) return null;
	const target = new URL(url);
	target.searchParams.set('frameMode', 'live');
	return target.pathname + target.search + target.hash;
}

const copy = {
	en: {
		title: 'No full day recorded yet',
		started: (date: string) =>
			`Capture started ${date}. The first full-day record will appear after that service day closes.`,
		startedUndated:
			'Capture has started. The first full-day record will appear after the first service day closes.',
		viewLive: 'View Live now',
	},
	fr: {
		title: 'Aucune journée complète pour l’instant',
		started: (date: string) =>
			`La collecte a commencé le ${date}. Le premier bilan quotidien paraîtra après la fin de cette journée de service.`,
		startedUndated:
			'La collecte a commencé. Le premier bilan quotidien paraîtra après la fin de la première journée de service.',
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
	const route = classifyFrameRoute(url.pathname);
	if (route.path === '/alerts' && !providerHasAlerts(provider)) return null;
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
	const map = classifyFrameRoute(url.pathname).map;
	if (map || screenHasLiveView(url, provider)) {
		const target = new URL(url);
		target.hash = '';
		target.searchParams.set('frameMode', 'live');
		// frameMode names the view; Line and Stop would otherwise redirect an older `tab` again.
		target.searchParams.delete('tab');
		// The map draws Live when no Record layer is named.
		if (map) target.searchParams.delete('mapLayer');
		return { href: target.pathname + target.search, label };
	}
	const overview = new URL(localizeHref('/', locale, provider.id), url);
	overview.searchParams.set('frameMode', 'live');
	return { href: overview.pathname + overview.search, label };
}
