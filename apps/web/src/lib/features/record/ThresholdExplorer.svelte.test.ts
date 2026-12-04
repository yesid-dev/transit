import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import type { DelayDistribution } from '#lib/server/engine.ts';
import ThresholdExplorer from './ThresholdExplorer.svelte';

function makeDistribution(cancelled: number | null = 25): DelayDistribution {
	const countsByEdge: Record<number, number> = {
		[-120]: 10, // early at -1
		[-60]: 15, // on time at -1, early at 0
		[0]: 45, // on time at -1..+5 and 0..+3
		[180]: 10, // on time at +5, late at +3
		[300]: 20, // late at +5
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
		await fireEvent.click(trigger);

		expect(screen.getByText('70.0%')).toBeTruthy();

		// Tighten late limit to +3 min: on-time drops from 70 to 60 out of 100 (60.0%).
		await fireEvent.click(screen.getByRole('radio', { name: '3 minutes late' }));
		expect(screen.getByText('60.0%')).toBeTruthy();
		expect(screen.getByText(/-10\.0 percentage points vs\. Transit standard/)).toBeTruthy();

		// Include 25 cancelled stops in denominator: 60 / 125 = 48.0%.
		const cancelledSwitch = screen.getByRole('switch', {
			name: /Count cancelled stops as not on time/i,
		});
		await fireEvent.click(cancelledSwitch);
		expect(screen.getByText('48.0%')).toBeTruthy();
		expect(screen.getByText('Cancelled trips')).toBeTruthy();

		// Reset restores 70.0% and hides reset button.
		const reset = screen.getByRole('button', { name: /Reset to Transit standard/i });
		await fireEvent.click(reset);
		expect(screen.getByText('70.0%')).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Reset to Transit standard/i })).toBeNull();
	});

	it('disables the cancelled toggle and explains unknown state when cancelled count is absent', async () => {
		render(ThresholdExplorer, {
			props: {
				distribution: makeDistribution(null),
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
		expect(
			screen.getByText('Le nombre de passages annulés est inconnu pour ce choix.'),
		).toBeTruthy();
	});
});
