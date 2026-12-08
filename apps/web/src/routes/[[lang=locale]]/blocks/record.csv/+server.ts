import { strictIsoDate } from '#lib/record/selection.ts';
import { getBlockShiftsCsv, getCityCatalog, type BlocksSelector } from '#lib/server/engine.ts';
import {
	validBlockId,
	validCityId,
	validLineId,
	validVehicleId,
} from '#lib/server/entityIdentity.ts';
import { downloadError, invalidRecordCsv, streamRecordCsv } from '#lib/server/recordCsv.ts';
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
	const selector: BlocksSelector | null = validBlockId(block)
		? { block }
		: validVehicleId(vehicle)
			? { vehicle }
			: validLineId(line)
				? { line }
				: null;
	if (!selector) return downloadError(lang, 400);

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

	const name = block
		? `block-${block}`
		: vehicle
			? `vehicle-shift-${vehicle}`
			: `line-shifts-${line}`;
	return streamRecordCsv(upstream, provider, name, { from: date, to: date }, lang);
};
