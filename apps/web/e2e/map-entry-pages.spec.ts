import { expect, test } from '@playwright/test';
import { mapEntryCopy } from '../src/lib/features/mapEntry/mapEntry.copy';
import { PUBLISHED_LOCALES } from '../src/lib/i18n/config';
import { localizeHref } from '../src/lib/i18n/routing';
import { captureFixture, captureUrl, captureVehicle, installStopCapture } from './capture-fixture';

test.use({ bypassCSP: true });
test.beforeEach(async ({ browserName, page }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

const at = Date.parse('2026-11-25T13:12:00Z');
const controls = {
	recordFrom: '2026-11-08',
	recordTo: '2026-11-14',
	day_type: 'weekday',
	time_band: 'am_peak',
};
const line24 = { number: '24', label: '24' };
const cards = [
	{
		path: '/stop/S1',
		view: 'record',
		words: (t: Copy) => ({ title: t.stop.record.title(null), line: t.stop.record.line }),
		fact: {
			en: '15.0% of arrivals here were late',
			fr: '15,0 % des passages ici étaient en retard',
		},
		opens: { mapLayer: 'stops', focus: 'stop:S1' },
	},
	{
		path: '/stop/S1',
		view: 'live',
		words: (t: Copy) => ({ title: t.stop.live.title(null), line: t.stop.live.line }),
		fact: {
			en: 'Next: line 24 in 5 min',
			fr: 'Prochain véhicule : ligne 24 dans 5 min',
		},
		opens: { focus: 'stop:S1' },
	},
	{
		path: '/lines/24',
		view: 'record',
		words: (t: Copy) => ({ title: t.line.record.title(line24), line: t.line.record.line }),
		fact: null,
		opens: { mapLayer: 'stops', recordLine: '24' },
	},
	{
		path: '/lines/24',
		view: 'live',
		words: (t: Copy) => ({ title: t.line.live.title(line24), line: t.line.live.line }),
		fact: {
			en: 'Furthest behind: 8.5 min, next stop B9 Atwater',
			fr: 'Plus en retard : 8,5 min, prochain arrêt B9 Atwater',
		},
		opens: { line: '24' },
	},
	{
		path: '/departure/24-0-0700',
		view: 'live',
		words: (t: Copy) => ({ title: t.line.live.title(line24), line: t.line.live.line }),
		fact: null,
		opens: { line: '24' },
	},
] as const;
type Copy = (typeof mapEntryCopy)[(typeof PUBLISHED_LOCALES)[number]];

for (const locale of PUBLISHED_LOCALES)
	for (const { path, view, words, fact, opens } of cards)
		test(`${locale}: ${path} opens the ${view} map from one card of one height`, async ({
			page,
		}) => {
			const { title, line } = words(mapEntryCopy[locale]);
			const refresh = await installStopCapture(page, 'stm', 'S1', at);
			await page.route(captureUrl, async (route) => {
				const now = await page.evaluate(() => Date.now());
				const vehicle_positions = [captureVehicle(now, { delay: 510, stop_id: '52095' })];
				await route.fulfill({ json: captureFixture(now, { vehicle_positions }) });
			});
			await page.route('**/api/schedule-map?*', (route) => {
				const coordinates = [
					[-73.62, 45.48],
					[-73.6, 45.5],
					[-73.58, 45.53],
				];
				const route_shapes = { 24: [{ dir: 0, shape: { type: 'LineString', coordinates } }] };
				return route.fulfill({ json: { schedule: { date: '2026-11-21', route_shapes } } });
			});
			const query = new URLSearchParams({ frameMode: view, ...controls }).toString();
			await page.goto(localizeHref(`${path}?${query}`, locale, 'stm'));
			const card = page.locator('[data-slot="map-entry"]');
			const link = card.getByRole('link');
			await expect(link).toHaveAccessibleName(title);
			await expect(card.locator('img')).toHaveCount(2);
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			if (view === 'live' && fact) {
				await expect(link).toHaveAccessibleDescription(line);
				await refresh();
			}
			await expect(link).toHaveAccessibleDescription(fact?.[locale] ?? line);
			await expect(
				page.locator('[data-slot="screen-answer"] [data-slot="answer-lead"]'),
			).toBeVisible();
			// A line in Live view is drawn as it runs, with its vehicles; the rest is stops.
			const live = view === 'live' && 'line' in opens;
			await expect(card.locator('path[d*="L"]')).toHaveCount(live ? 2 : 0);
			await expect(card.locator('[data-status="late"]')).toHaveCount(live && fact ? 1 : 0);
			await expect(page.getByRole('main').locator('a[href*="/map?"]')).toHaveCount(1);
			const target = new URL((await link.getAttribute('href'))!, page.url());
			expect(target.pathname).toBe(locale === 'fr' ? '/fr/map' : '/map');
			expect(Object.fromEntries(target.searchParams)).toEqual({
				provider: 'stm',
				frameMode: view,
				...controls,
				...opens,
			});

			// The sentence shown, the static line and a stop with a very long name: one height, and only
			// the long name is cut.
			const long = `${fact?.[locale] ?? line} ${'Côte-Saint-Luc / Notre-Dame '.repeat(6)}`;
			const measure = (text: string) =>
				link.evaluate((anchor, text) => {
					const sentence = document.getElementById(anchor.getAttribute('aria-describedby')!)!;
					sentence.textContent = text;
					return {
						height: anchor.closest('[data-slot="map-entry"]')!.getBoundingClientRect().height,
						cut:
							sentence.scrollHeight > sentence.clientHeight ||
							sentence.scrollWidth > sentence.clientWidth,
						sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					};
				}, text);
			for (const [width, text] of [
				[360, 100],
				[390, 100],
				[390, 200],
				[768, 100],
				[1440, 100],
			] as const) {
				await page.setViewportSize({ width, height: 900 });
				await page.evaluate((text) => (document.documentElement.style.fontSize = `${text}%`), text);
				const shown = await measure(fact?.[locale] ?? line);
				expect(shown, `${width}px at ${text}%`).toMatchObject({ cut: false, sideways: 0 });
				expect(await measure(line)).toEqual(shown);
				expect(await measure(long)).toEqual({ ...shown, cut: true });
				test.info().annotations.push({
					type: `card height at ${width}px, ${text}% text`,
					description: `${shown.height}`,
				});
			}
		});
