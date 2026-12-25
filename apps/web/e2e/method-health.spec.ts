import { readFile } from 'node:fs/promises';
import { expect, test, type Locator } from '@playwright/test';
import { methodCopy } from '../src/lib/features/record/methodCatalog.copy.ts';
import type { DataHealthAnswer } from '../src/lib/server/engine.ts';
import { csvText } from '../src/tests/csv';
import { doubleText, textDefects } from './layout-helpers';
import { installHealthCapture } from './capture-fixture';
import { readAfterFrame } from './wheel-scroll';
import { defined } from '../src/tests/defined';

test.beforeEach(({ browserName }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
});

function dateInView(column: Locator) {
	return column.evaluate((cell) => {
		const scroller = cell.closest('[role="region"]')!;
		const rowHeader = scroller.querySelector('tbody th')!.getBoundingClientRect();
		const bounds = scroller.getBoundingClientRect();
		const date = cell.getBoundingClientRect();
		return date.left >= rowHeader.right - 1 && date.right <= bounds.right + 1;
	});
}

for (const locale of ['en', 'fr'] as const) {
	for (const width of [390, 1440]) {
		test(`Data health reaches every record day in ${locale} at ${width}px`, async ({
			page,
			request,
		}) => {
			const title = locale === 'fr' ? 'Jours dans le bilan' : 'Days in the record';
			const labels: Record<string, string> =
				locale === 'fr'
					? {
							present: 'Présent',
							missing: 'Manquant',
							no_schedule_edition: 'Non mesuré (Aucune édition de l’horaire)',
						}
					: {
							present: 'Present',
							missing: 'Missing',
							no_schedule_edition: 'Not measured (No schedule edition)',
						};
			const calendar = new Intl.DateTimeFormat(locale === 'fr' ? 'fr-CA' : 'en-CA', {
				day: 'numeric',
				month: 'short',
				timeZone: 'UTC',
			});
			const dateLabel = (date: string) => {
				const parts = calendar.formatToParts(new Date(date));
				const day = parts.find(({ type }) => type === 'day')!.value;
				// French writes the first of the month as "1er".
				const shown = locale === 'fr' && day === '1' ? '1er' : day;
				return `${shown} ${parts.find(({ type }) => type === 'month')!.value}`;
			};
			const dataOrigin = `http://127.0.0.1:${process.env.TRANSIT_E2E_DATA_PORT ?? '4318'}`;
			await page.setViewportSize({ width, height: 900 });
			for (const [from, to, count] of [
				['2026-10-26', '2026-11-22', 28],
				['2026-10-13', '2026-11-27', 46],
			] as const) {
				const response = await request.get(
					`${dataOrigin}/v2/stm/data-health?from=${from}&to=${to}`,
				);
				expect(response.ok()).toBe(true);
				const { days } = (await response.json()) as DataHealthAnswer;
				expect(days).toHaveLength(count);
				await page.goto(
					`${locale === 'fr' ? '/fr' : ''}/status?provider=stm&frameMode=record&recordFrom=${from}&recordTo=${to}`,
				);
				await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
				const grid = page.locator('#days-in-record');
				const scroll = grid.getByRole('region', { name: title });
				await expect(scroll).toHaveAttribute('tabindex', '0');
				const table = scroll.getByRole('table', { name: title });
				const dates = table.getByRole('columnheader');
				await expect(dates).toHaveText(days.map(({ service_date }) => dateLabel(service_date)));
				const kinds = Object.keys(defined(days[0], 'the first health day').tables);
				await expect(table.getByRole('rowheader')).toHaveCount(kinds.length);
				await expect(
					table.getByRole('rowheader', {
						name: locale === 'fr' ? 'Passages aux arrêts' : 'Stop arrivals',
					}),
				).toHaveCount(1);
				expect(
					await table
						.locator('tbody tr')
						.evaluateAll((rows) =>
							rows.map((row) =>
								Array.from(row.querySelectorAll('td'), (cell) => cell.getAttribute('aria-label')),
							),
						),
				).toEqual(
					kinds.map((kind) =>
						days.map(({ tables, reason }) => {
							const { status } = defined(tables[kind], `the ${kind} table`);
							return labels[status === 'not_measured' ? (reason ?? '') : status];
						}),
					),
				);
				if (count === 46) {
					await expect(
						table.getByRole('cell', {
							name: labels.no_schedule_edition,
						}),
					).toHaveCount(3 * kinds.length);
				} else {
					await expect(
						table.getByRole('cell', {
							name: labels.missing,
							exact: true,
						}),
					).toHaveCount(1);
				}

				const chart = grid.locator('[data-chart-details]');
				await expect.poll(() => dateInView(dates.last())).toBe(true);
				await chart.press('Home');
				await expect.poll(() => dateInView(dates.first())).toBe(true);
				await expect
					.poll(() => scroll.evaluate((element) => element.scrollLeft))
					.toBeLessThanOrEqual(1);
				if (count === 46) {
					const repeated = table.getByRole('columnheader', {
						name: dateLabel('2026-11-13'),
						exact: true,
					});
					await expect(repeated).toHaveCount(1);
					const distance = await repeated.evaluate((column) => {
						const label = column.closest('table')!.querySelector('tbody th')!;
						return column.getBoundingClientRect().left - label.getBoundingClientRect().right - 8;
					});
					await scroll.hover();
					await page.mouse.wheel(distance, 0);
					await expect.poll(() => readAfterFrame(page, () => dateInView(repeated))).toBe(true);
				}
				await chart.press('End');
				await expect.poll(() => dateInView(dates.last())).toBe(true);
				await expect
					.poll(() =>
						scroll.evaluate(
							(element) => element.scrollWidth - element.clientWidth - element.scrollLeft,
						),
					)
					.toBeLessThanOrEqual(1);
				expect(
					await page.evaluate(
						() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
					),
				).toBe(0);
			}
		});
	}
}

