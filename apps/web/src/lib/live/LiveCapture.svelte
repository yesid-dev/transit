<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import { providerLocalDateKey } from '#lib/utils/serviceDate.ts';
	import { untrack, type Snippet } from 'svelte';
	import { arrival } from './arrival.svelte.ts';
	import { getV1Context } from './boot.ts';
	import {
		CaptureScopeRefreshing,
		fetchCaptureSnapshot,
		type CaptureSnapshot,
		type CityId,
	} from './captureSnapshot.ts';
	import { livePause } from './livePause.ts';
	import { canPoll, watchPollLifecycle } from './livePoll.ts';
	import { getV1Runtime } from './runtime.ts';
	import { registerLiveSourceDate } from './sourceDate.ts';

	const POLL_INTERVAL_MS = 20_000;

	let {
		city,
		capture,
		children,
		pending,
	}: {
		city: CityId | null;
		capture: Awaitable<CaptureSnapshot | null>;
		children: Snippet<
			[snapshot: CaptureSnapshot | null, now: number, refreshed: boolean, waiting: boolean]
		>;
		/** Drawn until the capture arrives. Without it, the children are drawn once and told they wait. */
		pending?: Snippet;
	} = $props();
	const first = arrival(() => (pending ? null : capture));

	const v1 = getV1Context(true);
	let seedResolved = $state.raw<{
		seed: typeof capture;
		snapshot: CaptureSnapshot | null;
	}>();
	// Raw, so the seed keeps its identity: a capture drawn on the server is a plain object.
	let refreshed = $state.raw<{
		seed: typeof capture;
		snapshot: CaptureSnapshot | null;
		receivedAt: number;
	}>();

	function snapshotFor(seed: typeof capture): CaptureSnapshot | null {
		// The reading held for one capture. A page drawn without a capture has an absent seed, which
		// must not match a reading that has not arrived.
		if (refreshed && refreshed.seed === seed) return refreshed.snapshot;
		if (seedResolved && seedResolved.seed === seed) return seedResolved.snapshot;
		return null;
	}

	function latestCaptureDate(
		snapshot: CaptureSnapshot | null,
		tz: string | undefined,
	): string | null {
		if (!snapshot || !tz) return null;
		let latest: string | null = null;
		for (const feed of Object.values(snapshot.feeds)) {
			if (!feed.captured_at) continue;
			const date = providerLocalDateKey(feed.captured_at, tz);
			if (date && (!latest || date > latest)) latest = date;
		}
		return latest;
	}

	let triggerForcedRefresh: (() => void) | null = null;
	let lastRefreshEpoch = getV1Runtime().refresh.epoch;
	$effect(() => {
		const epoch = getV1Runtime().refresh.epoch;
		if (epoch !== lastRefreshEpoch) {
			lastRefreshEpoch = epoch;
			triggerForcedRefresh?.();
		}
	});

	$effect(() => {
		if (!city) return;
		const currentCity = city;
		const seed = capture;
		const tz =
			v1 && v1.manifest.provider === currentCity
				? (v1.manifest.tz ?? v1.provider?.timezone)
				: undefined;
		// The layout reads this while the next page is being drawn, when this page's props already
		// hold the next page's data. So it answers from the capture held here, never from the prop.
		const releaseSourceDate = registerLiveSourceDate(currentCity, () =>
			latestCaptureDate(snapshotFor(seed), tz),
		);
		let disposed = false;
		let activeController: AbortController | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let seedSettled = false;
		let wasBlocked = untrack(() => !canPoll() || livePause.paused);

		function clearTimer() {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		}

		function isBlocked(): boolean {
			return !canPoll() || untrack(() => livePause.paused);
		}

		function schedule(delayMs = POLL_INTERVAL_MS) {
			clearTimer();
			if (disposed || !seedSettled || isBlocked()) return;
			timer = setTimeout(() => {
				timer = undefined;
				void refresh(false);
			}, delayMs);
		}

		async function refresh(forced: boolean) {
			if (disposed) return;
			if (activeController) {
				if (!forced) return;
				activeController.abort();
			}
			clearTimer();
			const controller = new AbortController();
			activeController = controller;
			let nextDelay = POLL_INTERVAL_MS;
			try {
				const pendingRead = fetchCaptureSnapshot(
					currentCity,
					controller.signal,
					fetch,
					forced ? 'no-cache' : undefined,
				);
				getV1Runtime().refresh.track?.(pendingRead, controller.signal);
				const snapshot = await pendingRead;
				if (disposed || controller.signal.aborted) return;
				refreshed = { seed, snapshot, receivedAt: getV1Runtime().clock.serverNow };
			} catch (error) {
				if (disposed || controller.signal.aborted) return;
				if (error instanceof CaptureScopeRefreshing) {
					nextDelay = error.retryAfterMs;
				} else {
					refreshed = { seed, snapshot: null, receivedAt: getV1Runtime().clock.serverNow };
				}
			} finally {
				if (activeController === controller) {
					activeController = null;
					if (!disposed) schedule(nextDelay);
				}
			}
		}

		const handleLifecycle = () => {
			if (disposed) return;
			const blocked = isBlocked();
			if (blocked) {
				wasBlocked = true;
				clearTimer();
				return;
			}
			if (wasBlocked) {
				wasBlocked = false;
				if (seedSettled) void refresh(false);
				return;
			}
			if (seedSettled && timer === undefined && !activeController) schedule();
		};

		const unwatch = watchPollLifecycle(handleLifecycle);
		triggerForcedRefresh = () => {
			void refresh(true);
		};

		void Promise.resolve(seed).then(
			(initial) => {
				if (disposed) return;
				seedResolved = { seed, snapshot: initial };
				seedSettled = true;
				if (isBlocked()) {
					wasBlocked = true;
					return;
				}
				wasBlocked = false;
				schedule();
			},
			() => {
				if (disposed) return;
				seedSettled = true;
				if (!isBlocked()) schedule();
			},
		);

		return () => {
			disposed = true;
			triggerForcedRefresh = null;
			unwatch();
			activeController?.abort();
			activeController = null;
			clearTimer();
			releaseSourceDate();
		};
	});
</script>

{#snippet settled(snapshot: CaptureSnapshot | null)}
	{@const latest = refreshed?.seed === capture ? refreshed : undefined}
	{@render children(
		latest ? latest.snapshot : snapshot,
		latest?.receivedAt ?? getV1Runtime().clock.serverNow,
		latest !== undefined,
		false,
	)}
{/snippet}

{#if pending}
	{#await capture}
		<div class="contents" data-record-pending>
			{@render pending()}
		</div>
	{:then snapshot}
		{@render settled(snapshot)}
	{/await}
{:else}
	{@const latest = refreshed?.seed === capture ? refreshed : undefined}
	{@const held = latest ? { value: latest.snapshot } : first()}
	{@render children(
		held?.value ?? null,
		latest?.receivedAt ?? (held ? getV1Runtime().clock.serverNow : 0),
		latest !== undefined,
		!held,
	)}
{/if}
