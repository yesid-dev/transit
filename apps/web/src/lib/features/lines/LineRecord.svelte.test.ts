import { render } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { readMapRecordCuts } from '#lib/filters/mapReadings.ts';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import LineRecord from './LineRecord.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/lines/10?provider=newcity'), data: {} },
}));

const unanswered = { kind: 'unconfigured' as const };
const sections = [
	'punctuality',
	'daily',
	'hourly',
	'directions',
	'stops',
	'waiting',
	'offered',
	'delivery',
	'late',
	'crowding',
	'alerts',
	'frequency',
	'boundaries',
] as const;
const record = {
	period: { from: '2026-12-04', to: '2026-12-04' },
	city: 'newcity',
	line: '10',
	direction: null,
	directionalFrequency: null,
	network: unanswered,
	networkDaily: unanswered,
	sections: sections.map((section) => ({ section, answer: unanswered })),
};
const heading = createRawSnippet(() => ({ render: () => '<h1>Line 10</h1>' }));
const props = {
	heading,
	name: 'Line 10',
	locale: 'en' as const,
	url: new URL('https://transit.yesid.dev/lines/10?provider=newcity'),
	record,
	headsigns: { 0: 'North', 1: 'South' },
	stopNames: { S1: 'Main Street' },
	stopCodes: { S1: '1001' },
	stops: [{ id: 'S1', name: 'Main Street', lat: 45.5, lon: -73.6 }],
	realTime: true,
	mapPicture: null,
	operator: 'New City Transit',
} as unknown as Parameters<typeof LineRecord>[1];
const dayOne = {
	title: 'No full day recorded yet',
	text: 'transitstats.ca started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};

describe('LineRecord on Day 1', () => {
	it('keeps the title and draws no empty Record cards', () => {
		const view = render(LineRecord, { props, context: dayOneRecordContext(() => dayOne) });
		expect(view.getByText('Line 10')).toBeTruthy();
		expect(view.container.querySelector('[data-slot="record-card"]')).toBeNull();
		expect(view.container.textContent).not.toMatch(/unavailable|Schedule|Where and when/);
	});

	it('draws every card for a city with a Closed day', () => {
		const view = render(LineRecord, { props });
		expect(view.getByText('Where and when it fails')).toBeTruthy();
		expect(view.container.textContent).toMatch(/The record is temporarily unavailable\./);
	});
});

describe('the door to the Record map', () => {
	const mapLink = (query: string) => {
		const directory = createLineDirectory([{ id: '10', short: '10', type: 3 }], {
			line: (id) => id,
		});
		const view = render(LineRecord, {
			props: {
				...props,
				url: new URL(`https://transit.yesid.dev/lines/10?provider=newcity&${query}`),
				record: { ...record, direction: '1' },
			} as unknown as typeof props,
			context: new Map([[Symbol.for('transit.line-directory'), () => directory]]),
		});
		const link = view.getByRole('link', { name: 'Line 10 on the Record map' });
		expect(link).toHaveAccessibleDescription('Where this line ran late');
		// After the first two charts, and the page's only door to the map.
		const card = view.container.querySelector('.paired-line-readings')?.nextElementSibling;
		expect(card).toContainElement(link);
		expect(view.container.querySelectorAll('a[href*="/map"]')).toHaveLength(1);
		const target = new URL(link.getAttribute('href')!, 'https://transit.yesid.dev');
		view.unmount();
		return target;
	};

	it('opens the same line, direction, dates, days and time of day', () => {
		const target = mapLink('day_type=weekday&time_band=morning');
		expect(target.pathname).toBe('/map');
		expect(Object.fromEntries(target.searchParams)).toEqual({
			provider: 'newcity',
			frameMode: 'record',
			recordFrom: '2026-12-04',
			recordTo: '2026-12-04',
			day_type: 'weekday',
			time_band: 'morning',
			mapLayer: 'stops',
			recordLine: '10',
			recordDirection: '1',
		});
		expect(readMapRecordCuts(target.searchParams)).toEqual({
			dayType: 'weekday',
			timeBand: 'morning',
			hours: [5, 9],
		});
	});

	it('keeps the vehicle type only when the line has it', () => {
		expect(mapLink('route_type=3').searchParams.get('route_type')).toBe('3');
		expect(mapLink('route_type=1').searchParams.has('route_type')).toBe(false);
	});
});

describe('the sentence and the door to the Record map', () => {
	const dates = { start_date: '2026-12-04', end_date: '2026-12-04', days_measured: ['2026-12-04'] };
	const answer = (form: 'measure' | 'series', state: string, classified: number, late = 0) => {
		const counts = { late, classified, scheduled: classified };
		const evidence = { ...dates, days_included: ['2026-12-04'], days_not_measured: [], counts };
		const reading = { state, state_text: { en: state, fr: state }, value: {}, evidence };
		return {
			kind: 'answer',
			answer: {
				form,
				...reading,
				coverage_note: null,
				info: [{ minimum_sample: 30, minimum_coverage: 0.25 }],
				cells: [{ ...reading, key: { direction: 0, stop_sequence: 1, stop: 'S1' } }],
			},
		};
	};
	const show = (answers: Record<string, unknown>, realTime = true) =>
		render(LineRecord, {
			props: {
				...props,
				realTime,
				record: {
					...record,
					sections: sections.map((section) => ({
						section,
						answer: answers[section] ?? unanswered,
					})),
				},
			} as unknown as typeof props,
		});
	const card = ({ container }: ReturnType<typeof show>) =>
		container.querySelector('[data-slot="map-entry"]');

	it('name the stop with the most late arrivals once the readings arrive', async () => {
		const view = show({ stops: Promise.resolve(answer('series', 'measured', 1000, 122)) });
		await vi.waitFor(() =>
			expect(card(view)).toHaveTextContent('Most late arrivals: 12.2% at Main Street'),
		);
	});

	it.each([
		['the line is measured', answer('measure', 'too_few_to_judge', 3), true],
		['the Engine is busy', { kind: 'busy' }, true],
		['the line is timetable only', answer('measure', 'not_measured', 0), false],
	])('are there from the start, and once %s', async (_, punctuality, shown) => {
		const pending = Promise.withResolvers<unknown>();
		const view = show({ punctuality: pending.promise });
		const first = card(view);
		expect(first).toHaveTextContent('Where this line ran late');
		pending.resolve(punctuality);
		await vi.waitFor(() =>
			expect(view.container.querySelector('#punctuality [data-record-pending]')).toBeNull(),
		);
		await tick();
		expect(card(view)).toBe(shown ? first : null);
	});

	it('stay the same card while another direction is read', async () => {
		const view = show({ punctuality: answer('measure', 'measured', 900) });
		const first = card(view);
		await tick();
		const sections = record.sections.map(({ section }) => ({
			section,
			answer: new Promise(() => {}),
		}));
		await view.rerender({ record: { ...record, direction: '1', sections } } as never);
		expect(view.container.querySelector('#punctuality [data-record-pending]')).not.toBeNull();
		expect(card(view)).toBe(first);
		expect(first!.querySelector('a')).toHaveAttribute(
			'href',
			expect.stringContaining('recordDirection=1'),
		);
	});

	it('are absent where no real-time data is published', () => {
		expect(card(show({ punctuality: new Promise(() => {}) }, false))).toBeNull();
	});
});
