import { describe, expect, it } from 'vitest';
import {
	agencyCapabilities,
	capabilitySummary,
	hasScheduleOnlyLines,
	linesHaveRealTime,
	liveModeUnavailableNotice,
	routeTypeLiveGap,
} from './providerCapabilities.ts';

it('keeps the rail key only for a city that declares lines without live data', () => {
	const gap = (route_types: number[], route_ids: string[] = []) => ({
		lines_without_live_data: [{ route_types, route_ids }],
	});
	expect(hasScheduleOnlyLines(gap([1]))).toBe(true);
	expect(hasScheduleOnlyLines(gap([], ['R1']))).toBe(true);
	expect(hasScheduleOnlyLines({ lines_without_live_data: [] })).toBe(false);
	expect(hasScheduleOnlyLines(gap([]))).toBe(false);
	expect(hasScheduleOnlyLines(null)).toBe(true);
});

it('finds real-time data for a stop or a line only where the agency publishes some', () => {
	const inputs = { vehicle_positions: true, trip_updates: true };
	const provider = {
		inputs,
		lines_without_live_data: [{ route_types: [1], route_ids: ['shuttle'] }],
	};
	const bus = { id: '24', type: 3 };
	const metro = { id: 'M1', type: 1 };
	expect(linesHaveRealTime(provider, [bus])).toBe(true);
	expect(linesHaveRealTime(provider, [metro, bus])).toBe(true);
	expect(linesHaveRealTime(provider, [metro, { id: 'shuttle', type: 3 }])).toBe(false);
	// An archived stop, or one no line serves.
	expect(linesHaveRealTime(provider, [])).toBe(false);
	const one = { ...provider, inputs: { vehicle_positions: false, trip_updates: true } };
	expect(linesHaveRealTime(one, [bus])).toBe(true);
	const none = { ...provider, inputs: { vehicle_positions: false, trip_updates: false } };
	expect(linesHaveRealTime(none, [bus])).toBe(false);
	expect(linesHaveRealTime(null, [bus])).toBe(true);
});

const stm = {
	labels: { en: { operator: 'STM' }, fr: { operator: 'STM' } },
	inputs: { vehicle_positions: true },
	lines_without_live_data: [
		{
			route_types: [1],
			route_ids: [],
			labels: {
				en: { short: 'Métro: real-time not available', long: 'The STM does not publish it.' },
				fr: { short: 'Métro\u00a0: temps réel non disponible', long: 'La STM ne le publie pas.' },
			},
		},
	],
};

it.each([
	['de la Société Exemple', 'La Société Exemple ne publie pas'],
	['du Réseau Exemple', 'Le Réseau Exemple ne publie pas'],
	['de l’Agence Exemple', 'L’Agence Exemple ne publie pas'],
	['des Transports Exemple', 'Les Transports Exemple ne publient pas'],
])('builds the French article from the declared form “%s”', (declared, start) => {
	const provider = {
		labels: { en: { operator: 'Exemple' }, fr: { operator: 'Exemple' } },
		download_licence: { source: { fr: declared } },
		inputs: { vehicle_positions: false },
		lines_without_live_data: [],
	};
	expect(liveModeUnavailableNotice(provider, 3, 'fr')?.long).toContain(start);
});

it('finds the declared gap for a vehicle type without live data', () => {
	expect(routeTypeLiveGap(stm, 1)).toBe(stm.lines_without_live_data[0]);
	expect(routeTypeLiveGap(stm, 3)).toBeUndefined();
	expect(routeTypeLiveGap(stm, undefined)).toBeUndefined();
	expect(routeTypeLiveGap(null, 1)).toBeUndefined();
	// A gap declared by line, not by type, leaves the type's other lines live.
	const byLine = { ...stm, lines_without_live_data: [{ route_types: [], route_ids: ['5'] }] };
	expect(routeTypeLiveGap(byLine, 1)).toBeUndefined();
});

it('words the no real-time notice in the agency’s declared terms, in each language', () => {
	expect(liveModeUnavailableNotice(stm, 1, 'en')).toEqual({
		short: 'Métro: real-time not available',
		long: 'The STM does not publish it.',
	});
	expect(liveModeUnavailableNotice(stm, 1, 'fr')?.short).toBe(
		'Métro\u00a0: temps réel non disponible',
	);
	expect(liveModeUnavailableNotice(stm, 3, 'en')).toBeUndefined();
	expect(liveModeUnavailableNotice(stm, undefined, 'en')).toBeUndefined();
});

it('falls back to a bilingual notice when the gap has no labels or no positions are published', () => {
	const unlabelled = {
		...stm,
		labels: { en: { operator: 'OC Transpo' }, fr: { operator: 'OC Transpo' } },
		lines_without_live_data: [{ route_types: [0], route_ids: [] }],
	};
	const en = liveModeUnavailableNotice(unlabelled, 0, 'en');
	expect(en?.short).toBe('Light rail: real-time not available');
	expect(en?.long).toBe(
		'OC Transpo does not publish real-time data for this vehicle type (light rail). Its lines and stops are still shown from the schedule.',
	);
	const fr = liveModeUnavailableNotice(unlabelled, 0, 'fr');
	expect(fr?.short).toBe('Train léger\u00a0: temps réel non disponible');
	expect(fr?.long).toBe(
		'OC Transpo ne publie pas de données temps réel pour ce type de véhicule (train léger). Les lignes et les arrêts restent consultables selon l’horaire.',
	);

	const noPositions = {
		inputs: { vehicle_positions: false },
		lines_without_live_data: [],
	};
	expect(liveModeUnavailableNotice(noPositions, 3, 'en')?.long).toContain(
		'The agency does not publish real-time data',
	);
	expect(liveModeUnavailableNotice(noPositions, 3, 'fr')?.short).toBe(
		'Autobus\u00a0: temps réel non disponible',
	);
});

