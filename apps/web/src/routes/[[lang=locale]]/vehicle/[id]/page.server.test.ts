import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { load } from './+page.server';

const getRecordAnswer = vi.hoisted(() => vi.fn());
const getCachedVehicleIndex = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/engine.ts', () => ({
	getRecordAnswer,
	getCachedVehicleIndex,
}));

const setHeaders = vi.fn();
const liveFetch = vi.fn(async () => new Response(null, { status: 503 }));
function loadVehicle(id: string, lang: 'en' | 'fr' = 'en', tracked = false, locals = {}) {
	const url = new URL('https://transit.yesid.dev/vehicle/' + id + '?frameMode=live');
	return load({
		params: { id, ...(lang === 'fr' ? { lang } : {}) },
		url,
		request: new Request(url),
		setHeaders,
		locals,
		fetch: liveFetch,
		parent: async () => ({
			providerId: 'stm',
			lang,
			provider: { inputs: { vehicle_positions: tracked } },
		}),
	} as unknown as Parameters<typeof load>[0]);
}

afterEach(() => vi.useRealTimers());
beforeEach(() => {
	setHeaders.mockReset();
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
	['en', 'Vehicle 40061'],
	['fr', 'Véhicule 40061'],
] as const)('draws the page at once for a vehicle not confirmed yet (%s)', async (lang, title) => {
	getRecordAnswer.mockResolvedValueOnce({ kind: 'unreachable' });
	const data = await loadVehicle('40061', lang);
	expect(data).toMatchObject({
		id: '40061',
		seoTitle: title,
		sections: [],
		lastSeen: null,
		confirming: { identity: expect.any(Promise) },
	});
	await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	// Only its identity was asked, and no edge keeps a page that is still waiting.
	expect(getRecordAnswer).toHaveBeenCalledOnce();
	expect(setHeaders).toHaveBeenCalledExactlyOnceWith({ 'cache-control': 'no-store' });
});

it('sends its first byte after 1.5 s and stops waiting after 20 s, whatever the archive does', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	getRecordAnswer.mockReturnValueOnce(new Promise(() => {}));
	const loaded = vi.fn();
	const loading = Promise.resolve(loadVehicle('retired'));
	void loading.then(loaded);
	await vi.advanceTimersByTimeAsync(1_501);
	expect(loaded).toHaveBeenCalledOnce();
	const settled = vi.fn();
	void (await loading)?.confirming?.identity.then(settled);
	await vi.advanceTimersByTimeAsync(18_500);
	expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: 'busy' });
});

it('asks the archive when a city’s live positions are out of reach', async () => {
	const locals: { waiting?: boolean } = {};
	getRecordAnswer.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			form: 'series',
			cells: [{ key: { vehicle: 'running' } }],
			evidence: { days_included: ['2026-11-15'] },
		},
	});
	const data = await loadVehicle('running', 'en', true, locals);
	expect(data?.confirming).toBeUndefined();
	expect(locals).toEqual({});
	// Neither can say anything: the page is sent at once, and nothing may hold its first byte back.
	getRecordAnswer.mockResolvedValueOnce({ kind: 'busy' });
	const waiting = await loadVehicle('running', 'en', true, locals);
	await expect(waiting?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
	expect(locals).toEqual({ waiting: true });
});

it.each([
	['draws the page in time when the archive knows the vehicle', true],
	['keeps waiting, never a 404, when the archive lacks it', false],
])('with live positions and the index still on their way, %s', async (_, known) => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	liveFetch.mockReturnValueOnce(new Promise(() => {}));
	getCachedVehicleIndex.mockReturnValueOnce(new Promise(() => {}));
	getRecordAnswer.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			form: 'series',
			cells: known ? [{ key: { vehicle: 'running' } }] : [],
			evidence: { days_included: ['2026-11-15'] },
		},
	});
	const loaded = vi.fn();
	const loading = Promise.resolve(loadVehicle('running', 'en', true));
	void loading.then(loaded);
	await vi.advanceTimersByTimeAsync(known ? 1_000 : 1_501);
	expect(loaded).toHaveBeenCalledOnce();
	expect(Boolean((await loading)?.confirming)).toBe(!known);
});

it('has the browser load the page again when a slow archive holds the vehicle', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
	const slow = Promise.withResolvers<unknown>();
	getRecordAnswer.mockReturnValueOnce(slow.promise);
	const loading = loadVehicle('retired');
	await vi.advanceTimersByTimeAsync(1500);
	const data = await loading;
	slow.resolve({
		kind: 'answer',
		answer: {
			form: 'series',
			cells: [{ key: { vehicle: 'retired' } }],
			evidence: { days_included: ['2026-11-15'] },
		},
	});
	await expect(data?.confirming?.identity).resolves.toEqual({
		kind: 'answer',
		answer: { state: 'available', refresh: true },
	});
});
