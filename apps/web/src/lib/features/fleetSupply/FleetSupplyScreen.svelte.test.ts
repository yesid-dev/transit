import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { FleetSupply } from '#lib/server/engine.ts';
import FleetSupplyScreen from './FleetSupplyScreen.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transit.yesid.dev/fleet-supply?provider=octranspo'),
		data: {},
	},
}));

const provider = {
	id: 'octranspo',
	name: 'OC Transpo',
	city: 'Ottawa',
	region: 'ON',
	country: 'CA',
	timezone: 'America/Toronto',
	record_from: '2026-09-01',
	record_through: '2026-11-26',
	labels: {
		en: { city: 'Ottawa', operator: 'OC Transpo', short: 'OC Transpo' },
		fr: { city: 'Ottawa', operator: 'OC Transpo', short: 'OC Transpo' },
	},
	inputs: {
		vehicle_positions: true,
		trip_updates: true,
		alerts: false,
		occupancy: false,
		schedule_archive: true,
	},
} as unknown as PublicCity;

const measuredSupply: FleetSupply = {
	city: 'octranspo',
	service_date: '2026-11-26',
	day_type: 'weekday',
	step_minutes: 60,
	state: 'measured',
	state_text: { en: 'Measured', fr: 'Mesuré' },
	reason: null,
	day: {
		service_date: '2026-11-26',
		day_type: 'weekday',
		cleaning_version: '12',
		status: 'present',
		reason: null,
	},
	summary: {
		scheduled_live_trips: 400,
		scheduled_no_live_data_trips: 12,
		trips_ran: 370,
		trips_cancelled: 20,
		trips_missing: 10,
		trips_unconfirmed: 0,
		trips_not_measured: 0,
		trips_capture_gap: 0,
		distinct_vehicles_in_service: 180,
		distinct_vehicles_out_of_service: 15,
		scheduled_hours: 310.5,
		observed_vehicle_hours: 295.0,
		peak_scheduled_trips: 85,
		peak_scheduled_slot: '08:00',
		peak_vehicles_in_service: 78,
		peak_vehicles_slot: '07:00',
		worst_deficit: -7,
		worst_deficit_slot: '07:00',
		measured_slots: 1,
		unmeasured_slots: 1,
		total_slots: 2,
		capture_coverage_share: 0.6,
	},
	slots: [
		{
			slot: '07:00',
			start_seconds: 7 * 3600,
			end_seconds: 8 * 3600,
			state: 'measured',
			capture_coverage: 1.0,
			scheduled_trips_active: 85,
			scheduled_no_live_data: 2,
			vehicles_in_service: 78,
			vehicles_out_of_service: 4,
			supply_gap: -7,
			supply_ratio: 0.9176,
			trips_cancelled_active: 3,
			trips_missing_active: 2,
		},
		{
			slot: '08:00',
			start_seconds: 8 * 3600,
			end_seconds: 9 * 3600,
			state: 'not_measured',
			capture_coverage: 0.2,
			scheduled_trips_active: 82,
			scheduled_no_live_data: 2,
			vehicles_in_service: null,
			vehicles_out_of_service: null,
			supply_gap: null,
			supply_ratio: null,
			trips_cancelled_active: 0,
			trips_missing_active: 0,
		},
	],
	evidence: {
		cleaning_version: '12',
		method_version: 'fleet-supply-v1',
		min_slot_coverage_share: 0.8,
		days_pending: 0,
		query_ms: 12,
	},
};

describe('FleetSupplyScreen', () => {
	it('renders summary facts, capture-gap callout, chart, table toggle and CSV link', async () => {
		const view = render(FleetSupplyScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				step: 60,
				supply: { kind: 'answer', answer: measuredSupply },
				locale: 'en',
			},
		});

		expect(view.getByRole('heading', { name: /Fleet supply vs\. schedule/ })).toBeTruthy();
		expect(view.getByText('OC Transpo, Ottawa')).toBeTruthy();
		expect(view.getAllByText('78').length).toBeGreaterThan(0);
		expect(view.getByText('-7')).toBeTruthy();
		expect(
			view.getByText(/In 1 of 2 time slots, vehicle positions were received for less than 80%/i),
		).toBeTruthy();
		await fireEvent.click(view.getByRole('button', { name: 'Download' }));
		const csvLink = view.getByRole('link', { name: /CSV/i });
		expect(csvLink.getAttribute('href')).toContain('/fleet-supply/record.csv');

		const toggle = view.getByRole('button', { name: /Table/i });
		await fireEvent.click(toggle);
		expect(view.getAllByText('Not measured').length).toBeGreaterThan(0);
	});

	it('writes one slot in the singular in French', () => {
		const view = render(FleetSupplyScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				step: 60,
				supply: { kind: 'answer', answer: measuredSupply },
				locale: 'fr',
			},
		});

		const words = view.container.textContent!.replace(/\s+/g, ' ');
		expect(words).toContain('1 plage sur 2 mesurée (données reçues');
		expect(words).toContain('1 plage sur 2 mesurée.');
		expect(words).toContain('Dans 1 plage sur 2,');
		const prevButton = view.getByRole('button', { name: 'Précédent' });
		expect(prevButton.className).not.toContain('px-5');
		expect(words).toContain('Véhicules actifs en service par rapport aux trajets prévus');
		expect(words).toContain('Heures-véhicules par rapport aux heures prévues');
		expect(words).not.toMatch(/\bvs\.?\b/i);
	});
});
