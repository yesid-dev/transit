import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import MapInView from './MapInView.svelte';
import type { MapReportModel } from './mapReports';
import { liveModeUnavailableNotice } from '#lib/site/providerCapabilities.ts';

afterEach(cleanup);

const stm = {
	labels: { en: { operator: 'STM' }, fr: { operator: 'STM' } },
	inputs: { vehicle_positions: true },
	lines_without_live_data: [{ route_types: [1], route_ids: [] }],
};

// No vehicle of the chosen type is in view, because none is published.
const empty = {
	kind: 'ready',
	model: {
		providerId: 'stm',
		providerName: 'STM',
		rows: [],
		inViewCount: 0,
		sourceHealth: null,
	} as unknown as MapReportModel,
} as const;

function show(locale: 'en' | 'fr', routeType: number) {
	return render(MapInView, {
		props: {
			view: empty,
			locale,
			line: (id: string) => id,
			headsign: () => null,
			onselect: () => {},
			modeNotice: liveModeUnavailableNotice(stm, routeType, locale),
		},
	});
}

it.each([
	[
		'en',
		'Metro: real-time not available',
		'STM does not publish real-time data for this vehicle type',
	],
	[
		'fr',
		'Métro : temps réel non disponible',
		'STM ne publie pas de données temps réel pour ce type de véhicule',
	],
] as const)(
	'says the agency publishes no real-time data for the type instead of zero vehicles (%s)',
	(locale, short, long) => {
		const view = show(locale, 1);
		const notice = screen.getByRole('status');
		expect(notice).toHaveTextContent(short);
		expect(notice).toHaveTextContent(long);
		expect(view.container.querySelector('[data-slot="map-in-view-count"]')).toBeNull();
		expect(screen.queryByText(/No vehicles in view|Aucun véhicule en vue/)).toBeNull();
	},
);

it('keeps the in-view count for a type with live data', () => {
	const view = show('en', 3);
	expect(view.container.querySelector('[data-live-mode-notice]')).toBeNull();
	expect(view.container.querySelector('[data-slot="map-in-view-count"]')).toHaveTextContent('0');
	expect(screen.getByText('No vehicles in view.')).toBeInTheDocument();
});