test('How we measure remembers the shared section choice before hydration and after reload', async ({
	page,
}) => {
	const path = '/metrics?provider=stm';
	await page.goto(path);
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	const main = page.getByRole('main');
	const collapse = main.getByRole('button', { name: 'Collapse all' });
	const expand = main.getByRole('button', { name: 'Expand all' });
	const note = main.locator('#fixture_delay-notes button');
	await note.click();
	await collapse.click();
	await expect(note).toHaveAttribute('aria-expanded', 'true');
	await expand.click();
	await expect(note).toHaveAttribute('aria-expanded', 'true');
	await collapse.click();
	expect(await page.evaluate(() => localStorage.getItem('sections-choice'))).toBe('collapsed');

	await page.goto('/metrics/archive?provider=stm');
	await expect(page.getByTestId('sections-toggle').filter({ visible: true })).toHaveAccessibleName(
		'Expand all',
	);

	async function checkFirstPaint(choice: 'collapsed' | 'expanded', id: string) {
		const scripts = '**/_app/immutable/**/*.js';
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		await page.route(scripts, (route) => held.then(() => route.fallback()));
		const section = main.locator(`[data-slot="card"][data-toc="${id}"]`);
		const content = section.locator(
			':scope > [data-slot="collapsible"] > [data-slot="collapsible-content"]',
		);
		const expectedState = choice === 'expanded' ? 'open' : 'closed';
		try {
			if (choice === 'collapsed') await page.goto(path, { waitUntil: 'commit' });
			else await page.reload({ waitUntil: 'commit' });
			await expect(page.locator('html')).toHaveAttribute('data-sections-choice', choice);
			await expect(page.locator('html[data-hydrated]')).toHaveCount(0);
			await expect(section).toHaveAttribute('data-section-initial', expectedState);
			await expect(content).toHaveAttribute('data-state', expectedState);
			const height = await content.evaluate((element) => element.getBoundingClientRect().height);
			expect(height > 0).toBe(choice === 'expanded');
		} finally {
			release();
			await page.unroute(scripts);
		}
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(section.locator('[data-section-trigger]').first()).toHaveAttribute(
			'aria-expanded',
			String(choice === 'expanded'),
		);
		await expect(content).toHaveAttribute('data-state', expectedState);
		await expect(note).toHaveAttribute('aria-expanded', 'false');
	}

	await checkFirstPaint('collapsed', 'method-heading');
	await expand.click();
	expect(await page.evaluate(() => localStorage.getItem('sections-choice'))).toBe('expanded');
	await checkFirstPaint('expanded', 'ranking-range');
});

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	test(`How we measure contents stays in place while the catalogue loads in ${locale}`, async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		const host = `http://127.0.0.1:${process.env.TRANSIT_E2E_DATA_PORT ?? '4318'}/__overview`;
		const fixture = `method-catalogue-${locale}`;
		const hold = (action: 'hold' | 'release') =>
			request.post(`${host}/${action}?fixture=${fixture}`);
		expect((await hold('hold')).ok()).toBe(true);
		try {
			await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
			await page.goto(fr ? '/fr/metrics?provider=octranspo' : '/metrics?provider=stm', {
				waitUntil: 'commit',
			});
			const rail = page.locator('[data-slot="detail-shell-left"] .toc-column');
			const more = rail.getByRole('button', { name: new RegExp(methodCopy[locale].more) });
			const ranking = rail.getByRole('button', {
				name: new RegExp(methodCopy[locale].range.title),
			});
			const archive = rail.getByRole('link', { name: methodCopy[locale].archive });
			const positions = async () => {
				const top = (await rail.boundingBox())!.y;
				return [(await ranking.boundingBox())!.y - top, (await archive.boundingBox())!.y - top];
			};
			await expect(ranking).toBeVisible();
			await expect(more).toBeVisible();
			await page.evaluate(() => document.fonts.ready);
			const before = await positions();
			// The held result must land after the client is listening for streamed data.
			await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
			expect((await hold('release')).ok()).toBe(true);
			await expect(page.locator('#more-methods')).toBeVisible();
			const after = await positions();
			expect(after[0]).toBeCloseTo(defined(before[0]), 0);
			expect(after[1]).toBeCloseTo(defined(before[1]), 0);
		} finally {
			await hold('release');
		}
	});

	test(`How we measure opens the article families by default in ${locale}`, async ({ page }) => {
		await page.addInitScript(() => localStorage.removeItem('sections-choice'));
		await page.goto(fr ? '/fr/metrics' : '/metrics');
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		// The cards are drawn on the server; their saved open state applies on hydration.
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const main = page.getByRole('main');
		const cards = main.locator('[data-section-bulk]');
		const open = main.locator('[data-section-bulk] > [data-slot="collapsible"][data-state="open"]');
		const collapse = main.getByRole('button', { name: fr ? 'Tout replier' : 'Collapse all' });
		const expand = main.getByRole('button', { name: fr ? 'Tout déplier' : 'Expand all' });
		await expect(main).not.toContainText(fr ? 'méthode v' : 'method v');
		await expect(open).toHaveCount((await cards.count()) - 3);
		for (const id of ['ranking-range', 'live-positions', 'about-transit']) {
			await expect(
				main.locator(`[data-slot="card"][data-toc="${id}"] > [data-slot="collapsible"]`),
			).toHaveAttribute('data-state', 'closed');
		}
		await expect(main.locator('#on_time')).toHaveRole('heading');
		await expect(main.locator('#family-on_time')).toHaveRole('heading');
		await expect(main.locator('[data-slot="record-card"]')).toHaveCount(0);
		await expect(
			main.locator('[data-slot="detail-shell-left"] [data-slot="card"].section-card'),
		).toHaveCount(2);
		await expect(
			main.locator(
				'[data-slot="detail-shell-right"] .method-glance [data-slot="card"].section-card',
			),
		).toHaveCount(1);
		await expect(main.locator('[data-slot="card"][data-interactive]')).toHaveCount(0);
		await expect(main.locator('[data-record-group]')).toHaveCount(0);
		await expect(main.locator('#more-methods')).toBeVisible();
		await collapse.click();
		await expect(expand).toBeVisible();
		const more = main.locator('[data-slot="card"].section-card[data-toc="more-methods"]');
		await expect(more).toHaveCount(1);
		await expect(more.locator('#fixture_delay')).toBeAttached();
		await expand.click();
		await expect(open).toHaveCount(await cards.count());
		await expect(
			main
				.getByRole('region', {
					name: fr ? 'Ce que ce bilan n’est pas' : 'What this record is not',
				})
				.getByRole('list'),
		).toHaveCSS('list-style-position', 'outside');
		await collapse.click();
		await expect(open).toHaveCount(0);
		await expect(expand).toBeVisible();
	});

	test(`How we measure keeps the chevron beside a wrapped title in ${locale}`, async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
		await page.goto(fr ? '/fr/metrics' : '/metrics');
		// The measures are drawn on the server, and hydration puts their drawn text back: replace
		// the title only once the page's scripts have taken over.
		await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
		const card = page.locator('[data-method-disclosure="family-on_time"]');
		const title = card.locator('.method-section-trigger > span').first();
		await title.evaluate(
			(node, text) => {
				node.textContent = text;
			},
			fr
				? 'Trajets effectués, annulés et manquants à chaque arrêt prévu'
				: 'Trips that ran, were cancelled or went missing at each scheduled stop',
		);
		const chevron = card.locator('.method-section-trigger svg').first();
		const titleBox = await title.boundingBox();
		const chevronBox = await chevron.boundingBox();
		expect(titleBox).not.toBeNull();
		expect(chevronBox).not.toBeNull();
		expect(titleBox!.height).toBeGreaterThan(40);
		expect(chevronBox!.y).toBeGreaterThanOrEqual(titleBox!.y - 2);
		expect(chevronBox!.y).toBeLessThan(titleBox!.y + titleBox!.height);
		expect(chevronBox!.x).toBeGreaterThan(titleBox!.x);
	});

	test(`How we measure contents and print remain usable in ${locale}`, async ({ page }) => {
		const states = methodCopy[locale].statesTitle;
		const contents = fr ? 'Sur cette page' : 'On this page';
		const path = fr ? '/fr/metrics' : '/metrics';
		const main = page.getByRole('main');
		const desktopToc = main.locator('[data-slot="detail-shell-left"] .toc-column');
		const phoneToc = page.getByTestId('toc-pill');
		for (const width of [390, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(`${path}?provider=stm&frameMode=record`);
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			await expect(main.locator('#on_time')).toBeVisible();
			const headings = [
				methodCopy[locale].overview.title,
				methodCopy[locale].heading,
				methodCopy[locale].more,
				methodCopy[locale].range.title,
				states,
				methodCopy[locale].livePositions.title,
				methodCopy[locale].limitsTitle,
				methodCopy[locale].about.title,
			];
			const badges = headings.map((_, index) => String(index + 1).padStart(2, '0'));
			if (width === 390) {
				await expect(desktopToc.locator('nav.toc-nav')).toBeHidden();
				const trigger = phoneToc.getByRole('button', { name: new RegExp(contents) });
				await trigger.press('Enter');
				const sheet = phoneToc.getByRole('navigation');
				await expect(sheet).toBeVisible();
				const entries = sheet.getByRole('button');
				await expect(entries.locator('.toc-drawer-label')).toHaveText(headings);
				await expect(entries.first()).toBeFocused();
				await page.keyboard.press('Tab');
				await expect(entries.nth(1)).toBeFocused();
				await sheet.getByRole('button', { name: states, exact: true }).focus();
				await page.keyboard.press('Enter');
				await expect(sheet).toBeHidden();
				await expect(trigger).toBeFocused();
			} else {
				await expect(phoneToc).toBeHidden();
				await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
				const title = await main.getByRole('heading', { level: 1 }).boundingBox();
				const rail = await desktopToc
					.getByRole('heading', { name: contents, exact: true })
					.boundingBox();
				expect(rail!.y).toBeGreaterThan(title!.y + title!.height);
				await expect(
					desktopToc.getByRole('link', { name: /jusqu’en novembre 2026|until November 2026/u }),
				).toBeVisible();
				const contentsNav = desktopToc.locator('nav.toc-nav');
				const entries = contentsNav.getByRole('button');
				await expect(entries.locator('.toc-label')).toHaveText(headings);
				await expect(entries.locator('.toc-badge')).toHaveText(badges);
				await entries.first().focus();
				await page.keyboard.press('Tab');
				await expect(entries.nth(1)).toBeFocused();
				const entry = contentsNav.getByRole('button', { name: new RegExp(states) });
				await entry.focus();
				await page.keyboard.press('Enter');
				await expect(entry).toHaveAttribute('aria-current', 'location');
			}
			const statesHeading = main.locator('#reading-states');
			await expect(statesHeading).toBeInViewport();
			const permalink = main
				.locator('.section-permalink-host:has(#reading-states)')
				.getByRole('link');
			await expect(permalink).toHaveAccessibleName(
				(fr ? 'Lien vers cette section: ' : 'Link to this section: ') + states,
			);
			await expect(permalink).toHaveAttribute('href', '#reading-states');
			await permalink.focus();
			await expect(permalink).toHaveCSS('opacity', '1');
			await permalink.blur();
			await doubleText(page);
			expect(await textDefects(page, '.method-content'), `200% text at ${width}px`).toEqual([]);
			await expect
				.poll(() =>
					page.evaluate(
						() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
					),
				)
				.toBeLessThanOrEqual(0);
		}
		for (const width of [1280, 1920]) {
			await page.setViewportSize({ width, height: 900 });
			expect(await textDefects(page, '.method-content'), `200% text at ${width}px`).toEqual([]);
		}
		await page.goto(`${path}?provider=stm&frameMode=record`);
		await expect(
			main.getByRole('button', { name: fr ? 'Imprimer' : 'Print', exact: true }),
		).toBeVisible();
		// A drawn button answers once the page's scripts have taken over.
		await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
		await main.getByRole('button', { name: fr ? 'Tout replier' : 'Collapse all' }).click();
		await page.emulateMedia({ media: 'print' });
		await expect(desktopToc.locator('nav.toc-nav')).toBeHidden();
		await expect(main.locator('#on_time')).toBeVisible();
		await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);
	});
	test(`Download keeps the CSV column names findable in ${locale}`, async ({ page }) => {
		const path = fr ? '/fr/download' : '/download';
		await page.goto(`${path}?provider=stm`);
		const disclosure = page.locator('#measure-columns');
		const trigger = disclosure.getByRole('button', {
			name: fr ? 'Colonnes des CSV de mesures' : 'Measure CSV columns',
		});
		const content = disclosure.locator('[data-slot="collapsible-content"]');
		await expect(trigger).toHaveAttribute('aria-expanded', 'false');
		await expect(content).toHaveAttribute('hidden', 'until-found');
		await expect(content).toContainText(
			fr ? 'Identifiant de la mesure, Mesure, Valeur' : 'Measure ID, Measure, Value',
		);
		await trigger.press('Enter');
		await expect(trigger).toHaveAttribute('aria-expanded', 'true');
		await expect(content).toBeVisible();
		await page.goto(
			`${path}?provider=stm&recordFrom=2026-11-16&recordTo=2026-11-22#measure-columns`,
		);
		await expect(trigger).toHaveAttribute('aria-expanded', 'true');
		await expect(content).toBeVisible();
	});
}

