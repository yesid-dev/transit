import { frameClock } from '#lib/site/frameState.ts';
import { loadVehiclePage } from '#lib/server/vehicleRecord.ts';
import { validEntityId, vehicleIdentity } from '#lib/server/entityIdentity.ts';
import { getCachedVehicleIndex } from '#lib/server/engine.ts';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { detailNotFoundCopy } from '#lib/site/errorPage.ts';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { readyAnswers } from '#lib/server/readyAnswers.ts';

export const load: PageServerLoad = async ({ parent, url, request, params, fetch }) => {
	const { id } = params;
	const locale = params.lang === 'fr' ? 'fr' : 'en';
	function missingVehicle(): never {
		error(404, detailNotFoundCopy.VEHICLE_NOT_FOUND[locale].heading, { code: 'VEHICLE_NOT_FOUND' });
	}
	if (!validEntityId(id)) missingVehicle();
	const { providerId, provider, lang } = await parent();
	const clock = frameClock(provider);
	const visitorIp = request.headers.get('cf-connecting-ip');
	const live: { label?: string } = {};
	const readLive = async () => {
		const snapshot = await fetchCaptureSnapshot(providerId, request.signal, fetch);
		const label = snapshot?.vehicle_positions?.find(
			(row) => (row.vehicle_id ?? row.id) === id,
		)?.label;
		if (label) live.label = label;
		return snapshot;
	};
	const identity = await vehicleIdentity(
		id,
		clock,
		{ city: providerId, visitorIp },
		provider?.inputs.vehicle_positions,
		readLive,
		request.signal,
	);
	if (identity === 'missing') missingVehicle();
	if (identity === 'unconfirmed')
		error(
			503,
			lang === 'fr'
				? 'Ce véhicule est temporairement indisponible.'
				: 'This vehicle is temporarily unavailable.',
		);
	let vehicleLabel = live.label;
	if (!vehicleLabel) {
		const cached = await getCachedVehicleIndex(providerId, visitorIp, request.signal).catch(
			() => null,
		);
		if (cached?.kind === 'answer') {
			vehicleLabel = cached.answer.vehicles?.find((v) => v.id === id)?.label;
		}
	}
	const displayId = vehicleLabel ?? id;
	return readyAnswers({
		...loadVehiclePage(url, request, providerId, clock, id),
		...(vehicleLabel ? { vehicleLabel } : {}),
		seoTitle: lang === 'fr' ? `Véhicule ${displayId}` : `Vehicle ${displayId}`,
	});
};
