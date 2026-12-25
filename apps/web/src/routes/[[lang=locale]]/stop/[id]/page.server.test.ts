import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { loadStopRecord } from '#lib/server/stopRecord.ts';
import { READY_WAIT_MS } from '#lib/server/readyAnswers.ts';
import { rememberRequestEdition } from '#lib/server/timetable.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

const harness = vi.hoisted(() => ({
	getRecordAnswer: vi.fn(),
}));

vi.mock('#lib/server/engine.ts', () => ({ getRecordAnswer: harness.getRecordAnswer }));

import { load } from './+page.server';

function event({
	id = 'S1',
	query = 'frameMode=live',
	tripUpdates = true,
	scheduleOnly = false,
	lang = 'en',
	timetable = true,
	positions = true,
	routes = ['24'],
}: {
	id?: string;
	query?: string;
	tripUpdates?: boolean;
	scheduleOnly?: boolean;
	lang?: 'en' | 'fr';
	timetable?: boolean;
	positions?: boolean;
	routes?: string[];
} = {}) {
	const url = new URL(`https://transit.yesid.dev/stop/${id}?${query}`);
	const fetch = vi.fn(() => new Promise<Response>(() => {}));
	return {
		params: { id },
		url,
		fetch,
		request: new Request(url, { headers: { 'cf-connecting-ip': '192.0.2.24' } }),
		parent: async () => ({
			lang,
			providerId: 'stm',
			provider: {
				inputs: { trip_updates: tripUpdates, vehicle_positions: positions },
				lines_without_live_data: scheduleOnly ? [{ route_ids: [], route_types: [1] }] : [],
			},
			schedule: timetable
				? {
						stops: [{ id: 'S1', name: '  Van Horne / Rockland ', code: '56789', routes }],
						routes: [{ id: '24', type: 1 }],
					}
				: null,
		}),
	} as unknown as Parameters<typeof load>[0];
}

const dated = 'recordFrom=2026-10-20&recordTo=2026-10-21';
// The identity question spans the whole record, not the dates on screen.
const identityQuery = (stop: string) => [
	{ path: '/measure', parameters: { measure: 'on_time', group: 'stop_id', stop } },
	expect.objectContaining({ from: '2026-10-13', to: '2026-11-24', city: 'stm' }),
	undefined,
	expect.any(AbortSignal),
];
const identity = (stop: string | null, days = ['2026-10-20']) => ({
	kind: 'answer',
	answer: {
		form: 'series',
		evidence: { days_included: days },
		cells: stop ? [{ key: { stop } }] : [],
	},
});

afterEach(() => vi.useRealTimers());

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
	vi.clearAllMocks();
	harness.getRecordAnswer.mockReset().mockResolvedValue({ kind: 'unconfigured' });
});

