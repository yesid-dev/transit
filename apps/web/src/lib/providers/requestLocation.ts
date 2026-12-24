export interface ApproximateLocation {
	readonly lat: number;
	readonly lon: number;
	readonly country?: string;
	readonly regionCode?: string;
	readonly city?: string;
}

function readCfString(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Cloudflare request metadata is optional; headers and URL parameters are not authorities. */
export function readRequestLocation(request: Request): ApproximateLocation | null {
	if (!('cf' in request) || !request.cf || typeof request.cf !== 'object') return null;
	const cf = request.cf;
	if (!('latitude' in cf) || !('longitude' in cf)) return null;
	if (typeof cf.latitude !== 'string' || typeof cf.longitude !== 'string') return null;
	if (!cf.latitude.trim() || !cf.longitude.trim()) return null;
	const lat = Number(cf.latitude);
	const lon = Number(cf.longitude);
	if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
		return null;
	}
	const country = 'country' in cf ? readCfString(cf.country)?.toUpperCase() : undefined;
	const regionCode = 'regionCode' in cf ? readCfString(cf.regionCode)?.toUpperCase() : undefined;
	const city = 'city' in cf ? readCfString(cf.city) : undefined;
	return {
		lat,
		lon,
		...(country ? { country } : {}),
		...(regionCode ? { regionCode } : {}),
		...(city ? { city } : {}),
	};
}