describe('agency capability checklist', () => {
	const city = (
		inputs: Record<string, boolean>,
		extra: Partial<Parameters<typeof agencyCapabilities>[0]> = {},
	) => ({ inputs, lines_without_live_data: [], ...extra });
	const states = (items: ReturnType<typeof agencyCapabilities>) =>
		Object.fromEntries(items.map(({ key, state }) => [key, state]));

	it('answers the same five questions in the same order for every city', () => {
		const items = agencyCapabilities(city({}), 'en');
		expect(items.map(({ key }) => key)).toEqual([
			'vehicle_positions',
			'trip_updates',
			'service_alerts',
			'occupancy',
			'live_lines',
		]);
		expect(states(items)).toEqual({
			vehicle_positions: 'not_published',
			trip_updates: 'not_published',
			service_alerts: 'not_stated',
			occupancy: 'not_published',
			live_lines: 'not_published',
		});
	});

	it('marks a full live city published and names its timing in both languages', () => {
		const full = city(
			{ vehicle_positions: true, trip_updates: true, service_alerts: true, occupancy: true },
			{ live_source_lag_seconds: 60, max_gap_seconds: 180 },
		);
		const en = agencyCapabilities(full, 'en');
		expect(new Set(Object.values(states(en)))).toEqual(new Set(['published']));
		expect(en[0]?.detail).toBe(
			'The source runs about 60 s behind real time. A gap counts after 3 min without a reading.',
		);
		const fr = agencyCapabilities(full, 'fr');
		expect(fr[0]).toMatchObject({ label: 'Positions des véhicules', state: 'published' });
		expect(fr[0]?.detail).toContain('Une interruption compte après 3');
	});

	it('reports partial vehicles, undeclared occupancy and schedule-only modes', () => {
		const items = agencyCapabilities(
			city(
				{
					vehicle_positions: true,
					stable_vehicle_ids: false,
					i3_alerts: false,
					service_alerts: false,
				},
				{
					lines_without_live_data: [
						{ route_types: [1, 4], route_ids: [] },
						{ route_types: [1501], route_ids: ['R1', 'R2'] },
					],
				},
			),
			'fr',
		);
		expect(states(items)).toMatchObject({
			vehicle_positions: 'partial',
			service_alerts: 'not_published',
			occupancy: 'not_stated',
			live_lines: 'partial',
		});
		expect(items[0]?.detail).toBe('Sans numéro de véhicule stable.');
		expect(items[4]?.detail).toBe(
			'Horaire seulement\u00a0: Métro, Traversier, Taxi collectif et 2 lignes nommées.',
		);
	});

	it('marks vehicle_positions partial when non-occupancy vehicle fields are unpublished', () => {
		const items = agencyCapabilities(
			city(
				{ vehicle_positions: true, trip_updates: true, service_alerts: true, occupancy: false },
				{ unpublished_vehicle_fields: ['current_status', 'occupancy', 'route', 'stop'] },
			),
			'en',
		);
		expect(states(items)).toMatchObject({
			vehicle_positions: 'partial',
			occupancy: 'not_published',
		});
		expect(items[0]?.detail).toBe('Omits stop status, line, and stop.');
		const fr = agencyCapabilities(
			city(
				{ vehicle_positions: true, occupancy: false },
				{ unpublished_vehicle_fields: ['occupancy', 'stop'] },
			),
			'fr',
		);
		expect(fr[0]?.detail).toBe('N’inclut pas\u00a0: arrêt.');
		// Occupancy alone is covered by its own row and does not downgrade vehicle_positions.
		const occOnly = agencyCapabilities(
			city(
				{ vehicle_positions: true, occupancy: false },
				{ unpublished_vehicle_fields: ['occupancy'] },
			),
			'en',
		);
		expect(occOnly[0]?.state).toBe('published');
	});

	it('summarises published, partial, and missing data separately', () => {
		const items = agencyCapabilities(
			city(
				{ vehicle_positions: true, trip_updates: true, service_alerts: true, occupancy: false },
				{ lines_without_live_data: [{ route_types: [1], route_ids: [] }] },
			),
			'en',
		);
		expect(capabilitySummary(items, 'en')).toBe(
			'Publishes vehicle positions, arrival predictions, and service alerts. Partial: live data (some lines only). Does not publish room on board.',
		);
		expect(capabilitySummary(items, 'en')).not.toContain('live data on every line');
		const frPartial = agencyCapabilities(
			city(
				{ vehicle_positions: true, trip_updates: true, i3_alerts: true, occupancy: true },
				{ lines_without_live_data: [{ route_types: [1], route_ids: [] }] },
			),
			'fr',
		);
		expect(capabilitySummary(frPartial, 'fr')).toBe(
			'Publie\u00a0: positions des véhicules, prévisions de passage, avis de service et places à bord. Partiel\u00a0: données en direct (certaines lignes seulement).',
		);
		expect(capabilitySummary(agencyCapabilities(city({}), 'fr'), 'fr')).toBe(
			'Ne publie pas\u00a0: positions des véhicules, prévisions de passage, places à bord et données en direct sur toutes les lignes.',
		);
	});
});
