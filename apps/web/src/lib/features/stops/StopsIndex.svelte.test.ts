import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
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
	text: 'Transit started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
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

	it('draws no counts for stops near the reader either', async () => {
		Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
		Object.defineProperty(navigator, 'geolocation', {
			value: {
				getCurrentPosition: (found: PositionCallback) =>
					found({ coords: { latitude: 45.5, longitude: -73.6 } } as GeolocationPosition),
			},
			configurable: true,
		});
		const near = {
			id: 'S1',
			name: 'Main Street',
			code: '1001',
			lat: 45.5,
			lon: -73.6,
			routeIds: ['10'],
			lineCodes: ['10'],
			reading: { state: 'measured', share: 0.8, events: 100, onTime: 80, minimum: null },
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ generated_utc: '2026-12-05T00:00:00Z', stops: [near] })),
		);
		try {
			const view = render(StopsIndex, { props, context: dayOneRecordContext(() => dayOne) });
			await fireEvent.click(view.getByRole('button', { name: 'Stops near me' }));
			await waitFor(() => expect(view.container.textContent).toMatch(/\d+ m\b/));
			expect(view.container.textContent).not.toMatch(/stop arrivals|80(\.0)?%/i);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('keeps the Record columns for a city with a Closed day', () => {
		const view = render(StopsIndex, { props });
		const table = view.container.querySelector('table');
		expect(table?.textContent).toMatch(/Stop arrivals/);
	});
});

describe('StopsIndex while the Engine is busy', () => {
	const recordedCity = { ...provider, record_through: '2026-12-04' } as unknown as PublicCity;
	const busy = {
		...props,
		provider: recordedCity,
		record: {
			period: { from: '2026-12-04', to: '2026-12-04', preset: null },
			city: parseCityId('newcity'),
			punctuality: { kind: 'busy' as const },
		},
	};

	it('asks for patience instead of calling the record unavailable', () => {
		const view = render(StopsIndex, { props: busy });
		expect(view.container.querySelector('[data-record-busy]')).not.toBeNull();
		expect(view.container.textContent).toMatch(/Waiting for a turn/);
		expect(view.container.textContent).not.toMatch(/temporarily unavailable|Unavailable/);
	});

	it('still says unavailable when the Engine did not answer', () => {
		const view = render(StopsIndex, {
			props: { ...busy, record: { ...busy.record, punctuality: { kind: 'timeout' as const } } },
		});
		expect(view.container.querySelector('[data-record-busy]')).toBeNull();
		expect(view.container.textContent).toMatch(/The record is temporarily unavailable\./);
	});
});
