<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import type { Snippet } from 'svelte';
	import {
		CaptureScopeRefreshing,
		fetchCaptureTripScope,
		parseCaptureScope,
		type CaptureScope,
		type CaptureTripReport,
		type CityId,
	} from './captureSnapshot.ts';
	import { arrival } from './arrival.svelte.ts';
	import { canPoll, waitWithSignal, watchPollLifecycle } from './livePoll.ts';
	import { getV1Runtime } from './runtime.ts';

	let {
		city,
		kind,
		id,
		seed,
		now,
		refreshed,
		children,
		pending,
	}: {
		city: CityId;
		seed: Awaitable<CaptureTripReport | null>;
		now: number;
		refreshed: boolean;
		children: Snippet<[report: CaptureTripReport | null, waiting: boolean]>;
		/** Drawn until the report arrives. Without it, the children are drawn once and told they wait. */
		pending?: Snippet;
	} & CaptureScope = $props();
	const first = arrival(() => (pending ? null : seed));

	const scopeKey = $derived(`${city}:${kind}:${id}`);
	let result = $state.raw<{
		scopeKey: string;
		seed: typeof seed;
		report: CaptureTripReport;
	}>();

	const held = $derived(
		result && result.scopeKey === scopeKey && result.seed === seed
			? { value: result.report }
			: undefined,
	);

	let manualRefreshCount = $state(0);
	let lastRefreshEpoch = getV1Runtime().refresh.epoch;
	$effect(() => {
		const epoch = getV1Runtime().refresh.epoch;
		if (epoch !== lastRefreshEpoch) {
			lastRefreshEpoch = epoch;
			manualRefreshCount += 1;
		}
	});

	$effect(() => {
		const forced = manualRefreshCount > 0;
		if (!refreshed && !forced) return;
		// Track poll tick so every successful capture refresh re-reads the trip scope.
		void now;
		const currentCity = city;
		const parsedScope = parseCaptureScope(kind, id);
		if (!parsedScope) return;
		const currentScope = parsedScope;
		const currentScopeKey = scopeKey;
		const currentSeed = seed;
		const controller = new AbortController();
		let started = false;

		async function load() {
			while (!controller.signal.aborted) {
				try {
					const pendingRead = fetchCaptureTripScope(currentCity, currentScope, controller.signal);
					getV1Runtime().refresh.track?.(pendingRead, controller.signal);
					const report = await pendingRead;
					if (!controller.signal.aborted) {
						result = { scopeKey: currentScopeKey, seed: currentSeed, report };
					}
					return;
				} catch (error) {
					if (controller.signal.aborted) return;
					if (error instanceof CaptureScopeRefreshing) {
						try {
							await waitWithSignal(error.retryAfterMs, controller.signal);
							continue;
						} catch {
							return;
						}
					}
					return;
				}
			}
		}

		const startIfReady = () => {
			if (started || controller.signal.aborted) return;
			if (!forced && !canPoll()) return;
			started = true;
			void load();
		};

		const unwatch = watchPollLifecycle(startIfReady);
		startIfReady();

		return () => {
			unwatch();
			controller.abort();
		};
	});
</script>

{#if pending && !held}
	{#await seed}
		{@render pending()}
	{:then initial}
		{@render children(initial, false)}
	{/await}
{:else}
	{@const report = held ?? first()}
	{@render children(report?.value ?? null, !report)}
{/if}
