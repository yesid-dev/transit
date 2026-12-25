import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { BlockShifts } from '#lib/server/engine.ts';
import BlockExplorerScreen from './BlockExplorerScreen.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transit.yesid.dev/blocks?provider=octranspo'),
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

const measuredBlock: BlockShifts = {
	city: 'octranspo',
	service_date: '2026-11-26',
	day_type: 'weekday',
	mode: 'block',
	query: 'BLK-1',
	state: 'measured',
	state_text: { en: 'Measured', fr: 'Mesuré' },
	block_tracking: 'published',
	reason: null,
	day: {
		service_date: '2026-11-26',
		day_type: 'weekday',
		cleaning_version: '13',
		status: 'present',
		reason: null,
	},
	summary: {
		trip_count: 2,
		ran_count: 2,
		cancelled_count: 0,
		missing_count: 0,
		unconfirmed_count: 0,
		not_measured_count: 0,
		block_count: 1,
		vehicle_count: 2,
		swap_count: 1,
		routes_touched: ['88', '11'],
		graph_truncated: false,
	},
	blocks: [
		{
			block_id: 'BLK-1',
			trip_count: 2,
			routes: ['11', '88'],
			vehicles: ['4401', '4402'],
			swap_count: 1,
		},
	],
	vehicles: [
		{ vehicle_id: '4401', trip_count: 1, routes: ['88'], blocks: ['BLK-1'] },
		{ vehicle_id: '4402', trip_count: 1, routes: ['11'], blocks: ['BLK-1'] },
	],
	trips: [
		{
			trip_id: 'T1',
			route_id: '88',
			direction_id: 0,
			block_id: 'BLK-1',
			vehicle_id: '4401',
			state: 'ran',
			state_reason: null,
			route_has_live_data: true,
			scheduled_start_seconds: 25200,
			scheduled_end_seconds: 27000,
			scheduled_start: '07:00:00',
			scheduled_end: '07:30:00',
			first_delay_seconds: 60,
			last_delay_seconds: 300,
			scheduled_layover_seconds: null,
			swapped_from_vehicle: null,
		},
		{
			trip_id: 'T2',
			route_id: '11',
			direction_id: 1,
			block_id: 'BLK-1',
			vehicle_id: '4402',
			state: 'ran',
			state_reason: null,
			route_has_live_data: true,
			scheduled_start_seconds: 27600,
			scheduled_end_seconds: 29400,
			scheduled_start: '07:40:00',
			scheduled_end: '08:10:00',
			first_delay_seconds: 0,
			last_delay_seconds: 120,
			scheduled_layover_seconds: 600,
			swapped_from_vehicle: '4401',
		},
	],
	candidates: [],
	evidence: {
		cleaning_version: '13',
		method_version: 'blocks-v1',
		days_pending: 0,
		query_ms: 9,
	},
};

describe('BlockExplorerScreen', () => {
	it('renders v13 block shift summary, swaps, layovers and CSV download action', async () => {
		const view = render(BlockExplorerScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				mode: 'block',
				block: 'BLK-1',
				vehicle: null,
				line: null,
				shifts: { kind: 'answer', answer: measuredBlock },
				routes: [
					{ id: '88', short: '88', long: 'Baseline' },
					{ id: '11', short: '11', long: 'Parliament' },
				],
				locale: 'en',
			},
		});

		expect(view.getByRole('heading', { name: /Blocks and vehicle shifts/ })).toBeTruthy();
		expect(view.getByText('OC Transpo, Ottawa')).toBeTruthy();
		expect(view.getAllByText(/4402 \(swap from 4401\)/).length).toBeGreaterThan(0);
		expect(view.getAllByText('+1 min → +5 min').length).toBeGreaterThan(0);
		expect(view.getByText('10 min')).toBeTruthy();
		await fireEvent.click(view.getByRole('button', { name: 'Download' }));
		const csvLink = view.getByRole('link', { name: /CSV/i });
		expect(csvLink.getAttribute('href')).toContain('/blocks/record.csv');
	});

	it('explains v12 not_tracked state honestly in French without claiming vehicles are untracked', () => {
		const notTracked: BlockShifts = {
			...measuredBlock,
			state: 'not_tracked',
			state_text: { en: 'Not tracked', fr: 'Non suivi' },
			block_tracking: 'not_tracked',
			reason: 'requires_v13',
			summary: null,
			blocks: [],
			vehicles: [],
			trips: [],
		};

		const view = render(BlockExplorerScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				mode: 'block',
				block: 'BLK-1',
				vehicle: null,
				line: null,
				shifts: { kind: 'answer', answer: notTracked },
				routes: [],
				locale: 'fr',
			},
		});

		expect(view.getByText('OC Transpo, Ottawa')).toBeTruthy();
		expect(
			view.getByText(/transitstats\.ca n’a aucun bloc de service pour cette date/i),
		).toBeTruthy();
		expect(view.queryByText(/véhicules ne sont pas suivis/i)).toBeNull();
	});

	it('renders vehicle display labels in shifts and swaps while keeping vehicle links keyed by id', () => {
		const labelledBlock: BlockShifts = {
			...measuredBlock,
			vehicles: [
				{
					vehicle_id: 'veh-uuid-1',
					label: '2201',
					trip_count: 1,
					routes: ['88'],
					blocks: ['BLK-1'],
				},
				{
					vehicle_id: 'veh-uuid-2',
					label: '2204',
					trip_count: 1,
					routes: ['11'],
					blocks: ['BLK-1'],
				},
			],
			trips: [
				{ ...measuredBlock.trips[0]!, vehicle_id: 'veh-uuid-1', vehicle_label: '2201' },
				{
					...measuredBlock.trips[1]!,
					vehicle_id: 'veh-uuid-2',
					vehicle_label: '2204',
					swapped_from_vehicle: 'veh-uuid-1',
					swapped_from_vehicle_label: '2201',
				},
			],
		};

		const view = render(BlockExplorerScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				mode: 'block',
				block: 'BLK-1',
				vehicle: null,
				line: null,
				shifts: { kind: 'answer', answer: labelledBlock },
				routes: [
					{ id: '88', short: '88', long: 'Baseline' },
					{ id: '11', short: '11', long: 'Parliament' },
				],
				locale: 'en',
			},
		});

		expect(view.getAllByText(/2204 \(swap from 2201\)/).length).toBeGreaterThan(0);
		const vehicleLinks = view
			.getAllByRole('link')
			.filter((el) => el.getAttribute('href')?.includes('/vehicle/'));
		expect(
			vehicleLinks.some((el) => el.getAttribute('href')?.includes('/vehicle/veh-uuid-2')),
		).toBe(true);
		expect(vehicleLinks.every((el) => !el.getAttribute('href')?.includes('/vehicle/2204'))).toBe(
			true,
		);
	});

	it('keeps French line placeholder concise and pager buttons off wide CTA padding', () => {
		const view = render(BlockExplorerScreen, {
			props: {
				city: 'octranspo',
				provider,
				date: '2026-11-26',
				mode: 'line',
				block: null,
				vehicle: null,
				line: null,
				shifts: null,
				routes: [{ id: '88', short: '88', long: 'Baseline' }],
				locale: 'fr',
			},
		});

		const lineInput = view.getByRole('combobox', { name: 'Choisir une ligne' });
		expect(lineInput.getAttribute('placeholder')).toBe('Choisir');
		const prevLink = view.getByRole('link', { name: 'Précédent' });
		expect(prevLink.className).not.toContain('px-5');
	});
});
