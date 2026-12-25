import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { describe, expect, it } from 'vitest';
import type { EngineResult } from '#lib/server/engine.ts';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import RecordOutcome from './RecordOutcome.svelte';

type Day = { state: string; reason: string | null };

const measured = createRawSnippet((answer: () => Day) => ({
	render: () => `<p data-testid="measured">Drawn: ${answer().state}</p>`,
}));
const none = createRawSnippet(() => ({ render: () => '<p data-testid="none">Pick a date</p>' }));
const time = { kind: 'record', label: 'Record · 26 Nov 2026' } as const;
const gapAnswer = (state: string): EngineResult<Day> => ({
	kind: 'answer',
	answer: { state, reason: 'no_manifest' },
});
const dayOne = {
	title: 'No full day recorded yet',
	text: 'transitstats.ca has started receiving data.',
	live: null,
};

const words = {
	en: {
		unavailable: 'The record is temporarily unavailable.',
		unconfigured: 'The record is not available.',
		notMeasured: 'Not measured',
		notPublished: 'Not published',
	},
	fr: {
		unavailable: 'Le bilan est temporairement indisponible.',
		unconfigured: 'Le bilan n’est pas disponible.',
		notMeasured: 'Non mesuré',
		notPublished: 'Non publié',
	},
} as const;

describe('RecordOutcome', () => {
	for (const locale of ['en', 'fr'] as const) {
		const said = words[locale];
		const show = (reading: Promise<EngineResult<Day>> | EngineResult<Day> | null, extra = {}) =>
			render(RecordOutcome<Day>, {
				props: { reading, locale, slot: 'screen-answer', children: measured, none, ...extra },
			});

		it(`holds the answer's shape while the reading is on its way (${locale})`, () => {
			const view = show(new Promise(() => {}), { shape: 'answer' });
			const slot = view.container.querySelector('[data-slot="screen-answer"]');
			expect(slot?.querySelector('[data-record-pending]')).not.toBeNull();
		});

		it(`asks for patience when the Engine is busy (${locale})`, () => {
			const view = show({ kind: 'busy' }, { shape: 'answer' });
			const slot = view.container.querySelector('[data-slot="screen-answer"]');
			expect(slot?.querySelector('[data-record-busy]')).not.toBeNull();
		});

		it(`says the Record is unavailable when the Engine did not answer (${locale})`, () => {
			for (const kind of ['unreachable', 'timeout'] as const) {
				const view = show({ kind });
				expect(view.getByText(said.unavailable)).toBeTruthy();
				expect(view.queryByRole('button')).toBeNull();
				view.unmount();
			}
			const view = show({ kind: 'unconfigured' });
			expect(view.getByText(said.unconfigured)).toBeTruthy();
		});

		it(`offers the reading's own retry when the Engine is unreachable (${locale})`, () => {
			const view = show({ kind: 'unreachable', retry: () => {} });
			expect(view.getByRole('button')).toBeTruthy();
		});

		it(`names whose gap it is, never zero or a failure (${locale})`, () => {
			for (const [state, label] of [
				['not_measured', said.notMeasured],
				['not_published', said.notPublished],
			] as const) {
				const view = show(gapAnswer(state));
				expect(view.container.querySelector(`[data-record-state="${state}"]`)).not.toBeNull();
				expect(view.getByText(label)).toBeTruthy();
				expect(view.queryByTestId('measured')).toBeNull();
				expect(view.container.textContent).not.toMatch(/\b0\b/);
				view.unmount();
			}
		});

		it(`puts the screen's reason beside the gap's mark (${locale})`, () => {
			const view = show(gapAnswer('not_measured'), {
				time,
				sentence: (gap: { answer: Day }) => `Reason: ${gap.answer.reason}`,
			});
			const slot = view.container.querySelector('[data-slot="screen-answer"]');
			expect(slot?.textContent).toContain('Reason: no_manifest');
			expect(slot?.querySelector('[data-record-state="not_measured"]')).not.toBeNull();
		});

		it(`hands a measured answer to the screen (${locale})`, () => {
			const view = show(gapAnswer('measured'));
			expect(view.getByTestId('measured').textContent).toBe('Drawn: measured');
			expect(view.container.querySelector('[data-slot="screen-answer"]')).toBeNull();
		});

		it(`lets the screen speak when it asked no question (${locale})`, () => {
			expect(show(null).getByTestId('none')).toBeTruthy();
		});

		it(`shows nothing more on Day 1, whatever the reading (${locale})`, () => {
			for (const reading of [
				new Promise<EngineResult<Day>>(() => {}),
				gapAnswer('measured'),
				null,
			]) {
				const view = render(RecordOutcome<Day>, {
					props: { reading, locale, slot: 'screen-answer', children: measured, none },
					context: dayOneRecordContext(() => dayOne),
				});
				expect(view.container.textContent?.trim()).toBe('');
				view.unmount();
			}
		});
	}
});
