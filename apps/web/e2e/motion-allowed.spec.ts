import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { revealRefresh } from './header-refresh';
import { waitForMapReady } from './map-frame-controls';
import { PUBLISHED_LOCALES } from '../src/lib/i18n/config';
import { localizeHref } from '../src/lib/i18n/routing';
import { navPillCopy } from '../src/lib/i18n/messages';
import { headerSearchCopy } from '../src/lib/components/shell/headerSearch.copy';
import { errorPageCopy } from '../src/lib/site/errorPage';

const read = (name: string) =>
	JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8'));
const provider = read('manifest').provider;
const line = read('routes-index').routes[0].id;
const stop = Object.keys(read('departures').stops)[0];
const paths = [
	'/',
	'/map',
	'/lines',
	`/lines/${line}`,
	'/stops',
	`/stop/${stop}`,
	'/vehicle/40061?frameMode=live',
	'/rankings',
	'/metrics',
	'/network',
	'/status',
	'/search',
	'/alerts',
	'/receipt',
	'/accessibility',
	'/roadmap',
	'/privacy',
	'/terms',
];

const PRODUCT_LOOPS = ['[data-motion="refresh-busy"]'] as const;

async function runningMotion(page: Page) {
	return page.evaluate((product) => {
		return document.getAnimations().flatMap((animation) => {
			if (animation.playState !== 'running' || !(animation.effect instanceof KeyframeEffect))
				return [];
			const timing = animation.effect.getTiming();
			if (timing.iterations !== Infinity && Number(timing.duration) <= 10_000) return [];
			const target = animation.effect.target;
			const matches = (selector: string) => target instanceof Element && target.matches(selector);
			// The compact network picker follows scrolling, so it never runs on its own.
			if (
				typeof ScrollTimeline !== 'undefined' &&
				animation.timeline instanceof ScrollTimeline &&
				animation instanceof CSSAnimation &&
				/^(?:svelte-[a-z0-9]+-)?scroll-compact-network$/u.test(animation.animationName) &&
				matches('[data-slot="site-header-network"]')
			)
				return [];
			return [
				{
					owner: product.some(matches) ? 'product' : 'unexpected',
					animation:
						animation instanceof CSSAnimation
							? animation.animationName
							: animation instanceof CSSTransition
								? animation.transitionProperty
								: animation.id,
					target: target instanceof Element ? target.outerHTML.slice(0, 300) : String(target),
				},
			];
		});
	}, PRODUCT_LOOPS);
}

async function expectIdle(page: Page) {
	await expect(page.locator('[data-refreshing="true"]')).toHaveCount(0);
	await expect.poll(() => runningMotion(page)).toEqual([]);
}

async function expectStaticLiveIndicators(page: Page) {
	const indicators = page
		.locator(
			'[data-variant="live"], [data-live-indicator], [data-motion="live-indicator"], [data-slot="status-dot"]',
		)
		.or(page.getByLabel(/^(?:live|en direct)(?: data| données)?$/i));
	const running = await indicators.evaluateAll((elements) =>
		elements.flatMap((element) =>
			element
				.getAnimations({ subtree: true })
				.filter((animation) => animation.playState === 'running')
				.map((animation) => ({
					target: element.outerHTML.slice(0, 300),
					animation: animation instanceof CSSAnimation ? animation.animationName : animation.id,
				})),
		),
	);
	expect(running).toEqual([]);
}

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

