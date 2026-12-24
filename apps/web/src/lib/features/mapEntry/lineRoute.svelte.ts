import type { CityId } from '#lib/engine/cityId.ts';
import type { ScheduleMap } from '#lib/search/searchIndex.ts';
import type { cityProjection, PosterPoint } from './posterProjection.ts';

type Project = ReturnType<typeof cityProjection>;

/** Points closer than this, in the picture's pixels, are left out: nobody could tell them apart. */
const STEP = 0.5;

/** A line's published shapes as SVG paths over the picture, one for each way it runs. */
export function routePaths(
	shapes: ScheduleMap['route_shapes'][string],
	project: NonNullable<Project>,
): string[] {
	const paths = shapes.flatMap(({ shape }) => {
		const coordinates: unknown = shape?.coordinates;
		if (!Array.isArray(coordinates)) return [];
		const kept: PosterPoint[] = [];
		for (const [index, [lon, lat]] of (coordinates as [number, number][]).entries()) {
			const [x, y] = project({ lon, lat });
			const last = kept.at(-1);
			const ends = !last || index === coordinates.length - 1;
			if (ends || Math.hypot(x - last[0], y - last[1]) >= STEP) kept.push([x, y]);
		}
		return kept.length < 2
			? []
			: [`M${kept.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`];
	});
	return paths.filter((path, index) => paths.indexOf(path) === index);
}

/**
 * The route a line really runs, asked for once in the browser and kept only as drawn. The server
 * never asks: it is one more Engine question a page. Empty until it arrives, or if it doesn't.
 */
export function lineRoute(
	read: () => { readonly city: CityId; readonly line: string; readonly project: Project },
): () => readonly string[] {
	let routes = $state.raw<readonly string[]>([]);
	$effect(() => {
		const { city, line, project } = read();
		let active = true;
		routes = [];
		if (!project) return;
		void import('#lib/providers/repositories/scheduleShapes.ts')
			.then(({ getScheduleShapes }) => getScheduleShapes([line], { providerId: city }))
			.then(([map]) => {
				if (active) routes = routePaths(map?.route_shapes[line] ?? [], project);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	});
	return () => routes;
}
