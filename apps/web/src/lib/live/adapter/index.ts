import { r2Adapter } from './liveTransport';
import type { LiveReader, LiveReadContext } from '#lib/live/store.svelte.ts';

export const adapter = r2Adapter;

export type { AdapterCtx } from './types';

function liveContext(context: LiveReadContext) {
	return {
		manifest: context.manifest,
		tripScope: context.tripScope,
		requestCache: context.requestCache,
		signal: context.signal,
	};
}

export const liveReader: LiveReader = {
	vehicles: (context) => adapter.live.vehicles(liveContext(context)),
	trips: (context) => adapter.live.trips(liveContext(context)),
	stopDepartures: (context) => adapter.live.stopDepartures(liveContext(context)),
	alerts: (context) => adapter.live.alerts(liveContext(context)),
	network: (context) => adapter.live.network(liveContext(context)),
};
