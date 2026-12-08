import { beforeEach, describe, expect, it, vi } from 'vitest';
import catalog from '../../../e2e/providers.json';
import { csvFilename, recordCsvResponse } from './recordCsv.ts';
import { csvText } from '../../tests/csv.ts';
import { GET as blocksCsv } from '../../routes/[[lang=locale]]/blocks/record.csv/+server.ts';
import { GET as fleetSupplyCsv } from '../../routes/[[lang=locale]]/fleet-supply/record.csv/+server.ts';
import { GET as scheduleChangesCsv } from '../../routes/[[lang=locale]]/schedule-changes/record.csv/+server.ts';

const engine = vi.hoisted(() => ({
	getBlockShiftsCsv: vi.fn(),
	getCityCatalog: vi.fn(),
	getFleetSupplyCsv: vi.fn(),
	getScheduleDiffCsv: vi.fn(),
	getRecordCsv: vi.fn(),
	getScheduleEdition: vi.fn(),
}));
vi.mock('./engine.ts', () => engine);

function download(lang: 'en' | 'fr' = 'en', options?: Parameters<typeof recordCsvResponse>[5]) {
	const url = new URL(
		'https://transit.yesid.dev/metrics/record.csv?provider=stm&recordFrom=2026-11-15&recordTo=2026-11-15',
	);
	return recordCsvResponse(
		{ path: '/measure', parameters: { measure: 'on_time' } },
		url,
		new Request(url),
		lang,
		'on_time.csv',
		options,
	);
}

beforeEach(() => {
	engine.getCityCatalog.mockReset().mockResolvedValue(catalog);
	engine.getRecordCsv.mockReset();
	engine.getScheduleEdition.mockReset().mockResolvedValue(null);
});

const city = catalog.providers[0]!.id;

function toolRoute<E>(GET: (event: E) => Response | Promise<Response>, search: string) {
	const url = new URL(`https://transit.yesid.dev/record.csv?provider=${city}&${search}`);
	return async () => GET({ params: {}, url, request: new Request(url) } as E);
}

/** Every route that streams an engine CSV, with the engine read it makes. */
const csvRoutes = [
	['Record', engine.getRecordCsv, () => download()],
	['blocks', engine.getBlockShiftsCsv, toolRoute(blocksCsv, 'date=2026-11-15&block=1')],
	['fleet supply', engine.getFleetSupplyCsv, toolRoute(fleetSupplyCsv, 'date=2026-11-15')],
	[
		'schedule changes',
		engine.getScheduleDiffCsv,
		toolRoute(scheduleChangesCsv, 'before=2026-11-01&after=2026-11-15'),
	],
] as const;

describe.each(csvRoutes)('the %s CSV route', (_route, read, request) => {
	beforeEach(() => {
		read.mockReset();
	});

	it.each([400, 404, 409, 422])('preserves a permanent upstream error (%i)', async (status) => {
		read.mockResolvedValueOnce(new Response('invalid question', { status }));
		const response = await request();
		expect(response.status).toBe(status);
		expect(await response.text()).toContain('This selection cannot be downloaded.');
	});

	it.each([401, 405, 429, 500, 504])('answers an upstream %i as temporary', async (status) => {
		read.mockResolvedValueOnce(
			new Response('upstream failure', { status, headers: { 'retry-after': '60' } }),
		);
		const response = await request();
		expect(response.status).toBe(503);
		// Only a busy 503 passes on when to ask again.
		expect(response.headers.get('retry-after')).toBeNull();
		expect(await response.text()).toContain('temporarily unavailable');
	});

	it('answers a success that is not CSV as temporary', async () => {
		read.mockResolvedValueOnce(Response.json({}));
		const response = await request();
		expect(response.status).toBe(503);
		expect(await response.text()).toContain('temporarily unavailable');
	});

	it('preserves Retry-After on a busy answer', async () => {
		read.mockResolvedValueOnce(
			new Response('busy', { status: 503, headers: { 'retry-after': '60' } }),
		);
		const response = await request();
		expect(response.status).toBe(503);
		expect(response.headers.get('retry-after')).toBe('60');
	});

	it('says when the file is the last good answer', async () => {
		read.mockResolvedValueOnce(
			new Response('Measure,Value\r\non_time,0.8\r\n', {
				headers: { 'content-type': 'text/csv', 'x-transit-answer': 'last-good' },
			}),
		);
		const response = await request();
		expect(response.status).toBe(200);
		expect(response.headers.get('x-transit-answer')).toBe('last-good');
		expect(response.headers.get('content-disposition')).toContain('attachment');
	});
});

it('rejects invalid transformed dates before starting a CSV read', async () => {
	const response = await download('fr', {
		selectPeriod: () => ({ from: '2026-11-15', to: '2026-02-30' }),
	});
	expect(response.status).toBe(400);
	expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
	expect(await response.text()).toContain('Vérifiez la ville, les dates et la mesure.');
	expect(engine.getRecordCsv).not.toHaveBeenCalled();
});

it('answers a missing identity with a plain localized 404 before requesting CSV', async () => {
	const response = await download('fr', {
		identity: { code: 'LINE_NOT_FOUND', check: async () => 'missing' },
	});
	expect(response.status).toBe(404);
	expect(response.headers.get('content-disposition')).toBeNull();
	expect(await response.text()).toBe('Cette ligne est introuvable.\n');
	expect(engine.getRecordCsv).not.toHaveBeenCalled();
});

