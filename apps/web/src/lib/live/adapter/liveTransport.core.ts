import { v1Provider } from '#lib/providers/config.ts';
import { browserAdapterManifest } from './browserManifest';
import type { AdapterCtx } from './types';

export function fetchOf(ctx?: AdapterCtx): typeof fetch {
	return ctx?.fetch ?? fetch;
}

export function providerOf(ctx?: AdapterCtx): string {
	return (
		ctx?.providerId ?? ctx?.manifest?.provider ?? browserAdapterManifest()?.provider ?? v1Provider()
	);
}
