import { tick } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { getLenis } from '@yesid/motion/utils/lenis';
import { isSettled, type Awaitable } from '#lib/site/ready.ts';

const emptyBandLimit = 90;

export function readingScroller(element: HTMLElement, page: Element): Element {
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

function ownsScroller(
	lenis: NonNullable<ReturnType<typeof getLenis>>,
	scroller: Element,
	page: Element,
) {
	return (
		lenis.options.wrapper === scroller || (scroller === page && lenis.options.wrapper === window)
	);
}

export function scrollReadingTo(scroller: Element, page: Element, top: number): void {
	const clamped = Math.max(0, top);
	const lenis = getLenis();
	if (lenis && ownsScroller(lenis, scroller, page)) {
		lenis.resize();
		lenis.scrollTo(clamped, { immediate: true, force: true });
	} else scroller.scrollTo({ top: clamped, behavior: 'instant' });
}

function emptyHeldSpace(
	element: HTMLElement,
	box: DOMRect,
	content: number,
	card: HTMLElement | null,
	cardRect: DOMRect | null,
): number {
	const ownEmpty = box.bottom - content;
	if (ownEmpty > emptyBandLimit || !card || !cardRect || cardRect.height <= 0) return ownEmpty;
	const cardMin = Number.parseFloat(getComputedStyle(card).minBlockSize);
	if (!(cardMin > 0)) return ownEmpty;
	const article = element.closest<HTMLElement>('[data-slot="record-card"]');
	const container = article && card.contains(article) ? article : card;
	const containerRect = container === card ? cardRect : container.getBoundingClientRect();
	const containerStyle = getComputedStyle(container);
	const bottomInset =
		(Number.parseFloat(containerStyle.paddingBottom) || 0) +
		(Number.parseFloat(containerStyle.borderBottomWidth) || 0);
	// Account for visible siblings after the held element (such as a footer pushed down by
	// `margin-block-start: auto`) without counting auto-margin whitespace as content.
	let following = 0;
	for (
		let node: HTMLElement | null = element;
		node && node !== container;
		node = node.parentElement
	) {
		const parent = node.parentElement;
		const gap = parent ? Number.parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
		for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
			const rect = sibling.getBoundingClientRect();
			if (rect.height > 0) following += rect.height + gap;
		}
	}
	const emptyInCard = containerRect.bottom - bottomInset - content - following;
	const neededInCard = cardRect.height - emptyInCard;
	// Cap at the card's own `min-block-size` so stretching from a taller grid row-mate is not
	// mistaken for empty space held by this mark.
	const cardEmpty = Math.min(cardRect.height, cardMin) - neededInCard;
	return Math.max(ownEmpty, cardEmpty);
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
 * - an answer that arrives later releases large empty bands when drawn, including in view and
 *   including a larger outer card reserve held by the same mark. Smaller bands wait until their
 *   bottom is below the reader's view. If a band closes above the view, the scroll position
 *   follows the amount of space actually given back before paint.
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
			const top = Math.max(0, scrollTop - freed);
			// If browser scroll anchoring already moved the scroll root, keep Lenis in sync
			// without adjusting twice.
			if (Math.abs(scroller.scrollTop - top) <= 0.5) {
				const lenis = getLenis();
				if (lenis && ownsScroller(lenis, scroller, page)) lenis.resize();
				return;
			}
			scrollReadingTo(scroller, page, top);
		};
		const check = () => {
			if (done || !element.isConnected) return;
			const box = element.getBoundingClientRect();
			let content = box.top;
			for (const child of element.children)
				content = Math.max(content, child.getBoundingClientRect().bottom);
			const card = element.closest<HTMLElement>('[data-slot="card"]');
			const cardRect = card ? card.getBoundingClientRect() : null;
			const scroller = readingScroller(element, page);
			const viewTop =
				scroller === page ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
			const viewBottom =
				viewTop + (scroller === page ? doc.documentElement.clientHeight : scroller.clientHeight);
			const empty = emptyHeldSpace(element, box, content, card, cardRect);
			const outerBottom = cardRect ? Math.max(box.bottom, cardRect.bottom) : box.bottom;
			if (empty > emptyBandLimit || empty <= 1 || content >= viewBottom) {
				release(scroller, outerBottom <= viewTop);
			}
		};
		const stop = () => {
			window.removeEventListener('scroll', check, true);
			window.removeEventListener('resize', check);
		};
		void Promise.resolve(answer).then(
			async () => {
				if (done) return;
				// Yield past sibling `.then` handlers (such as Svelte `{#await}`), then wait for
				// Svelte's DOM flush so release and above-view scroll adjustment finish before paint.
				await Promise.resolve();
				await tick();
				if (done) return;
				check();
				if (!done) {
					window.addEventListener('scroll', check, { capture: true, passive: true });
					window.addEventListener('resize', check);
				}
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
