import type { Locale } from '#lib/i18n/index.ts';
import type { MapEntryPlacement } from '#lib/site/analytics.ts';
import { frameLink } from '#lib/site/frameRoutes.ts';
import type { StatusCode } from '#lib/schemas/index.ts';
import { mapFocusValue } from '#lib/search/mapFocus.ts';
import { parseFrameRouteType, type FrameMode } from '#lib/site/frameState.ts';
import type { LineName } from '#lib/site/lineDirectory.ts';
import { mapEntryCopy } from './mapEntry.copy.ts';
import { frameCentre, type PosterFrame, type PosterPoint } from './posterProjection.ts';

/** One stop or one line, as its own page knows it. */
interface OneSubject {
	readonly id: string;
	/** The vehicle types that serve it. The map keeps the page's type only when it is all of them. */
	readonly types: readonly (number | null)[];
	/** False when the agency publishes nothing the live map could show of it. */
	readonly live: boolean;
}

/** What the map opens on. */
export type MapEntrySubject =
	| { readonly kind: 'network' }
	| (OneSubject & {
			readonly kind: 'stop';
			/** The code on the stop's sign, if it has one. */
			readonly code: string | null;
	  })
	| (OneSubject & {
			readonly kind: 'line';
			readonly name: Pick<LineName, 'number' | 'label'>;
			/** The one way the page reads, or null for both. */
			readonly direction?: string | null;
	  });

/** What is drawn over the picture, in the picture's own pixels. */
export interface MapEntryDrawing {
	/** The stop the card is about, or the line's stop its sentence names. */
	readonly ring?: PosterPoint;
	/** A line's stops. */
	readonly stops?: readonly PosterPoint[];
	/** A line's route, as SVG paths. */
	readonly routes?: readonly string[];
	readonly vehicles?: readonly { readonly at: PosterPoint; readonly status: StatusCode }[];
}

/** A city's basemap picture in both themes and the part of it to show. */
export interface MapEntryPicture {
	readonly posters: { readonly light: string; readonly dark: string };
	readonly frame: PosterFrame;
	readonly drawing?: MapEntryDrawing;
}

/** The page the card sits on. */
export interface MapEntryPage {
	readonly locale: Locale;
	readonly city: string;
	/** The page's address, whose period, days, time of day and vehicle type the map keeps. */
	readonly source: URL;
	readonly placement: MapEntryPlacement;
	/** False until the city's first day of record, when only the live map has something to show. */
	readonly hasRecord: boolean;
	/** The city's own picture, framed on the subject, or null for a card in words only. */
	readonly picture: MapEntryPicture | null;
}

export interface MapEntry {
	readonly subject: MapEntrySubject['kind'];
	/** The one link to the map, on the view the page shows. */
	readonly door: {
		readonly view: FrameMode;
		readonly href: string;
		readonly title: string;
		/** What the map shows, under the title. */
		readonly staticLine: string;
	};
	readonly placement: MapEntryPlacement;
	readonly picture: MapEntryPicture | null;
}

/** A subject's words, and the map address that opens on it. */
function doorOf(subject: MapEntrySubject, mode: FrameMode, locale: Locale) {
	const copy = mapEntryCopy[locale];
	if (subject.kind === 'network') return { ...copy.network[mode], params: undefined };
	const layer = mode === 'record' ? { mapLayer: 'stops' } : {};
	if (subject.kind === 'stop') {
		const { title, line } = copy.stop[mode];
		return {
			title: title(subject.code),
			line,
			params: { ...layer, focus: mapFocusValue('stop', subject.id) },
		};
	}
	const { title, line } = copy.line[mode];
	const { id, direction } = subject;
	return {
		title: title(subject.name),
		line,
		params:
			mode === 'live'
				? { line: id }
				: { ...layer, recordLine: id, ...(direction ? { recordDirection: direction } : {}) },
	};
}

/** A page about one stop or line ignores the vehicle type, but the map hides every other type. */
function keepsVehicleType(source: URL, types: readonly (number | null)[]) {
	const chosen =
		parseFrameRouteType(source.searchParams.get('route_type')) ??
		parseFrameRouteType(source.searchParams.get('vehicleType'));
	return types.length > 0 && types.every((type) => type === chosen);
}

/**
 * The door to a subject's map in the page's own view, or null when there is no city to open or the
 * map has nothing of the subject to show.
 */
export function mapEntry(
	subject: MapEntrySubject,
	view: FrameMode,
	{ locale, city, source, placement, hasRecord, picture }: MapEntryPage,
): MapEntry | null {
	if (!city) return null;
	const mode = hasRecord ? view : 'live';
	const one = subject.kind === 'network' ? null : subject;
	if (one && mode === 'live' && !one.live) return null;
	const { title, line, params } = doorOf(subject, mode, locale);
	return {
		subject: subject.kind,
		door: {
			view: mode,
			href: frameLink('/map', {
				locale,
				city,
				mode,
				source,
				params: {
					...params,
					...(one && !keepsVehicleType(source, one.types) ? { route_type: null } : {}),
				},
			}),
			title,
			staticLine: line,
		},
		placement,
		picture:
			picture && subject.kind === 'stop'
				? { ...picture, drawing: { ring: frameCentre(picture.frame) } }
				: picture,
	};
}
