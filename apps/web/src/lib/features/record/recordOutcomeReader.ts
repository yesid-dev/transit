import type { EngineResult } from '#lib/server/engine.ts';
import { recordAvailabilityReader } from '#lib/site/dayOneRecordContext.ts';
import {
	answered,
	recordOutcome,
	type RecordAvailability,
	type RecordOutcome,
} from './recordOutcome.ts';

export interface RecordOutcomeReader {
	/** The city's Record availability for the screen in view. */
	availability: () => RecordAvailability;
	/** The outcome of a reading, decided with the city's availability. */
	outcome: <A>(reading: EngineResult<A>) => RecordOutcome<A>;
	/** The answer a reading brought, measured or naming a gap; null when none arrived or on Day 1. */
	answer: <A>(reading: EngineResult<A> | null | undefined) => A | null;
}

/**
 * Read during component setup, for a screen that draws its readings inside its own cards, cells or
 * titles: every reading is decided by `recordOutcome` with the city's availability, so Day 1, busy
 * and unanswered readings are decided once, here.
 */
export function recordOutcomeReader(): RecordOutcomeReader {
	const availability = recordAvailabilityReader();
	const outcome = <A>(reading: EngineResult<A>) =>
		recordOutcome(reading, { availability: availability() });
	return {
		availability,
		outcome,
		answer: (reading) => (reading ? (answered(outcome(reading))?.answer ?? null) : null),
	};
}
