import type { EngineResult } from '#lib/server/engine.ts';
import { recordStateFor, type RecordState } from './recordStates.ts';

/**
 * Whether the city has a Record to read. A city on its first capture day (Day 1) has live data but
 * no Closed day yet, so every Record reading on its screens has no Record yet to show.
 */
export type RecordAvailability = 'recorded' | 'no_record_yet';

/** Why a reading never arrived: the Engine could not be reached, took too long, or is not set up. */
export type RecordConnection = 'unreachable' | 'timeout' | 'unconfigured';

/** A figure that is missing, with whose gap it is: Transit's capture, or the agency's feed. */
export type RecordGap = 'not_measured' | 'not_published' | 'not_tracked';

export interface RecordGapOutcome<A> {
	kind: RecordGap;
	/** The answer that reported the gap, for the screen's own reason sentence. */
	answer: A;
	lastGood?: true;
}

export interface MeasuredOutcome<M> {
	kind: 'measured';
	/** What the screen draws: the answer itself, or the part of it the screen needs. */
	answer: M;
	lastGood?: true;
	cacheStale?: true;
}

/** The one thing a Record reading lets a screen show. */
export type RecordOutcome<A, M = A> =
	| { kind: 'no_record_yet' }
	| { kind: 'pending' }
	| { kind: 'busy' }
	| { kind: 'unavailable'; connection: RecordConnection; retry?: () => void }
	| RecordGapOutcome<A>
	| MeasuredOutcome<M>;

export interface RecordOutcomeOptions<A, M> {
	/** Read once per screen from the city; a city with a Closed day is `recorded`. */
	availability?: RecordAvailability;
	/**
	 * The part of a measured answer the screen draws, or null when the answer says measured but
	 * lacks it (a day tool without its summary), which is Not measured, never zero.
	 */
	measured?: (answer: A) => M | null | undefined;
}

const gaps: ReadonlySet<string> = new Set<RecordGap>([
	'not_measured',
	'not_published',
	'not_tracked',
]);

/** The state an answer reports, when it reports one. */
export function answerState(answer: unknown): string | undefined {
	return answer &&
		typeof answer === 'object' &&
		'state' in answer &&
		typeof answer.state === 'string'
		? answer.state
		: undefined;
}

/**
 * Decides what a reading shows, in this order: a city with no Record yet shows that, whatever the
 * reading; a reading still on its way (null) is pending; a busy Engine asks for patience; an
 * Engine that did not answer is unavailable; an answer that reports a gap names whose gap it is;
 * every other answer, including a Tentative one, is measured and is the screen's to draw.
 */
export function recordOutcome<A, M = A>(
	reading: EngineResult<A> | null | undefined,
	options: RecordOutcomeOptions<A, M> = {},
): RecordOutcome<A, M> {
	if (options.availability === 'no_record_yet') return { kind: 'no_record_yet' };
	if (reading == null) return { kind: 'pending' };
	if (reading.kind === 'busy') return { kind: 'busy' };
	if (reading.kind === 'unreachable')
		return reading.retry
			? { kind: 'unavailable', connection: 'unreachable', retry: reading.retry }
			: { kind: 'unavailable', connection: 'unreachable' };
	if (reading.kind !== 'answer') return { kind: 'unavailable', connection: reading.kind };
	const answer = reading.answer;
	const state = answerState(answer);
	if (state && gaps.has(state)) {
		const gap: RecordGapOutcome<A> = { kind: state as RecordGap, answer };
		if (reading.lastGood) gap.lastGood = true;
		return gap;
	}
	const drawn = options.measured ? options.measured(answer) : (answer as unknown as M);
	if (drawn == null) return { kind: 'not_measured', answer };
	const measured: MeasuredOutcome<M> = { kind: 'measured', answer: drawn };
	if (reading.lastGood) measured.lastGood = true;
	if (reading.cacheStale) measured.cacheStale = true;
	return measured;
}

/** The state mark a gap shows by default: the gap itself. */
export function gapMark(gap: RecordGap): RecordState {
	return gap;
}

/** The mark a measured answer shows when its screen has nothing more specific to draw. */
export function measuredMark(answer: unknown): RecordState {
	const state = answerState(answer);
	return !state || state === 'measured' ? 'not_measured' : recordStateFor(state);
}

/**
 * What a reading brought: its answer, measured or naming a gap. Null while it waits, when the
 * Engine was busy or did not answer, and on Day 1, so a screen never draws an answer it should not.
 */
export function answered<A, M>(
	outcome: RecordOutcome<A, M>,
): RecordGapOutcome<A> | MeasuredOutcome<M> | null {
	return outcome.kind === 'measured' || gaps.has(outcome.kind)
		? (outcome as RecordGapOutcome<A> | MeasuredOutcome<M>)
		: null;
}
