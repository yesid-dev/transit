import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { observePhoneSwitch } from '#lib/features/record/__fixtures__/observePhoneSwitch.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import StopsIndex from './StopsIndex.svelte';
import { stopListingView, type StopListing } from './stopListing.ts';

afterEach(() => vi.unstubAllGlobals());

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
	text: 'transitstats.ca started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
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

	it.each(['en', 'fr'] as const)(
		'draws no Record state or missing-arrival reason in %s phone rows on Day 1',
		async (locale) => {
			observePhoneSwitch(320);
			const view = render(StopsIndex, {
				props: { ...props, locale },
				context: dayOneRecordContext(() => dayOne),
			});
			await tick();
			expect(view.getByText('Main Street')).toBeVisible();
			expect(view.container.querySelector('.phone-value')).toBeNull();
			expect(view.container.querySelector('[data-record-state]')).toBeNull();
			expect(view.container.textContent).not.toMatch(
				/Not measured|Non mesuré|No recorded stop arrival|Aucun passage enregistré|Unknown|Inconnu/iu,
			);
		},
	);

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

describe('StopsIndex with unrecorded stops in a measured answer', () => {
	const recordedCity = {
		...provider,
		record_through: '2026-12-06',
		lines_without_live_data: [{ route_ids: ['M1'], route_types: [1] }],
	} as unknown as PublicCity;
	const multiListing = {
		total: 4,
		count: 4,
		rows: [
			{ id: 'S1', name: 'Measured Stop', code: '1001', routeIds: ['10'], lineCodes: ['10'] },
			{ id: 'S2', name: 'Quiet Stop', code: '1002', routeIds: ['400'], lineCodes: ['400'] },
			{ id: 'S3', name: 'Subway Stop', code: '1003', routeIds: ['M1'], lineCodes: ['1'] },
			{ id: 'S4', name: 'Sparse Stop', code: '1004', routeIds: ['10'], lineCodes: ['10'] },
		],
		lines: [
			{ id: '10', short: '10', long: 'Main', type: 3 },
			{ id: '400', short: '400', long: 'Community', type: 3 },
			{ id: 'M1', short: '1', long: 'Subway', type: 1 },
		],
	} as unknown as StopListing;
	const measuredAnswer = {
		kind: 'answer' as const,
		answer: {
			form: 'series' as const,
			cells: [
				{
					key: { stop: 'S1' },
					state: 'measured' as const,
					state_text: { en: 'Measured', fr: 'Mesuré' },
					value: { on_time: 0.8 },
					evidence: { counts: { classified: 100, on_time: 80 } },
				},
				{
					key: { stop: 'S4' },
					state: 'not_measured' as const,
					state_text: { en: 'Not measured', fr: 'Non mesuré' },
					value: { on_time: null },
					evidence: {
						counts: { classified: 4, on_time: 3 },
						coverage_reason: 'insufficient_coverage' as const,
					},
				},
			],
			coverage_note: null,
			evidence: {
				start_date: '2026-12-05',
				end_date: '2026-12-06',
				days_included: ['2026-12-05', '2026-12-06'],
				days_measured: ['2026-12-05', '2026-12-06'],
				days_not_measured: [],
				method_version: '1',
				cleaning_versions: [13],
				query_ms: 4,
			},
		},
	};

	it.each([
		['en', 'Not measured', 'No recorded stop arrival on these dates.', 'No live data'],
		['fr', 'Non mesuré', 'Aucun passage enregistré à ces dates.', 'Aucune donnée en direct'],
	] as const)(
		'explains missing stops in %s without a bare Unknown and links the state to its reason',
		(locale, notMeasured, reason, noLive) => {
			const view = render(StopsIndex, {
				props: {
					...props,
					locale,
					provider: recordedCity,
					listing: multiListing,
					record: {
						period: { from: '2026-12-05', to: '2026-12-06', preset: null },
						city: parseCityId('newcity'),
						punctuality: measuredAnswer,
					},
				},
			});
			const table = view.container.querySelector('table')!;
			const rows = [...table.querySelectorAll('tbody tr')];
			const quietRow = rows.find((row) => row.textContent?.includes('Quiet Stop'))!;
			const subwayRow = rows.find((row) => row.textContent?.includes('Subway Stop'))!;
			const sparseRow = rows.find((row) => row.textContent?.includes('Sparse Stop'))!;

			const quietState = quietRow.querySelector('[data-record-state="not_measured"]')!;
			expect(quietState).not.toBeNull();
			expect(quietRow.textContent).toContain(notMeasured);
			expect(quietRow.textContent).toContain(reason);

			const describedBy = quietState.getAttribute('aria-describedby');
			expect(describedBy).toBeTruthy();
			const reasonNote = quietRow.querySelector<HTMLElement>(`#${CSS.escape(describedBy!)}`)!;
			expect(reasonNote).not.toBeNull();
			expect(reasonNote.textContent?.trim()).toBe(reason);
			expect(reasonNote.classList.contains('text-start')).toBe(true);

			const subwayState = subwayRow.querySelector('[data-record-state="no_live_data"]')!;
			expect(subwayState).not.toBeNull();
			expect(subwayState.getAttribute('aria-describedby')).toBeNull();
			expect(subwayRow.textContent).toContain(noLive);

			// A sparse stop shows its arrival count in Stop arrivals, not a reason note, so it must not
			// carry a dangling aria-describedby even when row.reason is populated.
			const sparseState = sparseRow.querySelector('[data-record-state="not_measured"]')!;
			expect(sparseState).not.toBeNull();
			expect(sparseState.getAttribute('aria-describedby')).toBeNull();

			expect(view.container.querySelector('[data-record-state="unknown"]')).toBeNull();
			expect(view.container.textContent).not.toMatch(/\b(?:Unknown|Inconnu)\b/);
		},
	);
});