test('Data health reads late feed details, expected cadence and the schedule', async ({ page }) => {
	const refresh = await installHealthCapture(page);
	await page.goto('/status?provider=stm&frameMode=live');
	await refresh();
	const main = page.getByRole('main');
	await expect(main.locator('[data-slot="screen-answer"]')).toContainText(
		'live feeds are fresh. Late: Service alerts.',
	);
	await expect(main.getByRole('cell', { name: /^Late: last updated 2\smin ago$/u })).toBeVisible();
	const capture = main.getByRole('table', { name: 'When each feed was last received' });
	await expect(capture.getByRole('columnheader')).toHaveText([
		'Feed',
		'Last received',
		'Expected',
		'State',
	]);
	const positions = capture.getByRole('row').filter({ hasText: 'Vehicle positions' });
	await expect(positions.getByRole('cell', { name: 'every 30 s' })).toBeVisible();
	const schedule = capture.getByRole('row').filter({ hasText: 'Schedule' });
	await expect(schedule.getByRole('cell', { name: 'when the agency publishes' })).toBeVisible();
	await expect(schedule.getByRole('cell', { name: 'In use' })).toBeVisible();
	// The agency's figures for the selected dates live in Record.
	await expect(main.locator('#feed-diagnostics')).toHaveCount(0);
	await expect(main).not.toContainText('Feed diagnostics');
});

