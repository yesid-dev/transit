import type { FleetSupplyStep } from '#lib/engine/questionCatalogue.ts';
import { strictIsoDate } from '#lib/record/selection.ts';
import { getCityCatalog, getFleetSupplyCsv } from '#lib/server/engine.ts';
import { validCityId } from '#lib/server/entityIdentity.ts';
import { downloadError, invalidRecordCsv, streamRecordCsv } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, request }) => {
	const lang = params.lang === 'fr' ? 'fr' : 'en';
	const city = url.searchParams.get('provider') ?? '';
	const date = url.searchParams.get('date') ?? '';
	const step: FleetSupplyStep = url.searchParams.get('step') === '15' ? 15 : 60;

	if (!city || !validCityId(city)) return invalidRecordCsv(lang, 'city');
	if (!strictIsoDate(date)) return invalidRecordCsv(lang, 'dates');

	const visitorIp = request.headers.get('cf-connecting-ip');
	const catalog = await getCityCatalog(visitorIp).catch(() => null);
	if (!catalog) return downloadError(lang, 503);
	const provider = catalog.providers.find(({ id }) => id === city);
	if (!provider) return invalidRecordCsv(lang, 'city');

	const upstream = await getFleetSupplyCsv(
		city,
		date,
		lang,
		{ step, visitorIp },
		request.signal,
	).catch(() => null);

	const name = `fleet-supply-${step}min`;
	return streamRecordCsv(upstream, provider, name, { from: date, to: date }, lang);
};
