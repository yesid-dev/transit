import { afterEach, expect, it, vi } from 'vitest';
import { heldWhileLoading, releaseWhenDrawn } from './heldReading.ts';

const cleanup: (() => void)[] = [];

afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

function reading(root: HTMLElement, top: number, drawnHeight: number) {
	const { promise, resolve } = Promise.withResolvers<void>();
	const element = document.createElement('div');
	element.dataset.held = heldWhileLoading(promise);
	const content = document.createElement('p');
	element.append(content);
	root.append(element);
	vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
		() => new DOMRect(0, top, 500, element.hasAttribute('data-released') ? drawnHeight : 400),
	);
	vi.spyOn(content, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 500, drawnHeight));
	const dispose = releaseWhenDrawn(promise)(element);
	if (dispose) cleanup.push(dispose);
	return {
		element,
		async draw() {
			resolve();
			await Promise.resolve();
			await new Promise<void>((painted) => requestAnimationFrame(() => painted()));
		},
	};
}

it('releases a large empty band when a short answer is drawn in view', async () => {
	vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(900);
	const { element, draw } = reading(document.body, 400, 25);
	expect(element).not.toHaveAttribute('data-released');
	await draw();
	expect(element).toHaveAttribute('data-released');
});

it('keeps the old in-view rule for a small reserve', async () => {
	vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(900);
	const { element, draw } = reading(document.body, 400, 310);
	await draw();
	expect(element).not.toHaveAttribute('data-released');
});

it('compensates an above-view collapse on its own scroll root using the actual flow change', async () => {
	const scroller = document.createElement('div');
	scroller.style.overflowY = 'auto';
	scroller.style.overflowAnchor = 'none';
	document.body.append(scroller);
	scroller.scrollTop = 530;
	vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 600));
	vi.spyOn(scroller, 'clientHeight', 'get').mockReturnValue(600);
	const { element, draw } = reading(scroller, -320, 25);
	// A containing grid track only shrinks 300px even though the reading itself shrinks 375px.
	vi.spyOn(scroller, 'scrollHeight', 'get').mockImplementation(() =>
		element.hasAttribute('data-released') ? 1700 : 2000,
	);
	const scrollTo = vi.spyOn(scroller, 'scrollTo');
	await draw();
	expect(element).toHaveAttribute('data-released');
	expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 230, behavior: 'instant' });
});
