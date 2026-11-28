import type { Attachment } from 'svelte/attachments';
import { getLenis } from '@yesid/motion/utils/lenis';
import { isSettled, type Awaitable } from '#lib/site/ready.ts';

const emptyBandLimit = 90;

function readingScroller(element: HTMLElement, page: Element): Element {
	for (
		let parent = element.parentElement;
		parent && parent !== element.ownerDocument.body;
		parent = parent.parentElement
	) {
		if (
			parent.scrollHeight > parent.clientHeight &&
			/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)
		) {
			return parent;
		}
	}
	return page;
}

/**
 * A reading's reserved height (a card body, a chart slot, a disclosure) exists only so the screen
 * does not move while its answer is on its way (closing audit, Fable MUST 3). Once the answer is
 * in, a short one (a sentence, a one-row grid) must not keep an empty band.
 *
 * Mark the element with `data-held={heldWhileLoading(answer)}` and give it the reserve in CSS as
 * `[data-held]:not([data-released])`, then attach `releaseWhenDrawn(answer)`:
 * - an answer already in at the first render (drawn on the server, or a warm visit) never
 *   reserves anything;
 * - an answer that arrives later releases large empty bands when drawn, including in view.
 *   Smaller bands wait until their bottom is below the reader's view. If a band closes above
 *   the view, the scroll position follows the amount of space actually given back.
 */
export function heldWhileLoading(answer: Awaitable<unknown> | null | undefined) {
	return answer != null && !isSettled(answer) ? '' : undefined;
}

export function releaseWhenDrawn(
	answer: Awaitable<unknown> | null | undefined,
): Attachment<HTMLElement> {
	return (element) => {
		if (answer == null || isSettled(answer)) return;
		let done = false;
		const doc = element.ownerDocument;
		const page = doc.scrollingElement ?? doc.documentElement;
		const release = (scroller: Element, aboveView: boolean) => {
			if (done) return;
			done = true;
			const scrollTop = scroller.scrollTop;
			const height = aboveView ? scroller.scrollHeight : 0;
			element.setAttribute('data-released', '');
			stop();
			if (!aboveView) return;
			// The reading may resize a parent or share a grid track. Measure the scrolling flow.
			const freed = height - scroller.scrollHeight;
			if (freed <= 0) return;
			const top = scrollTop - freed;
			const lenis = getLenis();
			if (
				lenis &&
				(lenis.options.wrapper === scroller ||
					(scroller === page && lenis.options.wrapper === window))
			) {
				lenis.resize();
				lenis.scrollTo(top, { immediate: true, force: true });
			} else scroller.scrollTo({ top, behavior: 'instant' });
		};
		const check = () => {
			if (done || !element.isConnected) return;
			const box = element.getBoundingClientRect();
			let content = box.top;
			for (const child of element.children)
				content = Math.max(content, child.getBoundingClientRect().bottom);
			const scroller = readingScroller(element, page);
			const viewTop =
				scroller === page ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
			const viewBottom =
				viewTop + (scroller === page ? doc.documentElement.clientHeight : scroller.clientHeight);
			const empty = box.bottom - content;
			if (empty > emptyBandLimit || empty <= 1 || content >= viewBottom) {
				release(scroller, box.bottom <= viewTop);
			}
		};
		const stop = () => {
			window.removeEventListener('scroll', check, true);
			window.removeEventListener('resize', check);
		};
		void Promise.resolve(answer).then(
			() => {
				if (done) return;
				// Let the answer's markup render before measuring what it needs.
				requestAnimationFrame(() => {
					check();
					if (!done) {
						window.addEventListener('scroll', check, { capture: true, passive: true });
						window.addEventListener('resize', check);
					}
				});
			},
			() => {},
		);
		return () => {
			done = true;
			stop();
			element.removeAttribute('data-released');
		};
	};
}
