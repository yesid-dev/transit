import type { Locator } from '@playwright/test';

/** Closes every rail card in `root`, then measures each closed header against its card. */
export async function closedCardHeaders(root: Locator) {
	await root.evaluate((node) =>
		node
			.querySelectorAll<HTMLElement>('.rail-card__toggle[aria-expanded="true"]')
			.forEach((toggle) => toggle.click()),
	);
	await root.page().evaluate(() => document.getAnimations().forEach((item) => item.finish()));
	return root.evaluate((node) =>
		[...node.querySelectorAll<HTMLElement>('.rail-card__toggle')]
			.filter((toggle) => toggle.getClientRects().length)
			.map((toggle) => {
				const card = toggle.closest('[data-slot="controls-rail"]')!;
				const border = parseFloat(getComputedStyle(card).borderTopWidth);
				const cardBox = card.getBoundingClientRect();
				const toggleBox = toggle.getBoundingClientRect();
				const label = toggle.querySelector('.controls-rail__label')!;
				const summary = toggle.querySelector('.rail-card__summary');
				const chevron = toggle.querySelector('.rail-card__chevron');
				const text = [label, summary].filter((item): item is Element => Boolean(item));
				const top = Math.min(...text.map((item) => item.getBoundingClientRect().top));
				const bottom = Math.max(...text.map((item) => item.getBoundingClientRect().bottom));
				const middle = (item: Element | null) => {
					if (!item) return null;
					const box = item.getBoundingClientRect();
					return box.top + box.height / 2;
				};
				return {
					label: label.textContent?.trim() ?? '',
					expanded: toggle.getAttribute('aria-expanded'),
					summaryMiddle: middle(summary),
					chevronMiddle: middle(chevron),
					textToToggle: Math.min(top - toggleBox.top, toggleBox.bottom - bottom),
					textToCard: Math.min(top - cardBox.top - border, cardBox.bottom - border - bottom),
				};
			}),
	);
}
