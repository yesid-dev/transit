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
});