test('Data health opens the agency figures from a previously copied Network link', async ({
	page,
	request,
}) => {
	const period = 'provider=stm&frameMode=record&recordFrom=2026-11-11&recordTo=2026-11-14';
	await page.goto(`/network?${period}#poll_success`);
	await expect(page).toHaveURL(/\/status\?.*frameMode=record.*#poll_success$/);
	await expect(
		page.locator('#poll_success').getByRole('row', { name: /Trip updates/ }),
	).toContainText('20 / 25 checks');
	await expect(page.locator('#poll_success')).toContainText('At least 20 samples per reading.');
	const csv = await request.get(`/network/record.csv?${period}&section=poll_success`);
	expect(csv.headers()['content-disposition']).toContain(
		'stm-network-poll-success-2026-11-11-to-2026-11-14-en.csv',
	);
	expect(csvText(await csv.body())).toBe(
		'Measure ID,Measure,Value,Data source and licence,Licence URL\r\n' +
			'poll_success,Successful receptions,2026-11-11,"STM open data, computed by transitstats.ca",\r\n',
	);
});

for (const width of [390, 1024, 1440]) {
	for (const locale of ['en', 'fr'] as const) {
		const fr = locale === 'fr';
		const path = fr ? '/fr' : '';
		const provider = fr ? 'octranspo' : 'stm';
		const dates = `provider=${provider}&recordFrom=2026-11-11&recordTo=2026-11-14`;

		test(`How we measure in ${locale} at ${width}px`, async ({ page, request }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(`${path}/metrics?${dates}#fixture_delay`);
			const main = page.getByRole('main');
			// The measure heading is drawn on the server. Wait for navigation and action handlers.
			await expect(main.locator('#fixture_delay')).toBeAttached();
			await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
			await expect(main.getByRole('heading', { level: 1 })).toHaveAccessibleName(
				fr ? 'Comment on mesure' : 'How we measure',
			);
			const lede = main.locator('.method-lede');
			const body = main.locator('.method-content p').filter({ hasText: methodCopy[locale].files });
			await expect(lede).toHaveCSS(
				'font-size',
				await body.evaluate((node) => getComputedStyle(node).fontSize),
			);
			const prose = (await lede.boundingBox())!;
			const viewport = await page.evaluate(() => document.documentElement.clientWidth);
			expect(Math.abs(prose.x + (prose.width - viewport) / 2)).toBeLessThanOrEqual(2);
			if (width === 1440) {
				expect(prose.width).toBeGreaterThanOrEqual(580);
				expect(prose.width).toBeLessThanOrEqual(720);
			}
			const header = main.locator('.method-header');
			await expect(header.locator('time')).toHaveCount(0);
			await expect(header.locator('[data-slot="article-header-boundary"]')).toHaveCount(1);
			const statesGroup = main.locator(
				'[data-slot="card"].section-card[data-toc="reading-states"]',
			);
			await expect(statesGroup).not.toHaveAttribute('data-edge', 'neutral');
			await expect(statesGroup).not.toHaveAttribute('data-record-group');
			await expect(statesGroup).not.toHaveAttribute('data-interactive');
			await expect(main.locator('.method-content .hand-drawn-line')).toHaveCount(0);
			const measure = main.locator('#fixture_delay').locator('..');
			const measureHeading = measure.getByRole('heading', { level: 3 });
			await expect(measureHeading).toBeInViewport();
			await expect(measureHeading.getByRole('link')).toHaveAttribute('href', '#fixture_delay');
			await expect(main.locator('#fixture_delay-notes').locator('..')).toContainText(
				fr ? 'tranches de 15 s' : '15-s steps',
			);
			await expect(measure).not.toContainText(/\bv2\b/u);
			await expect(main).not.toContainText(
				fr
					? 'Le registre des méthodes ne le précise pas.'
					: 'The method registry does not specify this.',
			);
			await expect(measure.locator('time')).toHaveText(
				fr ? '10 novembre 2026' : '10 November 2026',
			);
			const notesTrigger = main.locator('#fixture_delay-notes').getByRole('button', {
				name: fr ? 'Pour les utilisateurs de données' : 'For data users',
			});
			await expect(notesTrigger).toHaveAttribute('aria-expanded', 'false');
			await notesTrigger.click();
			await expect(notesTrigger).toHaveAttribute('aria-expanded', 'true');
			const ranking = main.locator('[data-slot="card"].section-card[data-toc="ranking-range"]');
			await expect(ranking.getByRole('heading', { level: 2 })).toHaveText(
				fr ? 'L’intervalle dans un classement' : 'The range on a ranking row',
			);
			await expect(ranking.getByRole('heading', { level: 2 })).toBeVisible();
			const disclosures = main.locator('[data-section-bulk]');
			for (const card of await disclosures.all()) {
				const trigger = card.locator('[data-section-trigger]').first();
				if (await trigger.isVisible()) {
					const initiallyOpen = (await trigger.getAttribute('aria-expanded')) === 'true';
					await trigger.press('Enter');
					expect((await trigger.getAttribute('aria-expanded')) === 'true').toBe(!initiallyOpen);
					await trigger.press('Space');
					expect((await trigger.getAttribute('aria-expanded')) === 'true').toBe(initiallyOpen);
				}
			}
			await main.getByRole('button', { name: fr ? 'Tout replier' : 'Collapse all' }).click();
			await expect(
				main.locator('[data-section-bulk] > [data-slot="collapsible"][data-state="open"]'),
			).toHaveCount(0);
			await expect(
				main.getByRole('group', { name: fr ? 'Actions du bilan' : 'Record actions' }),
			).toHaveCount(1);

			await main.getByRole('button', { name: fr ? 'Citer' : 'Cite', exact: true }).click();
			await expect(page.getByRole('dialog').getByText(/\/metrics#fixture_delay/)).toBeVisible();
			await expect(page.getByRole('dialog')).not.toContainText(
				/Method v|Méthode v|cleaning v|nettoyage v|capture-live-v|\(v\d/u,
			);
			await page.keyboard.press('Escape');
			await main
				.getByRole('button', { name: fr ? 'Télécharger' : 'Download', exact: true })
				.click();
			const dialog = page.getByRole('dialog');
			await dialog
				.getByText(fr ? 'Colonnes du CSV' : 'CSV columns', { exact: false })
				.first()
				.click();
			await expect(dialog.getByText(fr ? 'Valeur' : 'Value', { exact: true })).toBeVisible();
			const csvUrl = (await dialog
				.getByRole('link', {
					name: fr ? 'Retard typique aux arrêts observés' : 'Typical delay at recorded stops',
				})
				.getAttribute('href'))!;
			await page.keyboard.press('Escape');
			expect(new URL(csvUrl, page.url()).searchParams.get('provider')).toBe(provider);
			const csv = await request.get(csvUrl);
			expect(csv.ok()).toBe(true);
			expect(csvText(await csv.body())).toMatch(
				fr ? /^Identifiant de la mesure,Mesure,Valeur/u : /^Measure ID,Measure,Value/u,
			);
			expect(await main.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width);
			if (fr && width === 1440) {
				await page.evaluate(() => localStorage.removeItem('sections-choice'));
				await page.goto(`${path}/metrics?provider=${provider}#live-positions`);
				await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
				await expect(page).toHaveURL(/\/fr\/metrics\?provider=octranspo#live-positions$/);
				await expect(main.locator('#live-positions')).toBeVisible();
				await expect(
					main.locator('[data-slot="card"][data-toc="live-positions"] > [data-slot="collapsible"]'),
				).toHaveAttribute('data-state', 'open');

				await page.goto(`${path}/metrics?provider=${provider}#otp`);
				await expect(page).toHaveURL(/\/fr\/metrics\/archive\?provider=octranspo#otp$/);
				await expect(main.locator('#otp')).toBeAttached();
			}
		});

		test(`Data health in ${locale} at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			const response = await page.goto(`${path}/status?${dates}`);
			expect(response?.headers()['cache-control']).toBe('no-store, no-transform');
			const main = page.getByRole('main');
			await expect(main.getByRole('heading', { level: 1 })).toHaveAccessibleName(
				fr ? 'Santé des données' : 'Data health',
			);
			const publishes = main.locator('#publishes');
			await expect(
				publishes.getByRole('heading', {
					name: fr ? 'Ce que publie OC Transpo' : 'What STM publishes',
				}),
			).toBeVisible();
			const stops = publishes.getByRole('row').filter({
				hasText: fr ? 'Accès en fauteuil roulant aux arrêts' : 'Wheelchair boarding at stops',
			});
			await expect(stops).toContainText(fr ? 'Non précisé' : 'Published');
			await expect(stops.getByText(fr ? 'État' : 'State', { exact: true })).toBeHidden();
			if (fr) {
				await expect(publishes).toContainText(
					'OC Transpo ne publie pas ses avis de service en données ouvertes. Ils sont affichés sur son site Web.',
				);
				await expect(
					publishes.getByRole('link', { name: 'Consulter les avis officiels' }),
				).toHaveAttribute('href', 'https://www.octranspo.com/fr/alertes/');
			}
			const predictions = main.locator('#prediction_error');
			const checks = main.locator('#poll_success');
			await expect(
				checks.getByRole('row', { name: fr ? /Mises à jour des trajets/ : /Trip updates/ }),
			).toContainText(
				fr
					? '4 sur 25 avec un flux datant de plus de 10 min'
					: '4 of 25 with a feed over 10 min old',
			);
			if (fr) {
				await expect(checks).toContainText(
					'Trajets écartés à cause d’une interruption des données en direct',
				);
				await expect(
					checks.locator('[data-slot="fact-row"]').filter({ hasText: '12 trajets' }),
				).toBeVisible();
			}
			await expect(predictions).toContainText(
				fr
					? '90 prévisions sur 100 faites une minute à l’avance étaient justes à une minute près.'
					: '90 predictions in 100 made a minute ahead were right within a minute.',
			);
			if (width === 390) {
				const oneMinute = predictions.getByRole('row', {
					name: fr ? /1 min à l’avance/ : /1 min ahead/,
				});
				const count = oneMinute.getByRole('cell').filter({ hasText: '40' });
				await expect(
					count.getByText(fr ? 'Arrivées vérifiées' : 'Arrivals checked', { exact: true }),
				).toBeVisible();
			}

			const reports = main.locator('#vehicle_field_completeness');
			const prose = reports.getByText(
				fr
					? 'Part du temps de signalement où chaque détail était fourni.'
					: 'Share of vehicle reporting time with each detail.',
			);
			const readingFont = await prose.evaluate((element) => getComputedStyle(element).fontFamily);
			for (const state of fr ? ['Inconnu', 'Non publié'] : ['Unknown', 'Not published']) {
				const reading = reports.getByText(state, { exact: true }).first();
				await expect(reading).toBeVisible();
				await expect(reading).toHaveCSS('font-family', readingFont);
			}
			// Each coverage label keeps the row's width: its counts sit under it, not beside it.
			for (const row of await main.locator('#live_trip_coverage [data-slot="fact-row"]').all()) {
				const [label, whole] = await Promise.all([
					row.locator('dt').boundingBox(),
					row.boundingBox(),
				]);
				expect(label!.width).toBeGreaterThan(whole!.width * 0.55);
			}
			const table = main.locator('#days-in-record').getByRole('table');
			await expect(table.getByRole('rowheader')).toHaveCount(2);
			for (const state of fr
				? [
						'Présent',
						'Manquant (Fichier manquant)',
						'Non mesuré (transitstats.ca n’a reçu aucune donnée source)',
						'Non mesuré (Aucune édition de l’horaire)',
					]
				: [
						'Present',
						'Missing (File missing)',
						'Not measured (transitstats.ca received no source data)',
						'Not measured (No schedule edition)',
					]) {
				await expect(table.getByRole('cell', { name: state, exact: true }).first()).toBeAttached();
			}
			await expect(main.getByRole('link', { name: /CSV/ })).toHaveCount(0);
			// Download offers the scorecard's five measure CSVs for the same dates. Before hydration
			// the button submits to the Download page, so wait for the window it opens in place.
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await main
				.getByRole('button', { name: fr ? 'Télécharger' : 'Download', exact: true })
				.click();
			const files = page.getByRole('dialog').locator('[data-slot="download-file"] a');
			await expect(files).toHaveText(
				fr
					? [
							'Couverture des trajets en direct',
							'Données des véhicules',
							'Précision des prévisions d’arrivée',
							'Vérifications réussies des flux',
							'Âge du flux à la réception',
						]
					: [
							'Live trip coverage',
							'Details in vehicle reports',
							'Arrival prediction accuracy',
							'Feed check success',
							'Age of the feed when received',
						],
			);
			for (const href of await files.evaluateAll((links) =>
				links.map((link) => link.getAttribute('href')),
			))
				expect(href).toMatch(/\/network\/record\.csv\?.*recordFrom=2026-11-11.*section=/);
			await page.keyboard.press('Escape');
			await expect(
				main.getByRole('button', { name: fr ? 'Copier le lien' : 'Copy link' }),
			).toBeVisible();
			await main.getByText(fr ? 'Citer' : 'Cite', { exact: true }).click();
			await expect(
				page.getByRole('dialog').getByText(/recordFrom=2026-11-11.*#stop-events/),
			).toBeVisible();
			const tableHealthDefects = (await textDefects(page)).filter(({ selector }) =>
				selector.startsWith('#days-in-record'),
			);
			expect(tableHealthDefects).toEqual([]);
			const healthGrid = main.locator('#days-in-record [data-slot="hour-grid"]');
			await expect(healthGrid.locator('.legend')).toHaveCount(0);
			const gridMetrics = await healthGrid.evaluate((rootEl) => {
				const scroller = rootEl.querySelector<HTMLElement>('[role="region"]')!;
				const labelId = scroller.getAttribute('aria-labelledby');
				const tds = [...rootEl.querySelectorAll('tbody td')];
				return {
					role: scroller.getAttribute('role'),
					tabindex: scroller.getAttribute('tabindex'),
					labelled: Boolean(labelId && document.getElementById(labelId)?.textContent?.trim()),
					tdsCount: tds.length,
					tdsMissingAria: tds.filter((td) => !td.getAttribute('aria-label')?.trim()).length,
					pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				};
			});
			expect(gridMetrics.role).toBe('region');
			expect(gridMetrics.tabindex).toBe('0');
			expect(gridMetrics.labelled).toBe(true);
			expect(gridMetrics.tdsCount).toBeGreaterThan(0);
			expect(gridMetrics.tdsMissingAria).toBe(0);
			expect(gridMetrics.pageOverflow).toBeLessThanOrEqual(0);
			const changes = main.locator('[data-slot="record-card"]').filter({
				has: page.getByRole('heading', {
					name: fr ? 'Mises à jour des méthodes' : 'Method changes',
				}),
			});
			// One date for every measure reads as one sentence, not a table of the same date.
			await expect(changes).toContainText(
				fr
					? 'Toutes les mesures ont changé pour la dernière fois le 22 novembre 2026.'
					: 'Every measure last changed on 22 November 2026.',
			);
			await expect(changes.getByRole('table')).toHaveCount(0);
			await expect(main).not.toContainText(fr ? 'méthode v' : 'method v');
			expect(await main.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width);
		});
	}
}

test('Download offers every listed Parquet address in one file', async ({ page }) => {
	await page.goto(
		`/download?provider=stm&frameMode=record&recordFrom=2026-11-14&recordTo=2026-11-20`,
	);
	const main = page.getByRole('main');
	const fileLinks = main.locator('a[href*=".parquet?"]');
	await expect(fileLinks.first()).toBeAttached();
	const expected = await fileLinks.evaluateAll((links) =>
		links.map((link) => (link as HTMLAnchorElement).href),
	);
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		// The label counts the addresses it holds, as the page lists them.
		main.getByRole('link', { name: `Download ${expected.length} file addresses (.txt)` }).click(),
	]);
	expect(download.suggestedFilename()).toBe('transit-file-addresses.txt');
	const addresses = (await readFile((await download.path())!, 'utf8')).trim().split('\n');
	expect(addresses).toEqual(expected);
	await expect(
		main.getByText(new RegExp(`^${expected.length} data files, [\\d.,]+ MB total\\.$`)),
	).toBeVisible();
});

test('Download lays out the eight daily file cards in complete rows', async ({ page }) => {
	await page.goto(
		'/download?provider=stm&frameMode=record&recordFrom=2026-11-14&recordTo=2026-11-20',
	);
	const dailyFiles = page.locator('#daily-files');
	await expect(dailyFiles.getByRole('button', { name: 'See the layout and files' })).toHaveCount(8);
	const stamp = '[data-slot="stamp"][data-kind="record"]';
	for (const width of [390, 1280, 1440, 1920]) {
		await page.setViewportSize({ width, height: 900 });
		const rows = await dailyFiles
			.locator(':scope > *')
			.evaluateAll((cards) =>
				Object.values(
					Object.groupBy(cards, (card) => Math.round(card.getBoundingClientRect().top)),
				).map((row) => row!.length),
			);
		expect(rows, `file cards at ${width}px`).toEqual(width === 390 ? Array(8).fill(1) : [4, 4]);
		await expect(dailyFiles.locator(stamp)).toHaveCount(0);
		await expect(page.getByRole('main').locator(stamp)).toHaveCount(1);
		await expect(page.locator(`[data-slot="screen-answer"] ${stamp}`)).toBeVisible();
		if (width >= 1280) {
			const blocks = await page.locator('.download-content').evaluate((content) => {
				const selectors = [
					'[data-screen-intro]',
					'[data-slot="screen-answer"]',
					'.download-licence',
					'#daily-files',
					'#reading-files',
				];
				return selectors.map((selector) => {
					const { left, right } = content.querySelector(selector)!.getBoundingClientRect();
					return [Math.round(left), Math.round(right)];
				});
			});
			expect(blocks, `content edges at ${width}px`).toEqual(Array(5).fill(blocks[3]));
			const helpCards = await page
				.locator('#reading-files > *')
				.evaluateAll((cards) => cards.map((card) => Math.round(card.getBoundingClientRect().top)));
			expect(helpCards).toEqual([helpCards[0], helpCards[0]]);
		}
	}
	await doubleText(page);
	for (const width of [390, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await textDefects(page, '#daily-files'), `200% text at ${width}px`).toEqual([]);
	}
});

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	test(`Download lists all days for a multi-week selection in ${locale}`, async ({ page }) => {
		const prefix = fr ? '/fr' : '';
		await page.goto(
			`${prefix}/download?provider=stm&frameMode=record&recordFrom=2026-10-13&recordTo=2026-11-27`,
		);
		const main = page.getByRole('main');
		const answer = main.locator('[data-slot="screen-answer"]');
		// 46 days in fixture: 2026-11-01 unavailable (omitted), 2026-11-07 missing -> 44 complete * 8 = 352 files.
		await expect(answer).toContainText('352');
		await expect(answer).toContainText(
			fr
				? /fichiers couvrent ces dates ; il en manque 8, consultez les fiches\./
				: /files cover these dates; 8 are missing, see the cards\./,
		);
		await expect(
			main.getByRole('link', {
				name: fr
					? /Télécharger les 352 adresses \(\.txt\)/
					: /Download 352 file addresses \(\.txt\)/,
			}),
		).toBeVisible();
		await expect(
			main.getByRole('link', { name: fr ? 'Dates précédentes' : 'Earlier dates' }),
		).toHaveCount(0);
	});
}
