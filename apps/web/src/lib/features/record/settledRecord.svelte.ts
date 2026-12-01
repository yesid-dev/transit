import { tick, untrack } from 'svelte';
import type { EngineResult } from '#lib/server/engine.ts';
import { isSettled, isWaitingResult, type Awaitable } from '#lib/site/ready.ts';
import { readingScroller, scrollReadingTo } from './heldReading.ts';

/**
 * Unwraps a settled awaitable synchronously and tracks an unsettled promise without letting an
 * older promise overwrite a newer one.
 */
export function createSettledAwait<T>(
	read: () => Awaitable<T> | null | undefined,
	options?: { onReject?: () => T },
): () => T | null {
	let delivered = $state.raw<{ seed: Promise<T>; value: T } | null>(null);
	const current = $derived.by((): T | null => {
		const reading = read();
		if (reading == null) return null;
		if (isSettled(reading)) return reading;
		return delivered?.seed === reading ? delivered.value : null;
	});
	$effect(() => {
		const reading = read();
		if (reading == null || isSettled(reading)) return;
		let active = true;
		const accept = (value: T) => {
			if (active) delivered = { seed: reading, value };
		};
		if (options?.onReject) {
			const fallback = options.onReject;
			void reading.then(accept, () => accept(fallback()));
		} else {
			void reading.then(accept);
		}
		return () => {
			active = false;
		};
	});
	return () => current;
}

/**
 * Tracks whether every section answer for the current report key has settled without entering a
 * waiting state (`busy` or `timeout`).
 */
export function createSettledReport<K>(
	read: () => {
		key: K;
		answers: readonly (Awaitable<EngineResult<unknown>> | undefined)[];
		extra?: readonly (Awaitable<unknown> | null | undefined)[];
	},
): () => boolean {
	let settledKey = $state.raw<K>();
	$effect(() => {
		const { key, answers, extra } = read();
		let active = true;
		void Promise.allSettled(answers).then(async (results) => {
			if (extra?.length) {
				await Promise.allSettled(extra.filter((item) => item != null));
			}
			if (
				active &&
				!results.some(
					(result) =>
						result.status === 'fulfilled' && result.value != null && isWaitingResult(result.value),
				)
			) {
				settledKey = key;
			}
		});
		return () => {
			active = false;
		};
	});
	return () => settledKey === read().key;
}

/**
 * Unwraps a fulfilled non-waiting reading so subsequent renders can swap it synchronously, while
 * leaving `busy`, `timeout`, or rejected readings as promises so the waiting path remains intact.
 * Returns a boxed `{ value }` so JavaScript promise assimilation does not unwrap a retained promise.
 */
export async function settleReading<T>(reading: Awaitable<T>): Promise<{ value: Awaitable<T> }> {
	if (isSettled(reading)) return { value: reading };
	try {
		const value = await reading;
		return { value: isWaitingResult(value) ? reading : value };
	} catch {
		return { value: reading };
	}
}

/**
 * Holds the reader's scroll position on the first visible record card across a synchronous swap
 * of settled readings inside `container`.
 */
export async function preserveScrollAnchor(container: HTMLElement | undefined): Promise<void> {
	if (!container) return;
	const doc = container.ownerDocument;
	const pageRoot = doc.scrollingElement ?? doc.documentElement;
	const scroller = readingScroller(container, pageRoot);
	if (scroller.scrollTop === 0) return;
	const viewTop =
		scroller === pageRoot ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
	const viewHeight =
		scroller === pageRoot ? doc.documentElement.clientHeight : scroller.clientHeight;
	const cards = [...container.querySelectorAll<HTMLElement>('[data-slot="record-card"]')];
	const visible =
		cards.find((card) => {
			const rect = card.getBoundingClientRect();
			return rect.top >= viewTop && rect.top <= viewTop + viewHeight / 2;
		}) ?? cards.find((card) => card.getBoundingClientRect().bottom > viewTop + 120);
	if (!visible) return;
	const top = visible.getBoundingClientRect().top;
	await tick();
	if (!visible.isConnected) return;
	const delta = visible.getBoundingClientRect().top - top;
	if (Math.abs(delta) > 0.5) scrollReadingTo(scroller, scroller.scrollTop + delta);
}

/**
 * Captures a single listing card's vertical position before rows update and keeps it in view if
 * a shorter replacement list would otherwise scroll past it.
 */
export function captureCardScrollAnchor(card: HTMLElement | undefined): () => Promise<void> {
	const before = card?.getBoundingClientRect();
	return async () => {
		await tick();
		if (before && before.top < 0 && before.bottom > 120 && card && card.isConnected) {
			const after = card.getBoundingClientRect();
			const top = after.height > 120 - before.top ? before.top : 120;
			const delta = after.top - top;
			if (Math.abs(delta) > 1) window.scrollBy(0, delta);
		}
	};
}

/**
 * Snapshots a screen's settled block size when switching periods within the same entity scope,
 * releasing the hold once every pending reading settles.
 */
export function createRetainedHeight(
	read: () => {
		scope: string;
		periodKey: string;
		container: HTMLElement | undefined;
		pending: readonly (Awaitable<unknown> | null | undefined)[];
	},
): () => number | undefined {
	let heldHeight = $state<number>();
	let previous: { scope: string; periodKey: string } | undefined;
	$effect.pre(() => {
		const { scope, periodKey, container, pending } = read();
		if (previous?.scope === scope && previous.periodKey !== periodKey && container) {
			heldHeight = untrack(() => container.getBoundingClientRect().height);
		} else if (previous?.scope !== scope) {
			heldHeight = undefined;
		}
		previous = { scope, periodKey };
		let current = true;
		void Promise.allSettled(pending).then(() => {
			if (current) heldHeight = undefined;
		});
		return () => {
			current = false;
		};
	});
	return () => heldHeight;
}
