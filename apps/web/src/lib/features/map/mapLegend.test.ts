import { describe, expect, it } from 'vitest';
import { STATUS_CODES } from '#lib/schemas/types.ts';
import { mapLegend, railLegendName, recordLayerTitle } from './mapLegend';

describe('mapLegend', () => {
	it('names each status the map colours, then position and map symbols (en)', () => {
		const legend = mapLegend('en', { colourBy: 'status' });
		expect(legend.groups.map((group) => group.heading)).toEqual([
			'Colour shows vehicle status',
			'Position',
			'Map symbols',
		]);
		expect(legend.groups[0]?.rows.map((row) => row.label)).toEqual([
			'Early',
			'On time',
			'Late',
			'Delay unknown',
		]);
		expect(legend.groups[0]?.rows.map((row) => row.mark)).toEqual(
			STATUS_CODES.map((code) => ({ kind: 'status', code })),
		);
		expect(legend.groups[1]?.rows).toEqual([
			{ id: 'not-reporting', mark: { kind: 'stale' }, label: 'No recent position' },
		]);
		expect(legend.groups[2]?.rows.map((row) => [row.id, row.label])).toEqual([
			['heading', 'Direction of travel'],
			['stop', 'Stop'],
		]);
		expect(legend.note).toBeNull();
	});

	it('says the same in French', () => {
		const legend = mapLegend('fr', { colourBy: 'status' });
		expect(legend.groups.map((group) => group.heading)).toEqual([
			'La couleur montre la ponctualité',
			'Position',
			'Symboles de la carte',
		]);
		expect(legend.groups[0]?.rows.map((row) => row.label)).toEqual([
			'En avance',
			'À l’heure',
			'En retard',
			'Retard inconnu',
		]);
		expect(legend.groups[1]?.rows[0]?.label).toBe('Aucune position récente reçue');
	});

	it('explains crowding colours instead of status when the map is coloured by crowding', () => {
		const en = mapLegend('en', { colourBy: 'occupancy' });
		expect(en.groups.map((group) => group.id)).toEqual(['occupancy', 'position', 'symbols']);
		expect(en.groups[0]?.heading).toBe('Colour shows crowding');
		expect(en.groups[0]?.rows.map((row) => [row.mark, row.label])).toEqual([
			[{ kind: 'occupancy', code: 'empty' }, 'Empty'],
			[{ kind: 'occupancy', code: 'many_seats' }, 'Many seats available'],
			[{ kind: 'occupancy', code: 'few_seats' }, 'Few seats available'],
			[{ kind: 'occupancy', code: 'standing' }, 'Standing room only'],
			[{ kind: 'occupancy', code: 'full' }, 'Full'],
		]);
		expect(en.note).toBe('Zoom in to see each vehicle’s crowding badge.');
		const fr = mapLegend('fr', { colourBy: 'occupancy' });
		expect(fr.groups[0]?.heading).toBe('La couleur montre l’occupation');
		expect(fr.groups[0]?.rows.map((row) => row.label)).toEqual([
			'Vide',
			'Plusieurs places assises libres',
			'Peu de places assises libres',
			'Places debout seulement',
			'Complet',
		]);
		expect(fr.note).toBe('Zoomez pour voir le symbole d’occupation.');
	});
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