for (const locale of PUBLISHED_LOCALES) {
	for (const path of paths) {
		test(`${locale} ${path}: settled pages have no product loops or animated live indicators`, async ({
			page,
		}) => {
			const response = await page.goto(localizeHref(path, locale, provider));
			expect(response?.ok()).toBe(true);
			await expect(page.locator('#main')).toBeVisible();
			await page.waitForLoadState('networkidle');
			if (path === '/map') await waitForMapReady(page);
			await expectIdle(page);
			await expectStaticLiveIndicators(page);
		});
	}

	for (const reducedMotion of ['no-preference', 'reduce'] as const) {
		test(`${locale}: error-page decoration is still (${reducedMotion})`, async ({ page }) => {
			await page.emulateMedia({ reducedMotion });
			const response = await page.goto(localizeHref('/missing-motion-page', locale, provider));
			expect(response?.status()).toBe(404);
			const errorPage = page.locator('[data-slot="error-page"]');
			await expect(
				errorPage.getByRole('heading', {
					name: errorPageCopy[locale].notFound.heading,
					exact: true,
				}),
			).toBeVisible();
			await page.waitForLoadState('networkidle');
			await expectIdle(page);
			await expectStaticLiveIndicators(page);
		});

		test(`${locale}: refresh motion is bounded by its request (${reducedMotion})`, async ({
			page,
		}) => {
			await page.emulateMedia({ reducedMotion });
			await page.goto(localizeHref('/map?frameMode=live', locale, provider));
			await waitForMapReady(page);
			await page.waitForLoadState('networkidle');
			await expectIdle(page);
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const pageOrigin = new URL(page.url()).origin;
			// invalidateAll reloads server data through SvelteKit, not a snapshot endpoint.
			await page.route(
				(url) => url.origin === pageOrigin && url.pathname.endsWith('/__data.json'),
				async (route) => {
					await held;
					await route.continue();
				},
			);
			const busy = page.locator('[data-motion="refresh-busy"]');
			try {
				await (await revealRefresh(page, locale)).click();
				// A chip that shows the live stamp keeps that text in its name, then says it is busy.
				const refreshing = page.getByRole('button', {
					name: new RegExp(`${navPillCopy[locale].refreshing}$`, 'u'),
				});
				await expect(refreshing).toHaveAttribute('data-refreshing', 'true');
				await expect(refreshing).toHaveAttribute('aria-busy', 'true');
				await expect(refreshing).toBeDisabled();
				await expect(busy).toBeVisible();
				const motion = await runningMotion(page);
				expect(motion.map((a) => a.owner)).toEqual(reducedMotion === 'reduce' ? [] : ['product']);
				await expectStaticLiveIndicators(page);
			} finally {
				release();
			}
			await expect(busy).toHaveCount(0);
			await expectIdle(page);
		});
	}
}

test('a sheet slides in and out without animating a filter', async ({ page }) => {
	// WebKit on Linux can crash the page in the frame where an animated filter ends.
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(localizeHref('/', 'en', provider));
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.getByRole('button', { name: navPillCopy.en.searchAria.all, exact: true }).click();
	const sheet = page.getByRole('dialog', { name: headerSearchCopy.en.sheetTitle });
	await expect(sheet).toBeVisible();
	const parts = page.locator('[data-slot="sheet-overlay"], [data-slot="search-sheet"]');
	await expect(parts).toHaveCount(2);

	// The styles name each animation. Its events can come late on a slow page, or not at all once
	// the closed sheet is removed, so the closing name is noted as the state changes.
	const opening = await parts.evaluateAll((elements) => {
		const closing: string[] = [];
		Object.assign(window, { closing });
		return elements.map((element) => {
			new MutationObserver(() => closing.push(getComputedStyle(element).animationName)).observe(
				element,
				{ attributeFilter: ['data-state'] },
			);
			return getComputedStyle(element).animationName;
		});
	});
	expect(opening).toEqual(['enter', 'enter']);
	await page.keyboard.press('Escape');
	await expect(sheet).toHaveCount(0);
	expect(await page.evaluate(() => Reflect.get(window, 'closing'))).toEqual(['exit', 'exit']);

	const keyframes = await page.evaluate(() => {
		const find = (rules: CSSRuleList): CSSKeyframesRule[] =>
			[...rules].flatMap((rule) =>
				rule instanceof CSSKeyframesRule
					? [rule]
					: rule instanceof CSSGroupingRule
						? find(rule.cssRules)
						: [],
			);
		return [...document.styleSheets]
			.flatMap((styles) => find(styles.cssRules))
			.filter(({ name }) => name === 'enter' || name === 'exit')
			.map(({ name, cssRules }) => ({
				name,
				filter: [...cssRules].some(
					(frame) => frame instanceof CSSKeyframeRule && frame.style.filter !== '',
				),
			}));
	});
	expect(keyframes.map(({ name }) => name)).toEqual(expect.arrayContaining(['enter', 'exit']));
	expect(keyframes.filter(({ filter }) => filter)).toEqual([]);
});
