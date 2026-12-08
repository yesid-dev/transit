import { strictIsoDate } from '#lib/record/selection.ts';
import { getCityCatalog, getScheduleDiffCsv } from '#lib/server/engine.ts';
import { validCityId, validLineId } from '#lib/server/entityIdentity.ts';
import { csvFilename, downloadError, invalidRecordCsv } from '#lib/server/recordCsv.ts';
import { spreadsheetCsv } from '#lib/server/spreadsheetCsv.ts';
import { citationSource, citationSourceText } from '#lib/site/presenter.ts';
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

	const name = line
		? `schedule-changes-line-${line}${direction ? `-dir-${direction}` : ''}`
		: 'schedule-changes';
	const headers = new Headers({
		'content-type': 'text/csv; charset=utf-8',
		'content-disposition': `attachment; filename="${csvFilename(provider.id, name, { from: before, to: after }, lang)}"`,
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
