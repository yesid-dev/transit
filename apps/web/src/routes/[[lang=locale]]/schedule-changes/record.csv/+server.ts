import { strictIsoDate } from '#lib/record/selection.ts';
import { getCityCatalog, getScheduleDiffCsv } from '#lib/server/engine.ts';
import { validCityId, validLineId } from '#lib/server/entityIdentity.ts';
import { downloadError, invalidRecordCsv, streamRecordCsv } from '#lib/server/recordCsv.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, request }) => {
	const lang = params.lang === 'fr' ? 'fr' : 'en';
	const city = url.searchParams.get('provider') ?? '';
	const before = url.searchParams.get('before') ?? '';
	const after = url.searchParams.get('after') ?? '';
	const line = url.searchParams.get('line')?.trim() || undefined;
	const rawDirection = url.searchParams.get('direction');
	const direction =
		line && (rawDirection === '0' || rawDirection === '1') ? rawDirection : undefined;

	if (!city || !validCityId(city)) return invalidRecordCsv(lang, 'city');
	if (line !== undefined && !validLineId(line)) return downloadError(lang, 400);
	if (!strictIsoDate(before) || !strictIsoDate(after) || before >= after)
		return invalidRecordCsv(lang, 'dates');

	const visitorIp = request.headers.get('cf-connecting-ip');
	const catalog = await getCityCatalog(visitorIp).catch(() => null);
	if (!catalog) return downloadError(lang, 503);
	const provider = catalog.providers.find(({ id }) => id === city);
	if (!provider) return invalidRecordCsv(lang, 'city');

	const upstream = await getScheduleDiffCsv(
		city,
		before,
		after,
		lang,
		{ line, direction, visitorIp },
		request.signal,
	).catch(() => null);

	const name = line
		? `schedule-changes-line-${line}${direction ? `-dir-${direction}` : ''}`
		: 'schedule-changes';
	return streamRecordCsv(upstream, provider, name, { from: before, to: after }, lang);
};
