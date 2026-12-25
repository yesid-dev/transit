import { departureFromKey } from '#lib/features/record/departureIdentity.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { ScheduleSlice, ScheduleTermini } from '#lib/site/frameRoutes.ts';
import { lineFrameView, networkRecordView, stopFrameView } from '#lib/site/frameState.ts';

/** What a slice reads from the address: the route params and only the URL search params it names. */
export interface SliceAddress {
	readonly params: Partial<Record<string, string>>;
	readonly url: URL;
}

type Directions = NonNullable<ScheduleEdition['route_directions']>;

function headsigns(directions: Directions[string]) {
	return directions.map(({ dir, headsign }) => ({ dir, headsign }));
}

function paramId({ params }: SliceAddress): string | undefined {
	return params.id?.trim() || params.id;
}

function queryLine({ url }: SliceAddress): string | null {
	return url.searchParams.get('line')?.trim() || null;
}

function departureLine({ params }: SliceAddress): string | undefined {
	return departureFromKey(params.key ?? '')?.line;
}

/** One line, its stops and its direction headsigns (with each direction's stops when asked). */
function lineSlice(
	schedule: ScheduleEdition,
	line: string | null | undefined,
	withDirectionStops = false,
): ScheduleEdition {
	const { date, routes, stops, route_directions } = schedule;
	const directions =
		line && route_directions && Object.hasOwn(route_directions, line)
			? route_directions[line]
			: undefined;
	return {
		date,
		routes,
		stops: line ? stops.filter((stop) => stop.routes?.includes(line)) : [],
		...(line && directions
			? {
					route_directions: {
						[line]: withDirectionStops
							? directions.map(({ dir, headsign, stops }) => ({ dir, headsign, stops }))
							: headsigns(directions),
					},
				}
			: {}),
	};
}

/** The copy of the timetable a screen sends the browser, named by its `scheduleSlice`. */
export function sliceSchedule(
	schedule: ScheduleEdition,
	slice: ScheduleSlice,
	address: SliceAddress,
): ScheduleEdition {
	const { date, routes, stops, route_directions } = schedule;
	switch (slice) {
		case 'routes':
			return { date, routes, stops: [] };
		case 'none':
			return { date, routes: [], stops: [] };
		case 'network':
			return {
				date,
				routes,
				stops: [],
				...(!networkRecordView(address.url) && route_directions
					? {
							route_directions: Object.fromEntries(
								Object.entries(route_directions).map(([id, directions]) => [
									id,
									headsigns(directions),
								]),
							),
						}
					: {}),
			};
		case 'stop': {
			const id = paramId(address);
			const stop = stops.find((entry) => entry.id === id);
			const related = stopFrameView(address.url) === 'live' ? (stop?.routes ?? []) : [];
			return {
				date,
				routes,
				stops: stop ? [stop] : [],
				...(related.length && route_directions
					? {
							route_directions: Object.fromEntries(
								related.map((line) => [
									line,
									headsigns(
										(
											(Object.hasOwn(route_directions, line)
												? route_directions[line]
												: undefined) ?? []
										).filter((direction) => direction.stops?.some((entry) => entry.id === id)),
									),
								]),
							),
						}
					: {}),
			};
		}
		case 'line':
			return lineSlice(schedule, paramId(address), lineFrameView(address.url) === 'live');
		case 'departure':
			return lineSlice(schedule, departureLine(address));
		case 'query-line':
			return lineSlice(schedule, queryLine(address));
	}
}

/**
 * The lines whose termini a screen needs, so every screen that names a direction can write it as
 * the terminus ("Toward Station Laurier (Est)"). Computed from the whole timetable, before the
 * page's trimmed copy drops each direction's stops.
 */
export function terminiLines(
	schedule: ScheduleEdition,
	termini: ScheduleTermini | undefined,
	address: SliceAddress,
): 'all' | ReadonlySet<string> | null {
	const one = (line: string | null | undefined) => (line ? new Set([line]) : null);
	switch (termini) {
		case undefined:
			return null;
		case 'all':
			return 'all';
		case 'live':
			return networkRecordView(address.url) ? null : 'all';
		case 'line':
			return one(paramId(address));
		case 'departure':
			return one(departureLine(address));
		case 'query-line':
			return one(queryLine(address));
		case 'stop': {
			const id = paramId(address);
			const lines = schedule.stops.find((stop) => stop.id === id)?.routes ?? [];
			return lines.length ? new Set(lines) : null;
		}
	}
}
