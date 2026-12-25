import { expect, test } from '@playwright/test';

const LINES_PATH = '/lines?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14';

test.beforeEach(async ({ page }) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

test('opens the line page when the first page-data request gets a connection reset', async ({
	page,
}) => {
	const pageErrors: Error[] = [];
	page.on('pageerror', (err) => pageErrors.push(err));

	let remainingAborts = 1;
	let dataRequests = 0;
	await page.route('**/__data.json*', (route) => {
		dataRequests += 1;
		if (remainingAborts > 0) {
			remainingAborts -= 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();

	await lineLink.click();

	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	await expect(page.getByText('OUT OF SERVICE')).toHaveCount(0);
	expect(remainingAborts).toBe(0);
	expect(dataRequests).toBe(2);
	expect(pageErrors).toEqual([]);
});

test('still shows the error page when line page-data requests keep failing', async ({ page }) => {
	let aborted = 0;
	const reports: Array<{ referer: string | undefined; body: Record<string, unknown> }> = [];
	await page.route('**/api/client-error', (route) => {
		const request = route.request();
		reports.push({
			referer: request.headers()['referer'],
			body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>,
		});
		return route.fulfill({ status: 204 });
	});
	await page.route('**/__data.json*', (route) => {
		const invalidated = new URL(route.request().url()).searchParams.get('x-sveltekit-invalidated');
		// Let SvelteKit's root-only error-page layout load ("1") through; abort leaf data loads
		// regardless of press duration or tap preload timing.
		if (invalidated === '1') return route.continue();
		aborted += 1;
		return route.abort('connectionreset');
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();

	await lineLink.click();

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	await expect(page.getByTestId('error-label')).toHaveText('OUT OF SERVICE');
	expect(aborted).toBeGreaterThanOrEqual(2);
	await expect
		.poll(() => reports.find((entry) => entry.body.kind === 'unknown'))
		.toMatchObject({
			referer: undefined,
			body: {
				kind: 'unknown',
				status: 500,
				route: '/[[lang=locale]]/lines/[id]',
			},
		});
	for (const entry of reports) {
		expect(entry.referer).toBeUndefined();
		expect(JSON.stringify(entry.body)).not.toContain('/lines/24');
	}
});

test('reports an error page when going back to a page that rewrote its own query', async ({
	page,
}) => {
	let failBackData = false;
	const reports: Array<{ referer: string | undefined; body: Record<string, unknown> }> = [];
	await page.route('**/api/client-error', (route) => {
		const request = route.request();
		reports.push({
			referer: request.headers()['referer'],
			body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>,
		});
		return route.fulfill({ status: 204 });
	});
	await page.route('**/__data.json*', (route) => {
		if (!failBackData) return route.continue();
		const invalidated = new URL(route.request().url()).searchParams.get('x-sveltekit-invalidated');
		if (invalidated === '1') return route.continue();
		return route.abort('connectionreset');
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const filterInput = page.getByTestId('lines-filter-input');
	await expect(filterInput).toBeVisible();
	await filterInput.fill('sher');
	await expect(page).toHaveURL(/[?&]q=sher(?:&|$)/);

	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.click();
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');

	failBackData = true;
	await page.goBack();

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	await expect(page.getByTestId('error-label')).toHaveText('OUT OF SERVICE');
	await expect.poll(() => reports.filter((entry) => entry.body.kind !== 'retry')).toHaveLength(1);
	expect(reports.filter((entry) => entry.body.kind !== 'retry')[0]).toMatchObject({
		referer: undefined,
		body: {
			kind: 'unknown',
			status: 500,
			route: '/[[lang=locale]]/lines',
		},
	});
	for (const entry of reports) {
		expect(entry.referer).toBeUndefined();
		const serialized = JSON.stringify(entry.body);
		expect(serialized).not.toContain('sher');
		expect(serialized).not.toContain('/lines?');
		expect(serialized).not.toContain('recordFrom');
		expect(serialized).not.toContain('127.0.0.1');
	}
});

test('reloads the destination document when a route chunk fails during a click without drawing the error page', async ({
	page,
}) => {
	let abortRouteChunks = false;
	let destinationDocumentLoads = 0;
	let abortedChunks = 0;
	const reports: Array<{ referer: string | undefined; body: Record<string, unknown> }> = [];

	await page.addInitScript(() => {
		const flag = () => {
			if (document.querySelector('[data-slot="error-page"]')) {
				sessionStorage.setItem('__saw_error_page', '1');
			}
		};
		const watch = () => {
			flag();
			new MutationObserver(flag).observe(document.documentElement, {
				childList: true,
				subtree: true,
				attributes: true,
			});
			const tick = () => {
				flag();
				requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		};
		if (document.documentElement) watch();
		else document.addEventListener('DOMContentLoaded', watch, { once: true });
	});

	await page.route('**/api/client-error', (route) => {
		const request = route.request();
		reports.push({
			referer: request.headers()['referer'],
			body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>,
		});
		return route.fulfill({ status: 204 });
	});
	await page.route('**/_app/immutable/nodes/*.js', (route) => {
		if (abortRouteChunks && destinationDocumentLoads === 0) {
			abortedChunks += 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});
	await page.route('**/lines/24*', (route) => {
		if (route.request().resourceType() === 'document') {
			destinationDocumentLoads += 1;
		}
		return route.continue();
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.evaluate(() => {
		(window as unknown as { __beforeClickMarker?: string }).__beforeClickMarker = 'lines-doc';
	});
	abortRouteChunks = true;

	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.click();

	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	expect(abortedChunks).toBeGreaterThanOrEqual(1);
	expect(destinationDocumentLoads).toBe(1);
	expect(
		await page.evaluate(
			() => (window as unknown as { __beforeClickMarker?: string }).__beforeClickMarker,
		),
	).toBeUndefined();
	expect(await page.evaluate(() => sessionStorage.getItem('__saw_error_page'))).toBeNull();
	expect(await page.locator('[data-slot="error-page"]').count()).toBe(0);
	await expect
		.poll(() => reports.find((entry) => entry.body.name === 'page_chunk_reload'))
		.toMatchObject({
			referer: undefined,
			body: {
				kind: 'retry',
				name: 'page_chunk_reload',
				route: '/[[lang=locale]]/lines/[id]',
			},
		});
});

for (const [label, status, contentType, body] of [
	['502 HTML', 502, 'text/html; charset=utf-8', '<html><body>Bad Gateway</body></html>'],
	['429', 429, 'text/plain; charset=utf-8', 'Too Many Requests'],
] as const) {
	test(`opens the line page when the first page-data request gets a ${label} platform answer`, async ({
		page,
	}) => {
		let remainingFailures = 1;
		let dataRequests = 0;
		const reports: Array<Record<string, unknown>> = [];
		await page.route('**/api/client-error', (route) => {
			reports.push(JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>);
			return route.fulfill({ status: 204 });
		});
		await page.route('**/__data.json*', (route) => {
			dataRequests += 1;
			if (remainingFailures > 0) {
				remainingFailures -= 1;
				return route.fulfill({ status, contentType, body });
			}
			return route.continue();
		});

		await page.goto(LINES_PATH);
		await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
		const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
		await expect(lineLink).toBeVisible();
		await lineLink.focus();
		await page.keyboard.press('Enter');

		await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
		await expect(page.locator('[data-slot="error-page"]')).toHaveCount(0);
		expect(remainingFailures).toBe(0);
		expect(dataRequests).toBe(2);
		await expect
			.poll(() => reports.find((entry) => entry.name === 'page_data_platform_error'))
			.toMatchObject({ kind: 'retry', status, name: 'page_data_platform_error' });
	});
}

test('does not re-ask when a page-data request returns a 500 JSON answer', async ({ page }) => {
	let leafRequests = 0;
	await page.route('**/__data.json*', (route) => {
		const invalidated = new URL(route.request().url()).searchParams.get('x-sveltekit-invalidated');
		if (invalidated === '1') return route.continue();
		leafRequests += 1;
		return route.fulfill({
			status: 500,
			contentType: 'application/json',
			body: JSON.stringify({ message: 'Internal Error' }),
		});
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.focus();
	await page.keyboard.press('Enter');

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	expect(leafRequests).toBe(1);
});

test('does not re-ask when a 429 page-data answer carries a long Retry-After', async ({ page }) => {
	let leafRequests = 0;
	await page.route('**/__data.json*', (route) => {
		const invalidated = new URL(route.request().url()).searchParams.get('x-sveltekit-invalidated');
		if (invalidated === '1') return route.continue();
		leafRequests += 1;
		return route.fulfill({
			status: 429,
			contentType: 'text/plain; charset=utf-8',
			headers: { 'retry-after': '60' },
			body: 'Too Many Requests',
		});
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.focus();
	await page.keyboard.press('Enter');

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	expect(leafRequests).toBe(1);
});

test('limits a failing click to one re-ask across preload and click during an outage', async ({
	page,
}) => {
	const reports: Array<Record<string, unknown>> = [];
	await page.route('**/api/client-error', (route) => {
		reports.push(JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>);
		return route.fulfill({ status: 204 });
	});
	await page.route('**/__data.json*', (route) => {
		const invalidated = new URL(route.request().url()).searchParams.get('x-sveltekit-invalidated');
		if (invalidated === '1') return route.continue();
		return route.fulfill({
			status: 502,
			contentType: 'text/html; charset=utf-8',
			body: '<html><body>Bad Gateway</body></html>',
		});
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.click();

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	await expect
		.poll(() => reports.filter((entry) => entry.kind === 'framework').length)
		.toBeGreaterThanOrEqual(1);
	expect(reports.filter((entry) => entry.kind === 'retry')).toHaveLength(1);
});

test('reloads a first-load address with a fragment when a route chunk fails once', async ({
	page,
}) => {
	let documentLoads = 0;
	let abortedChunks = 0;

	await page.addInitScript(() => {
		const flag = () => {
			if (document.querySelector('[data-slot="error-page"]')) {
				sessionStorage.setItem('__saw_error_page', '1');
			}
		};
		const watch = () => {
			flag();
			new MutationObserver(flag).observe(document.documentElement, {
				childList: true,
				subtree: true,
				attributes: true,
			});
			const tick = () => {
				flag();
				requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		};
		if (document.documentElement) watch();
		else document.addEventListener('DOMContentLoaded', watch, { once: true });
	});

	await page.route('**/lines/24*', (route) => {
		if (route.request().resourceType() === 'document') {
			documentLoads += 1;
		}
		return route.continue();
	});
	await page.route('**/_app/immutable/nodes/*.js', (route) => {
		// Fail the route page chunk (not nodes/0 or nodes/1 loaded before _hydrate starts)
		// on the first document load so handleError must reload, not hash-scroll on #schedule.
		if (documentLoads === 1 && !/\/nodes\/[01]\.[^/]+\.js$/u.test(route.request().url())) {
			abortedChunks += 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});

	await page.goto('/lines/24?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14#schedule');

	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page).toHaveURL(/\/lines\/24\?.*#schedule$/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	expect(abortedChunks).toBeGreaterThanOrEqual(1);
	expect(documentLoads).toBe(2);
	expect(await page.evaluate(() => sessionStorage.getItem('__saw_error_page'))).toBeNull();
	expect(await page.locator('[data-slot="error-page"]').count()).toBe(0);
});

test('reloads the destination document when a route stylesheet fails after page data arrives', async ({
	page,
}) => {
	let abortCss = false;
	let destinationDocumentLoads = 0;
	let abortedCss = 0;
	let resolveData!: () => void;
	const dataAnswered = new Promise<void>((resolve) => {
		resolveData = resolve;
	});
	const reports: Array<Record<string, unknown>> = [];

	await page.addInitScript(() => {
		const flag = () => {
			if (document.querySelector('[data-slot="error-page"]')) {
				sessionStorage.setItem('__saw_error_page', '1');
			}
		};
		const watch = () => {
			flag();
			new MutationObserver(flag).observe(document.documentElement, {
				childList: true,
				subtree: true,
				attributes: true,
			});
			const tick = () => {
				flag();
				requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		};
		if (document.documentElement) watch();
		else document.addEventListener('DOMContentLoaded', watch, { once: true });
	});

	await page.route('**/api/client-error', (route) => {
		reports.push(JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>);
		return route.fulfill({ status: 204 });
	});
	page.on('requestfinished', (request) => {
		if (abortCss && request.url().includes('__data.json')) {
			void page
				.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
				.catch(() => {})
				.finally(() => resolveData());
		}
	});
	await page.route('**/_app/immutable/assets/*.css', async (route) => {
		if (abortCss && destinationDocumentLoads === 0) {
			// Delay the stylesheet failure until __data.json has answered so Kit's load_node
			// awaits the failing preload instead of skipping a cleared preload entry.
			await dataAnswered;
			abortedCss += 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});
	await page.route('**/lines/24*', (route) => {
		if (route.request().resourceType() === 'document') {
			destinationDocumentLoads += 1;
		}
		return route.continue();
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.evaluate(() => {
		(window as unknown as { __beforeClickMarker?: string }).__beforeClickMarker = 'lines-doc';
	});
	abortCss = true;

	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	await lineLink.focus();
	await page.keyboard.press('Enter');

	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	expect(abortedCss).toBeGreaterThanOrEqual(1);
	expect(destinationDocumentLoads).toBe(1);
	expect(
		await page.evaluate(
			() => (window as unknown as { __beforeClickMarker?: string }).__beforeClickMarker,
		),
	).toBeUndefined();
	expect(await page.evaluate(() => sessionStorage.getItem('__saw_error_page'))).toBeNull();
	expect(await page.locator('[data-slot="error-page"]').count()).toBe(0);
	await expect
		.poll(() => reports.find((entry) => entry.name === 'page_chunk_reload'))
		.toMatchObject({
			kind: 'retry',
			name: 'page_chunk_reload',
			route: '/[[lang=locale]]/lines/[id]',
		});
});
