import type { Locale } from '#lib/i18n/config.ts';
import { delocalizePath, localizeHref } from '#lib/i18n/routing.ts';
import { roadmapTitle } from '#lib/features/roadmap/roadmap.copy.ts';
import {
	rankingPath,
	rankingPathForKind,
	rankingSelection,
} from '#lib/features/rankings/rankingUrls.ts';
import type { SHARE_COPY } from '#lib/seo/share-copy.ts';
import {
	carryFrameState,
	lineFrameView,
	mapLayerFor,
	networkRecordView,
	stopFrameView,
	type FrameMode,
} from '#lib/site/frameState.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

const LOCAL_ROUTE = '/[[lang=locale]]';

export type ScreenId =
	| 'overview'
	| 'map'
	| 'network'
	| 'lines'
	| 'line'
	| 'stops'
	| 'stop'
	| 'vehicles'
	| 'vehicle'
	| 'blocks'
	| 'departure'
	| 'rankings'
	| 'receipt'
	| 'schedule-changes'
	| 'fleet-supply'
	| 'alerts'
	| 'status'
	| 'download'
	| 'metrics'
	| 'metrics-archive'
	| 'search'
	| 'trip'
	| 'privacy'
	| 'terms'
	| 'accessibility'
	| 'roadmap';

export type ScreenModeKind =
	| 'record-only'
	| 'live-only'
	| 'dual'
	| 'dual-tab'
	| 'dual-map'
	| 'none';

export interface BilingualText {
	readonly en: string;
	readonly fr: string;
}

export interface BilingualSeo {
	readonly title: BilingualText;
	readonly description?: BilingualText;
}

export interface BreadcrumbParent {
	readonly path: '/lines' | '/stops' | '/vehicles';
	readonly label: BilingualText;
}

/**
 * The copy of the timetable a screen receives. The full edition stays on the server for page
 * loaders; the browser gets only what the screen reads.
 * - `routes`: every line, no stops.
 * - `none`: the date alone (the page loader projects its own rows).
 * - `network`: every line, plus direction headsigns in Live.
 * - `line`: the line named by `params.id`, its stops, and its directions (with stops in Live).
 * - `stop`: the stop named by `params.id`, plus its lines' headsigns in Live.
 * - `departure`: the line of the departure named by `params.key`, its stops and headsigns.
 * - `query-line`: the line named by `?line=`, its stops and headsigns.
 */
export type ScheduleSlice =
	| 'routes'
	| 'none'
	| 'network'
	| 'line'
	| 'stop'
	| 'departure'
	| 'query-line';

/**
 * The lines whose termini the root layout derives, so a screen can name a direction by where it
 * goes: `all` lines, `live` (every line, Live view only), or the one `line`, `stop`, `departure`
 * or `query-line` the address names.
 */
export type ScheduleTermini = 'all' | 'live' | 'line' | 'stop' | 'departure' | 'query-line';

