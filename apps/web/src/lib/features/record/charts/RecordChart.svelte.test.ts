import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import type { RecordSeries } from '#lib/server/engine.ts';
import RecordChart from './RecordChart.svelte';

function trendSeries(startDate: string, endDate: string, measured: boolean): RecordSeries {
	const days: string[] = [];
	for (
		let time = Date.parse(`${startDate}T00:00:00Z`);
		time <= Date.parse(`${endDate}T00:00:00Z`);
		time += 86_400_000
	) {
		days.push(new Date(time).toISOString().slice(0, 10));
	}
	const counts: Record<string, number | null> = measured ? { classified: 100, on_time: 80 } : {};
	return {
		form: 'series',
		state: measured ? 'measured' : 'not_measured',
		state_text: measured
			? { en: 'Measured', fr: 'Mesuré' }
			: { en: 'Not measured', fr: 'Non mesuré' },
		coverage_note: null,
		evidence: {
			start_date: startDate,
			end_date: endDate,
			days_measured: measured ? days : [],
			days_included: measured ? days : [],
			days_not_measured: measured ? [] : days,
			method_version: 'punctuality-v2',
			cleaning_versions: [6],
			query_ms: 4,
		},
		cells: days.map((day) => ({
			key: { day },
			state: measured ? 'measured' : 'not_measured',
			state_text: measured
				? { en: 'Measured', fr: 'Mesuré' }
				: { en: 'Not measured', fr: 'Non mesuré' },
			value: { on_time: measured ? 0.8 : null },
			evidence: {
				counts,
				days_included: [day],
			},
		})),
	};
}

