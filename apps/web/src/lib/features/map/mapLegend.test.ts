import { describe, expect, it } from 'vitest';
import { STATUS_CODES } from '#lib/schemas/types.ts';
import { mapLegend, railLegendName, recordLayerTitle } from './mapLegend';

describe('mapLegend', () => {
	it.each([
		['en', ['Early', 'On time', 'Late', 'Delay unknown']],
		['fr', ['En avance', 'À l’heure', 'En retard', 'Retard inconnu']],
	] as const)('names each vehicle status the map colours (%s)', (locale, labels) => {
		const legend = mapLegend(locale, { colourBy: 'status' });
		expect(legend.rows).toEqual(
			STATUS_CODES.map((code, index) => ({ code, label: labels[index] })),
		);
		expect(legend.note).toBeNull();
	});

	it.each([
		['en', 'Zoom in to see each vehicle’s crowding badge.'],
		['fr', 'Zoomez pour voir le symbole d’occupation.'],
	] as const)(
		'adds the crowding note when the map is coloured by crowding (%s)',
		(locale, note) => {
			expect(mapLegend(locale, { colourBy: 'occupancy' }).note).toBe(note);
		},
	);
});

describe('rail legend name', () => {
	const provider = { lines_without_live_data: [{ route_ids: ['schedule-only'], route_types: [] }] };

	it.each([
		[0, 'light rail', 'train léger'],
		[1, 'métro', 'métro'],
		[2, 'train', 'train'],
	] as const)('labels GTFS route type %s in both languages', (type, english, french) => {
		const routes = [
			{ id: 'schedule-only', type },
			{ id: 'live', type: 1 },
		];
		expect(railLegendName('en', provider, routes)).toBe(english);
		expect(railLegendName('fr', provider, routes)).toBe(french);
	});

	it('leaves out the name when types are mixed, unknown or absent', () => {
		const mixed = { lines_without_live_data: [{ route_ids: [], route_types: [0, 1] }] };
		expect(
			railLegendName('en', mixed, [
				{ id: 'a', type: 0 },
				{ id: 'b', type: 1 },
			]),
		).toBeUndefined();
		expect(railLegendName('en', provider, [{ id: 'schedule-only', type: 99 }])).toBeUndefined();
		expect(railLegendName('en', provider, [{ id: 'schedule-only' }])).toBeUndefined();
		expect(railLegendName('en', provider, [{ id: 'live', type: 1 }])).toBeUndefined();
	});
});

describe('Record layer titles', () => {
	it('says how each Record layer differs, in both languages', () => {
		expect(recordLayerTitle('corridors', 'en')).toBe(
			'Time lost between two stops, against the timetable',
		);
		expect(recordLayerTitle('clear-run', 'en')).toBe(
			'Time lost between two stops, against the fastest passes',
		);
		expect(recordLayerTitle('speed', 'en')).toBe(
			'Vehicle speed between two stops when traffic is clear',
		);
		expect(recordLayerTitle('corridors', 'fr')).toBe(
			'Temps perdu entre deux arrêts, par rapport à l’horaire',
		);
		expect(recordLayerTitle('clear-run', 'fr')).toBe(
			'Temps perdu entre deux arrêts, par rapport aux passages les plus rapides',
		);
		expect(recordLayerTitle('speed', 'fr')).toBe(
			'Vitesse des véhicules entre deux arrêts lorsque la circulation est fluide',
		);
	});
});
