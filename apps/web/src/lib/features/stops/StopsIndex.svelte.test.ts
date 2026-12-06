import { render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import StopsIndex from './StopsIndex.svelte';
import { stopListingView, type StopListing } from './stopListing.ts';

vi.mock('$app/navigation', () => ({
	beforeNavigate: vi.fn(),
	goto: vi.fn(),
	invalidateAll: vi.fn(),
	pushState: vi.fn(),
	replaceState: vi.fn(),
}));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/stops?provider=newcity'), state: {}, data: {} },
}));

// A city on its first capture day: live feeds, no Closed day yet.
const provider = {
	id: 'newcity',
	name: 'New City Transit',
	timezone: 'America/Toronto',
	record_from: '2026-12-04',
	record_through: null,
	labels: {
		en: { city: 'New City', operator: 'New City Transit', short: 'NCT' },
		fr: { city: 'New City', operator: 'New City Transit', short: 'NCT' },
	},
	inputs: { vehicle_positions: true, trip_updates: true, alerts: false },
	lines_without_live_data: [],
} as unknown as PublicCity;
const listing = {
	total: 1,
	count: 1,
	rows: [{ id: 'S1', name: 'Main Street', code: '1001', routeIds: ['10'], lineCodes: ['10'] }],
	lines: [],
} as unknown as StopListing;
const dayOne = {
	title: 'No full day recorded yet',
	text: 'Capture started 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};
const props = {
	locale: 'en' as const,
	record: null,
	listing,
	view: stopListingView(new URLSearchParams()),
	provider,
};

describe('StopsIndex on Day 1', () => {
	it('lists stops without empty Record columns or an Unknown state', () => {
		const view = render(StopsIndex, { props, context: dayOneRecordContext(() => dayOne) });
		const table = view.container.querySelector('table');
		expect(view.getAllByText('Main Street').length).toBeGreaterThan(0);
		expect(table?.textContent).not.toMatch(/Stop arrivals|On time/);
		expect(view.container.textContent).not.toMatch(/Unknown/);
		expect(view.container.querySelector('[data-record-state="unknown"]')).toBeNull();
	});

	it('keeps the Record columns for a city with a Closed day', () => {
		const view = render(StopsIndex, { props });
		const table = view.container.querySelector('table');
		expect(table?.textContent).toMatch(/Stop arrivals/);
	});
});
