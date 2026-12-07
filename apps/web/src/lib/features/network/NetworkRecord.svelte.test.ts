import { render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import NetworkRecord from './NetworkRecord.svelte';
import { defined } from '../../../tests/defined.ts';

vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/network?provider=newcity'), data: {} },
}));

const unanswered = { kind: 'timeout' as const };
const record = {
	period: { from: '2026-12-04', to: '2026-12-04' },
	city: 'newcity',
	punctuality: unanswered,
	delayDistribution: unanswered,
	dayTypes: unanswered,
	trend: unanswered,
	delivery: unanswered,
	deliveryDays: unanswered,
	hours: unanswered,
	crowding: unanswered,
};
const props = {
	record,
	subject: 'New City',
	operator: 'New City Transit',
	locale: 'en' as const,
	url: new URL('https://transit.yesid.dev/network?provider=newcity'),
} as unknown as Parameters<typeof NetworkRecord>[1];
const dayOne = {
	title: 'No full day recorded yet',
	text: 'Transit started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};

describe('NetworkRecord on Day 1', () => {
	it('explains Day 1 once under the title, with no empty Record sections', () => {
		const view = render(NetworkRecord, { props, context: dayOneRecordContext(() => dayOne) });
		expect(view.getAllByText(dayOne.title)).toHaveLength(1);
		expect(view.container.querySelector('[data-slot="screen-answer"]')).toBeNull();
		// The only card is the Day-1 explanation itself.
		const cards = view.container.querySelectorAll('[data-slot="record-card"]');
		expect(cards).toHaveLength(1);
		expect(
			defined(cards[0], 'the first card').closest('[data-slot="day-one-record"]'),
		).not.toBeNull();
		expect(view.container.textContent).not.toMatch(/unavailable|Unavailable/);
	});

	it('draws every section for a city with a Closed day', () => {
		const view = render(NetworkRecord, { props });
		expect(view.container.querySelector('[data-slot="screen-answer"]')).not.toBeNull();
		expect(view.container.textContent).toMatch(/The record is temporarily unavailable\./);
	});
});
