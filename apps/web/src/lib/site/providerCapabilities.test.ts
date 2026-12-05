import { expect, it } from 'vitest';
import {
	hasScheduleOnlyLines,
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

const stm = {
	labels: { en: { operator: 'STM' }, fr: { operator: 'STM' } },
	inputs: { vehicle_positions: true },
	lines_without_live_data: [
		{
			route_types: [1],
			route_ids: [],
			labels: {
				en: { short: 'Métro: real-time not available', long: 'The STM does not publish it.' },
				fr: { short: 'Métro : temps réel non disponible', long: 'La STM ne le publie pas.' },
			},
		},
	],
};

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
	expect(liveModeUnavailableNotice(stm, 1, 'fr')?.short).toBe('Métro : temps réel non disponible');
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
	expect(en?.long).toContain('OC Transpo does not publish real-time data (GTFS-RT)');
	const fr = liveModeUnavailableNotice(unlabelled, 0, 'fr');
	expect(fr?.short).toBe('Train léger : temps réel non disponible');
	expect(fr?.long).toContain('OC Transpo ne publie pas de données temps réel (GTFS-RT)');

	const noPositions = {
		inputs: { vehicle_positions: false },
		lines_without_live_data: [],
	};
	expect(liveModeUnavailableNotice(noPositions, 3, 'en')?.long).toContain(
		'This agency does not publish real-time data',
	);
	expect(liveModeUnavailableNotice(noPositions, 3, 'fr')?.short).toBe(
		'Autobus : temps réel non disponible',
	);
});
