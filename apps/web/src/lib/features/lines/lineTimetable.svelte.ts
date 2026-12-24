import type { EngineResult, RecordAnswer } from '#lib/server/engine.ts';
import { isSettled, isWaitingResult, type Awaitable } from '#lib/site/ready.ts';
import { lineTimetableOnly } from './lineRecordText.ts';

type Reading = EngineResult<RecordAnswer>;

const saysTimetableOnly = (result: Reading) =>
	result.kind === 'answer' && result.answer.form === 'measure' && lineTimetableOnly(result.answer);

/**
 * Whether a line is timetable only, by its punctuality answer: null until an answer can say. A new
 * answer for the same line leaves the last word standing until it arrives, so nothing drawn on it
 * comes and goes. A page that doesn't ask for the answer has no reason to call the line so.
 */
export function timetableOnlyReading(
	read: () => { readonly line: string; readonly answer: Awaitable<Reading> | undefined },
): () => boolean | null {
	let last = $state.raw<{ line: string; only: boolean }>();
	const current = $derived.by(() => {
		const { line, answer } = read();
		if (answer === undefined) return false;
		if (isSettled(answer) && !isWaitingResult(answer)) return saysTimetableOnly(answer);
		return last?.line === line ? last.only : null;
	});
	$effect(() => {
		const { line, answer } = read();
		let active = true;
		void Promise.resolve(answer).then(
			(result) => {
				if (active && result && !isWaitingResult(result))
					last = { line, only: saysTimetableOnly(result) };
			},
			() => {},
		);
		return () => {
			active = false;
		};
	});
	return () => current;
}
