import { render, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { RankingsRecord } from '#lib/server/engine.ts';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import Rankings from './Rankings.svelte';
import { rankingMeasures } from './rankingSelection.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/rankings?provider=newcity'), data: {} },
}));

const CITY = parseCityId('newcity');
const url = new URL('https://transit.yesid.dev/rankings?provider=newcity');
// A city on its first capture day: no Closed day, so no period and no ranking question.
const record = {
	selection: { kind: 'line' as const, measure: rankingMeasures.line[0], serviceClass: null },
	period: null,
	city: CITY,
	notTracked: false,
	answer: null,
	reference: null,
};
const dayOne = {
	title: 'No full day recorded yet',
	text: 'transitstats.ca started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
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

describe('Rankings when every line has low coverage', () => {
	const lowCoverageAnswer: RankingsRecord = {
		form: 'ranking',
		kind: 'line',
		measure: 'excess_wait_time',
		class: '3:frequent',
		available_classes: ['3:frequent'],
		ranked_count: 0,
		state: 'low_coverage',
		state_text: {
			en: 'Measured, but too little observed to rank',
			fr: 'Mesuré, mais trop peu observé pour être classé',
		},
		rows: [],
		excluded: [
			{
				id: '24',
				classes: ['3:frequent'],
				sample: 60,
				counts: { frequent_headways: 200, observed_headways: 60 },
				share_observed: 0.3,
				low_coverage: true,
				reason: 'low_coverage',
				reason_text: { en: 'Low coverage', fr: 'Faible couverture' },
			},
		],
		range_notes: {},
		coverage_note: null,
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: ['2026-11-12'],
			days_measured: ['2026-11-12'],
			days_not_measured: [],
			method_version: '4',
			cleaning_versions: [12],
			query_ms: 12,
		},
		info: [
			{
				minimum_sample: 20,
				text: {
					en: { definition: 'Excess wait time.' },
					fr: { definition: 'Temps d’attente excédentaire.' },
				},
			},
		],
	};

	it.each([
		[
			'en',
			'Measured, but too little observed to rank.',
			'Measured, but too little observed to rank',
		],
		[
			'fr',
			'Mesuré, mais trop peu observé pour être classé.',
			'Mesuré, mais trop peu observé pour être classé',
		],
	] as const)(
		'shows a clear %s sentence and low-coverage mark, never an error card',
		async (locale, sentence, label) => {
			const view = render(Rankings, {
				props: {
					locale,
					url,
					record: {
						selection: { kind: 'line', measure: 'excess_wait_time', serviceClass: null },
						period: { preset: '7-days', from: '2026-11-12', to: '2026-11-18' },
						city: CITY,
						notTracked: false,
						answer: Promise.resolve({
							kind: 'answer' as const,
							answer: lowCoverageAnswer,
							identities: { stops: {}, headsigns: {} },
						}),
						reference: null,
					},
				},
			});
			await waitFor(() => {
				expect(view.container.querySelector('[data-slot="screen-answer"]')).toHaveTextContent(
					sentence,
				);
			});
			expect(
				view.container.querySelectorAll('[data-record-state="low_coverage"]').length,
			).toBeGreaterThanOrEqual(2);
			expect(view.container.querySelector('[data-record-state="unknown"]')).toBeNull();
			expect(view.container.querySelector('[role="alert"]')).toBeNull();
			expect(view.container.querySelector('#ranking')).toHaveTextContent(label);
			expect(view.container.querySelector('[data-slot="screen-answer"]')).not.toHaveTextContent(
				/unavailable|indisponible/iu,
			);
			expect(view.container.querySelector('#ranking')).not.toHaveTextContent(
				/unavailable|indisponible/iu,
			);
		},
	);
});

describe('Rankings when no line has frequent periods', () => {
	const noFrequentAnswer: RankingsRecord = {
		form: 'ranking',
		kind: 'line',
		measure: 'excess_wait_time',
		class: 'all',
		available_classes: [],
		ranked_count: 0,
		state: 'no_frequent_periods',
		state_text: {
			en: 'No frequent periods in this selection',
			fr: 'Aucune période de service fréquent dans ce choix',
		},
		rows: [],
		excluded: [
			{
				id: '140',
				classes: ['3:regular'],
				sample: 0,
				counts: { frequent_headways: 0, observed_headways: 0 },
				reason: 'no_frequent_periods',
				reason_text: {
					en: 'No frequent periods in this selection',
					fr: 'Aucune période de service fréquent dans ce choix',
				},
			},
		],
		range_notes: {},
		coverage_note: null,
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: ['2026-11-12'],
			days_measured: ['2026-11-12'],
			days_not_measured: [],
			method_version: '4',
			cleaning_versions: [12],
			query_ms: 12,
		},
		info: [
			{
				minimum_sample: 20,
				text: {
					en: { definition: 'Excess wait time.' },
					fr: { definition: 'Temps d’attente excédentaire.' },
				},
			},
		],
	};

	it.each([
		['en', 'No frequent periods in this selection.', 'No frequent periods in this selection'],
		[
			'fr',
			'Aucune période de service fréquent dans ce choix.',
			'Aucune période de service fréquent dans ce choix',
		],
	] as const)(
		'matches the %s sentence, mark and list card without falling back to unknown',
		async (locale, sentence, label) => {
			const view = render(Rankings, {
				props: {
					locale,
					url,
					record: {
						selection: { kind: 'line', measure: 'excess_wait_time', serviceClass: null },
						period: { preset: '7-days', from: '2026-11-12', to: '2026-11-18' },
						city: CITY,
						notTracked: false,
						answer: Promise.resolve({
							kind: 'answer' as const,
							answer: noFrequentAnswer,
							identities: { stops: {}, headsigns: {} },
						}),
						reference: null,
					},
				},
			});
			await waitFor(() => {
				expect(view.container.querySelector('[data-slot="screen-answer"]')).toHaveTextContent(
					sentence,
				);
			});
			expect(
				view.container.querySelectorAll('[data-record-state="no_frequent_periods"]').length,
			).toBeGreaterThanOrEqual(2);
			expect(view.container.querySelector('[data-record-state="unknown"]')).toBeNull();
			expect(view.container.querySelector('[role="alert"]')).toBeNull();
			expect(view.container.querySelector('#ranking')).toHaveTextContent(label);
		},
	);
});