describe('RecordChart trend grouping', () => {
	it('shows StateMark and hides bucket choices for an empty 21+ day trend in chart mode', async () => {
		const empty = trendSeries('2026-11-01', '2026-11-28', false);
		const view = render(RecordChart, {
			props: {
				id: 'empty-trend',
				title: 'On-time share by day',
				locale: 'en',
				input: { kind: 'trend', answer: empty },
			},
		});

		expect(view.container.querySelector('[data-record-state="not_measured"]')).not.toBeNull();
		expect(view.queryByRole('radiogroup', { name: 'Trend grouping' })).toBeNull();
		expect(view.container.querySelector('[data-slot="chart-frame"]')).toBeNull();

		await view.rerender({
			id: 'empty-trend',
			title: 'On-time share by day',
			locale: 'en',
			table: true,
			input: { kind: 'trend', answer: empty },
		});
		expect(view.getByRole('radiogroup', { name: 'Trend grouping' })).toBeTruthy();
	});

	it('resets a stale weekly bucket back to daily when the period shortens and returns', async () => {
		const long = trendSeries('2026-11-01', '2026-11-28', true);
		const short = trendSeries('2026-11-08', '2026-11-14', true);
		const view = render(RecordChart, {
			props: {
				id: 'bucket-reset',
				title: 'On-time share by day',
				locale: 'en',
				input: { kind: 'trend', answer: long },
			},
		});

		const weekly = view.getByRole('radio', { name: 'Week by week' });
		await fireEvent.click(weekly);
		expect(weekly.getAttribute('aria-checked')).toBe('true');

		// Shortening to 7 days removes the bucket toggle and resets selectedBucket to 'day'.
		await view.rerender({
			id: 'bucket-reset',
			title: 'On-time share by day',
			locale: 'en',
			input: { kind: 'trend', answer: short },
		});
		expect(view.queryByRole('radiogroup', { name: 'Trend grouping' })).toBeNull();

		// Returning to 28 days starts fresh on 'Day by day', not stale 'Week by week'.
		await view.rerender({
			id: 'bucket-reset',
			title: 'On-time share by day',
			locale: 'en',
			input: { kind: 'trend', answer: long },
		});
		expect(view.getByRole('radio', { name: 'Day by day' }).getAttribute('aria-checked')).toBe(
			'true',
		);
		expect(view.getByRole('radio', { name: 'Week by week' }).getAttribute('aria-checked')).toBe(
			'false',
		);
	});

	it('places timing-point labels on the stop row header and keeps delay cells numeric', () => {
		const stops: RecordSeries = {
			form: 'series',
			state: 'measured',
			state_text: { en: 'Measured', fr: 'Mesuré' },
			coverage_note: null,
			evidence: {
				start_date: '2026-11-08',
				end_date: '2026-11-14',
				days_measured: ['2026-11-08'],
				days_included: ['2026-11-08'],
				days_not_measured: [],
				method_version: 'punctuality-v2',
				cleaning_versions: [6],
				query_ms: 4,
			},
			cells: [
				{
					key: { stop: 'S1', stop_sequence: 1 },
					state: 'measured',
					state_text: { en: 'Measured', fr: 'Mesuré' },
					value: { median_delay: 37.5 },
					evidence: {
						counts: { classified: 100 },
						days_included: ['2026-11-08'],
						timepoint: true,
					},
				},
				{
					key: { stop: 'S2', stop_sequence: 2 },
					state: 'measured',
					state_text: { en: 'Measured', fr: 'Mesuré' },
					value: { median_delay: 337.5 },
					evidence: {
						counts: { classified: 100 },
						days_included: ['2026-11-08'],
						timepoint: false,
					},
				},
			],
		};
		const view = render(RecordChart, {
			props: {
				id: 'ladder-table',
				title: 'Delay along the line',
				locale: 'en',
				table: true,
				input: {
					kind: 'ladder',
					answer: stops,
					stop: (id) => ({ name: id === 'S1' ? 'First stop' : 'Second stop' }),
				},
			},
		});

		const tables = [...view.container.querySelectorAll('table')];
		const desktopHeaders = [...tables[0]!.querySelectorAll('tbody th[scope="row"]')].map((cell) =>
			cell.textContent?.replace(/\s+/g, ' ').trim(),
		);
		const delayCells = [...tables[0]!.querySelectorAll('tbody td')].map((cell) =>
			cell.textContent?.trim(),
		);
		const phoneRows = [...tables[1]!.querySelectorAll('tbody th[scope="row"]')].map((cell) =>
			cell.textContent?.replace(/\s+/g, ' ').trim(),
		);
		expect(desktopHeaders).toEqual(['First stop Scheduled timing point', 'Second stop']);
		expect(delayCells).toEqual(['0.5 min late', '5.5 min late']);
		expect(phoneRows).toEqual([
			'First stop 0.5 min late Scheduled timing point',
			'Second stop 5.5 min late',
		]);
	});

	it('draws a visible horizontal reference mark when only one day in a multi-day trend is measured', () => {
		const lineSeries: RecordSeries = {
			...trendSeries('2026-12-05', '2026-12-06', true),
			cells: [
				{
					key: { day: '2026-12-05' },
					state: 'not_measured',
					state_text: { en: 'Not measured', fr: 'Non mesuré' },
					value: { on_time: null },
					evidence: { counts: {}, days_included: [] },
				},
				{
					key: { day: '2026-12-06' },
					state: 'measured',
					state_text: { en: 'Measured', fr: 'Mesuré' },
					value: { on_time: 0.332 },
					evidence: { counts: { classified: 13092, on_time: 4344 }, days_included: ['2026-12-06'] },
				},
			],
		};
		const networkSeries: RecordSeries = {
			...lineSeries,
			cells: [
				lineSeries.cells[0]!,
				{
					...lineSeries.cells[1]!,
					value: { on_time: 0.518 },
					evidence: {
						counts: { classified: 50000, on_time: 25900 },
						days_included: ['2026-12-06'],
					},
				},
			],
		};

		const view = render(RecordChart, {
			props: {
				id: 'single-measured-day-trend',
				title: 'Day by day',
				locale: 'en',
				input: { kind: 'trend', answer: lineSeries, network: networkSeries },
			},
		});

		const legend = view.container.querySelector('[data-slot="chart-legend"]');
		expect(legend?.textContent).toContain('Network');
		const refSeries = view.container.querySelector(
			'[data-slot="chart-line-series"][data-reference="true"]',
		);
		expect(refSeries).not.toBeNull();
		const polyline = refSeries!.querySelector('polyline');
		expect(polyline).not.toBeNull();
		const vertices = (polyline!.getAttribute('points') ?? '').trim().split(/\s+/);
		expect(vertices.length).toBe(2);
		expect(vertices[0]).not.toBe(vertices[1]);
	});
});