export interface FrameRoute {
	readonly id: ScreenId;
	readonly routeId: string;
	/** Exact path (e.g. '/network') or dynamic prefix ending in '/' (e.g. '/lines/'). */
	readonly path: string;
	/** Dynamic matching for frame classification: single segment vs any prefix. */
	readonly dynamic?: 'single' | 'prefix';
	/** Legacy redirect paths classified identically in frame controls (e.g. '/hotspots'). */
	readonly aliases?: readonly string[];
	readonly mode: ScreenModeKind;
	readonly rail: boolean;
	readonly fullViewport?: boolean;
	/** Uses the shell's Record period and carries the Record page stamp. */
	readonly usesFrameRecord: boolean;
	/** Clamps Yesterday to recordThrough in Record mode. */
	readonly clampsRecordPeriod: boolean;
	/** Reads a legacy `?date=` parameter into the frame period. */
	readonly legacyDateParam?: boolean;
	readonly aboutRail: 'always' | 'record' | 'never';
	readonly cuts: {
		readonly mode?: boolean;
		readonly day?: boolean;
		readonly hour?: boolean;
	};
	/** Bare URL (without `?frameMode=record`) offers Print when a Record stamp is active. */
	readonly reportPrint?: boolean;
	readonly dayOneLive: 'always' | 'vehicles' | 'alerts' | 'never';
	/** Target screen when switching cities from a city-specific detail URL. */
	readonly citySwitchPath?: string;
	/** Server hook streaming and HTML edge-cache bypass rule. */
	readonly streamedRecord: 'always' | 'record' | 'never';
	readonly needsSchedule: boolean;
	/** The copy of the timetable the root layout sends this screen. Defaults to `'routes'`. */
	readonly scheduleSlice?: ScheduleSlice;
	/** The lines whose termini name each direction on this screen. Defaults to none. */
	readonly termini?: ScheduleTermini;
	readonly needsRecordSourceDate: boolean;
	readonly liveSnapshots: 'always' | 'live' | 'never';
	readonly dataIndependent?: boolean;
	readonly legal?: boolean;
	readonly seo: {
		readonly title?: BilingualText;
		readonly description?: BilingualText;
		/** Alternate SEO title/description when the screen shows its Record view. */
		readonly record?: BilingualSeo;
		readonly ephemeral?: boolean;
		readonly canonical?: 'ranking';
		readonly breadcrumbParent?: BreadcrumbParent;
		readonly shareKey?: keyof typeof SHARE_COPY;
	};
}

const CRUMB_LINES: BreadcrumbParent = {
	path: '/lines',
	label: { en: 'Lines', fr: 'Lignes' },
};
const CRUMB_STOPS: BreadcrumbParent = {
	path: '/stops',
	label: { en: 'Stops', fr: 'Arrêts' },
};
const CRUMB_VEHICLES: BreadcrumbParent = {
	path: '/vehicles',
	label: { en: 'Vehicles', fr: 'Véhicules' },
};

/**
 * The one table of screens in the web app: URL recognition, Live/Record mode,
 * shell controls and stamp, server hook streaming, layout data needs, and SEO facts.
 */
