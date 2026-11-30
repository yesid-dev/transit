import { render } from '@testing-library/svelte';
import { expect, it } from 'vitest';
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
	expect(container.querySelector('.good-to-bad-ramp')).toBeNull();
});

it.each(['en', 'fr'] as const)(
	'%s Record legend always keys all five ramp steps and unmeasured states with no zoom cap banner',
	(locale) => {
		const fr = locale === 'fr';
		const props = { locale, layer: 'clear-run', colourBy: 'status', staleCutoffS: 600 } as const;
		const all = render(MapFrameLegend, { props });
		expect(all.container.querySelector('[data-record-cap-legend-note]')).toBeNull();
		expect(all.container.querySelector('.good-to-bad-ramp')).toHaveAttribute('aria-hidden', 'true');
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
