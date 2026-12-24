import { cityPosters } from '#lib/features/map/cityPosters.ts';
import type { MapEntryPicture } from '#lib/features/mapEntry/mapEntry.ts';
import {
	frameOfPoints,
	posterProjection,
	WHOLE_POSTER,
	type PosterFrame,
} from '#lib/features/mapEntry/posterProjection.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

// One city's timetable stays in memory for many requests; its stops are placed once.
const frames = new WeakMap<ScheduleEdition, PosterFrame>();

function cityFrame(
	bounds: PublicCity['fit_bounds'],
	edition: ScheduleEdition | null | undefined,
): PosterFrame {
	if (!bounds || !edition) return WHOLE_POSTER;
	const known = frames.get(edition);
	if (known) return known;
	const project = posterProjection(bounds);
	const frame = frameOfPoints(edition.stops.map(({ lon, lat }) => project(lon, lat)));
	frames.set(edition, frame);
	return frame;
}

/** The city's basemap picture for a map entry card, framed on its stops, or null without posters. */
export function cityPicture(
	provider: Pick<PublicCity, 'id' | 'posters_url' | 'fit_bounds' | 'bounds'> | null | undefined,
	edition: ScheduleEdition | null | undefined,
): MapEntryPicture | null {
	const posters = cityPosters(provider);
	if (!provider || !posters) return null;
	return {
		posters: { light: posters.light.mobile, dark: posters.dark.mobile },
		frame: cityFrame(provider.fit_bounds ?? provider.bounds, edition),
	};
}
