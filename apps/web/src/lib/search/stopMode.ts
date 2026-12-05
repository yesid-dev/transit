import type { Locale } from '#lib/i18n/index.ts';
import type { StopIndexEntry } from '#lib/schemas/stops_index.ts';
import { foldSearchText } from './normalize';

const MODE_TAGS = {
	metro: 'Métro',
	tram: 'Tram',
	rail: 'Train',
	bus: 'Bus',
	ferry: 'Ferry',
} as const;
export type TransitModeKey = keyof typeof MODE_TAGS;
type TransitModeTag = (typeof MODE_TAGS)[keyof typeof MODE_TAGS];

const TAG_TO_MODE_KEY = Object.fromEntries(
	(Object.entries(MODE_TAGS) as [TransitModeKey, TransitModeTag][]).map(([key, tag]) => [tag, key]),
) as Record<TransitModeTag, TransitModeKey>;

const ROUTE_TYPE_GLYPH: Record<number, string> = {
	0: '╤',
	1: '◉',
	2: '╪',
	3: '═',
	4: '≈',
};

const ROUTE_TYPE_TAG: Record<number, TransitModeTag> = {
	0: MODE_TAGS.tram,
	1: MODE_TAGS.metro,
	2: MODE_TAGS.rail,
	3: MODE_TAGS.bus,
	4: MODE_TAGS.ferry,
};

const ROUTE_TYPE_LABELS: Record<number, Record<Locale, string>> = {
	0: { en: 'Light rail', fr: 'Train léger' },
	1: { en: 'Metro', fr: 'Métro' },
	2: { en: 'Rail', fr: 'Train' },
	3: { en: 'Bus', fr: 'Autobus' },
	4: { en: 'Ferry', fr: 'Traversier' },
	5: { en: 'Cable tram', fr: 'Tramway à câble' },
	6: { en: 'Aerial lift', fr: 'Téléphérique' },
	7: { en: 'Funicular', fr: 'Funiculaire' },
	11: { en: 'Trolleybus', fr: 'Trolleybus' },
	12: { en: 'Monorail', fr: 'Monorail' },
	// Extended GTFS type with no base type: the clean tables keep it as published.
	1501: { en: 'Communal taxi', fr: 'Taxi collectif' },
};

/** The plain name of a GTFS route type, or undefined when Transit has no name for it. */
export function knownRouteTypeLabel(type: number, locale: Locale): string | undefined {
	return Object.hasOwn(ROUTE_TYPE_LABELS, type) ? ROUTE_TYPE_LABELS[type][locale] : undefined;
}

export function routeTypeLabel(type: number, locale: Locale): string {
	return knownRouteTypeLabel(type, locale) ?? `Mode ${type}`;
}

interface RouteModeHint {
	readonly glyph: string;
	readonly tag: TransitModeTag | null;
}

export function routeModeHint(type: number): RouteModeHint {
	return {
		glyph: ROUTE_TYPE_GLYPH[type] ?? '═',
		tag: ROUTE_TYPE_TAG[type] ?? null,
	};
}

export function routeModeKey(type: number): TransitModeKey | null {
	const tag = routeModeHint(type).tag;
	return tag ? TAG_TO_MODE_KEY[tag] : null;
}

/** Published métro and rail platforms share their station's name; every other stop keeps its code. */
export function stopGroupKey(stop: {
	readonly name: string;
	readonly code?: string | null;
	readonly id: string;
	readonly mode?: StopIndexEntry['mode'];
}): string {
	return stop.mode === 'metro' || stop.mode === 'rail'
		? `name:${foldSearchText(stop.name)}`
		: `code:${stop.code ?? stop.id}`;
}
