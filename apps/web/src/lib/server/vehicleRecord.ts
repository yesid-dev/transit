import type { CityId, VehicleId } from '../../../../../contracts/v2.ts';
import { frameClock, type FrameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import {
	getRecordAnswer,
	getRecordSeries,
	getVehicleDayAnswers,
	type EnginePeriod,
	type RecordQuery,
	type RecordSeries,
} from './engine.ts';
import { invalidRecordCsv, missingRecordCsv, recordCsvResponse } from './recordCsv.ts';
import { validVehicleId, vehicleIdentity } from './entityIdentity.ts';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { readingFilter } from './readingFilter.ts';
import { fleetQuestion } from './screenQuestions.ts';

const queries = {
	fleet: fleetQuestion,
	service: { measure: 'vehicles' },
	lines: { measure: 'vehicle_trips_run', group: 'line' },
	reporting: { measure: 'vehicle_reporting_gaps_per_100_hours' },
	completion: { measure: 'vehicle_unfinished_trips' },
	punctuality: { measure: 'vehicle_on_time' },
} as const;

export type VehicleSection = keyof typeof queries;

function recordQuery(section: VehicleSection, id?: VehicleId): RecordQuery {
	return { path: '/measure', parameters: { ...queries[section], ...(id ? { vehicle: id } : {}) } };
}

export function readVehicleSections(
	scope: EnginePeriod,
	id?: VehicleId,
	only?: ReadonlySet<string>,
) {
	// Unfinished trips are not tracked for any vehicle: the page says so once, under About these
	// figures, and its CSV section stays available by address.
	const sections: VehicleSection[] = id
		? ['service', 'lines', 'reporting', 'punctuality']
		: ['fleet'];
	const include = readingFilter(only);
	const bundled =
		id && include('service') && include('days') ? getVehicleDayAnswers(id, scope) : null;
	return {
		sections: sections.filter(include).map((section) => ({
			section,
			answer:
				section === 'service' && bundled
					? bundled.service
					: getRecordAnswer(recordQuery(section, id), scope),
		})),
		days:
			id && include('days')
				? (bundled?.days ??
					getRecordAnswer(
						{
							path: '/measure',
							parameters: { ...recordQuery('service', id).parameters, group: 'day' },
						},
						scope,
					))
				: null,
	};
}

/** When a vehicle was last in service on the chosen dates, and its busiest line that day. */
export type VehicleLastSeen =
	| { kind: 'seen'; day: string; line: string | null }
	| { kind: 'absent'; from: string; to: string }
	| { kind: 'unavailable' };

export async function readVehicleLastSeen(
	scope: EnginePeriod,
	id: VehicleId,
): Promise<VehicleLastSeen> {
	const days = await getRecordAnswer(
		{ path: '/measure', parameters: { measure: 'vehicles', vehicle: id, group: 'day' } },
		scope,
	);
	if (days.kind !== 'answer' || days.answer.form !== 'series') return { kind: 'unavailable' };
	const measured = days.answer.cells.filter(({ state }) => state === 'measured');
	const day = measured
		.flatMap(({ key, value }) =>
			typeof key.day === 'string' && (value.vehicle_days_in_service ?? 0) > 0 ? [key.day] : [],
		)
		.sort()
		.at(-1);
	if (!day)
		return measured.length || days.answer.evidence.days_measured?.length
			? { kind: 'absent', from: scope.from, to: scope.to }
			: { kind: 'unavailable' };
	const lines = await getRecordAnswer(recordQuery('lines', id), { ...scope, from: day, to: day });
	let line: string | null = null;
	let most = 0;
	if (lines.kind === 'answer' && lines.answer.form === 'series')
		for (const { key, state, value } of lines.answer.cells) {
			const trips = state === 'measured' ? (value.vehicle_trips_run ?? 0) : 0;
			if (typeof key.line === 'string' && trips > most) [line, most] = [key.line, trips];
		}
	return { kind: 'seen', day, line };
}

export function vehicleLineBenchmark(assignments: RecordSeries, network: RecordSeries) {
	const shares = new Map(
		network.cells.flatMap(({ key, value, state }) =>
			typeof key.line === 'string' && state === 'measured' && value.on_time != null
				? [[key.line, value.on_time] as const]
				: [],
		),
	);
	let trips = 0;
	let weighted = 0;
	for (const { key, state, value } of assignments.cells) {
		if (state !== 'measured' || typeof key.line !== 'string') continue;
		const count = value.vehicle_trips_run;
		const share = shares.get(key.line);
		if (count == null || count <= 0 || share == null) continue;
		trips += count;
		weighted += count * share;
	}
	return trips ? weighted / trips : null;
}

export function loadVehiclePage(
	url: URL,
	request: Request,
	city: CityId,
	clock: FrameClock,
	id?: VehicleId,
	routeTypes?: readonly number[],
) {
	const { mode, period, day_type, route_type } = parseAnswerFrameState(
		url.searchParams,
		clock,
		routeTypes,
	);
	const baseScope = period && {
		...period,
		city,
		visitorIp: request.headers.get('cf-connecting-ip'),
	};
	const recordScope = baseScope && {
		...baseScope,
		day_type,
		...(id === undefined && route_type !== undefined ? { route_type } : {}),
	};
	const record = mode === 'record' && recordScope ? readVehicleSections(recordScope, id) : null;
	const assignments = record?.sections.find(({ section }) => section === 'lines')?.answer;
	const lineBenchmark =
		recordScope && assignments
			? Promise.all([
					assignments,
					getRecordSeries({ measure: 'on_time', group: 'line' }, recordScope),
				]).then(([lines, network]) =>
					lines.kind === 'answer' && lines.answer.form === 'series' && network.kind === 'answer'
						? vehicleLineBenchmark(lines.answer, network.answer)
						: null,
				)
			: null;
	return {
		mode,
		period,
		city,
		id,
		...(record ?? { sections: [], days: null }),
		lineBenchmark,
		lastSeen: mode === 'live' && baseScope && id ? readVehicleLastSeen(baseScope, id) : null,
	};
}

/** The same page before its vehicle is confirmed: nothing has been asked yet. */
export function waitingVehiclePage(
	url: URL,
	city: CityId,
	clock: FrameClock,
	id: VehicleId,
): ReturnType<typeof loadVehiclePage> {
	const { mode, period } = parseAnswerFrameState(url.searchParams, clock);
	return { mode, period, city, id, sections: [], days: null, lineBenchmark: null, lastSeen: null };
}

export function vehicleCsv(
	url: URL,
	request: Request,
	language?: string,
	id?: string,
	fetcher?: typeof fetch,
) {
	const section = url.searchParams.get('section') ?? '';
	const lang = language === 'fr' ? 'fr' : 'en';
	if (id !== undefined && !validVehicleId(id)) return missingRecordCsv(lang, 'VEHICLE_NOT_FOUND');
	if (!Object.hasOwn(queries, section) || (section === 'fleet') === Boolean(id))
		return invalidRecordCsv(lang);
	return recordCsvResponse(
		recordQuery(section as VehicleSection, id),
		url,
		request,
		lang,
		id ? `vehicle-${id}-${section}.csv` : `vehicles-${section}.csv`,
		id
			? {
					cuts: 'day',
					identity: {
						code: 'VEHICLE_NOT_FOUND',
						check: (provider, scope) =>
							vehicleIdentity(
								id,
								frameClock(provider),
								{ ...scope, signal: request.signal },
								provider.inputs.vehicle_positions,
								() => fetchCaptureSnapshot(scope.city, request.signal, fetcher),
							),
					},
				}
			: { cuts: 'day' },
	);
}
