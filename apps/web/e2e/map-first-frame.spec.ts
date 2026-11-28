import { expect, test } from '@playwright/test';

// The map picks its desktop or compact layout once, before the first paint. A later swap moved and
// detached the desktop list link under a reader's click at 844 px (layout-detail-navigation).
test.use({ bypassCSP: true });

for (const [width, wide] of [
	[844, false],
	[390, false],
	[1440, true],
] as const)
	test(`draws the final map layout from the first frame at ${width}px`, async ({
		page,
	}, testInfo) => {
		// The width is set here, so one project covers every case.
		test.skip(testInfo.project.name !== 'desktop', 'width matrix owned by this spec');
		await page.setViewportSize({ width, height: 900 });
		await page.addInitScript(() => {
			const seen: string[] = [];
			Reflect.set(window, '__mapLayouts', seen);
			const note = () => {
				const value = document.querySelector('.map-hero')?.getAttribute('data-map-wide');
				if (value != null && seen.at(-1) !== value) seen.push(value);
			};
			new MutationObserver(note).observe(document, {
				subtree: true,
				childList: true,
				attributes: true,
				attributeFilter: ['data-map-wide'],
			});
		});
		await page.goto('/map?provider=stm');
		await expect(page.getByTestId('map-progressive')).toHaveAttribute(
			'data-map-progressive-state',
			'ready',
		);
		const layouts = await page.evaluate(() => Reflect.get(window, '__mapLayouts') as string[]);
		expect(layouts).toEqual([String(wide)]);
		await expect(page.locator('.map-hero')).toHaveAttribute('data-map-wide', String(wide));
	});
