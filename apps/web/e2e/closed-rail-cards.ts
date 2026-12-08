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
				const labelBox = label.getBoundingClientRect();
				const summaryBox = summary?.getBoundingClientRect();
				return {
					label: label.textContent?.trim() ?? '',
					height: Math.round(toggleBox.height * 100) / 100,
					oneLine: (() => {
						const range = document.createRange();
						range.selectNodeContents(label);
						const labelLines = new Set(
							[...range.getClientRects()].map(({ top }) => Math.round(top)),
						);
						const summaryLines = summary
							? (() => {
									const summaryRange = document.createRange();
									summaryRange.selectNodeContents(summary);
									return new Set(
										[...summaryRange.getClientRects()].map(({ top }) => Math.round(top)),
									).size;
								})()
							: 0;
						return (
							labelLines.size === 1 &&
							summaryLines <= 1 &&
							(!summaryBox || Math.abs(summaryBox.top - labelBox.top) < labelBox.height)
						);
					})(),
					expanded: toggle.getAttribute('aria-expanded'),
					summaryClipped: summary ? Math.round(summary.scrollWidth - summary.clientWidth) : 0,
					summaryMiddle: middle(summary),
					chevronMiddle: middle(chevron),
					textToToggle: Math.min(top - toggleBox.top, toggleBox.bottom - bottom),
					textToCard: Math.min(top - cardBox.top - border, cardBox.bottom - border - bottom),
				};
			}),
	);
}
