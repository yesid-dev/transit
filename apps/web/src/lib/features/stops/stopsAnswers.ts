import { z } from 'zod';
import { isSlimStopsIndex } from '#lib/providers/repositories/stopsSlim.ts';
import type { StopSearchResult } from '#lib/server/stopListing.ts';
import type { NearbyStop } from './stopListing.ts';

const stringList = z.array(z.string());

/**
 * The parts of a `/api/stops/slim?details=search` answer the Stops page walks. An error body or an
 * answer from another build fails here instead of reaching the list.
 */
const stopSearchAnswer = z.object({
	listing: z
		.object({
			total: z.number(),
			count: z.number(),
			rows: z.array(
				z.object({ id: z.string(), name: z.string(), routeIds: stringList, lineCodes: stringList }),
			),
			lines: z.array(z.object({ id: z.string() })),
		})
		.nullable(),
	view: z.object({ query: z.string(), route: z.string().nullable(), shown: z.number() }),
	finderRecord: z
		.object({
			period: z.object({ from: z.string(), to: z.string() }),
			city: z.string(),
			punctuality: z.object({ kind: z.string() }),
		})
		.nullable(),
});

export function isStopSearchResult(value: unknown): value is StopSearchResult {
	return stopSearchAnswer.safeParse(value).success;
}

const nearbyStopLines = z.object({ routeIds: stringList, lineCodes: stringList });

/** A `/api/stops/slim?details=record` answer: every stop with its lines, for the nearby list. */
export function isNearbyStopsIndex(value: unknown): value is { stops: NearbyStop[] } {
	return (
		isSlimStopsIndex(value) && value.stops.every((stop) => nearbyStopLines.safeParse(stop).success)
	);
}
