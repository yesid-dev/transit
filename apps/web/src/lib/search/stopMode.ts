import type { Locale } from '#lib/i18n/index.ts';
import type { StopIndexEntry } from '#lib/schemas/stops_index.ts';
import { foldSearchText } from './normalize';

const MODE_TAGS = {
	metro: { en: 'Metro', fr: 'Métro' },
	tram: { en: 'Tram', fr: 'Tram' },
	rail: { en: 'Train', fr: 'Train' },
	bus: { en: 'Bus', fr: 'Bus' },
	ferry: { en: 'Ferry', fr: 'Ferry' },
} as const satisfies Record<string, Record<Locale, string>>;
export type TransitModeKey = keyof typeof MODE_TAGS;

const ROUTE_TYPE_GLYPH: Record<number, string> = {
	0: '╤',
	1: '◉',
	2: '╪',
	3: '═',
	4: '≈',
};

const ROUTE_TYPE_MODE: Record<number, TransitModeKey> = {
	0: 'tram',
	1: 'metro',
	2: 'rail',
	3: 'bus',
	4: 'ferry',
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
	return Object.hasOwn(ROUTE_TYPE_LABELS, type) ? ROUTE_TYPE_LABELS[type]?.[locale] : undefined;
}

export function routeTypeLabel(type: number, locale: Locale): string {
	return knownRouteTypeLabel(type, locale) ?? `Mode ${type}`;
}

interface RouteModeHint {
	readonly glyph: string;
	readonly tag: string | null;
}

export function routeModeHint(type: number, locale: Locale): RouteModeHint {
	const key = routeModeKey(type);
	return {
		glyph: ROUTE_TYPE_GLYPH[type] ?? '═',
		tag: key ? MODE_TAGS[key][locale] : null,
	};
}

export function routeModeKey(type: number): TransitModeKey | null {
	return ROUTE_TYPE_MODE[type] ?? null;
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
