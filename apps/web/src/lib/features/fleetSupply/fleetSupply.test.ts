import { describe, expect, it } from 'vitest';
import type { FleetSupply } from '#lib/server/engine.ts';
import {
	fleetSupplyChart,
	formatFleetHours,
	formatFleetSupplyReason,
	formatSignedGap,
	formatSupplyRatio,
	parseFleetSupplyQuery,
} from './fleetSupply.ts';

describe('fleetSupply helpers', () => {
	it('parses date and step with safe defaults', () => {
		expect(parseFleetSupplyQuery(new URLSearchParams(), { record_through: '2026-11-26' })).toEqual({
			date: '2026-11-26',
			step: 60,
		});

		expect(
			parseFleetSupplyQuery(new URLSearchParams({ date: '2026-11-20', step: '15' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({ date: '2026-11-20', step: 15 });

		expect(
			parseFleetSupplyQuery(new URLSearchParams({ date: 'bad', step: '30' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({ date: '2026-11-26', step: 60 });
	});

	it('emits null y values on capture-gap slots so ChartLineSeries never draws fake zeros', () => {
		const sample: FleetSupply = {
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
				peak_vehicles_slot: '08:00',
				worst_deficit: -7,
				worst_deficit_slot: '08:00',
				measured_slots: 1,
				unmeasured_slots: 1,
				total_slots: 2,
				capture_coverage_share: 0.5,
			},
			slots: [
				{
					slot: '07:00',
					start_seconds: 7 * 3600,
					end_seconds: 8 * 3600,
					state: 'measured',
					capture_coverage: 1.0,
					scheduled_trips_active: 80,
					scheduled_no_live_data: 2,
					vehicles_in_service: 75,
					vehicles_out_of_service: 4,
					supply_gap: -5,
					supply_ratio: 0.9375,
					trips_cancelled_active: 3,
					trips_missing_active: 2,
				},
				{
					slot: '08:00',
					start_seconds: 8 * 3600,
					end_seconds: 9 * 3600,
					state: 'not_measured',
					capture_coverage: 0.2,
					scheduled_trips_active: 85,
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

		const chart = fleetSupplyChart(sample, 'en');
		expect(chart.activePoints).toEqual([
			{ x: 7, y: 75 },
			{ x: 8, y: null },
		]);
		expect(chart.scheduledPoints).toEqual([
			{ x: 7, y: 80 },
			{ x: 8, y: 85 },
		]);
		expect(chart.details[1]?.rows[0]?.value).toContain('Not measured');
		expect(formatSignedGap(-5, 'en')).toBe('-5');
		expect(formatSignedGap(null, 'fr')).toBe('Non mesuré');
		expect(formatSupplyRatio(0.94, 'en')).toBe('94%');
		expect(formatFleetHours(310.5, 'en')).toBe('310.5 h');
		expect(formatFleetSupplyReason('unstable_vehicle_ids', 'fr')).toContain(
			'identifiants de véhicules stables',
		);
	});
});
