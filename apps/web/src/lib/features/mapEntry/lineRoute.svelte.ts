import type { CityId } from '#lib/engine/cityId.ts';
import type { ScheduleMap } from '#lib/search/searchIndex.ts';
import type { cityProjection, PosterPoint } from './posterProjection.ts';

type Project = NonNullable<ReturnType<typeof cityProjection>>;

/** Points closer than this, in the picture's pixels, are left out: nobody could tell them apart. */
const STEP = 0.5;

const isPlace = (point: unknown): point is [lon: number, lat: number] =>
	Array.isArray(point) && point.length === 2 && point.every(Number.isFinite);

/** A line's published shapes as SVG paths over the picture, one for each way it runs. */
export function routePaths(
	shapes: ScheduleMap['route_shapes'][string],
	project: Project,
): string[] {
	const paths = shapes.flatMap(({ shape }) => {
		if (shape?.type !== 'LineString' || !Array.isArray(shape.coordinates)) return [];
		const places = shape.coordinates.filter(isPlace);
		const kept: PosterPoint[] = [];
		for (const [index, [lon, lat]] of places.entries()) {
			const [x, y] = project({ lon, lat });
			const last = kept.at(-1);
			const ends = !last || index === places.length - 1;
			if (ends || Math.hypot(x - last[0], y - last[1]) >= STEP) kept.push([x, y]);
		}
		return kept.length < 2
			? []
			: [`M${kept.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`];
	});
	return paths.filter((path, index) => paths.indexOf(path) === index);
}

// The last line drawn, so new page data or a card drawn again for it doesn't ask again.
let latest: { key: string; routes: Promise<readonly string[]> } | undefined;

function routesOf(key: string, city: CityId, line: string, project: Project) {
	if (latest?.key === key) return latest.routes;
	const routes = import('#lib/providers/repositories/scheduleShapes.ts')
		.then(({ getScheduleShapes }) => getScheduleShapes([line], { providerId: city }))
		.catch(() => [null])
		.then(([map]) => {
			// No answer, or one the reader couldn't ask for (null): the next card tries again.
			if (!map && latest?.key === key) latest = undefined;
			return routePaths(
				(map && Object.hasOwn(map.route_shapes, line) ? map.route_shapes[line] : undefined) ?? [],
				project,
			);
		});
	latest = { key, routes };
	return routes;
}

/**
 * The route a line really runs, asked for in the browser and kept only as drawn. The server never
 * asks: it is one more Engine question a page. Empty until it arrives, or if it doesn't.
 */
export function lineRoute(
	read: () => { readonly city: CityId; readonly line: string; readonly project: Project | null },
): () => readonly string[] {
	let drawn = $state.raw<{ key: string; routes: readonly string[] }>();
	const keyOf = ({ city, line }: { city: string; line: string }) => JSON.stringify([city, line]);
	$effect(() => {
		const { city, line, project } = read();
		if (!project) return;
		const key = keyOf({ city, line });
		let active = true;
		void routesOf(key, city, line, project).then((routes) => {
			if (active) drawn = { key, routes };
		});
		return () => {
			active = false;
		};
	});
	return () => (drawn?.key === keyOf(read()) ? drawn.routes : []);
}