export const FRAME_ROUTES: readonly FrameRoute[] = [
	{
		id: 'overview',
		routeId: LOCAL_ROUTE,
		path: '/',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true, hour: true },
		reportPrint: true,
		dayOneLive: 'always',
		streamedRecord: 'record',
		needsSchedule: true,
		needsRecordSourceDate: true,
		liveSnapshots: 'live',
		seo: {
			title: { en: 'Transit network overview', fr: 'Vue d’ensemble du réseau' },
			description: {
				en: 'An independent public record of transit service delivered.',
				fr: 'Un bilan public et indépendant du service de transport effectué.',
			},
		},
	},
	{
		id: 'map',
		routeId: `${LOCAL_ROUTE}/map`,
		path: '/map',
		mode: 'dual-map',
		rail: true,
		fullViewport: true,
		usesFrameRecord: false,
		clampsRecordPeriod: true,
		aboutRail: 'never',
		cuts: { mode: true, day: true, hour: true },
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: true,
		termini: 'all',
		needsRecordSourceDate: true,
		liveSnapshots: 'always',
		seo: {
			title: { en: 'Live map', fr: 'Carte en direct' },
			description: {
				en: 'Where vehicles last reported, with transit stops and lines.',
				fr: 'Les dernières positions signalées des véhicules, les arrêts et les lignes.',
			},
			// The map's Record view shows the record of stops and corridors, not live vehicles (WCAG 2.4.2).
			record: {
				title: { en: 'Record map', fr: 'Carte du bilan' },
				description: {
					en: 'Where service ran late, lost time or kept riders waiting, on the chosen dates.',
					fr: 'Où le service a été en retard, a perdu du temps ou a fait attendre, aux dates choisies.',
				},
			},
		},
	},
	{
		id: 'network',
		routeId: `${LOCAL_ROUTE}/network`,
		path: '/network',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true, hour: true },
		reportPrint: true,
		dayOneLive: 'always',
		streamedRecord: 'record',
		needsSchedule: true,
		scheduleSlice: 'network',
		termini: 'live',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Network health', fr: 'Santé du réseau' },
		},
	},
	{
		id: 'lines',
		routeId: `${LOCAL_ROUTE}/lines`,
		path: '/lines',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true, hour: true },
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		termini: 'all',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Lines', fr: 'Lignes' },
		},
	},
	{
		id: 'line',
		routeId: `${LOCAL_ROUTE}/lines/[id]`,
		path: '/lines/',
		dynamic: 'single',
		mode: 'dual-tab',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { day: true, hour: true },
		dayOneLive: 'always',
		citySwitchPath: '/lines',
		streamedRecord: 'always',
		needsSchedule: true,
		scheduleSlice: 'line',
		termini: 'line',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Line record', fr: 'Bilan de la ligne' },
			breadcrumbParent: CRUMB_LINES,
			shareKey: '/lines/detail',
		},
	},
	{
		id: 'stops',
		routeId: `${LOCAL_ROUTE}/stops`,
		path: '/stops',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true, hour: true },
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		scheduleSlice: 'none',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Stops', fr: 'Arrêts' },
		},
	},
	{
		id: 'stop',
		routeId: `${LOCAL_ROUTE}/stop/[id]`,
		path: '/stop/',
		dynamic: 'single',
		mode: 'dual-tab',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { day: true, hour: true },
		dayOneLive: 'always',
		citySwitchPath: '/map',
		streamedRecord: 'always',
		needsSchedule: true,
		scheduleSlice: 'stop',
		termini: 'stop',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Stop record', fr: 'Bilan de l’arrêt' },
			breadcrumbParent: CRUMB_STOPS,
			shareKey: '/stop/detail',
		},
	},
	{
		id: 'vehicles',
		routeId: `${LOCAL_ROUTE}/vehicles`,
		path: '/vehicles',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true },
		dayOneLive: 'vehicles',
		streamedRecord: 'record',
		needsSchedule: true,
		termini: 'all',
		needsRecordSourceDate: true,
		liveSnapshots: 'live',
		seo: {
			title: { en: 'Vehicles', fr: 'Véhicules' },
			description: {
				en: 'Every vehicle seen in service, with its days, hours and lines.',
				fr: 'Chaque véhicule vu en service, avec ses jours, ses heures et ses lignes.',
			},
		},
	},
	{
		id: 'vehicle',
		routeId: `${LOCAL_ROUTE}/vehicle/[id]`,
		path: '/vehicle/',
		dynamic: 'prefix',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { day: true },
		dayOneLive: 'vehicles',
		citySwitchPath: '/vehicles',
		streamedRecord: 'record',
		needsSchedule: true,
		termini: 'all',
		needsRecordSourceDate: true,
		liveSnapshots: 'live',
		seo: {
			title: { en: 'Vehicle record', fr: 'Bilan du véhicule' },
			description: {
				en: 'Where this vehicle ran, its hours in service and how on time it was.',
				fr: 'Où ce véhicule a roulé, ses heures en service et sa ponctualité.',
			},
			breadcrumbParent: CRUMB_VEHICLES,
		},
	},
	{
		id: 'blocks',
		routeId: `${LOCAL_ROUTE}/blocks`,
		path: '/blocks',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'always',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		termini: 'query-line',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Blocks and vehicle shifts', fr: 'Blocs et quarts de véhicules' },
		},
	},
	{
		id: 'departure',
		routeId: `${LOCAL_ROUTE}/departure/[key]`,
		path: '/departure/',
		dynamic: 'prefix',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'record',
		cuts: {},
		dayOneLive: 'always',
		citySwitchPath: '/network',
		streamedRecord: 'always',
		needsSchedule: true,
		scheduleSlice: 'departure',
		termini: 'departure',
		needsRecordSourceDate: true,
		liveSnapshots: 'live',
		seo: {
			title: { en: 'Departure record', fr: 'Bilan du départ' },
			description: {
				en: 'How late this departure ran, stop by stop, over the chosen dates.',
				fr: 'Le retard de ce départ, arrêt par arrêt, aux dates choisies.',
			},
		},
	},
	{
		id: 'rankings',
		routeId: `${LOCAL_ROUTE}/rankings`,
		path: rankingPath,
		aliases: ['/hotspots', '/repeat-offenders'],
		mode: 'record-only',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: { mode: true, day: true, hour: true },
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		termini: 'all',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Worst lines', fr: 'Pires lignes' },
			canonical: 'ranking',
		},
	},
	{
		id: 'receipt',
		routeId: `${LOCAL_ROUTE}/receipt`,
		path: '/receipt',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		legacyDateParam: true,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Daily report', fr: 'Rapport quotidien' },
		},
	},
	{
		id: 'schedule-changes',
		routeId: `${LOCAL_ROUTE}/schedule-changes`,
		path: '/schedule-changes',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'always',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: true,
		scheduleSlice: 'query-line',
		termini: 'query-line',
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Schedule changes', fr: 'Changements d’horaire' },
		},
	},
	{
		id: 'fleet-supply',
		routeId: `${LOCAL_ROUTE}/fleet-supply`,
		path: '/fleet-supply',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'always',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Fleet supply vs. schedule', fr: 'Offre de véhicules et horaire prévu' },
		},
	},
	{
		id: 'alerts',
		routeId: `${LOCAL_ROUTE}/alerts`,
		path: '/alerts',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: {},
		reportPrint: true,
		dayOneLive: 'alerts',
		streamedRecord: 'record',
		needsSchedule: true,
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Service alerts', fr: 'Avis de service' },
			description: {
				en: 'Notices from the transit agency and the service they affect.',
				fr: 'Avis de la société de transport et services touchés.',
			},
		},
	},
	{
		id: 'status',
		routeId: `${LOCAL_ROUTE}/status`,
		path: '/status',
		mode: 'dual',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRail: 'always',
		cuts: {},
		reportPrint: true,
		dayOneLive: 'always',
		streamedRecord: 'record',
		needsSchedule: false,
		needsRecordSourceDate: true,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Data health', fr: 'Santé des données' },
			description: {
				en: 'When the agency last sent data, what it sends and where the record has gaps.',
				fr: 'Quand la société de transport a transmis ses données, ce qu’elle publie et les lacunes du bilan.',
			},
		},
	},
	{
		id: 'download',
		routeId: `${LOCAL_ROUTE}/download`,
		path: '/download',
		mode: 'record-only',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		dataIndependent: true,
		seo: {
			title: { en: 'Download the data', fr: 'Télécharger les données' },
			description: {
				en: 'The cleaned daily files behind every figure, under the agency’s licence.',
				fr: 'Les fichiers quotidiens nettoyés derrière chaque chiffre, sous la licence de la société de transport.',
			},
		},
	},
	{
		id: 'metrics',
		routeId: `${LOCAL_ROUTE}/metrics`,
		path: '/metrics',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'always',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'How we measure', fr: 'Comment on mesure' },
		},
	},
	{
		id: 'metrics-archive',
		routeId: `${LOCAL_ROUTE}/metrics/archive`,
		path: '/metrics/archive',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		seo: {
			title: {
				en: 'Previous method, through November 2026',
				fr: 'Ancienne méthode, jusqu’en novembre 2026',
			},
			description: {
				// name-grammar: the archived first site was called Transit
				en: `Read the definitions and sources used by the first ${PRODUCT_NAME} site through November 2026.`,
				// name-grammar: the archived first site was called Transit
				fr: `Consultez les définitions et les sources du premier site ${PRODUCT_NAME}, jusqu’en novembre 2026.`,
			},
			ephemeral: true,
		},
	},
	{
		id: 'search',
		routeId: `${LOCAL_ROUTE}/search`,
		path: '/search',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		seo: {
			title: { en: 'Search', fr: 'Recherche' },
		},
	},
	{
		id: 'trip',
		routeId: `${LOCAL_ROUTE}/trip/[id]`,
		path: '/trip/',
		dynamic: 'prefix',
		mode: 'live-only',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		citySwitchPath: '/map',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		seo: {
			ephemeral: true,
		},
	},
	{
		id: 'privacy',
		routeId: `${LOCAL_ROUTE}/privacy`,
		path: '/privacy',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		dataIndependent: true,
		legal: true,
		seo: {
			title: { en: 'Privacy', fr: 'Confidentialité' },
		},
	},
	{
		id: 'terms',
		routeId: `${LOCAL_ROUTE}/terms`,
		path: '/terms',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		dataIndependent: true,
		legal: true,
		seo: {
			title: { en: 'Terms', fr: 'Conditions d’utilisation' },
		},
	},
	{
		id: 'accessibility',
		routeId: `${LOCAL_ROUTE}/accessibility`,
		path: '/accessibility',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		dataIndependent: true,
		legal: true,
		seo: {
			title: { en: 'Accessibility', fr: 'Accessibilité' },
		},
	},
	{
		id: 'roadmap',
		routeId: `${LOCAL_ROUTE}/roadmap`,
		path: '/roadmap',
		mode: 'none',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRail: 'never',
		cuts: {},
		dayOneLive: 'never',
		streamedRecord: 'never',
		needsSchedule: false,
		needsRecordSourceDate: false,
		liveSnapshots: 'never',
		dataIndependent: true,
		seo: {
			title: roadmapTitle,
		},
	},
];

