import { getContext, setContext } from 'svelte';
import { browser } from '$app/env';
import type { Locale } from '#lib/i18n/index.ts';
import type { Manifest } from '#lib/schemas/manifest.ts';
import { installBrowserAdapterManifest } from '#lib/live/adapter/browserManifest.ts';
import { resolveProvider } from '#lib/providers/providers.ts';
import { v1Provider } from '#lib/providers/config.ts';
import { validCityId, type CityId } from '#lib/engine/cityId.ts';
import type { CityCatalog, PublicCity } from '#lib/schemas/providers.ts';
import type { ApproximateLocation } from '#lib/providers/requestLocation.ts';

export interface V1Context {
	readonly manifest: Manifest;
	readonly labels: Record<string, string>;
	readonly lang: Locale;
	readonly provider?: PublicCity;
}

const KEY = Symbol.for('transit.v1.context');

export async function bootProvider(
	url: URL,
	loadCatalog: () => Promise<CityCatalog>,
	location?: ApproximateLocation | null,
	lastCatalog?: CityCatalog,
) {
	const requested = url.searchParams.getAll('provider');
	let defaultProviderId = v1Provider();
	let providerId: CityId = validCityId(requested[0]) ? requested[0] : defaultProviderId;
	let provider: PublicCity | null = null;
	let providers: PublicCity[] = [];
	let cleaningVersion: number | undefined;
	let redirectHref: string | null = null;
	let discoveryError = false;
	let catalog: CityCatalog | undefined;
	try {
		catalog = await loadCatalog();
	} catch {
		discoveryError = true;
		catalog = lastCatalog;
	}
	if (catalog) {
		const selected = resolveProvider(url, catalog, location);
		defaultProviderId = catalog.default_provider;
		provider = selected.provider;
		providerId = provider.id;
		providers = catalog.providers;
		cleaningVersion = catalog.cleaning_version;
		// resolveProvider returns the same URL when it keeps the address. Comparing `href` would make
		// the root layout depend on the whole address and rerun on every client navigation.
		if (!discoveryError && selected.url !== url) {
			redirectHref = selected.url.pathname + selected.url.search;
		}
	}
	return {
		providerId,
		defaultProviderId,
		provider,
		providers,
		...(cleaningVersion === undefined ? {} : { cleaningVersion }),
		discoveryError,
		redirectHref,
	};
}

export function setV1Context(reader: () => V1Context | undefined): void {
	setContext(KEY, reader);
	if (browser) installBrowserAdapterManifest(() => reader()?.manifest);
}

export function getV1Context(): V1Context;
export function getV1Context(optional: true): V1Context | undefined;
export function getV1Context(optional = false): V1Context | undefined {
	const reader = getContext<(() => V1Context | undefined) | undefined>(KEY);
	const context = reader?.();
	if (!context && !optional) {
		throw new Error(
			'[v1] getV1Context() called before setV1Context(), boot the v1 context in the root layout first.',
		);
	}
	return context;
}
