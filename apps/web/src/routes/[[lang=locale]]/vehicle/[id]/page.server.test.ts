import { beforeEach, expect, it, vi } from 'vitest';
import { load } from './+page.server';

const getRecordAnswer = vi.hoisted(() => vi.fn());
const getCachedVehicleIndex = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/engine.ts', () => ({
	getRecordAnswer,
	getCachedVehicleIndex,
}));

function loadVehicle(id: string, lang: 'en' | 'fr' = 'en') {
	const url = new URL('https://transit.yesid.dev/vehicle/' + id + '?frameMode=live');
	return load({
		params: { id, ...(lang === 'fr' ? { lang } : {}) },
		url,
		request: new Request(url),
		parent: async () => ({
			providerId: 'stm',
			lang,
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
	// No second search-index lookup after vehicleIdentity settles.
	expect(getCachedVehicleIndex).toHaveBeenCalledTimes(2);
});

it('resolves display label from vehicleIdentity without an extra search-index lookup', async () => {
	getCachedVehicleIndex.mockResolvedValueOnce({
		kind: 'answer',
		answer: { vehicle_state: 'ready', vehicles: [{ id: 'veh-uuid-1', label: '2204' }] },
	});
	await expect(loadVehicle('veh-uuid-1')).resolves.toMatchObject({
		id: 'veh-uuid-1',
		vehicleLabel: '2204',
		seoTitle: 'Vehicle 2204',
	});
	expect(getCachedVehicleIndex).toHaveBeenCalledTimes(1);
});

it.each([
	['en', 'Vehicle ID 5af54e49-d005-4cbf-90e4-bc42b52593ad'],
	['fr', 'Véhicule, identifiant 5af54e49-d005-4cbf-90e4-bc42b52593ad'],
] as const)('titles a feed code as an identifier (%s)', async (lang, title) => {
	const id = '5af54e49-d005-4cbf-90e4-bc42b52593ad';
	getCachedVehicleIndex.mockResolvedValueOnce({
		kind: 'answer',
		answer: { vehicle_state: 'ready', vehicles: [{ id }] },
	});
	await expect(loadVehicle(id, lang)).resolves.toMatchObject({ seoTitle: title });
});

it('treats a blank vehicle label as missing when building the SEO title', async () => {
	const id = '5af54e49-d005-4cbf-90e4-bc42b52593ad';
	getCachedVehicleIndex.mockResolvedValueOnce({
		kind: 'answer',
		answer: { vehicle_state: 'ready', vehicles: [{ id, label: '   ' }] },
	});
	await expect(loadVehicle(id, 'en')).resolves.toMatchObject({
		seoTitle: `Vehicle ID ${id}`,
	});
});

it.each([
	['en', 'transitstats.ca could not load this vehicle right now.'],
	['fr', 'transitstats.ca n’a pas pu charger ce véhicule pour le moment.'],
] as const)(
	'marks an unconfirmed vehicle as temporarily unavailable (%s)',
	async (lang, message) => {
		getRecordAnswer.mockResolvedValueOnce({ kind: 'unreachable' });
		await expect(loadVehicle('40061', lang)).rejects.toMatchObject({
			status: 503,
			body: { code: 'TEMPORARILY_UNAVAILABLE', message },
		});
	},
);
