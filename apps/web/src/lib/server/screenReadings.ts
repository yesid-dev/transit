import type { LineId, StopId, TripId, VehicleId } from '../../../../../contracts/v2.ts';
import type { RecoveryScreen } from '#lib/features/record/recordReadings.ts';
import { rankingPath } from '#lib/features/rankings/rankingSelection.ts';
import { fleetView, projectFleetAnswer } from '#lib/features/vehicles/vehicleFleet.ts';
import type { Locale } from '#lib/i18n/index.ts';
import {
	asksForLive,
	distinctRouteTypes,
	frameClock,
	parseFrameCuts,
	resolveCityRouteType,
	setFrameMode,
} from '#lib/site/frameState.ts';
import { departureFromKey } from '#lib/features/record/departureIdentity.ts';
import {
	getCityCatalog,
	getMethodCatalog,
	getScheduleEdition,
	type EnginePeriod,
} from './engine.ts';
import {
	dailyDirectory,
	departureDay,
	departureReading,
	loadDailyRecord,
	loadDepartureRecord,
} from './departureDailyRecord.ts';
import { readLinesRecord } from './finderRecord.ts';
import { readHealthRecord } from './healthRecord.ts';
import { lineDirection, loadLineRecord } from './lineRecord.ts';
import { loadNetworkRecord } from './networkRecord.ts';
import { getDownloadWindow } from './downloads.ts';
import { vehicleIdentity } from './entityIdentity.ts';
import {
	identityReading,
	listedIdentity,
	reloading,
	type IdentityReading,
} from './lateIdentity.ts';
import { findTrip, tripReading } from './tripIdentity.ts';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { loadAlertRecord } from './alertRecord.ts';
import { readOverviewRecord } from './overviewRecord.ts';
import { loadRankingsRecord } from './rankingsRecord.ts';
import { projectStops } from './stopListing.ts';
import { loadStopRecord } from './stopRecord.ts';
import { readVehicleSections } from './vehicleRecord.ts';

export type ScreenTarget =
	| { screen: 'line'; id: LineId }
	| { screen: 'stop'; id: StopId }
	| { screen: 'vehicle'; id: VehicleId }
	| { screen: 'trip'; id: TripId }
	| { screen: Exclude<RecoveryScreen, 'line' | 'stop' | 'vehicle' | 'trip'>; id: string };

export type ScreenAgain = ScreenTarget & {
	/** The period, city and visitor of the page that asked first. */
	scope: EnginePeriod & { visitorIp: string | null };
	/** The page's own address parameters: its direction, list view or ranking. */
	page: URLSearchParams;
	lang: Locale;
	request: Request;
	/** The request's own fetch, for live readings served by this app. */
	fetch: typeof fetch;
};

/** The page's address with its dates pinned, for screens that read their choices from it. */
function pinnedPage({ page, scope }: ScreenAgain, path: string) {
	const url = new URL(path, 'https://transit.invalid');
	url.search = page.toString();
	setFrameMode(url.searchParams, 'record');
	url.searchParams.delete('period');
	url.searchParams.set('recordFrom', scope.from);
	url.searchParams.set('recordTo', scope.to);
	return url;
}

async function publicCity(city: string, visitorIp: string | null) {
	try {
		return (await getCityCatalog(visitorIp)).providers.find(({ id }) => id === city) ?? null;
	} catch {
		return null;
	}
}

const samePeriod = (period: { from: string; to: string } | null, scope: EnginePeriod) =>
	period?.from === scope.from && period.to === scope.to;

/**
 * Whether a detail page's subject exists, asked again. The page was drawn without it, so once it
 * is confirmed the browser loads the page's own data. A missing one needs nothing more.
 */
async function identityAgain(again: ScreenAgain): Promise<IdentityReading> {
	const { city, visitorIp } = again.scope;
	// The city list first: this server then keeps the timetable it reads next for the page.
	const provider = await publicCity(city, visitorIp);
	if (!provider) return { kind: 'busy' };
	const clock = frameClock(provider);
	const scope = { city, visitorIp };
	const { page, request, fetch } = again;
	switch (again.screen) {
		case 'line':
		case 'stop': {
			const current = await getScheduleEdition(city, visitorIp).catch(() => null);
			const entity =
				again.screen === 'line'
					? ({ kind: 'line', id: again.id } as const)
					: ({ kind: 'stop', id: again.id } as const);
			return reloading(await listedIdentity(entity, clock, scope, { current }));
		}
		case 'departure':
			return reloading(
				await departureReading(
					{
						identity: departureFromKey(again.id),
						trip: page.get('trip'),
						live: asksForLive(page),
						provider,
					},
					clock,
					scope,
					request.signal,
					fetch,
				),
			);
		case 'vehicle':
			return reloading(
				identityReading(
					await vehicleIdentity(
						again.id,
						clock,
						scope,
						provider.inputs.vehicle_positions,
						() => fetchCaptureSnapshot(city, request.signal, fetch),
						request.signal,
					),
				),
			);
		case 'trip':
			return tripReading(await findTrip(again.id, city, provider, visitorIp));
		default:
			return { kind: 'busy' };
	}
}

