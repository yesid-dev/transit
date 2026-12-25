import { fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelayDistribution } from '#lib/server/engine.ts';
import ThresholdExplorer from './ThresholdExplorer.svelte';
import ThresholdExplorerScreenHarness from './ThresholdExplorerScreenHarness.svelte';

function makeDistribution(cancelled: number | null = 25): DelayDistribution {
	const countsByEdge: Record<number, number> = {
		[-120]: 10,
		[-60]: 15,
		[0]: 45,
		[180]: 10,
		[300]: 20,
	};
	const cells: DelayDistribution['cells'] = [];
	for (let edge = -360; edge <= 900; edge += 60) {
		const count = countsByEdge[edge] ?? 0;
		const nextEdge = edge + 60;
		const lower = edge === 300 ? 301 : edge;
		const upper = nextEdge === 300 ? 300 : nextEdge - 1;
		cells.push({
			key: {
				min_seconds: edge < -300 ? null : lower,
				max_seconds: edge === 900 ? null : upper,
				band: edge < -60 ? 'early' : edge < 300 ? 'on_time' : 'late',
			},
			value: { delay_distribution: count / 100, stop_events: count },
			state: 'measured',
			state_text: { en: 'Measured', fr: 'Mesuré' },
			evidence: {
				counts: { stop_events: count },
				excluded: {},
				days_included: ['2026-11-20'],
			},
		});
	}
	return {
		form: 'distribution',
		measure: 'delay_distribution',
		group: 'delay_minute',
		state: 'measured',
		state_text: { en: 'Measured', fr: 'Mesuré' },
		coverage_note: null,
		cells,
		evidence: {
			start_date: '2026-11-20',
			end_date: '2026-11-26',
			days_included: ['2026-11-20'],
			days_measured: ['2026-11-20'],
			days_not_measured: [],
			method_version: 'punctuality-v3',
			cleaning_versions: [12],
			query_ms: 12,
			counts: { classified: 100, scheduled: 125 },
			excluded: cancelled === null ? {} : { cancelled },
		},
	};
}

describe('ThresholdExplorer', () => {
	it('recomputes shares when late limit and cancelled toggle change, and resets cleanly', async () => {
		render(ThresholdExplorer, {
			props: {
				distribution: makeDistribution(25),
				locale: 'en',
			},
		});

		const trigger = screen.getByRole('button', { name: /Test other on-time thresholds/i });
		expect(document.querySelectorAll('[data-slot="status-mark"]')).toHaveLength(0);
		await fireEvent.click(trigger);

		expect(screen.getByText('70.0%')).toBeTruthy();

		// Tighten late limit to under 3 min: on-time drops from 70 to 60 out of 100 (60.0%).
		await fireEvent.click(screen.getByRole('radio', { name: 'under 3 minutes late' }));
		expect(screen.getByText('60.0%')).toBeTruthy();
		expect(
			screen.getByText(/-10\.0 percentage points vs\. the transitstats\.ca standard/),
		).toBeTruthy();

		// Include 25 cancelled stops in denominator: 60 / 125 = 48.0%.
		const cancelledSwitch = screen.getByRole('switch', {
			name: /Count cancelled stops as not on time/i,
		});
		await fireEvent.click(cancelledSwitch);
		expect(screen.getByText('48.0%')).toBeTruthy();
		expect(screen.getByText('Cancelled stops')).toBeTruthy();
		expect(screen.getByText('60 of 125 stops (recorded + cancelled)')).toBeTruthy();

		// Reset restores 70.0% and hides reset button.
		const reset = screen.getByRole('button', { name: /Reset to the transitstats\.ca standard/i });
		await fireEvent.click(reset);
		expect(screen.getByText('70.0%')).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: /Reset to the transitstats\.ca standard/i }),
		).toBeNull();
	});

	it('disables the cancelled toggle, keeps selection state visible, and explains unknown state', async () => {
		render(ThresholdExplorer, {
			props: {
				distribution: makeDistribution(null),
				selection: { earlyMinutes: -1, lateMinutes: 5, includeCancelled: true },
				locale: 'fr',
			},
		});

		await fireEvent.click(
			screen.getByRole('button', { name: /Tester d’autres seuils de ponctualité/i }),
		);
		const cancelledSwitch = screen.getByRole('switch', {
			name: /Compter les arrêts annulés comme non à l’heure/i,
		});
		expect((cancelledSwitch as HTMLButtonElement).disabled).toBe(true);
		expect(cancelledSwitch.getAttribute('aria-checked')).toBe('true');
		expect(
			screen.getByText(
				'Le nombre d’arrêts annulés est inconnu pour ce choix et n’est donc pas inclus.',
			),
		).toBeTruthy();
		expect(
			screen.getByRole('button', { name: /Revenir au standard de transitstats\.ca/i }),
		).toBeTruthy();
	});
});

