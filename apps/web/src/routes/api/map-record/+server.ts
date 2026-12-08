import { json, type RequestHandler } from '@sveltejs/kit';
import { MAP_RECORD_BUSY, mapRecordAnswer } from '#lib/features/map/recordMapAnswer.ts';
import { recordLayerAnswer } from '#lib/features/map/recordLayerAnswer.ts';
import { mapRecordQuestion } from '#lib/server/engineQuestion.ts';
import { getCityCatalog, query } from '#lib/server/engine.ts';
import { frameClock, periodError } from '#lib/site/frameState.ts';
import { readMapDayType, readMapHours, readMapVehicleType } from '#lib/filters/mapReadings.ts';
import { readScheduleLineIds, validCityId, validLineId } from '#lib/server/entityIdentity.ts';
import { isReadingsLayer } from '#lib/site/mapFrame.ts';
import { WAITING_KINDS } from '#lib/site/ready.ts';

const FALLBACK_TIMEZONE = 'America/Toronto';
const MIN_UTC_OFFSET_MS = -12 * 3_600_000;
const MAX_UTC_OFFSET_MS = 14 * 3_600_000;

function utcDayAt(ms: number) {
	return new Date(ms).toISOString().slice(0, 10);
}

async function cityToday(city: string, visitorIp: string | null, now: Date) {
	const catalog = await getCityCatalog(visitorIp).catch(() => null);
	const timezone = catalog?.providers.find(({ id }) => id === city)?.timezone ?? FALLBACK_TIMEZONE;
	return frameClock({ timezone }, now).today;
}

export const GET: RequestHandler = async ({ url, request }) => {
	const city = url.searchParams.get('city') ?? '';
	const from = url.searchParams.get('from') ?? '';
	const to = url.searchParams.get('to') ?? '';
	const layer = url.searchParams.get('layer');
	const additionalReading = isReadingsLayer(layer);
	const now = new Date();
	const latestToday = utcDayAt(now.getTime() + MAX_UTC_OFFSET_MS);
	if (
		!validCityId(city) ||
		periodError({ from, to }, latestToday) ||
		[
			'city',
			'from',
			'to',
			'line',
			'direction',
			'layer',
			'lines',
			'route_type',
			'day_type',
			'hour_from',
			'hour_to',
		].some((key) => url.searchParams.getAll(key).length > 1) ||
		(layer !== null && layer !== 'corridors' && !additionalReading)
	) {
		return json({ state: 'invalid_period' }, { status: 400 });
	}
	const line = url.searchParams.get('line') ?? undefined;
	const direction = url.searchParams.get('direction') ?? undefined;
	const rawLines = url.searchParams.get('lines');
	const lines = rawLines !== null ? readScheduleLineIds(rawLines) : undefined;
	const rawType = url.searchParams.get('route_type');
	const vehicleType = readMapVehicleType(rawType);
	const rawDayType = url.searchParams.get('day_type');
	const dayType = readMapDayType(rawDayType);
	const hourFrom = url.searchParams.get('hour_from');
	const hourTo = url.searchParams.get('hour_to');
	const hours = readMapHours(hourFrom, hourTo);
	const corridors = layer === 'corridors';
	const network = corridors && line === undefined;
	if (line !== undefined && !validLineId(line)) {
		return json({ state: 'invalid_line' }, { status: 400 });
	}
	if (
		(rawLines !== null && (lines === null || line !== undefined || url.search.length > 4096)) ||
		(rawType !== null && vehicleType === undefined) ||
		(rawDayType !== null && dayType === undefined) ||
		((hourFrom !== null || hourTo !== null) && hours === undefined)
	) {
		return json({ state: 'invalid_filters' }, { status: 400 });
	}
	if (direction !== undefined && !['0', '1'].includes(direction)) {
		return json({ state: 'invalid_direction' }, { status: 400 });
	}
	const visitorIp = request.headers.get('cf-connecting-ip');
	const earliestToday = utcDayAt(now.getTime() + MIN_UTC_OFFSET_MS);
	if (to > earliestToday && periodError({ from, to }, await cityToday(city, visitorIp, now))) {
		return json({ state: 'invalid_period' }, { status: 400 });
	}
	const question = mapRecordQuestion({ city, from, to }, line, direction, layer ?? undefined, {
		lines: lines ?? undefined,
		vehicleType,
		dayType,
		hours,
	});
	// Corridor and wait readings can scan a long Record period.
	const result = await query(
		question,
		mapRecordAnswer.or(recordLayerAnswer),
		visitorIp,
		question.parameters.measure !== 'late',
		request.signal,
	);
	if (result.kind === 'unreachable') {
		if (network && result.reason) return json({ state: 'choose_line' }, { status: 409 });
		if (result.status === 400) return json({ state: 'invalid_request' }, { status: 400 });
	}
	// Busy, or cut at its limit: the map waits for a turn and asks again, like Record pages.
	if (WAITING_KINDS.has(result.kind)) {
		const headers = new Headers({ 'cache-control': 'no-store' });
		if (result.kind === 'busy' && result.retryAfterMs !== undefined) {
			headers.set('retry-after', String(Math.ceil(result.retryAfterMs / 1000)));
		}
		return json({ state: MAP_RECORD_BUSY }, { status: 503, headers });
	}
	if (
		result.kind !== 'answer' ||
		result.answer.measure !== question.parameters.measure ||
		(result.answer.measure === 'mean_time_lost' &&
			network !== (result.answer.direction === undefined))
	) {
		return json(
			{ state: 'unavailable' },
			{ status: 503, headers: { 'cache-control': 'no-store' } },
		);
	}
	return json(
		{ ...result.answer, stale: result.lastGood ?? false },
		{
			headers: { 'cache-control': 'no-store' },
		},
	);
};