describe('Rankings when exclusions have mixed reasons on measured days', () => {
	const mixedAnswer: RankingsRecord = {
		form: 'ranking',
		kind: 'line',
		measure: 'on_time',
		class: 'all',
		available_classes: [],
		ranked_count: 0,
		rows: [],
		excluded: [
			{
				id: '10',
				classes: ['3:regular'],
				sample: 5,
				counts: {},
				reason: 'too_few_to_judge',
				reason_text: { en: 'Too few to judge', fr: 'Trop peu de données pour conclure' },
			},
			{
				id: '1',
				classes: ['1:regular'],
				sample: 0,
				counts: {},
				reason: 'no_live_data',
				reason_text: { en: 'No live data', fr: 'Aucune donnée en direct' },
			},
		],
		range_notes: {},
		coverage_note: null,
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: ['2026-11-12'],
			days_measured: ['2026-11-12'],
			days_not_measured: [],
			method_version: '4',
			cleaning_versions: [12],
			query_ms: 12,
		},
		info: [],
	};

	it.each([
		['en', 'No entries can be ranked on these dates.'],
		['fr', 'Aucun élément ne peut être classé à ces dates.'],
	] as const)(
		'gives a plain %s reason with Not measured instead of falling back to Unknown',
		async (locale, sentence) => {
			const view = render(Rankings, {
				props: {
					locale,
					url,
					record: {
						selection: { kind: 'line', measure: 'on_time', serviceClass: null },
						period: { preset: '7-days', from: '2026-11-12', to: '2026-11-18' },
						city: CITY,
						notTracked: false,
						answer: Promise.resolve({
							kind: 'answer' as const,
							answer: mixedAnswer,
							identities: { stops: {}, headsigns: {} },
						}),
						reference: null,
					},
				},
			});
			await waitFor(() => {
				expect(view.container.querySelector('#ranking')).toHaveTextContent(sentence);
			});
			expect(view.container.querySelector('[data-record-state="unknown"]')).toBeNull();
			expect(view.container.querySelector('[data-record-state="not_measured"]')).not.toBeNull();
			expect(view.container.textContent).not.toMatch(/\b(?:Unknown|Inconnu)\b/);
		},
	);
});

describe('Rankings that leave out low-coverage days', () => {
	const week = ['12', '13', '14', '15', '16', '17', '18'].map((day) => `2026-11-${day}`);
	const answer = (
		rows: RankingsRecord['rows'],
		included: string[],
		excluded: string[],
	): RankingsRecord => ({
		form: 'ranking',
		kind: 'stop',
		measure: 'late',
		class: null,
		available_classes: [],
		ranked_count: rows.length,
		rows,
		excluded: [],
		range_notes: {},
		coverage_note: null,
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: included,
			// Every measured day of the period, also the days a day filter leaves aside.
			days_measured: week,
			days_not_measured: [],
			days_excluded_low_coverage: excluded,
			method_version: 'punctuality-v3',
			cleaning_versions: [12],
			query_ms: 12,
		},
		info: [
			{
				minimum_sample: 30,
				text: { en: { definition: 'Late stops.' }, fr: { definition: 'Arrêts en retard.' } },
			},
		],
	});
	const row: RankingsRecord['rows'][number] = {
		id: 's1',
		classes: [],
		rank: 1,
		value: 0.333,
		sample: 60,
		counts: { late: 20, classified: 60, scheduled: 60 },
		range: { lower: 0.23, upper: 0.46, method: 'wilson_95' },
	};

	it.each([
		[
			'en',
			[row],
			week.slice(1),
			week.slice(0, 1),
			'1 day excluded (under 25% of scheduled stops observed).',
			'1 stop with enough to judge · 6 days',
		],
		[
			'fr',
			[row],
			['2026-11-14'],
			['2026-11-15'],
			'1 jour exclu (moins de 25\u00a0% des passages prévus observés).',
			'1 arrêt avec assez de données pour conclure · 1 jour',
		],
		[
			'en',
			[],
			[],
			['2026-11-14', '2026-11-15'],
			'2 days excluded (under 25% of scheduled stops observed).',
			'0 stops with enough to judge · 0 days',
		],
	] as const)('says so and counts only the days ranked (%s, %j)', async (...given) => {
		const [locale, rows, included, excluded, notice, counted] = given;
		const view = render(Rankings, {
			props: {
				locale,
				url,
				record: {
					selection: { kind: 'stop', measure: 'late', serviceClass: null },
					period: { preset: null, from: '2026-11-12', to: '2026-11-18' },
					city: CITY,
					notTracked: false,
					answer: Promise.resolve({
						kind: 'answer' as const,
						answer: answer([...rows], [...included], [...excluded]),
						identities: { stops: {}, headsigns: {} },
					}),
					reference: null,
				},
			},
		});
		await waitFor(() =>
			expect(
				view.container.querySelector('[data-slot="screen-answer"] [role="status"]')?.textContent,
			).toContain(notice),
		);
		expect(view.container.textContent).toContain(counted);
	});
});
