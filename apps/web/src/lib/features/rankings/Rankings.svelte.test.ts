import { render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import Rankings from './Rankings.svelte';
import { rankingMeasures } from './rankingSelection.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/rankings?provider=newcity'), data: {} },
}));

const url = new URL('https://transit.yesid.dev/rankings?provider=newcity');
// A city on its first capture day: no Closed day, so no period and no ranking question.
const record = {
	selection: { kind: 'line', measure: rankingMeasures.line[0], serviceClass: null },
	period: null,
	city: 'newcity',
	notTracked: false,
	answer: null,
	reference: null,
} as const;
const dayOne = {
	title: 'No full day recorded yet',
	text: 'Transit started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};
const noEntries = /No entries can be ranked on these dates\./;

describe('Rankings on Day 1', () => {
	it('shows the no-Record-yet explanation once, with no empty ranking sections', () => {
		const view = render(Rankings, {
			props: { record, locale: 'en', url },
			context: dayOneRecordContext(() => dayOne),
		});
		const text = view.container.textContent ?? '';
		expect(view.getAllByText(dayOne.title)).toHaveLength(1);
		expect(text).not.toMatch(noEntries);
		expect(view.container.querySelector('[data-record-state="not_measured"]')).toBeNull();
		expect(view.container.querySelector('[data-slot="screen-answer"]')).toBeNull();
		expect(view.queryByText('Excluded, with the reason')).toBeNull();
	});

	it('still explains an empty ranking for a city with a Closed day', () => {
		const view = render(Rankings, { props: { record, locale: 'en', url } });
		expect(view.queryByText(dayOne.title)).toBeNull();
		expect(view.getAllByText(noEntries)).toHaveLength(1);
		expect(view.getByText('Excluded, with the reason')).toBeTruthy();
	});
});
