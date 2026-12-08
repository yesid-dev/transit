import { render, within } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import AgencyCapabilitiesList from './AgencyCapabilitiesList.svelte';

const provider = {
	inputs: {
		vehicle_positions: true,
		trip_updates: true,
		i3_alerts: false,
		service_alerts: false,
		occupancy: false,
	},
	lines_without_live_data: [{ route_types: [4], route_ids: [] }],
	live_source_lag_seconds: 30,
};

describe('AgencyCapabilitiesList', () => {
	it('lists every question with a word for its state, closed by default', () => {
		const view = render(AgencyCapabilitiesList, {
			props: { provider, locale: 'en', title: 'What this agency publishes' },
		});
		const details = view.container.querySelector('details')!;
		expect(details.open).toBe(false);
		expect(details.querySelector('summary')).toHaveTextContent(
			'What this agency publishes · 2 of 5 published',
		);
		const items = within(details).getAllByRole('listitem');
		expect(items.map((item) => item.dataset.state)).toEqual([
			'published',
			'published',
			'not_published',
			'not_published',
			'partial',
		]);
		expect(items[0]).toHaveTextContent('Vehicle positions: Published');
		expect(items[0]).toHaveTextContent('The source runs about 30 s behind real time.');
		expect(items[4]).toHaveTextContent('Schedule only: Ferry.');
	});

	it('speaks French with the French colon spacing', () => {
		const view = render(AgencyCapabilitiesList, {
			props: { provider, locale: 'fr', title: 'Ce que publie cette société' },
		});
		const summary = view.container.querySelector('summary')!;
		expect(summary).toHaveTextContent('Ce que publie cette société · 2 sur 5 publiés');
		const [, , alerts, , lines] = within(view.container).getAllByRole('listitem');
		expect(alerts?.textContent).toContain('Avis de service\u00a0:');
		expect(alerts).toHaveTextContent('Non publié');
		expect(lines?.textContent).toContain('Horaire seulement\u00a0: Traversier.');
		// Native list-item disclosure marker is preserved (no inline-flex override).
		expect(summary.className).not.toContain('inline-flex');
	});

	it('uses singular French agreement for 0 or 1 published item', () => {
		const one = render(AgencyCapabilitiesList, {
			props: {
				provider: {
					inputs: {
						vehicle_positions: true,
						trip_updates: false,
						i3_alerts: false,
						service_alerts: false,
						occupancy: false,
					},
					lines_without_live_data: [{ route_types: [1], route_ids: [] }],
				},
				locale: 'fr',
				title: 'Ce que publie cette société',
			},
		});
		expect(one.container.querySelector('summary')).toHaveTextContent('1 sur 5 publié');
		expect(one.container.querySelector('summary')?.textContent).not.toContain('publiés');
	});
});
