import { z } from 'zod';

const geocodePrecisions = ['address', 'street', 'neighbourhood', 'postal', 'place'] as const;

export type GeocodePrecision = (typeof geocodePrecisions)[number];

export interface GeocodeArea {
	readonly bbox: readonly number[];
	readonly context: string;
	readonly lang: 'en' | 'fr';
}

export function isInsideBounds(lat: number, lon: number, bbox: readonly number[]): boolean {
	return (
		Number.isFinite(lat) &&
		Number.isFinite(lon) &&
		lat >= bbox[1] &&
		lat <= bbox[3] &&
		lon >= bbox[0] &&
		lon <= bbox[2]
	);
}

export interface GeocodeSuggestion {
	readonly lat: number;
	readonly lon: number;
	readonly label: string;
	readonly source: 'geo_ca';
	readonly precision: GeocodePrecision;
}

/** One place `/api/geocode` answers with. */
export const geocodeSuggestionSchema = z.object({
	lat: z.number(),
	lon: z.number(),
	label: z.string(),
	source: z.literal('geo_ca'),
	precision: z.enum(geocodePrecisions),
}) satisfies z.ZodType<GeocodeSuggestion>;

/** The `/api/geocode?suggest=1` answer: the places that match, best first. */
export const geocodeSuggestionsSchema = z.object({
	results: z.array(geocodeSuggestionSchema).optional(),
});

export type GeocodedLocation = GeocodeSuggestion;
