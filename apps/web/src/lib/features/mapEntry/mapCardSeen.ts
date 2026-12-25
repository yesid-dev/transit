import type { Attachment } from 'svelte/attachments';
import { trackMapCard, type MapEntryPlacement } from '#lib/site/analytics.ts';
import type { FrameMode } from '#lib/site/frameState.ts';

export const MAP_CARD_SEEN_RATIO = 0.5;
export const MAP_CARD_SEEN_MS = 1_000;

let lastAddress: string | null = null;
const seenViews = new Set<FrameMode>();

export function resetMapCardSeen(): void {
	lastAddress = null;
	seenViews.clear();
}

const isPageVisible = (doc: Document) =>
	(doc as Document & { prerendering?: boolean }).prerendering !== true &&
	doc.visibilityState === 'visible' &&
	!doc.hidden;

/**
 * Counts a map entry card once per page address and view after at least half stays inside the
 * viewport for one continuous visible second. Does nothing on the server or without observer support.
 */
export function mapCardSeen(
	{ address, view, placement }: { address: string; view: FrameMode; placement: MapEntryPlacement },
	onSeen: (view: FrameMode, placement: MapEntryPlacement) => void = trackMapCard,
): Attachment<Element> {
	return (node) => {
		if (typeof document === 'undefined' || typeof IntersectionObserver !== 'function') return;
		if (lastAddress !== address) {
			lastAddress = address;
			seenViews.clear();
		}
		if (seenViews.has(view)) return;

		const doc = document;
		let inView = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const clear = () => {
			if (timer !== null) clearTimeout(timer);
			timer = null;
		};
		const stop = () => {
			clear();
			doc.removeEventListener('visibilitychange', sync);
			doc.removeEventListener('prerenderingchange', sync);
			observer.disconnect();
		};
		const sync = () => {
			if (!inView || !isPageVisible(doc) || seenViews.has(view)) return clear();
			if (timer !== null) return;
			timer = setTimeout(() => {
				timer = null;
				if (!inView || !isPageVisible(doc) || seenViews.has(view)) return;
				seenViews.add(view);
				stop();
				onSeen(view, placement);
			}, MAP_CARD_SEEN_MS);
		};
		const observer = new IntersectionObserver(
			(entries) => {
				const latest = entries.at(-1);
				if (!latest) return;
				inView = latest.isIntersecting && latest.intersectionRatio >= MAP_CARD_SEEN_RATIO;
				sync();
			},
			{ threshold: MAP_CARD_SEEN_RATIO },
		);
		observer.observe(node);
		doc.addEventListener('visibilitychange', sync);
		doc.addEventListener('prerenderingchange', sync);
		return stop;
	};
}