describe('ThresholdExplorer on a screen that does not draw the delay bands', () => {
	const query = {
		screen: 'line',
		city: 'demo',
		id: 'L1',
		from: '2026-11-20',
		to: '2026-11-26',
		page: 'direction=1',
	} as const;
	const answer = (distribution: DelayDistribution) =>
		Response.json({ delayDistribution: { kind: 'answer', answer: distribution } });
	const asked = (fetcher: { mock: { calls: unknown[][] } }) =>
		fetcher.mock.calls.map(([url]) => {
			const { pathname, searchParams } = new URL(String(url), location.origin);
			return `${pathname}?${searchParams}`;
		});

	afterEach(() => vi.unstubAllGlobals());

	it('asks for the bands only when opened, once, with the page’s own cut', async () => {
		const fetcher = vi.fn(async (_url: string) => answer(makeDistribution(25)));
		vi.stubGlobal('fetch', fetcher);
		render(ThresholdExplorerScreenHarness, { record: { period: 'week' }, query });

		const trigger = screen.getByRole('button', { name: /Test other on-time thresholds/i });
		expect(fetcher).not.toHaveBeenCalled();

		await fireEvent.click(trigger);
		expect(await screen.findByText('70.0%')).toBeTruthy();
		expect(asked(fetcher)).toEqual([
			'/api/record-recovery?screen=line&city=demo&from=2026-11-20&to=2026-11-26&readings=delayDistribution&id=L1&page=direction%3D1',
		]);

		await fireEvent.click(screen.getByRole('radio', { name: 'under 3 minutes late' }));
		expect(screen.getByText('60.0%')).toBeTruthy();

		// Closing and opening again keeps the answer: nothing is asked twice.
		await fireEvent.click(trigger);
		await fireEvent.click(trigger);
		expect(screen.getByText('60.0%')).toBeTruthy();
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it('says the record is busy and asks again on Try again', async () => {
		const fetcher = vi
			.fn(async (_url: string) => answer(makeDistribution(25)))
			.mockResolvedValueOnce(Response.json({ delayDistribution: { kind: 'busy' } }));
		vi.stubGlobal('fetch', fetcher);
		render(ThresholdExplorerScreenHarness, { record: { period: 'week' }, query });

		await fireEvent.click(screen.getByRole('button', { name: /Test other on-time thresholds/i }));
		expect(await screen.findByText('The record is busy right now.')).toBeTruthy();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByText('70.0%')).toBeTruthy();
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('names too few arrivals instead of drawing an empty split', async () => {
		const empty = { ...makeDistribution(null), state: 'not_measured' as const, cells: [] };
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(empty)),
		);
		render(ThresholdExplorerScreenHarness, { record: { period: 'week' }, query, locale: 'fr' });

		await fireEvent.click(
			screen.getByRole('button', { name: /Tester d’autres seuils de ponctualité/i }),
		);
		expect(
			await screen.findByText(
				'Trop peu de passages ont été observés dans ce choix pour tester d’autres seuils.',
			),
		).toBeTruthy();
		expect(screen.queryByRole('radio')).toBeNull();
	});

	it('asks again for a new cut while open', async () => {
		const fetcher = vi.fn(async (_url: string) => answer(makeDistribution(25)));
		vi.stubGlobal('fetch', fetcher);
		const view = render(ThresholdExplorerScreenHarness, { record: { period: 'week' }, query });

		await fireEvent.click(screen.getByRole('button', { name: /Test other on-time thresholds/i }));
		await screen.findByText('70.0%');
		await view.rerender({ record: { period: 'month' }, query: { ...query, from: '2026-10-27' } });
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
		expect(asked(fetcher)[1]).toContain('from=2026-10-27');
		expect(await screen.findByText('70.0%')).toBeTruthy();
	});

	it('renders as its own card without a leading divider when card is set', () => {
		const { container } = render(ThresholdExplorer, {
			props: { distribution: makeDistribution(25), locale: 'en', card: true, id: 'thresholds' },
		});
		expect(container.querySelector('#thresholds [data-slot="record-card"]')).not.toBeNull();
		expect(container.querySelector('[data-slot="separator"]')).toBeNull();
	});

	it('is not offered off a screen that can ask for it', () => {
		const fetcher = vi.fn();
		vi.stubGlobal('fetch', fetcher);
		render(ThresholdExplorer, { props: { locale: 'en' } });
		expect(screen.queryByRole('button', { name: /Test other on-time thresholds/i })).toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});
});