const BY_ROUTE_ID = new Map<string, FrameRoute>(
	FRAME_ROUTES.map((route) => [route.routeId, route]),
);
const BY_EXACT_PATH = new Map<string, FrameRoute>();
const BY_ALIAS_PATH = new Map<string, FrameRoute>();
const DYNAMIC_ROUTES: FrameRoute[] = [];

for (const route of FRAME_ROUTES) {
	if (route.dynamic) {
		DYNAMIC_ROUTES.push(route);
	} else {
		BY_EXACT_PATH.set(route.path, route);
		for (const alias of route.aliases ?? []) {
			BY_ALIAS_PATH.set(alias, route);
		}
	}
}

export function normalizeRoutePath(pathname: string): string {
	return delocalizePath(pathname).replace(/\/$/, '') || '/';
}

/** Look up a screen row by its SvelteKit route id (e.g. '/[[lang=locale]]/lines/[id]'). */
export function frameRouteForId(routeId: string | null): FrameRoute | null {
	return routeId ? (BY_ROUTE_ID.get(routeId) ?? null) : null;
}

/** Look up a screen row by URL pathname for shell controls, stamp, Day 1 and layout decisions. */
export function frameRouteForPath(pathname: string): FrameRoute | null {
	const path = normalizeRoutePath(pathname);
	const exact = BY_EXACT_PATH.get(path) ?? BY_ALIAS_PATH.get(path);
	if (exact) return exact;
	for (const route of DYNAMIC_ROUTES) {
		if (!path.startsWith(route.path)) continue;
		const rest = path.slice(route.path.length);
		if (route.dynamic === 'single') {
			if (rest.length > 0 && !rest.includes('/')) return route;
		} else {
			return route;
		}
	}
	return null;
}

