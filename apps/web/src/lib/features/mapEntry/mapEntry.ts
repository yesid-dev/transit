import type { Locale } from '#lib/i18n/index.ts';
import type { MapEntryPlacement } from '#lib/site/analytics.ts';
import { frameLink } from '#lib/site/frameRoutes.ts';
import type { FrameMode } from '#lib/site/frameState.ts';
import { mapEntryCopy } from './mapEntry.copy.ts';
import type { PosterFrame } from './posterProjection.ts';

/** What the map opens on: the whole city today; a line, a stop or a list joins as its own kind. */
export interface MapEntrySubject {
	readonly kind: 'network';
}

/** A city's basemap picture in both themes and the part of it to show. */
export interface MapEntryPicture {
	readonly posters: { readonly light: string; readonly dark: string };
	readonly frame: PosterFrame;
}

/** The page the card sits on. */
export interface MapEntryPage {
	readonly locale: Locale;
	readonly city: string;
	/** The page's address, whose period, days, time of day and vehicle type the map keeps. */
	readonly source: URL;
	readonly placement: MapEntryPlacement;
	/** False when the agency publishes no real-time data for the chosen vehicle type, so the map has nothing to show in either view. */
	readonly realTime: boolean;
	/** False until the city's first day of record, when only the live map has something to show. */
	readonly hasRecord?: boolean;
	/** The city's own picture, or null for a card in words only. */
	readonly picture: MapEntryPicture | null;
}

export interface MapEntry {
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

/** The door to a subject's map in the page's own view, or null when the map cannot show it. */
export function mapEntry(
	subject: MapEntrySubject,
	view: FrameMode,
	{ locale, city, source, placement, realTime, hasRecord = true, picture }: MapEntryPage,
): MapEntry | null {
	if (!city || !realTime) return null;
	const mode = view === 'record' && !hasRecord ? 'live' : view;
	const { title, line } = mapEntryCopy[locale][subject.kind][mode];
	return {
		door: {
			view: mode,
			href: frameLink('/map', { locale, city, mode, source }),
			title,
			staticLine: line,
		},
		placement,
		picture,
	};
}
