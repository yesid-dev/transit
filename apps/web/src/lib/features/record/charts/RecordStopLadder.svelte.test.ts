import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import RecordStopLadder from './RecordStopLadder.svelte';

describe('RecordStopLadder', () => {
	it.each([
		['en', 'Scheduled timing point'],
		['fr', 'Point de régulation prévu à l’horaire'],
	] as const)(
		'exposes timing-point status in keyboard readings for timing points only (%s)',
		async (locale, timingPointLabel) => {
			const view = render(RecordStopLadder, {
				props: {
					locale,
					label: 'Stops',
					columns: { stop: 'Stop', value: 'Median delay' },
					max: 300,
					stops: [
						{
							id: 'first/0',
							name: 'First stop',
							value: 30,
							valueLabel: '30 s late',
							timepoint: true,
							sample: '100 stop arrivals',
						},
						{
							id: 'second/1',
							name: 'Second stop',
							value: 180,
							valueLabel: '3 min late',
							timepoint: false,
							sample: '90 stop arrivals',
						},
					],
				},
			});

			const details = view.container.querySelector<HTMLElement>('[data-chart-details]')!;
			expect(details).not.toBeNull();

			// Navigate to the first stop (timing point) via keyboard.
			await fireEvent.keyDown(details, { key: 'Home' });
			const firstTipId = details.getAttribute('aria-describedby');
			expect(firstTipId).toBeTruthy();
			const tooltip = document.getElementById(firstTipId!)!;
			expect(tooltip.textContent).toContain('First stop');
			expect(tooltip.textContent).toContain(timingPointLabel);

			// Move to the second stop (regular stop): timing-point label must not appear.
			await fireEvent.keyDown(details, { key: 'ArrowDown' });
			expect(tooltip.textContent).toContain('Second stop');
			expect(tooltip.textContent).not.toContain(timingPointLabel);
		},
	);
});