describe('Stop capture and Record loading', () => {
	it.each(['next', 'info', 'unknown', 'reliability'])(
		'preserves other parameters when removing the %s tab',
		async (tab) => {
			await expect(load(event({ query: `tab=${tab}&line=51` }))).rejects.toMatchObject({
				status: 308,
				location: '/stop/S1?line=51',
			});
		},
	);

	it('redirects the old Detail address to Live', async () => {
		await expect(load(event({ query: 'tab=detail&provider=stm' }))).rejects.toMatchObject({
			status: 308,
			location: '/stop/S1?provider=stm&frameMode=live',
		});
	});

	it('streams the capture and stop-scoped trips with a shared schedule title', async () => {
		const request = event();
		const data = await load(request);
		expect(data).toMatchObject({
			seed: { id: 'S1', name: 'Van Horne / Rockland' },
			seoTitle: 'Van Horne / Rockland (stop 56789)',
			frameLive: true,
			record: null,
			capture: expect.any(Promise),
			trips: expect.any(Promise),
		});
		expect(vi.mocked(request.fetch).mock.calls.map(([url]) => url)).toEqual([
			'/api/live?city=stm',
			'/api/live-trips?city=stm&stop=S1',
		]);
		expect(harness.getRecordAnswer).not.toHaveBeenCalled();
	});

	it.each([{ scheduleOnly: true }, { tripUpdates: false }])(
		'does not request trip updates for %o',
		async (options) => {
			const request = event(options);
			expect(await load(request)).toMatchObject({ trips: null });
			expect(vi.mocked(request.fetch).mock.calls.map(([url]) => url)).toEqual([
				'/api/live?city=stm',
			]);
		},
	);

	it.each(['frameMode=live', dated])('knows which stops the maps can show (%s)', async (query) => {
		harness.getRecordAnswer.mockResolvedValue(identity('archived'));
		const realTime = async (options: Parameters<typeof event>[0]) =>
			(await load(event({ ...options, query })))?.realTime;
		expect(await realTime({})).toBe(true);
		expect(await realTime({ tripUpdates: false })).toBe(true);
		expect(await realTime({ scheduleOnly: true })).toBe(false);
		expect(await realTime({ routes: [] })).toBe(false);
		expect(await realTime({ id: 'archived' })).toBe(false);
		expect(await realTime({ tripUpdates: false, positions: false })).toBe(false);
	});

	it('keeps Live available for an archived stop without requesting capture', async () => {
		harness.getRecordAnswer.mockResolvedValueOnce(identity('archived'));
		const request = event({ id: 'archived' });
		expect(await load(request)).toMatchObject({
			outsideCurrentTimetable: true,
			record: null,
			trips: null,
			capture: null,
		});
		expect(request.fetch).not.toHaveBeenCalled();
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(...identityQuery('archived'));
	});

	it('streams the dated Record for an archived stop without requesting legacy identity', async () => {
		const request = event({ id: 'archived', query: 'recordFrom=2026-10-20&recordTo=2026-10-21' });
		const slow = new Promise(() => {});
		harness.getRecordAnswer.mockResolvedValueOnce(identity('archived')).mockReturnValueOnce(slow);
		const data = await load(request);
		expect(data).toMatchObject({
			outsideCurrentTimetable: true,
			seed: { id: 'archived' },
			trips: null,
		});
		const record: ReturnType<typeof loadStopRecord> | null | undefined = data?.record;
		expect(record?.sections.find(({ section }) => section === 'punctuality')?.answer).toBe(slow);
		expect(harness.getRecordAnswer).toHaveBeenNthCalledWith(1, ...identityQuery('archived'));
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'punctuality', stop: 'archived' } },
			expect.objectContaining({ from: '2026-10-20', to: '2026-10-21', visitorIp: '192.0.2.24' }),
			{ lead: true },
		);
		expect(request.fetch).not.toHaveBeenCalled();
	});

	it('keeps a current stop on the timetable without an identity question', async () => {
		const pending = Promise.withResolvers<unknown>();
		harness.getRecordAnswer.mockReturnValueOnce(pending.promise);
		expect(await load(event({ query: dated }))).toMatchObject({
			seed: { id: 'S1', name: 'Van Horne / Rockland' },
			outsideCurrentTimetable: false,
			// Delivery answers at once here, so it comes drawn on the server.
			record: { delivery: { kind: 'unconfigured' } },
		});
		expect(harness.getRecordAnswer).not.toHaveBeenCalledWith(...identityQuery('S1'));
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'service_delivered', stop: 'S1' } },
			expect.objectContaining({ from: '2026-10-20', to: '2026-10-21', city: 'stm' }),
		);
		pending.resolve({ kind: 'unconfigured' });
	});

	it.each(['en', 'fr'] as const)(
		'returns the localized 404 for missing stop 57135 in %s',
		async (lang) => {
			harness.getRecordAnswer.mockResolvedValueOnce(identity(null));
			await expect(load(event({ id: '57135', query: dated, lang }))).rejects.toMatchObject({
				status: 404,
				body: {
					code: 'STOP_NOT_FOUND',
					message: lang === 'fr' ? 'Cet arrêt est introuvable.' : 'This stop could not be found.',
				},
			});
			expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
			expect(harness.getRecordAnswer).toHaveBeenCalledWith(...identityQuery('57135'));
		},
	);

	it('answers 404 for a stop outside the timetable when no recorded day can confirm it', async () => {
		const answer = identity(null, []);
		Object.assign(answer.answer.evidence, { days_pending: [] });
		harness.getRecordAnswer.mockResolvedValueOnce(answer);
		await expect(load(event({ id: '57135', query: dated }))).rejects.toMatchObject({
			status: 404,
			body: { code: 'STOP_NOT_FOUND' },
		});
	});

	it.each([
		['the engine is unreachable', { kind: 'unreachable' }, true],
		['the record does not say whether days are still to come', identity(null, []), true],
		['the timetable is unavailable', identity(null), false],
	])('draws the page at once and waits for the stop when %s', async (_, answer, timetable) => {
		harness.getRecordAnswer.mockResolvedValueOnce(answer);
		const data = await load(event({ id: '57135', query: dated, timetable }));
		expect(data).toMatchObject({
			seed: { id: '57135' },
			seoTitle: 'Stop 57135',
			confirming: { from: '2026-10-20', to: '2026-10-21', identity: expect.any(Promise) },
		});
		await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
		await data?.record?.delivery;
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
	});

	it.each([
		['record', dated],
		['live', 'frameMode=live'],
	])('draws the %s page of a stop whose timetable has not been read', async (_, query) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const request = event({ query, timetable: false });
		const late = Promise.withResolvers<ScheduleEdition | null>();
		rememberRequestEdition(request.request, null, () => late.promise);
		const loading = load(request);
		await vi.advanceTimersByTimeAsync(1500 + READY_WAIT_MS);
		const data = await loading;
		expect(data).toMatchObject({ seed: { id: 'S1' }, outsideCurrentTimetable: false });
		late.resolve({
			date: '2026-11-24',
			routes: [],
			stops: [{ id: 'S1', name: 'Van Horne / Rockland', lat: 45.5, lon: -73.6, routes: [] }],
		});
		// The browser loads the page again, now with the stop's name and lines.
		await expect(data?.confirming?.identity).resolves.toEqual({
			kind: 'answer',
			answer: { state: 'available', refresh: true },
		});
		expect(await data?.capture).toBeNull();
		expect(harness.getRecordAnswer).not.toHaveBeenCalled();
		expect(request.fetch).not.toHaveBeenCalled();
	});

	it.each([
		['record', dated],
		['live', 'frameMode=live'],
	])('streams a slow %s identity before showing a missing Stop', async (_, query) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const pending = Promise.withResolvers<unknown>();
		harness.getRecordAnswer.mockReturnValueOnce(pending.promise);
		const shell = load(event({ id: '57135', query }));
		await vi.advanceTimersByTimeAsync(1500 + READY_WAIT_MS);
		const data = await shell;
		expect(data?.seed.id).toBe('57135');
		expect(data?.confirming?.identity).toBeInstanceOf(Promise);
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
		pending.resolve(identity(null));
		expect(await data?.confirming?.identity).toEqual({
			kind: 'answer',
			answer: { state: 'missing' },
		});
		if (data?.record) expect(await data.record.delivery).toEqual({ kind: 'unreachable' });
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
	});

	it('starts delivery only after a slow archived Stop identity is confirmed', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const pending = Promise.withResolvers<unknown>();
		harness.getRecordAnswer.mockReturnValueOnce(pending.promise);
		const page = load(event({ id: 'archived', query: dated }));
		await vi.advanceTimersByTimeAsync(1500 + READY_WAIT_MS);
		const data = await page;
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
		pending.resolve(identity('archived'));
		expect(await data?.confirming?.identity).toEqual({
			kind: 'answer',
			answer: { state: 'available' },
		});
		await data?.record?.delivery;
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'service_delivered', stop: 'archived' } },
			expect.objectContaining({ from: '2026-10-20', to: '2026-10-21' }),
		);
	});
});
