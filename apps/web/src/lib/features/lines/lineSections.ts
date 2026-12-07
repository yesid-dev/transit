import type { AnswerFor, EngineResult } from '#lib/server/engine.ts';
import type { LineQuery, LineSection } from '#lib/server/lineQuestions.ts';
import type { Awaitable } from '#lib/site/ready.ts';

/** What one section of a line's record answers, from its own question. */
export type LineAnswer<S extends LineSection = LineSection> = AnswerFor<LineQuery<S>>;

/**
 * One section's reading. A line record pairs each section with its own question's answer, which
 * a list of sections cannot say in its type, so the pairing is asserted here, once.
 */
export function lineSectionAnswer<S extends LineSection>(
	sections: readonly { section: LineSection; answer: Awaitable<EngineResult<LineAnswer>> }[],
	section: S,
) {
	return sections.find((item) => item.section === section)?.answer as
		| Awaitable<EngineResult<LineAnswer<S>>>
		| undefined;
}
