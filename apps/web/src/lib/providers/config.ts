import * as env from '$app/env/public';
import { parseCityId, validCityId, type CityId } from '#lib/engine/cityId.ts';

const DEFAULT_PROVIDER = parseCityId('stm');

export function v1Provider(url?: URL): CityId {
	const raw = url?.searchParams.get('provider') ?? env.PUBLIC_V1_PROVIDER ?? DEFAULT_PROVIDER;
	return validCityId(raw) ? raw : DEFAULT_PROVIDER;
}
