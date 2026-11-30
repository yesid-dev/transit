import { liveReader } from '#lib/live/adapter/index.ts';
import type { LiveTripScope } from '#lib/live/captureSnapshot.ts';
import { onMount } from 'svelte';
import type { Manifest } from '#lib/schemas/index.ts';
import type { Resource } from '#lib/live/resource.svelte.ts';
import { createLiveStore, type LiveFamily, type LiveStore } from './store.svelte';

export function createLiveResource<Family extends LiveFamily>(
	manifest: Manifest,
	family: Family,
	tripScope?: LiveTripScope,
) {
	const live = createLiveStore(manifest, liveReader, {
		families: [family],
		...(tripScope ? { tripScope } : {}),
	});
	onMount(() => {
		live.start();
		return () => live.stop();
	});
	const resource: Resource<LiveStore[Family]> = {
		get data() {
			return live[family];
		},
		get error() {
			return live.error;
		},
		get loading() {
			return live.loading;
		},
		get settled() {
			const phase = live.familyStates[family].phase;
			return phase === 'ready' || phase === 'failed';
		},
		reload() {
			void live.refresh();
		},
	};
	return { live, resource };
}