/**
 * Look up a screen row for SEO metadata and breadcrumbs. Preserves delocalized paths without
 * stripping trailing slashes so bare detail prefixes (`/lines/`) still match their prefix row.
 */
export function frameRouteForSeo(pathname: string): FrameRoute | null {
	const path = delocalizePath(pathname);
	const exact = BY_EXACT_PATH.get(path);
	if (exact) return exact;
	for (const route of DYNAMIC_ROUTES) {
		if (path.startsWith(route.path)) return route;
	}
	return null;
}

/** Resolve the active Live or Record mode for a screen row and URL. */
export function resolveScreenMode(route: FrameRoute | null, url: URL): FrameMode {
	if (!route) return url.searchParams.get('frameMode') === 'live' ? 'live' : 'record';
	switch (route.mode) {
		case 'record-only':
			return 'record';
		case 'live-only':
			return 'live';
		case 'dual-tab':
			return route.id === 'line'
				? lineFrameView(url) === 'live'
					? 'live'
					: 'record'
				: stopFrameView(url);
		case 'dual-map':
			return mapLayerFor(url.searchParams) === 'live' ? 'live' : 'record';
		case 'dual':
			return route.id === 'network'
				? networkRecordView(url)
					? 'record'
					: 'live'
				: url.searchParams.get('frameMode') === 'live'
					? 'live'
					: 'record';
		case 'none':
			return url.searchParams.get('frameMode') === 'live' ? 'live' : 'record';
	}
}

