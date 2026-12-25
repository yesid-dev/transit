import { error, redirect } from '@sveltejs/kit';
import { departureByTripHref, departureHref } from '#lib/features/record/departureIdentity.ts';
import { localizeHref } from '#lib/i18n/index.ts';
import { vehicleLiveHref } from '#lib/features/vehicles/vehicleLinks.ts';
import { validTripId } from '#lib/server/entityIdentity.ts';
import { confirmationSignal, confirmInBudget, logPending } from '#lib/server/lateIdentity.ts';
import { withinBootBudget } from '#lib/server/timetable.ts';
import { findTrip, tripReading, type FoundTrip } from '#lib/server/tripIdentity.ts';
import { frameClock } from '#lib/site/frameState.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({
	params,
	parent,
	url,
	request,
	setHeaders,
	locals,
}) => {
	const started = performance.now();
	const id = params.id;
	if (!validTripId(id)) error(404);
	const { providerId: city, lang, provider, discoveryError } = await parent();
	if (!provider && !discoveryError) error(404);
	// The layout has already said so when the city list failed.
	if (!discoveryError) setHeaders({ 'cache-control': 'no-store' });
	const finding: Promise<FoundTrip> = provider
		? findTrip(
				id,
				city,
				provider,
				request.headers.get('cf-connecting-ip'),
				confirmationSignal(request, started),
			)
		: Promise.resolve({ kind: 'unconfirmed' });
	const found = await withinBootBudget(finding, started);
	switch (found?.kind) {
		case 'vehicle':
			return redirect(307, vehicleLiveHref(found.id, url, lang, city));
		case 'reported': {
			const { route_id, direction_id, start_time } = found.trip;
			const href =
				(route_id &&
					start_time &&
					departureHref(url, lang, city, route_id, direction_id, start_time, 'live', id)) ||
				// The feed names the trip without its timetable key: its reports still have a page.
				departureByTripHref(url, lang, city, id);
			if (href) redirect(307, href);
			break;
		}
		case 'ended':
			return error(404, {
				code: 'TRIP_ENDED',
				message: lang === 'fr' ? 'Ce trajet ne circule plus.' : 'This trip is no longer running.',
				line: found.line
					? localizeHref(`/lines/${encodeURIComponent(found.line)}`, lang, city)
					: undefined,
			});
		case 'unknown':
			return error(404, {
				code: 'TRIP_UNAVAILABLE',
				message:
					lang === 'fr'
						? 'Ce trajet n’est pas accessible dans la vue En direct.'
						: 'This trip is unavailable in Live.',
			});
	}
	// Not found yet: the page is drawn at once and loaded again when the feeds answer.
	locals.waiting = true;
	logPending({ kind: 'trip' }, city, provider ? 'live' : 'city_list');
	const subject = await confirmInBudget(
		finding.then(tripReading),
		started,
		null,
		frameClock(provider),
	);
	if (subject.state !== 'pending') error(404);
	return {
		id,
		seoTitle: lang === 'fr' ? `Trajet ${id}` : `Trip ${id}`,
		confirming: subject.confirming,
	};
};
