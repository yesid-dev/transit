import { render } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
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

describe('StopEngineRecord for a stop with no live data from the agency', () => {
	it.each([
		[
			'en',
			'New City Transit publishes only a timetable for the lines serving this stop.',
			'Wheelchair boarding',
		],
		[
			'fr',
			'New City Transit ne publie qu’un horaire pour les lignes qui desservent cet arrêt.',
			'Embarquement en fauteuil roulant',
		],
	] as const)('names the agency once and draws no empty cards (%s)', (locale, said, boarding) => {
		const view = render(StopEngineRecord, {
			props: { ...props, locale, scheduleOnly: true },
		});
		const text = view.container.textContent!;
		expect(text.split(said)).toHaveLength(2);
		expect(text).toContain(boarding);
		expect(
			view.container.querySelector('#byLine, #hourly, #waiting, #daily, #delivery'),
		).toBeNull();
		expect(text).not.toMatch(/Typical delay|Retard typique|No live data|Aucune donnée en direct/);
	});
});

describe('StopEngineRecord wheelchair boarding', () => {
	// The stop's schedule value: no column at all, GTFS 0 ("no information"), or a real value.
	const boarding = (state: 'measured' | 'not_published', counts: Record<string, number>) => ({
		kind: 'answer' as const,
		answer: {
			form: 'measure',
			state,
			state_text: { en: 'Not published', fr: 'Non publié' },
			value: { accessible_stops: counts.stops_accessible ?? 0 },
			coverage_note: null,
			info: [],
			evidence: {
				start_date: '2026-12-04',
				end_date: '2026-12-04',
				days_included: ['2026-12-04'],
				days_measured: ['2026-12-04'],
				days_not_measured: [],
				cleaning_versions: [13],
				method_version: 'test',
				query_ms: 1,
				counts,
			},
		},
	});
	const cases = {
		absent: boarding('not_published', { stops_not_published: 1 }),
		noInformation: boarding('measured', { stops_no_information: 1 }),
		accessible: boarding('measured', { stops_accessible: 1 }),
	};

	it.each([
		['en', 'absent', 'Not published', 'New City Transit does not declare wheelchair boarding'],
		['fr', 'absent', 'Non publié', 'New City Transit ne déclare pas'],
		[
			'en',
			'noInformation',
			'No information',
			'No accessibility information for this stop in New City Transit’s timetable.',
		],
		[
			'fr',
			'noInformation',
			'Non précisé',
			'Aucune information d’accessibilité pour cet arrêt dans l’horaire de New City Transit.',
		],
		['en', 'accessible', 'Accessible', null],
		['fr', 'accessible', 'Accessible', null],
	] as const)('says what the timetable carries (%s, %s)', async (locale, which, reading, why) => {
		const view = render(StopEngineRecord, {
			props: {
				...props,
				locale,
				record: {
					...record,
					sections: record.sections.map((entry) =>
						entry.section === 'accessibility' ? { ...entry, answer: cases[which] } : entry,
					),
				},
			} as unknown as Parameters<typeof StopEngineRecord>[1],
		});
		await tick();
		const row = view.container.querySelector('#accessibility')!;
		expect(row).toHaveTextContent(reading);
		if (why) expect(row).toHaveTextContent(why);
		else
			expect(row).not.toHaveTextContent(
				/does not declare|ne déclare|accessibility information|information d’accessibilité/,
			);
	});
});

describe('the door to the Record map', () => {
	const late = {
		kind: 'answer' as const,
		answer: {
			form: 'measure',
			state: 'measured',
			state_text: { en: 'Measured', fr: 'Mesuré' },
			value: { on_time: 0.4, late: 0.587, early: 0.013 },
			coverage_note: null,
			info: [],
			evidence: {
				start_date: '2026-12-04',
				end_date: '2026-12-04',
				days_included: ['2026-12-04'],
				days_measured: ['2026-12-04'],
				days_not_measured: [],
				cleaning_versions: [13],
				method_version: 'test',
				query_ms: 1,
				counts: { classified: 1000, on_time: 400, late: 587, early: 13 },
			},
		},
	};
	const withPunctuality = (answer: unknown) => ({
		...props,
		vehicleTypes: [3],
		url: new URL(
			'https://transit.yesid.dev/stop/S1?provider=newcity&time_band=morning&route_type=3',
		),
		record: {
			...record,
			sections: record.sections.map((entry) =>
				entry.section === 'punctuality' ? { ...entry, answer } : entry,
			),
		},
	});

	it('follows the first two charts and keeps the dates and controls of the page', async () => {
		const view = render(StopEngineRecord, {
			props: withPunctuality(Promise.resolve(late)) as unknown as typeof props,
		});
		const link = view.getByRole('link', { name: 'Stop 1001 on the Record map' });
		expect(view.container.querySelector('.stop-timing-cards')?.nextElementSibling).toContainElement(
			link,
		);
		expect(Object.fromEntries(new URL(link.getAttribute('href')!, props.url).searchParams)).toEqual(
			{
				provider: 'newcity',
				frameMode: 'record',
				recordFrom: '2026-12-04',
				recordTo: '2026-12-04',
				time_band: 'morning',
				route_type: '3',
				mapLayer: 'stops',
				focus: 'stop:S1',
			},
		);
		// The share streams in after the first screen and takes the static line's place.
		expect(link).toHaveAccessibleDescription('Late arrivals here and at nearby stops');
		await vi.waitFor(() =>
			expect(link).toHaveAccessibleDescription('58.7% of arrivals here were late'),
		);
	});

	it('is absent where only a timetable is published', () => {
		const view = render(StopEngineRecord, { props: { ...props, scheduleOnly: true } });
		expect(view.container.querySelector('[data-slot="map-entry"]')).toBeNull();
	});
});
