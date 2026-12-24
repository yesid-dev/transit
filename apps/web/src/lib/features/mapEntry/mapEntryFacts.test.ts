import { describe, expect, it } from 'vitest';
import { lateVehiclesFact } from './mapEntryFacts.ts';

const reading = (counts: { reporting?: number; late?: number; unknown?: number } = {}) => ({
	vehicles_in_service: counts.reporting ?? 100,
	status_dist: { early: 1, on_time: 50, late: counts.late ?? 14, unknown: counts.unknown ?? 35 },
});
const said = (fact: ReturnType<typeof lateVehiclesFact>) =>
	fact && [fact.number, fact.words].filter(Boolean).join(' ').replace(/\s/gu, ' ');

describe('lateVehiclesFact', () => {
	it.each([
		['en', 14, '14 vehicles late now'],
		['en', 1, '1 vehicle late now'],
		['en', 0, 'No vehicle late now'],
		['en', 1234, '1,234 vehicles late now'],
		['fr', 14, '14 véhicules en retard'],
		['fr', 1, '1 véhicule en retard'],
		['fr', 0, 'Aucun véhicule en retard'],
		['fr', 1234, '1 234 véhicules en retard'],
	] as const)('counts the late vehicles (%s, %i)', (locale, late, words) => {
		const network = reading({ reporting: 2000, late });
		expect(said(lateVehiclesFact(network, { locale, unavailable: false }))).toBe(words);
	});

	it.each([
		['no reading has arrived', null, false],
		['the city has no positions for the vehicle type', reading(), true],
		['no vehicle is reporting', reading({ reporting: 0, late: 0, unknown: 0 }), false],
		['every delay is unknown', reading({ reporting: 35, late: 0, unknown: 35 }), false],
	] as const)('says nothing when %s', (_, network, unavailable) => {
		expect(lateVehiclesFact(network, { locale: 'en', unavailable })).toBeNull();
	});

	it('speaks as soon as one delay is known', () => {
		const network = reading({ reporting: 36, late: 0, unknown: 35 });
		expect(said(lateVehiclesFact(network, { locale: 'en', unavailable: false }))).toBe(
			'No vehicle late now',
		);
	});
});
