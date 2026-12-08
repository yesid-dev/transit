import { validCityId, type CityId } from '#lib/engine/cityId.ts';
import { v1Provider } from '#lib/providers/config.ts';
import { browserAdapterManifest } from './browserManifest';
import type { AdapterCtx } from './types';

export function fetchOf(ctx?: AdapterCtx): typeof fetch {
	return ctx?.fetch ?? fetch;
}

export function providerOf(ctx?: AdapterCtx): CityId {
	const raw = ctx?.providerId ?? ctx?.manifest?.provider ?? browserAdapterManifest()?.provider;
	return validCityId(raw) ? raw : v1Provider();
}