it('reports a transport outage as temporary and attaches the request cancellation signal', async () => {
	engine.getRecordCsv.mockRejectedValueOnce(new Error('engine unreachable'));
	const response = await download();
	expect(response.status).toBe(503);
	expect(await response.text()).toContain('temporarily unavailable');
	expect(engine.getRecordCsv).toHaveBeenCalledWith(
		expect.any(Object),
		expect.any(Object),
		'en',
		expect.any(AbortSignal),
	);
});

it.each([
	['en', ['Measure,Value\r', '\non_time,0.8'], 'stm-on_time-2026-11-15-en.csv'],
	['fr', ['\ufeffMesure,Valeur\r\non_time,0', '.8\r\n'], 'stm-on_time-2026-11-15-fr.csv'],
] as const)(
	'writes a %s spreadsheet file with its network, dates and language in its name',
	async (lang, chunks, name) => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		});
		engine.getRecordCsv.mockResolvedValueOnce(
			new Response(body, { headers: { 'content-type': 'text/csv' } }),
		);
		const response = await download(lang);
		expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${name}"`);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const [header, row] = csvText(new Uint8Array(await response.arrayBuffer())).split('\r\n');
		expect(header).toBe(
			lang === 'fr'
				? 'Identifiant de la mesure,Mesure,Valeur,Source des données et licence,Adresse de la licence'
				: 'Measure ID,Measure,Value,Data source and licence,Licence URL',
		);
		expect(row).toMatch(
			lang === 'fr' ? /^on_time,Part à l’heure,0\.8,/u : /^on_time,On-time share,0\.8,/u,
		);
	},
);

it('names two downloads of different pages, dates or languages apart', () => {
	const week = { from: '2026-11-19', to: '2026-11-25' };
	expect(csvFilename('stm', 'line-51-punctuality.csv', week, 'en')).toBe(
		'stm-line-51-punctuality-2026-11-19-to-2026-11-25-en.csv',
	);
	expect(csvFilename('octranspo', 'line-5-punctuality.csv', week, 'fr')).toBe(
		'octranspo-line-5-punctuality-2026-11-19-to-2026-11-25-fr.csv',
	);
	expect(csvFilename('stm', 'stop-Côte/Vertu 2-delay.csv', week, 'en')).toBe(
		'stm-stop-Cote-Vertu-2-delay-2026-11-19-to-2026-11-25-en.csv',
	);
});

it('forwards frame cuts only when a CSV route opts into them', async () => {
	const cutUrl = new URL(
		'https://transit.yesid.dev/record.csv?provider=stm&recordFrom=2026-11-15&recordTo=2026-11-15&day_type=weekday&time_band=morning',
	);
	const okCsv = () =>
		new Response('Measure,Value\r\non_time,0.8', { headers: { 'content-type': 'text/csv' } });

	engine.getRecordCsv.mockResolvedValueOnce(okCsv());
	await recordCsvResponse(
		{ path: '/measure', parameters: { measure: 'on_time' } },
		cutUrl,
		new Request(cutUrl),
		'en',
		'daily.csv',
	);
	expect(engine.getRecordCsv.mock.calls[0]?.[1]).not.toHaveProperty('day_type');
	expect(engine.getRecordCsv.mock.calls[0]?.[1]).not.toHaveProperty('time_band');

	engine.getRecordCsv.mockResolvedValueOnce(okCsv());
	await recordCsvResponse(
		{ path: '/measure', parameters: { measure: 'on_time' } },
		cutUrl,
		new Request(cutUrl),
		'en',
		'vehicle.csv',
		{ cuts: 'day' },
	);
	expect(engine.getRecordCsv.mock.calls[1]?.[1]).toMatchObject({ day_type: 'weekday' });
	expect(engine.getRecordCsv.mock.calls[1]?.[1]).not.toHaveProperty('time_band');

	engine.getRecordCsv.mockResolvedValueOnce(okCsv());
	await recordCsvResponse(
		{ path: '/measure', parameters: { measure: 'on_time' } },
		cutUrl,
		new Request(cutUrl),
		'en',
		'overview.csv',
		{ cuts: 'all' },
	);
	expect(engine.getRecordCsv.mock.calls[2]?.[1]).toMatchObject({
		day_type: 'weekday',
		time_band: 'morning',
	});
});

it('fetches catalog and schedule edition in parallel when identity needs the timetable', async () => {
	const pendingCatalog = Promise.withResolvers<typeof catalog>();
	engine.getCityCatalog.mockReturnValueOnce(pendingCatalog.promise);
	const edition = { date: '2026-11-15', routes: [{ id: '51' }], stops: [] };
	engine.getScheduleEdition.mockResolvedValueOnce(edition);
	engine.getRecordCsv.mockResolvedValueOnce(
		new Response('Measure,Value\r\non_time,0.8\r\n', {
			headers: { 'content-type': 'text/csv; charset=utf-8' },
		}),
	);
	const check = vi.fn(async (_provider, _scope, schedule) =>
		schedule === edition ? ('available' as const) : ('missing' as const),
	);
	const pending = download('en', {
		identity: { code: 'LINE_NOT_FOUND', needsSchedule: true, check },
	});
	// Schedule fetch starts immediately, before the catalog resolves.
	expect(engine.getCityCatalog).toHaveBeenCalledTimes(1);
	expect(engine.getScheduleEdition).toHaveBeenCalledTimes(1);
	pendingCatalog.resolve(catalog);
	const response = await pending;
	expect(response.status).toBe(200);
	expect(check).toHaveBeenCalledWith(
		expect.objectContaining({ id: 'stm' }),
		expect.any(Object),
		edition,
	);
});
