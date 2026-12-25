import { frameClock } from '#lib/site/frameState.ts';
import { loadVehiclePage } from '#lib/server/vehicleRecord.ts';
import { validVehicleId, vehicleIdentity } from '#lib/server/entityIdentity.ts';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { detailNotFoundCopy } from '#lib/site/errorPage.ts';
import { shownVehicleName, vehicleLabelText } from '#lib/site/format/vehicles.ts';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { readyAnswers } from '#lib/server/readyAnswers.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

export const load: PageServerLoad = async ({ parent, url, request, params, fetch }) => {
	const { id } = params;
	const locale = params.lang === 'fr' ? 'fr' : 'en';
	function missingVehicle(): never {
		error(404, detailNotFoundCopy.VEHICLE_NOT_FOUND[locale].heading, { code: 'VEHICLE_NOT_FOUND' });
	}
	if (!validVehicleId(id)) missingVehicle();
	const { providerId, provider, lang } = await parent();
	const clock = frameClock(provider);
	const visitorIp = request.headers.get('cf-connecting-ip');
	const resolved: { label?: string } = {};
	const identity = await vehicleIdentity(
		id,
		clock,
		{ city: providerId, visitorIp },
		provider?.inputs.vehicle_positions,
		() => fetchCaptureSnapshot(providerId, request.signal, fetch),
		request.signal,
		(label) => {
			const published = vehicleLabelText(label);
			if (published) resolved.label ??= published;
		},
	);
	if (identity === 'missing') missingVehicle();
	if (identity === 'unconfirmed')
		error(
			503,
			lang === 'fr'
				? `${PRODUCT_NAME} n’a pas pu charger ce véhicule pour le moment.`
				: `${PRODUCT_NAME} could not load this vehicle right now.`,
			{ code: 'TEMPORARILY_UNAVAILABLE' },
		);
	const vehicleLabel = resolved.label;
	// A feed code is titled as an ID, never as the vehicle's number.
	const shown = shownVehicleName(vehicleLabel, id);
	return readyAnswers({
		...loadVehiclePage(url, request, providerId, clock, id),
		...(vehicleLabel ? { vehicleLabel } : {}),
		seoTitle: shown
			? lang === 'fr'
				? `Véhicule ${shown}`
				: `Vehicle ${shown}`
			: lang === 'fr'
				? `Véhicule, identifiant ${id}`
				: `Vehicle ID ${id}`,
	});
};
