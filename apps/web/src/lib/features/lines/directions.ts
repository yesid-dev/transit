import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import type { RouteFile, RouteStop } from '#lib/schemas/index.ts';

export function directionHeadsigns(
	directions: RouteFile['directions'] | undefined | null,
	stopNames?: ReadonlyMap<string, string>,
): Record<number, string> {
	const byDir: Record<number, string> = {};
	const longest: Record<number, number> = {};
	const terminalByDir: Record<number, string> = {};
	for (const d of directions ?? []) {
		if (d.dir == null) continue;
		const sign = (d.headsign ?? '').trim();
		if (sign) {
			// A direction has several patterns; a short turn or a branch does not name it. Its
			// longest pattern does, and the first of equal length.
			const length = d.stops?.length ?? 0;
			if (byDir[d.dir] === undefined || length > longest[d.dir]!) {
				byDir[d.dir] = sign;
				longest[d.dir] = length;
			}
			continue;
		}
		if (!stopNames || byDir[d.dir] || terminalByDir[d.dir]) continue;
		const last = d.stops?.reduce<RouteStop | undefined>(
			(terminal, stop) => (!terminal || stop.seq > terminal.seq ? stop : terminal),
			undefined,
		);
		const name = last && (last.name?.trim() || stopNames.get(last.id)?.trim());
		if (name) terminalByDir[d.dir] = stopDisplayName(name);
	}
	return { ...terminalByDir, ...byDir };
}

/** Each line's patterns with the longest first, keeping the published order between equals. */
export function longestPatternsFirst<Pattern extends { stops?: readonly unknown[] }>(
	directions: Readonly<Record<string, Pattern[]>>,
): Record<string, Pattern[]> {
	return Object.fromEntries(
		Object.entries(directions).map(([line, patterns]) => [
			line,
			patterns.toSorted((a, b) => (b.stops?.length ?? 0) - (a.stops?.length ?? 0)),
		]),
	);
}
