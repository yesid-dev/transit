import { frameClock } from '#lib/site/frameState.ts';
import { loadVehiclePage, waitingVehiclePage } from '#lib/server/vehicleRecord.ts';
import { validVehicleId, vehicleIdentity } from '#lib/server/entityIdentity.ts';
import {
	cityReading,
	confirmationSignal,
	confirmInBudget,
	identityReading,
	logPending,
	reloading,
} from '#lib/server/lateIdentity.ts';
import { lateScheduleEdition } from '#lib/server/timetable.ts';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { detailNotFoundCopy } from '#lib/site/errorPage.ts';
import { shownVehicleName, vehicleLabelText } from '#lib/site/format/vehicles.ts';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { servedToCrawler } from '#lib/server/questionTiming.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async ({
	parent,
	url,
	request,
	params,
	fetch,
	setHeaders,
	locals,
}) => {
	const started = performance.now();
	const { id } = params;
	const locale = params.lang === 'fr' ? 'fr' : 'en';
	function missingVehicle(): never {
		error(404, detailNotFoundCopy.VEHICLE_NOT_FOUND[locale].heading, { code: 'VEHICLE_NOT_FOUND' });
	}
	if (!validVehicleId(id)) missingVehicle();
	const { providerId, provider, lang, discoveryError } = await parent();
	const clock = frameClock(provider);
	const visitorIp = request.headers.get('cf-connecting-ip');
	const resolved: { label?: string } = {};
	const signal = confirmationSignal(request, started);
	const confirm = () =>
		vehicleIdentity(
			id,
			clock,
			{ city: providerId, visitorIp, signal },
			provider?.inputs.vehicle_positions,
			() => fetchCaptureSnapshot(providerId, signal, fetch),
			(label) => {
				const published = vehicleLabelText(label);
				if (published) resolved.label ??= published;
			},
		);
	const waiting = waitingVehiclePage(url, providerId, clock, id);
	const subject = await confirmInBudget(
		provider === null
			? cityReading(lateScheduleEdition(request))
			: confirm().then((state) => identityReading(state)),
		started,
		waiting.period,
		clock,
	);
	if (subject.state === 'missing') missingVehicle();
	// Not confirmed yet: the page is drawn at once and asks its readings when it is loaded again.
	const confirming =
		subject.state === 'pending'
			? { ...subject.confirming, identity: streamed(subject.confirming.identity.then(reloading)) }
			: undefined;
	if (confirming) {
		locals.waiting = true;
		logPending({ kind: 'vehicle' }, providerId, provider === null ? 'city_list' : 'record');
	}
	// The Live page can be kept at the edge; a page that is still waiting never is. The layout has
	// already said so when the city list failed.
	if (confirming && !discoveryError) setHeaders({ 'cache-control': 'no-store' });
	const vehicleLabel = resolved.label;
	// A feed code is titled as an ID, never as the vehicle's number.
	const shown = shownVehicleName(vehicleLabel, id);
	const crawler = servedToCrawler();
	return readyAnswers(
		{
			...(confirming || crawler ? waiting : loadVehiclePage(url, request, providerId, clock, id)),
			confirming,
			...(vehicleLabel ? { vehicleLabel } : {}),
			seoTitle: shown
				? lang === 'fr'
					? `Véhicule ${shown}`
					: `Vehicle ${shown}`
				: lang === 'fr'
					? `Véhicule, identifiant ${id}`
					: `Vehicle ID ${id}`,
		},
		confirming ? 0 : undefined,
	);
};
