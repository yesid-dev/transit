import { json, type RequestHandler } from '@sveltejs/kit';
import { CAPTURE_SCOPE_KINDS, type CaptureScope } from '#lib/live/captureSnapshot.ts';
import { getCaptureResponse } from '#lib/server/engine.ts';
import { validCityId, validLineId, validStopId, validTripId } from '#lib/server/entityIdentity.ts';

const noStore = { 'cache-control': 'no-store' };

function parseScope(params: URLSearchParams): CaptureScope | null {
	const kind = CAPTURE_SCOPE_KINDS.find((key) => params.has(key));
	if (!kind) return null;
	const id = params.get(kind);
	if (kind === 'line') return validLineId(id) ? { kind, id } : null;
	if (kind === 'stop') return validStopId(id) ? { kind, id } : null;
	return validTripId(id) ? { kind, id } : null;
}

export const GET: RequestHandler = async ({ url, request }) => {
	const city = url.searchParams.get('city');
	const scope = parseScope(url.searchParams);
	if (url.searchParams.size !== 2 || !validCityId(city) || !scope) {
		return json({ state: 'invalid_scope' }, { status: 400, headers: noStore });
	}
	try {
		const response = await getCaptureResponse(
			city,
			request.signal,
			request.headers.get('cf-connecting-ip'),
			scope,
		);
		if (response?.ok || response?.status === 404 || response?.status === 503) {
			const headers = new Headers({ ...noStore, 'content-type': 'application/json' });
			const retryAfter = response.headers.get('retry-after');
			if (retryAfter) headers.set('retry-after', retryAfter);
			return new Response(response.body, { status: response.status, headers });
		}
		await response?.body?.cancel().catch(() => {});
	} catch {
		// The next Live refresh can recover from an expired or unavailable proxy connection.
	}
	return json({ state: 'unavailable' }, { status: 503, headers: noStore });
};
