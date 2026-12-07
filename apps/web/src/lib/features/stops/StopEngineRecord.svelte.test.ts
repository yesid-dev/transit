import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import StopEngineRecord from './StopEngineRecord.svelte';

vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/stop/S1?provider=newcity'), data: {} },
}));

const unanswered = { kind: 'unconfigured' as const };
const sections = [
	'punctuality',
	'byLine',
	'waiting',
	'hourly',
	'daily',
	'delay',
	'accessibility',
	'alerts',
] as const;
const record = {
	period: { from: '2026-12-04', to: '2026-12-04' },
	city: 'newcity',
	sections: sections.map((section) => ({ section, answer: unanswered })),
	grid: unanswered,
	network: unanswered,
	networkDaily: unanswered,
	delivery: unanswered,
};
const heading = createRawSnippet(() => ({ render: () => '<h1>Stop 1001</h1>' }));
const props = {
	stop: { id: 'S1', name: 'Main Street' },
	code: '1001',
	operator: 'New City Transit',
	locale: 'en' as const,
	url: new URL('https://transit.yesid.dev/stop/S1?provider=newcity'),
	record,
	heading,
	lineCount: 2,
} as unknown as Parameters<typeof StopEngineRecord>[1];
const dayOne = {
	title: 'No full day recorded yet',
	text: 'Transit started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};

describe('StopEngineRecord on Day 1', () => {
	it('keeps the title and draws no empty Record cards', () => {
		const view = render(StopEngineRecord, { props, context: dayOneRecordContext(() => dayOne) });
		expect(view.getByText('Stop 1001')).toBeTruthy();
		expect(view.container.querySelector('[data-slot="record-card"]')).toBeNull();
		expect(view.container.textContent).not.toMatch(/Typical delay|not available|Unknown/);
	});

	it('draws every card for a city with a Closed day', () => {
		const view = render(StopEngineRecord, { props });
		expect(view.getByText('Typical delay')).toBeTruthy();
		expect(view.container.textContent).toMatch(/The record is not available\./);
	});
});