/**
 * The named readings of one screen, asked again with the page's own cut, in the same places as
 * in its page data. Readings that come with another (the Overview's three stop names) come too.
 */
export async function readScreenAgain(again: ScreenAgain, only: ReadonlySet<string>) {
	if (only.has('identity')) return { identity: identityAgain(again) };
	const { scope, page, lang, request } = again;
	const { city, visitorIp } = scope;
	const rawCuts = parseFrameCuts(page);
	const baseCuts = {
		...(rawCuts.day_type ? { day_type: rawCuts.day_type } : {}),
		...(rawCuts.time_band ? { time_band: rawCuts.time_band } : {}),
	};
	let editionPromise: ReturnType<typeof getScheduleEdition> | null = null;
	const timetable = () => (editionPromise ??= getScheduleEdition(city, visitorIp));
	const cityRouteTypes = async () => {
		const edition = await timetable().catch(() => null);
		return edition ? distinctRouteTypes(edition.routes) : [];
	};
	const resolvedCuts = async () => {
		const route_type =
			rawCuts.route_type !== undefined
				? resolveCityRouteType(rawCuts.route_type, await cityRouteTypes())
				: undefined;
		return {
			...baseCuts,
			...(route_type !== undefined ? { route_type } : {}),
		};
	};
	const cutScope = async () => ({ ...scope, ...(await resolvedCuts()) });
	const fleetCutScope = async () => {
		const cuts = await resolvedCuts();
		return {
			...scope,
			...(cuts.day_type ? { day_type: cuts.day_type } : {}),
			...(cuts.route_type !== undefined ? { route_type: cuts.route_type } : {}),
		};
	};
	const vehicleScope = {
		...scope,
		...(baseCuts.day_type ? { day_type: baseCuts.day_type } : {}),
	};
	switch (again.screen) {
		case 'overview':
			return readOverviewRecord(asksForLive(page) ? scope : await cutScope(), timetable, only);
		case 'lines':
			return readLinesRecord(await cutScope(), only);
		case 'line':
			return loadLineRecord(
				{ from: scope.from, to: scope.to },
				city,
				again.id,
				lineDirection(page),
				visitorIp,
				false,
				only,
				baseCuts,
			);
		case 'stop':
			return loadStopRecord({ ...scope, ...baseCuts }, again.id, only);
		case 'vehicle':
			return readVehicleSections(vehicleScope, again.id, only);
		case 'departure': {
			const identity = departureFromKey(again.id);
			return {
				sections: identity
					? loadDepartureRecord(scope, identity, departureDay(page, scope), only)
					: [],
			};
		}
		case 'trip':
			// Its address always leads elsewhere: the page has no readings of its own.
			return {};
		case 'vehicles': {
			const fleet = readVehicleSections(await fleetCutScope(), undefined, only).sections[0]?.answer;
			return { fleet: fleet?.then((result) => projectFleetAnswer(result, fleetView(page), lang)) };
		}
		case 'network':
			return loadNetworkRecord(await cutScope(), only);
		case 'alerts':
			return { sections: loadAlertRecord(scope, only) };
		case 'metrics':
			return { catalog: only.has('catalog') ? getMethodCatalog(visitorIp) : undefined };
		case 'download':
			return {
				listing: only.has('listing')
					? getDownloadWindow(city, { from: scope.from, to: scope.to }, visitorIp)
					: undefined,
				methods: only.has('methods') ? getMethodCatalog(visitorIp) : undefined,
			};
		case 'status':
			// Only a screen that tracks alerts has their reading to ask again.
			return readHealthRecord(scope, true, only);
		case 'stops': {
			if (!only.has('punctuality')) return {};
			const [provider, edition] = await Promise.all([publicCity(city, visitorIp), timetable()]);
			if (!provider || !edition) return {};
			const url = pinnedPage(again, '/stops');
			const { finderRecord } = projectStops(edition, url, request, city, provider, lang);
			return samePeriod(finderRecord?.period ?? null, scope) ? { ...finderRecord } : {};
		}
		case 'rankings': {
			const [provider, edition] = await Promise.all([
				publicCity(city, visitorIp),
				only.has('answer') || rawCuts.route_type !== undefined
					? timetable()
					: Promise.resolve(null),
			]);
			if (!provider) return {};
			const routeTypes = edition ? distinctRouteTypes(edition.routes) : undefined;
			const record = await loadRankingsRecord(
				rankingPath,
				{
					url: pinnedPage(again, rankingPath),
					request,
					schedule: only.has('answer') ? edition : undefined,
					parent: async () => ({ providerId: city, provider, routeTypes }),
				},
				only,
			);
			return samePeriod(record.period, scope) ? record : {};
		}
		case 'receipt': {
			const edition = only.has('messages') || only.has('stops') ? await timetable() : null;
			const lineNumbers = new Map(edition?.routes.map(({ id, short }) => [id, short || id]));
			const { sections } = loadDailyRecord(
				scope,
				true,
				lang,
				(line) => lineNumbers.get(line) ?? line,
				only,
			);
			const stops = sections.find(({ section }) => section === 'stops')?.answer;
			return { sections, directory: dailyDirectory(stops, async () => edition) };
		}
	}
}
