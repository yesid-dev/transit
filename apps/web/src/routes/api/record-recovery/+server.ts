import { json, type RequestHandler } from '@sveltejs/kit';
import {
	READING_PATH,
	readingName,
	readingPaths,
	recoveryScreens,
	type RecoveryScreen,
} from '#lib/features/record/recordReadings.ts';
import { readScreenAgain, type ScreenTarget } from '#lib/server/screenReadings.ts';
import { periodError } from '#lib/site/frameState.ts';
import { departureFromKey } from '#lib/features/record/departureIdentity.ts';
import {
	validCityId,
	validLineId,
	validStopId,
	validTripId,
	validVehicleId,
} from '#lib/server/entityIdentity.ts';

const MAX_READINGS = 20;

function parseScreenTarget(screen: RecoveryScreen | undefined, id: string): ScreenTarget | null {
	if (!screen) return null;
	switch (screen) {
		case 'line':
			return validLineId(id) ? { screen, id } : null;
		case 'stop':
			return validStopId(id) ? { screen, id } : null;
		case 'vehicle':
			return validVehicleId(id) ? { screen, id } : null;
		case 'departure':
			// "trip" is a departure known only by the trip its address names.
			return id.length <= 300 && (id === 'trip' || departureFromKey(id)) ? { screen, id } : null;
		case 'trip':
			return validTripId(id) ? { screen, id } : null;
		default:
			return id === '' ? { screen, id } : null;
	}
}

/** Asks one screen's missing readings again, with the cut of the page that asked first. */
export const GET: RequestHandler = async ({ request, url, fetch }) => {
	const { searchParams } = url;
	const screen = recoveryScreens.find((name) => name === searchParams.get('screen'));
	const city = searchParams.get('city') ?? '';
	const id = searchParams.get('id') ?? '';
	const from = searchParams.get('from') ?? '';
	const to = searchParams.get('to') ?? '';
	const page = searchParams.get('page') ?? '';
	const paths = (searchParams.get('readings') ?? '').split(',');
	const target = parseScreenTarget(screen, id);
	if (
		!target ||
		!validCityId(city) ||
		page.length > 2048 ||
		paths.length > MAX_READINGS ||
		paths.some((path) => !READING_PATH.test(path)) ||
		periodError({ from, to }, '9999-12-31')
	) {
		return json({}, { status: 400 });
	}
	const root = await readScreenAgain(
		{
			...target,
			scope: { from, to, city, visitorIp: request.headers.get('cf-connecting-ip') },
			page: new URLSearchParams(page),
			lang: searchParams.get('lang') === 'fr' ? 'fr' : 'en',
			request,
			fetch,
		},
		new Set(paths.map(readingName)),
	);
	const results = await Promise.all(
		[...readingPaths(root)].map(async ([path, reading]) => [path, await reading]),
	);
	return json(Object.fromEntries(results), { headers: { 'cache-control': 'no-store' } });
};
