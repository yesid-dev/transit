import type { RouteFile } from '#lib/schemas/index.ts';

/**
 * Where one vehicle is going when its trip names no headsign: the headsign every published pattern
 * of its direction through its next stop agrees on. Without such a pattern, every pattern of its
 * direction must agree. Patterns that disagree (a short turn sharing the stop, say) name nothing,
 * because the first one listed is not evidence of which branch this vehicle runs.
 */
export function vehicleHeadsign(
	directions: Readonly<RouteFile['directions']> | undefined | null,
	dir: number | null | undefined,
	nextStop: string | null | undefined,
): string | null {
	if (dir == null) return null;
	const ofDir = (directions ?? []).filter((candidate) => candidate.dir === dir);
	const through = nextStop
		? ofDir.filter((candidate) => candidate.stops?.some(({ id }) => id === nextStop))
		: [];
	// A pattern without a headsign is a branch too, so it breaks agreement instead of being skipped.
	const signs = new Set(
		(through.length ? through : ofDir).map((candidate) => candidate.headsign?.trim() || null),
	);
	return signs.size === 1 ? ([...signs][0] ?? null) : null;
}
