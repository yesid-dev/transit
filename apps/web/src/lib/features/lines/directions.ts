import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import type { RouteFile, RouteStop } from '#lib/schemas/index.ts';

/** A headsign for an exception to a line's service: it does not say where a direction goes. */
const EXCEPTION_HEADSIGN =
	/not[\s-]+in[\s-]+service|out[\s-]+of[\s-]+service|hors[\s-]+service|short[\s-]+turn/iu;

/**
 * Each direction's name: its first headsign in the published order, passing over exceptions when it
 * has any other. The published patterns carry no trip counts, so neither a pattern's length nor
 * anything else here can tell the main branch from a rare one.
 */
export function directionHeadsigns(
	directions: Readonly<RouteFile['directions']> | undefined | null,
	stopNames?: ReadonlyMap<string, string>,
): Record<number, string> {
	const byDir: Record<number, string> = {};
	const exceptions: Record<number, string> = {};
	const terminalByDir: Record<number, string> = {};
	for (const d of directions ?? []) {
		if (d.dir == null) continue;
		const sign = (d.headsign ?? '').trim();
		if (sign) {
			if (EXCEPTION_HEADSIGN.test(sign)) exceptions[d.dir] ??= sign;
			else byDir[d.dir] ??= sign;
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
	return { ...terminalByDir, ...exceptions, ...byDir };
}
