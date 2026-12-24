import { cityPosters } from '#lib/features/map/cityPosters.ts';
import type { MapEntryPicture } from '#lib/features/mapEntry/mapEntry.ts';
import {
	cityProjection,
	frameOfPoints,
	frameOfSubject,
	WHOLE_POSTER,
	type PosterFrame,
} from '#lib/features/mapEntry/posterProjection.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

type City = Pick<PublicCity, 'id' | 'posters_url' | 'fit_bounds' | 'bounds'> | null | undefined;

// One city's timetable stays in memory for many requests; its stops are placed once.
const frames = new WeakMap<ScheduleEdition, PosterFrame>();

function cityFrame(city: City, edition: ScheduleEdition | null | undefined): PosterFrame {
	const project = cityProjection(city);
	if (!project || !edition) return WHOLE_POSTER;
	const known = frames.get(edition);
	if (known) return known;
	const frame = frameOfPoints(edition.stops.map(project));
	frames.set(edition, frame);
	return frame;
}

function phonePosters(city: City): MapEntryPicture['posters'] | null {
	const posters = cityPosters(city);
	return posters && { light: posters.light.mobile, dark: posters.dark.mobile };
}

/** The city's basemap picture for a map entry card, framed on its stops, or null without posters. */
export function cityPicture(
	provider: City,
	edition: ScheduleEdition | null | undefined,
): MapEntryPicture | null {
	const posters = phonePosters(provider);
	return posters && { posters, frame: cityFrame(provider, edition) };
}

/** The same picture framed on one stop or one line's stops, or null when it doesn't show them. */
export function subjectPicture(
	provider: City,
	stops: ScheduleEdition['stops'],
): MapEntryPicture | null {
	const posters = phonePosters(provider);
	const project = cityProjection(provider);
	const frame = project && frameOfSubject(stops.map(project));
	return posters && frame && { posters, frame };
}
