import { json } from '@sveltejs/kit';
import { getCaptureResponse } from '#lib/server/engine.ts';
import { validCityId } from '#lib/server/entityIdentity.ts';
import type { RequestHandler } from './$types';

export const prerender = false;

const noStore = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ url, request }) => {
	const [city] = url.searchParams.getAll('city');
	if (url.searchParams.size !== 1 || !validCityId(city)) {
		return json({ state: 'invalid_city' }, { status: 400, headers: noStore });
	}

	try {
		const live = await getCaptureResponse(
			city,
			request.signal,
			request.headers.get('cf-connecting-ip'),
		);
		if (live?.ok) {
			return new Response(live.body, {
				headers: { ...noStore, 'content-type': 'application/json' },
			});
		}
		await live?.body?.cancel().catch(() => {});
		if (live?.status === 404) {
			return json({ state: 'no_live_data' }, { status: 404, headers: noStore });
		}
	} catch {
		// The next Live refresh can recover from an expired or unavailable proxy connection.
	}
	return json({ state: 'unavailable' }, { status: 503, headers: noStore });
};
