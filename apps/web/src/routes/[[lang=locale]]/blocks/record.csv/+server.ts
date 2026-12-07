import { isValidScheduleId, strictIsoDate } from '#lib/record/selection.ts';
import { getBlockShiftsCsv, getCityCatalog, type BlocksSelector } from '#lib/server/engine.ts';
import type { BlockId, LineId, VehicleId } from '#lib/server/entityIdentity.ts';
import { validCityId } from '#lib/server/entityIdentity.ts';
import { csvFilename, downloadError, invalidRecordCsv } from '#lib/server/recordCsv.ts';
import { spreadsheetCsv } from '#lib/server/spreadsheetCsv.ts';
import { citationSource, citationSourceText } from '#lib/site/presenter.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, request }) => {
	const lang = params.lang === 'fr' ? 'fr' : 'en';
	const city = url.searchParams.get('provider') ?? '';
	const date = url.searchParams.get('date') ?? '';
	const block = url.searchParams.get('block')?.trim() || undefined;
	const vehicle = url.searchParams.get('vehicle')?.trim() || undefined;
	const line = url.searchParams.get('line')?.trim() || undefined;

	if (!city || !validCityId(city)) return invalidRecordCsv(lang, 'city');
	if (!strictIsoDate(date)) return invalidRecordCsv(lang, 'dates');
	const count = [block, vehicle, line].filter(Boolean).length;
	if (count !== 1) return downloadError(lang, 400);
	const rawSelector = block ?? vehicle ?? line ?? '';
	if (!isValidScheduleId(rawSelector)) return downloadError(lang, 400);
	const selector: BlocksSelector = block
		? { block: block as BlockId }
		: vehicle
			? { vehicle: vehicle as VehicleId }
			: { line: line! as LineId };

	const visitorIp = request.headers.get('cf-connecting-ip');
	const catalog = await getCityCatalog(visitorIp).catch(() => null);
	if (!catalog) return downloadError(lang, 503);
	const provider = catalog.providers.find(({ id }) => id === city);
	if (!provider) return invalidRecordCsv(lang, 'city');

	const upstream = await getBlockShiftsCsv(
		city,
		date,
		lang,
		{ ...selector, visitorIp },
		request.signal,
	).catch(() => null);

	if (
		!upstream?.ok ||
		!upstream.body ||
		!upstream.headers.get('content-type')?.startsWith('text/csv')
	) {
		const status = upstream?.status ?? 503;
		const retryAfter =
			status === 429 || status === 503 ? upstream?.headers.get('retry-after') : null;
		await upstream?.body?.cancel().catch(() => {});
		return downloadError(lang, status, retryAfter);
	}

	const name = block
		? `block-${block}`
		: vehicle
			? `vehicle-shift-${vehicle}`
			: `line-shifts-${line}`;
	const headers = new Headers({
		'content-type': 'text/csv; charset=utf-8',
		'content-disposition': `attachment; filename="${csvFilename(provider.id, name, { from: date, to: date }, lang)}"`,
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
	});
	const operator = provider.labels[lang].operator;
	const source = citationSourceText(citationSource(operator, provider, lang), lang);
	const licenceUrl = provider.download_licence?.url?.[lang] ?? '';
	return new Response(upstream.body.pipeThrough(spreadsheetCsv(lang, source, licenceUrl)), {
		headers,
	});
};
