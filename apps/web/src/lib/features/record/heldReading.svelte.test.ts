import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { heldWhileLoading, releaseWhenDrawn } from './heldReading.ts';

const cleanup: (() => void)[] = [];

afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

function reading(root: HTMLElement, top: number, drawnHeight: number, reservedHeight = 400) {
	const { promise, resolve } = Promise.withResolvers<void>();
	const element = document.createElement('div');
	element.dataset.held = heldWhileLoading(promise);
	const content = document.createElement('p');
	element.append(content);
	root.append(element);
	vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
		() =>
			new DOMRect(
				0,
				top,
				500,
				element.hasAttribute('data-released') ? drawnHeight : reservedHeight,
			),
	);
	vi.spyOn(content, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 500, drawnHeight));
	const dispose = releaseWhenDrawn(promise)(element);
	if (dispose) cleanup.push(dispose);
	return {
		element,
		async drawBeforePaint() {
			resolve();
			await Promise.resolve();
			await Promise.resolve();
			await tick();
		},
		async draw() {
			resolve();
			await Promise.resolve();
			await new Promise<void>((painted) => requestAnimationFrame(() => painted()));
		},
	};
}

function cardWithBody(options: {
	cardTop: number;
	cardHeight: number;
	cardMinBlockSize: string;
	bodyHeight: number;
	drawnHeight: number;
	footerHeight?: number;
}) {
	const card = document.createElement('div');
	card.dataset.slot = 'card';
	card.style.minBlockSize = options.cardMinBlockSize;
	const article = document.createElement('article');
	article.dataset.slot = 'record-card';
	article.style.rowGap = '16px';
	const header = document.createElement('header');
	article.append(header);
	card.append(article);
	document.body.append(card);

	const cardInset = 24;
	const articleTop = options.cardTop + cardInset;
	const articleHeight = options.cardHeight - cardInset * 2;
	const bodyTop = articleTop + 28 + 16;
	vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(
		new DOMRect(0, options.cardTop, 500, options.cardHeight),
	);
	vi.spyOn(article, 'getBoundingClientRect').mockReturnValue(
		new DOMRect(0, articleTop, 500, articleHeight),
	);
	vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, articleTop, 500, 28));

	const r = reading(article, bodyTop, options.drawnHeight, options.bodyHeight);

	if (options.footerHeight !== undefined) {
		const footer = document.createElement('footer');
		footer.style.marginTop = 'auto';
		article.append(footer);
		vi.spyOn(footer, 'getBoundingClientRect').mockReturnValue(
			new DOMRect(0, articleTop + articleHeight - options.footerHeight, 500, options.footerHeight),
		);
	}

	return { card, article, ...r };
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

it('releases in view when a body under 90 px empty sits inside a card reserve over 90 px empty', async () => {
	vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(950);
	// Mirrors Stop Record Typical delay: 132 px body reserve, 85 px drawn (47 px empty),
	// inside a 384 px card reserve whose drawn card needs 215 px (169 px empty).
	const { element, draw } = cardWithBody({
		cardTop: 280,
		cardHeight: 384,
		cardMinBlockSize: '384px',
		bodyHeight: 132,
		drawnHeight: 85,
		footerHeight: 0,
	});
	await draw();
	expect(element).toHaveAttribute('data-released');
});

it('keeps a small card reserve in view and ignores stretch from a taller grid row-mate', async () => {
	vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(950);
	// Card min-block-size is 384 px and needed height is 334 px (50 px reserve <= 90 px),
	// even though a taller row-mate stretches the card box to 480 px and pushes the footer down.
	// Needed = 24 top + 28 header + 16 gap + 190 drawn + 16 gap + 36 footer + 24 bottom = 334 px.
	const { element, draw } = cardWithBody({
		cardTop: 280,
		cardHeight: 480,
		cardMinBlockSize: '384px',
		bodyHeight: 240,
		drawnHeight: 190,
		footerHeight: 36,
	});
	await draw();
	expect(element).not.toHaveAttribute('data-released');
});

it('releases and compensates an above-view collapse before paint on its own scroll root', async () => {
	const scroller = document.createElement('div');
	scroller.style.overflowY = 'auto';
	scroller.style.overflowAnchor = 'none';
	document.body.append(scroller);
	scroller.scrollTop = 530;
	vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 600));
	vi.spyOn(scroller, 'clientHeight', 'get').mockReturnValue(600);
	const { element, drawBeforePaint } = reading(scroller, -320, 25);
	// A containing grid track only shrinks 300px even though the reading itself shrinks 375px.
	vi.spyOn(scroller, 'scrollHeight', 'get').mockImplementation(() =>
		element.hasAttribute('data-released') ? 1700 : 2000,
	);
	const scrollTo = vi.spyOn(scroller, 'scrollTo');
	await drawBeforePaint();
	expect(element).toHaveAttribute('data-released');
	expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 230, behavior: 'instant' });
});

it('does not double-scroll when browser scroll anchoring already adjusted scrollTop', async () => {
	const scroller = document.createElement('div');
	scroller.style.overflowY = 'auto';
	document.body.append(scroller);
	vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 600));
	vi.spyOn(scroller, 'clientHeight', 'get').mockReturnValue(600);
	const { element, drawBeforePaint } = reading(scroller, -320, 25);
	vi.spyOn(scroller, 'scrollHeight', 'get').mockImplementation(() =>
		element.hasAttribute('data-released') ? 1700 : 2000,
	);
	// Simulate overflow-anchor: auto updating scrollTop synchronously when the above-view box shrinks.
	vi.spyOn(scroller, 'scrollTop', 'get').mockImplementation(() =>
		element.hasAttribute('data-released') ? 230 : 530,
	);
	const scrollTo = vi.spyOn(scroller, 'scrollTo');
	await drawBeforePaint();
	expect(element).toHaveAttribute('data-released');
	expect(scrollTo).not.toHaveBeenCalled();
});
