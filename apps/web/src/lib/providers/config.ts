import * as env from '$app/env/public';
import { parseCityId, validCityId, type CityId } from '#lib/engine/cityId.ts';

const DEFAULT_PROVIDER = 'stm';
const DEFAULT_CITY = parseCityId(DEFAULT_PROVIDER);

export function v1Provider(url?: URL): CityId {
	const raw = url?.searchParams.get('provider') ?? env.PUBLIC_V1_PROVIDER ?? DEFAULT_CITY;
	return validCityId(raw) ? raw : DEFAULT_CITY;
}
