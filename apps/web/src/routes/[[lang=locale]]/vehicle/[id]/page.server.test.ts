import { beforeEach, expect, it, vi } from 'vitest';
import { load } from './+page.server';

const getRecordAnswer = vi.hoisted(() => vi.fn());
const getCachedVehicleIndex = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/engine.ts', () => ({
	getRecordAnswer,
	getCachedVehicleIndex,
}));

function loadVehicle(id: string) {
	const url = new URL('https://transit.yesid.dev/vehicle/' + id + '?frameMode=live');
	return load({
		params: { id },
		url,
		request: new Request(url),
		parent: async () => ({
			providerId: 'stm',
			lang: 'en',
			provider: { inputs: { vehicle_positions: false } },
		}),
	} as unknown as Parameters<typeof load>[0]);
}

beforeEach(() => {
	getRecordAnswer.mockReset();
	getCachedVehicleIndex.mockReset();
	getCachedVehicleIndex.mockResolvedValue({ kind: 'unconfigured' });
});

it('distinguishes unknown vehicles from vehicles in the archive', async () => {
	const archive = (cells: unknown[]) => ({
		kind: 'answer',
		answer: { form: 'series', cells, evidence: { days_included: ['2026-11-15'] } },
	});
	getRecordAnswer.mockResolvedValueOnce(archive([]));
	await expect(loadVehicle('unknown')).rejects.toMatchObject({ status: 404 });
	getRecordAnswer.mockResolvedValueOnce(archive([{ key: { vehicle: 'retired' } }]));
	await expect(loadVehicle('retired')).resolves.toMatchObject({
		id: 'retired',
		seoTitle: 'Vehicle retired',
	});
});

it('resolves display label for seoTitle and vehicleLabel while keeping internal id', async () => {
	const archive = (cells: unknown[]) => ({
		kind: 'answer',
		answer: { cells, evidence: { days_included: ['2026-11-15'] } },
	});
	getRecordAnswer.mockResolvedValueOnce(archive([{ key: { vehicle: 'veh-uuid-1' } }]));
	getCachedVehicleIndex.mockResolvedValue({
		kind: 'answer',
		answer: { vehicle_state: 'ready', vehicles: [{ id: 'veh-uuid-1', label: '2204' }] },
	});
	await expect(loadVehicle('veh-uuid-1')).resolves.toMatchObject({
		id: 'veh-uuid-1',
		vehicleLabel: '2204',
		seoTitle: 'Vehicle 2204',
	});
});
