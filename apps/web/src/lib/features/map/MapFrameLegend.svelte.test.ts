import { fireEvent, render, within } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import MapFrameLegend from './MapFrameLegend.svelte';

it.each([
	['en', true, /Rail: schedule only/],
	['fr', true, /horaire seulement/],
	['en', false, null],
	['fr', false, null],
] as const)('%s legend with schedule-only lines %s', (locale, scheduleOnlyLines, rail) => {
	const { container } = render(MapFrameLegend, {
		props: { locale, layer: 'live', colourBy: 'status', staleCutoffS: 600, scheduleOnlyLines },
	});
	const text = container.textContent ?? '';
	if (rail) expect(text).toMatch(rail);
	else expect(text).not.toMatch(/Rail|horaire seulement/);
	expect(text).toMatch(locale === 'fr' ? /Sélection/ : /Selected/);
	expect(text).toContain(locale === 'fr' ? 'En avance (violet)' : 'Early (violet)');
	expect(container.querySelector('.severity-ramp')).toBeNull();
});

it.each(['en', 'fr'] as const)(
	'%s Record legend always keys all five ramp steps and unmeasured states with no zoom cap banner',
	(locale) => {
		const fr = locale === 'fr';
		const props = { locale, layer: 'clear-run', colourBy: 'status', staleCutoffS: 600 } as const;
		const all = render(MapFrameLegend, { props });
		expect(all.container.querySelector('[data-record-cap-legend-note]')).toBeNull();
		expect(all.container.querySelector('.severity-ramp')).toHaveAttribute('aria-hidden', 'true');
		expect(all.container.querySelectorAll('[data-record-step]')).toHaveLength(5);
		expect(all.container.textContent).toContain(
			fr
				? 'Temps perdu entre deux arrêts, par rapport aux passages les plus rapides'
				: 'Time lost between two stops, against the fastest passes',
		);
		expect(all.container.textContent).toContain(fr ? 'Trop peu pour juger' : 'Too few to judge');
		expect(all.container.textContent).toContain(fr ? 'Non mesuré' : 'Not measured');
		expect(all.container.textContent).toContain(fr ? 'Aucune donnée en direct' : 'No live data');
		all.unmount();

		const speedLegend = render(MapFrameLegend, {
			props: { locale, layer: 'speed', colourBy: 'status', staleCutoffS: 600, threeD: true },
		});
		expect(speedLegend.container.textContent).toContain('km/h');
		expect(speedLegend.container.querySelector('[data-corridor-height-note]')).toHaveTextContent(
			fr ? 'vitesse des véhicules est lente' : 'slower vehicle speed',
		);
		speedLegend.unmount();

		const stopThreeD = render(MapFrameLegend, {
			props: { locale, layer: 'stops', colourBy: 'status', staleCutoffS: 600, threeD: true },
		});
		expect(stopThreeD.container.querySelector('[data-corridor-height-note]')).toHaveTextContent(
			fr ? 'part en retard est grande' : 'higher late share',
		);
	},
);

it.each([
	['en', 'Legend'],
	['fr', 'Légende'],
] as const)(
	'%s desktop legend is a rail card like every other control and collapses',
	async (locale, name) => {
		// The card remembers a closed state; each case starts from a fresh reader.
		localStorage.removeItem('transit:map-legend-open');
		const { container } = render(MapFrameLegend, {
			props: { locale, layer: 'stops', colourBy: 'status', staleCutoffS: 600, collapsible: true },
		});
		const groups = within(container).getAllByRole('group', { name });
		// One named group: the card itself.
		expect(groups).toHaveLength(1);
		const card = groups[0]!;
		expect(card).toHaveAttribute('data-slot', 'controls-rail');
		expect(card).toHaveAttribute('data-map-legend', 'desktop');
		// The card's own label names it once; the key does not repeat the title.
		expect(container.querySelectorAll('.map-legend-title')).toHaveLength(0);
		const toggle = within(card).getByRole('button', { name });
		expect(toggle).toHaveAttribute('aria-expanded', 'true');
		expect(within(card).getAllByRole('list').length).toBeGreaterThan(0);
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		expect(within(card).queryAllByRole('list')).toHaveLength(0);
		expect(card.querySelector('.severity-ramp')).toBeNull();
	},
);

it('phone legend keeps its own card with its title', () => {
	const { container } = render(MapFrameLegend, {
		props: { locale: 'en', layer: 'live', colourBy: 'status', staleCutoffS: 600 },
	});
	expect(container.querySelector('[data-map-legend="phone"]')).not.toBeNull();
	expect(container.querySelector('[data-slot="controls-rail"]')).toBeNull();
	expect(container.querySelector('.map-legend-title')).toHaveTextContent('Legend');
});

it('remembers a closed desktop legend across a remount', async () => {
	localStorage.removeItem('transit:map-legend-open');
	const props = {
		locale: 'en',
		layer: 'live',
		colourBy: 'status',
		staleCutoffS: 600,
		collapsible: true,
	} as const;
	const first = render(MapFrameLegend, { props });
	await fireEvent.click(
		within(within(first.container).getByRole('group', { name: 'Legend' })).getByRole('button', {
			name: 'Legend',
		}),
	);
	expect(localStorage.getItem('transit:map-legend-open')).toBe('false');
	// A legend without colour steps is still one group named Legend.
	expect(within(first.container).getAllByRole('group', { name: 'Legend' })).toHaveLength(1);
	first.unmount();

	const second = render(MapFrameLegend, { props });
	const toggle = within(within(second.container).getByRole('group', { name: 'Legend' })).getByRole(
		'button',
		{
			name: 'Legend',
		},
	);
	await vi.waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
	await fireEvent.click(toggle);
	expect(localStorage.getItem('transit:map-legend-open')).toBe('true');
	localStorage.removeItem('transit:map-legend-open');
});