export function routeStreamsRecord(routeId: string | null, url: URL): boolean {
	const route = frameRouteForId(routeId);
	if (!route) return false;
	if (route.streamedRecord === 'always') return true;
	if (route.streamedRecord === 'never') return false;
	return resolveScreenMode(route, url) === 'record';
}

export function routeNeedsSchedule(routeId: string | null): boolean {
	return frameRouteForId(routeId)?.needsSchedule ?? true;
}

export function routeNeedsRecordSourceDate(routeId: string | null): boolean {
	return frameRouteForId(routeId)?.needsRecordSourceDate ?? true;
}

export function routeUsesLiveSnapshots(routeId: string | null, url: URL): boolean {
	const route = frameRouteForId(routeId);
	if (!route) return false;
	if (route.liveSnapshots === 'always') return true;
	if (route.liveSnapshots === 'never') return false;
	return url.searchParams.get('frameMode') === 'live';
}

export function isDataIndependentRoute(pathname: string): boolean {
	return frameRouteForPath(pathname)?.dataIndependent === true;
}

/** The Roadmap sits with the legal pages in the footer but keeps the product source credit. */
export function isLegalRoute(pathname: string): boolean {
	return frameRouteForPath(pathname)?.legal === true;
}

export function isReportPrintPath(pathname: string): boolean {
	return frameRouteForPath(pathname)?.reportPrint === true;
}

/** Whether a page's Record actions include Print: a Record frame named in the address, or a report's Record view. */
export function routePrintsRecord(
	url: { pathname: string; searchParams: { get(name: string): string | null } } | undefined,
	recordStamp: string | undefined,
): boolean {
	if (!url) return false;
	if (url.searchParams.get('frameMode') === 'record') return true;
	return Boolean(recordStamp) && isReportPrintPath(url.pathname);
}

/** The screen to open when switching cities from a city-specific detail URL. */
export function citySwitchPath(pathname: string): string {
	const path = delocalizePath(pathname);
	return frameRouteForSeo(path)?.citySwitchPath ?? path;
}

export function canonicalPathForRoute(url: URL): string {
	const path = delocalizePath(url.pathname);
	return frameRouteForSeo(path)?.seo.canonical === 'ranking'
		? rankingPathForKind(rankingSelection(rankingPath, url.searchParams).kind)
		: path;
}

export interface FrameLinkOptions {
	readonly locale: Locale;
	readonly city?: string | null;
	readonly mode?: FrameMode;
	/** Source URL whose frame state (mode, period, cuts) is carried onto the target link. */
	readonly source?: URL;
	/** Extra query parameters to set (or delete when `null`) after frame parameters. */
	readonly params?: Readonly<Record<string, string | null | undefined>>;
}

/**
 * Build a localized, city-scoped link to a screen carrying its mode and optional frame state.
 * When `source` is supplied without `mode`, an explicit `frameMode` already present on `path`
 * is preserved; otherwise the source URL's frame state is carried intact.
 */
export function frameLink(path: string, options: FrameLinkOptions): string {
	const localized = localizeHref(path, options.locale, options.city ?? undefined);
	if (!options.source && !options.mode && !options.params) return localized;

	const base = options.source ?? 'https://transit.local';
	let target: URL;
	if (options.source) {
		const initial = new URL(localized, base);
		const preservedMode = options.mode ?? initial.searchParams.get('frameMode');
		const carrySource = options.mode !== undefined ? new URL(options.source.href) : options.source;
		if (options.mode !== undefined) carrySource.searchParams.set('frameMode', options.mode);
		target = new URL(carryFrameState(localized, carrySource), base);
		if (preservedMode) target.searchParams.set('frameMode', preservedMode);
	} else {
		target = new URL(localized, base);
		if (options.mode) target.searchParams.set('frameMode', options.mode);
	}

	if (options.params) {
		for (const [key, value] of Object.entries(options.params)) {
			if (value === null) target.searchParams.delete(key);
			else if (value !== undefined) target.searchParams.set(key, value);
		}
	}

	return target.pathname + target.search + target.hash;
}
