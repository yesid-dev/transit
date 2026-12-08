import { describe, expect, it } from 'vitest';
import type { EngineResult } from '#lib/server/engine.ts';
import { answered, measuredMark, recordOutcome, type RecordAvailability } from './recordOutcome.ts';

type Day = { state: string; summary: { trips: number } | null };

const answer = (
	state: string,
	summary: Day['summary'] = { trips: 3 },
): Extract<EngineResult<Day>, { kind: 'answer' }> => ({
	kind: 'answer',
	answer: { state, summary },
});
const withSummary = (day: Day) => (day.state === 'measured' && day.summary ? day.summary : null);

// Every reading a screen can hold, and what it shows for a city with a Closed day.
const readings: [string, EngineResult<Day> | null, string][] = [
	['still on its way', null, 'pending'],
	['busy Engine', { kind: 'busy', retryAfterMs: 2000 }, 'busy'],
	['unreachable Engine', { kind: 'unreachable', status: 502 }, 'unavailable'],
	['Engine timeout', { kind: 'timeout' }, 'unavailable'],
	['no Engine set up', { kind: 'unconfigured' }, 'unavailable'],
	['Not measured answer', answer('not_measured', null), 'not_measured'],
	['Not published answer', answer('not_published', null), 'not_published'],
	['not tracked answer', answer('not_tracked', null), 'not_tracked'],
	['measured answer without its figure', answer('measured', null), 'not_measured'],
	['measured answer', answer('measured'), 'measured'],
	[
		'Tentative answer on a screen that draws measured days only',
		answer('too_few_to_judge'),
		'not_measured',
	],
];

describe('recordOutcome', () => {
	for (const availability of ['recorded', 'no_record_yet'] as RecordAvailability[])
		for (const [name, reading, recorded] of readings)
			it(`decides ${name} for a city whose Record is ${availability}`, () => {
				const outcome = recordOutcome(reading, { availability, measured: withSummary });
				expect(outcome.kind).toBe(availability === 'no_record_yet' ? 'no_record_yet' : recorded);
			});

	it('treats a Tentative answer as measured when the screen draws any answer', () => {
		const outcome = recordOutcome(answer('too_few_to_judge'));
		expect(outcome).toEqual({
			kind: 'measured',
			answer: { state: 'too_few_to_judge', summary: { trips: 3 } },
		});
		expect(measuredMark(outcome.kind === 'measured' ? outcome.answer : null)).toBe(
			'too_few_to_judge',
		);
	});

	it('draws an answer that reports no state, such as a series', () => {
		const series: EngineResult<{ cells: number[] }> = { kind: 'answer', answer: { cells: [1] } };
		expect(recordOutcome(series)).toEqual({ kind: 'measured', answer: { cells: [1] } });
		expect(measuredMark({ cells: [] })).toBe('not_measured');
		expect(measuredMark({ state: 'measured' })).toBe('not_measured');
	});

	it('hands the screen only the part it draws, with the reading’s age', () => {
		const reading: EngineResult<Day> = { ...answer('measured'), lastGood: true, cacheStale: true };
		expect(recordOutcome(reading, { measured: withSummary })).toEqual({
			kind: 'measured',
			answer: { trips: 3 },
			lastGood: true,
			cacheStale: true,
		});
	});

	it('keeps the answer that reports a gap, so the screen can say whose gap it is', () => {
		const reading: EngineResult<Day> = { ...answer('not_published', null), lastGood: true };
		expect(recordOutcome(reading)).toEqual({
			kind: 'not_published',
			answer: { state: 'not_published', summary: null },
			lastGood: true,
		});
	});

	it('names why an Engine did not answer and keeps its retry', () => {
		const retry = () => {};
		expect(recordOutcome<Day>({ kind: 'unreachable', retry })).toEqual({
			kind: 'unavailable',
			connection: 'unreachable',
			retry,
		});
		expect(recordOutcome<Day>({ kind: 'timeout' })).toEqual({
			kind: 'unavailable',
			connection: 'timeout',
		});
		expect(recordOutcome<Day>({ kind: 'unconfigured' })).toEqual({
			kind: 'unavailable',
			connection: 'unconfigured',
		});
	});

	it('hands over the answer only when one arrived, measured or naming a gap', () => {
		const kinds = readings.map(([, reading]) => answered(recordOutcome(reading))?.kind ?? null);
		expect(kinds).toEqual([
			null,
			null,
			null,
			null,
			null,
			'not_measured',
			'not_published',
			'not_tracked',
			'measured',
			'measured',
			'measured',
		]);
		const gap = answered(recordOutcome({ ...answer('not_measured', null), lastGood: true }));
		expect(gap).toEqual({
			kind: 'not_measured',
			answer: { state: 'not_measured', summary: null },
			lastGood: true,
		});
		expect(answered(recordOutcome(answer('measured'), { availability: 'no_record_yet' }))).toBe(
			null,
		);
	});
});
