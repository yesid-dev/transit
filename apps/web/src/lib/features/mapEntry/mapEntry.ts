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
	/** False until the city's first day of record, when only the live map has something to show. */
	readonly hasRecord: boolean;
	/** The city's own picture, or null for a card in words only. */
	readonly picture: MapEntryPicture | null;
}

export interface MapEntryDoor {
	readonly view: FrameMode;
	readonly href: string;
	readonly title: string;
	/** What the map shows, under the first door only. */
	readonly staticLine?: string;
}

export interface MapEntry {
	readonly doors: readonly [MapEntryDoor, MapEntryDoor?];
	readonly placement: MapEntryPlacement;
	readonly picture: MapEntryPicture | null;
}

/** The doors to a subject's maps, the page's own view first, or null when there is no city to open. */
export function mapEntry(
	subject: MapEntrySubject,
	view: FrameMode,
	{ locale, city, source, placement, hasRecord, picture }: MapEntryPage,
): MapEntry | null {
	if (!city) return null;
	const words = mapEntryCopy[locale][subject.kind];
	const door = (mode: FrameMode): MapEntryDoor => ({
		view: mode,
		href: frameLink('/map', { locale, city, mode, source }),
		title: words[mode].title,
	});
	const first = hasRecord ? view : 'live';
	const lead = { ...door(first), staticLine: words[first].line };
	return {
		doors: hasRecord ? [lead, door(first === 'live' ? 'record' : 'live')] : [lead],
		placement,
		picture,
	};
}
