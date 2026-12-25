import { expect, test } from '@playwright/test';

const dates = 'recordFrom=2026-10-27&recordTo=2026-11-02';
const BANNED =
	/\b(?:worst|worse|pire|pires|récidivistes?|repeat-offender|weak stops|do worst)\b|fail most often|least reliable|moins fiable|moins bien que/iu;

test.use({
	bypassCSP: true,
	extraHTTPHeaders: { 'x-transit-fixture-scope': 'neutral-labels' },
});
test.beforeEach(({ browserName }, info) =>
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop'),
);

for (const provider of ['sto', 'rtl'] as const) {
	for (const locale of ['en', 'fr'] as const) {
		const fr = locale === 'fr';
		const prefix = fr ? '/fr' : '';

		test(`${provider} (${locale}): menu, rankings, roadmap and method pages use neutral labels`, async ({
			page,
			request,
		}) => {
			const cases = [
				['line', 'on_time', fr ? 'Lignes les moins ponctuelles' : 'Lowest on-time lines'],
				['line', 'late', fr ? 'Lignes le plus souvent en retard' : 'Lines late most often'],
				['stop', 'on_time', fr ? 'Arrêts les moins ponctuels' : 'Lowest on-time stops'],
				[
					'stop',
					'median_delay',
					fr ? 'Arrêts avec le plus long retard médian' : 'Stops with the longest median delay',
				],
			] as const;

			for (const [kind, measure, expectedTitle] of cases) {
				const path = `${prefix}/rankings?provider=${provider}&kind=${kind}&measure=${measure}&${dates}`;
				const ssr = await request.get(path);
				expect(ssr.ok(), path).toBe(true);
				const head = (await ssr.text()).split('</head>')[0] ?? '';
				expect(head, path).toContain(`<title>${expectedTitle}`);
				expect(head, path).toMatch(new RegExp(`/og/pages/rankings-neutral\\.${locale}\\.png\\?v=`));
				expect(head, path).not.toMatch(BANNED);

				await page.goto(path);
				const main = page.getByRole('main');
				await expect(main.getByRole('heading', { level: 1 })).toHaveAccessibleName(expectedTitle);
				await expect(main.getByRole('table')).toBeVisible();
				await expect(page).toHaveTitle(new RegExp(`^${expectedTitle}`));
				expect(await main.getAttribute('aria-label')).not.toMatch(BANNED);
				expect(await page.locator('body').innerText()).not.toMatch(BANNED);
			}

			// Open menu and confirm neutral ranking entries.
			await page.getByRole('button', { name: fr ? 'Menu' : 'Menu' }).click();
			const menu = page.getByRole('dialog');
			await expect(menu).toBeVisible();
			await expect(
				menu.getByRole('link', {
					name: fr ? 'Classement des lignes et arrêts' : 'Line and stop rankings',
					exact: true,
				}),
			).toBeVisible();
			await expect(
				menu.getByRole('link', {
					name: fr ? 'Classement des trajets et véhicules' : 'Trip and vehicle rankings',
					exact: true,
				}),
			).toBeVisible();
			expect(await menu.innerText()).not.toMatch(BANNED);
			await page.keyboard.press('Escape');

			// Roadmap and metrics pages keep neutral wording when STO/RTL is selected.
			for (const subPath of ['/roadmap', '/metrics', '/metrics/archive']) {
				await page.goto(`${prefix}${subPath}?provider=${provider}`);
				await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
				expect(await page.locator('body').innerText(), subPath).not.toMatch(BANNED);
			}
		});
	}
}

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	const prefix = fr ? '/fr' : '';

	test(`stm (${locale}) keeps its existing ranking labels and share card`, async ({
		page,
		request,
	}) => {
		const path = `${prefix}/rankings?provider=stm&kind=line&measure=on_time&${dates}`;
		const ssr = await request.get(path);
		expect(ssr.ok()).toBe(true);
		const head = (await ssr.text()).split('</head>')[0] ?? '';
		expect(head).toContain(`<title>${fr ? 'Pires lignes' : 'Worst lines'}`);
		expect(head).toMatch(new RegExp(`/og/pages/rankings\\.${locale}\\.png\\?v=`));

		await page.goto(path);
		await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveAccessibleName(
			fr ? 'Pires lignes' : 'Worst lines',
		);
		await page.getByRole('button', { name: 'Menu' }).click();
		const menu = page.getByRole('dialog');
		await expect(
			menu.getByRole('link', {
				name: fr ? 'Pires lignes et arrêts' : 'Worst lines and stops',
				exact: true,
			}),
		).toBeVisible();
	});
}
