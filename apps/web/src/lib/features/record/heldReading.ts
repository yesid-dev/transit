import type { Attachment } from 'svelte/attachments';
import { isSettled, type Awaitable } from '#lib/site/ready.ts';

/**
 * A reading's reserved height (a card body, a chart slot, a disclosure) exists only so the screen
 * does not move while its answer is on its way (closing audit, Fable MUST 3). Once the answer is
 * in, a short one (a sentence, a one-row grid) must not keep an empty band.
 *
 * Mark the element with `data-held={heldWhileLoading(answer)}` and give it the reserve in CSS as
 * `[data-held]:not([data-released])`, then attach `releaseWhenDrawn(answer)`:
 * - an answer already in at the first render (drawn on the server, or a warm visit) never
 *   reserves anything;
 * - an answer that arrives later gives the room back as soon as doing so moves nothing a reader
 *   can see: when the band that closes, and everything after it, is below the bottom of the
 *   screen. Until then the room is kept, so the streaming answer never shifts the page.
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
		const release = () => {
			if (done) return;
			done = true;
			element.setAttribute('data-released', '');
			stop();
		};
		// The room closes from the bottom of the element. Nothing on screen moves when the bottom of
		// what is left is still below the screen's bottom edge.
		const check = () => {
			if (done || !element.isConnected) return;
			const box = element.getBoundingClientRect();
			let content = box.top;
			for (const child of element.children)
				content = Math.max(content, child.getBoundingClientRect().bottom);
			const view = document.documentElement.clientHeight;
			if (content >= box.bottom - 1 || content >= view) release();
		};
		const stop = () => {
			window.removeEventListener('scroll', check);
			window.removeEventListener('resize', check);
		};
		void Promise.resolve(answer).then(
			() => {
				if (done) return;
				// Let the answer's markup render before measuring what it needs.
				requestAnimationFrame(() => {
					check();
					if (!done) {
						window.addEventListener('scroll', check, { passive: true });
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
