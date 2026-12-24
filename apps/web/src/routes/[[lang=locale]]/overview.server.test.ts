import { describe, expect, it, vi } from 'vitest';
import { READY_WAIT_MS } from '#lib/server/readyAnswers.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { rememberRequestEdition } from '#lib/server/timetable.ts';

/** A request the root layout already answered with this timetable. */
function layoutRequest(request: Request, edition: ScheduleEdition | null): Request {
	rememberRequestEdition(request, edition);
	return request;
}

const engine = vi.hoisted(() => ({
	getCityCatalog: vi.fn(async () => ({
		providers: [
			{
				id: 'fixture',
				timezone: 'UTC',
				labels: { fr: { operator: 'STM' }, en: { operator: 'STM' } },
				download_licence: {
					name: { fr: 'CC BY 4.0', en: 'CC BY 4.0' },
					source: { fr: 'de la STM' },
				},
			},
		],
	})),
	getRecordCsv: vi.fn(),
	getMeasure: vi.fn(),
	getRanking: vi.fn(),
	getRecordAnswer: vi.fn(),
	getScheduleEdition: vi.fn(),
}));
vi.mock('#lib/server/engine.ts', () => engine);

import { GET } from './record.csv/+server';
import { load } from './+page.server';
import { csvText } from '../../tests/csv.ts';

const from = '2026-11-08';
const to = '2026-11-14';
const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 13, 10]);

describe('Overview exports', () => {
	it.each([
		['en', '', 'Choose which reading to download.'],
		['fr', '/fr', 'Choisissez la mesure à télécharger.'],
	] as const)(
		'explains a missing section in %s with a plain-text 400',
		async (lang, prefix, message) => {
			const url = new URL(
				`https://example.test${prefix}/record.csv?provider=fixture&recordFrom=${from}&recordTo=${to}`,
			);
			const response = await GET({ url, request: new Request(url), params: { lang } } as Parameters<
				typeof GET
			>[0]);
			expect(response.status).toBe(400);
			expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
			expect(await response.text()).toBe(`${message}\n`);
			expect(engine.getRecordCsv).not.toHaveBeenCalled();
		},
	);

	it.each([
		['punctuality', '/measure', { measure: 'punctuality' }, from, to],
		['previous', '/measure', { measure: 'on_time' }, '2026-11-01', '2026-11-07'],
		['delivery', '/measure', { measure: 'trips_run' }, from, to],
		['trend', '/measure', { measure: 'on_time', group: 'day' }, from, to],
		// Every service class, the same list Rankings opens on.
		['lines', '/ranking', { kind: 'line', measure: 'on_time', class: 'all', limit: '3' }, from, to],
		['stops', '/ranking', { kind: 'stop', measure: 'on_time', limit: '3' }, from, to],
	] as const)(
		'asks the engine for the %s CSV and keeps its bytes, with a source column',
		async (section, path, parameters, start, end) => {
			engine.getRecordCsv.mockResolvedValueOnce(
				new Response(bytes, { headers: { 'content-type': 'text/csv' } }),
			);
			const url = new URL(
				`https://example.test/fr/record.csv?provider=fixture&recordFrom=${from}&recordTo=${to}&section=${section}`,
			);
			const request = new Request(url);
			const response = await GET({
				url,
				request,
				params: { lang: 'fr' },
			} as Parameters<typeof GET>[0]);
			expect(engine.getRecordCsv).toHaveBeenLastCalledWith(
				{ path, parameters },
				{ from: start, to: end, city: 'fixture', visitorIp: null },
				'fr',
				request.signal,
			);
			expect(csvText(new Uint8Array(await response.arrayBuffer()))).toBe(
				'a,Source des données et licence,Adresse de la licence\r\n',
			);
		},
	);

	it('answers a failed reading with a sentence, not a file that looks like data', async () => {
		engine.getRecordCsv.mockResolvedValueOnce(new Response('{}', { status: 503 }));
		const url = new URL(
			`https://example.test/record.csv?provider=fixture&recordFrom=${from}&recordTo=${to}&section=lines`,
		);
		const response = await GET({
			url,
			request: new Request(url),
			params: {},
		} as unknown as Parameters<typeof GET>[0]);
		expect(response.status).toBe(503);
		expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(response.headers.get('content-disposition')).toBeNull();
		expect(await response.text()).toBe(
			'The record is temporarily unavailable. Try the download again in a few minutes.\n',
		);
	});
});

it('sends Live now and the timetable size, and asks no reading, before a city has a record', async () => {
	vi.clearAllMocks();
	const url = new URL('https://example.test/?provider=fixture&frameMode=live');
	const visit = (provider: object | null) =>
		load({
			url,
			// The layout keeps the whole timetable for this page; its own copy carries no stops.
			request: layoutRequest(new Request(url), {
				date: '2099-01-01',
				routes: [
					{ id: '1', short: '1', type: 1 },
					{ id: '29', short: '29', type: 3 },
				],
				stops: [
					{ id: 'S1', name: 'A', lat: 45.5, lon: -73.6, routes: ['1'] },
					{ id: 'S2', name: 'B', lat: 45.5, lon: -73.6, routes: ['29'] },
					{ id: 'S3', name: 'C', lat: 45.5, lon: -73.6, routes: ['29'] },
				],
			}),
			parent: async () => ({
				providerId: 'fixture',
				provider,
				lang: 'en',
				schedule: null,
				routeTypes: [1, 3],
			}),
		} as unknown as Parameters<typeof load>[0]);
	// A first capture day: the catalog reports no complete day, and the record starts later.
	const result = await visit({
		id: 'fixture',
		timezone: 'UTC',
		record_through: null,
		record_from: '2099-01-01',
		labels: { en: { city: 'Example', operator: 'Example Transit' } },
		inputs: { vehicle_positions: true },
	});
	expect(result?.mode).toBe('live');
	expect(result?.record).toBeNull();
	expect(result?.live?.totals).toEqual({ lines: 2, stops: 3 });
	expect(result?.live?.manifest).toMatchObject({
		provider: 'fixture',
		capabilities: { live_map: 'enabled' },
	});
	for (const ask of [
		engine.getMeasure,
		engine.getRanking,
		engine.getRecordAnswer,
		engine.getScheduleEdition,
	])
		expect(ask).not.toHaveBeenCalled();
});

it('returns the page shell before a client navigation has a schedule or engine answers', async () => {
	const waiting = new Promise(() => undefined);
	engine.getScheduleEdition.mockReturnValueOnce(waiting);
	engine.getMeasure.mockReturnValue(waiting);
	engine.getRanking.mockReturnValue(waiting);
	engine.getRecordAnswer.mockReturnValue(waiting);
	const url = new URL(
		`https://example.test/?provider=fixture&frameMode=record&recordFrom=${from}&recordTo=${to}`,
	);
	const result = await Promise.race([
		Promise.resolve(
			load({
				url,
				request: new Request(url),
				locals: {},
				parent: async () => ({
					providerId: 'fixture',
					provider: {
						id: 'fixture',
						timezone: 'UTC',
						labels: { en: { city: 'Example', operator: 'Example' } },
						inputs: {},
					},
					lang: 'en',
					schedule: null,
				}),
			} as Parameters<typeof load>[0]),
		),
		// The page waits for its answers at most READY_WAIT_MS, then streams the rest.
		new Promise<null>((resolve) => setTimeout(() => resolve(null), READY_WAIT_MS + 100)),
	]);
	expect(result?.record?.punctuality).toBe(waiting);
	expect(result?.record?.totals).toBeInstanceOf(Promise);
});
