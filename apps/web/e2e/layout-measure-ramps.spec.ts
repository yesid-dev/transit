import { expect, type Page } from '@playwright/test';
import { vectorStyleFromBasemap } from '../src/lib/components/map/basemap';
import { recordCorridorSideShade } from '../src/lib/features/map/recordMarkSizes';
import { deltaE00, labHue } from './colour-distance';
import { test } from './layout-test';

const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function luminance(rgb: readonly number[]) {
	return rgb.reduce((sum, channel, index) => {
		const s = channel / 255;
		const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
	}, 0);
}

function expectOrderedRamp(fills: readonly (readonly number[])[]) {
	expect(fills).toHaveLength(5);
	const hues = fills.map((rgb) => labHue(rgb)).map((hue) => (hue < 180 ? hue + 360 : hue));
	expect(fills[0]![2]).toBeGreaterThan(Math.max(fills[0]![0]!, fills[0]![1]!));
	expect(Math.min(fills[2]![0]!, fills[2]![2]!)).toBeGreaterThan(fills[2]![1]!);
	expect(fills[4]![0]).toBeGreaterThan(Math.max(fills[4]![1]!, fills[4]![2]!));
	for (let step = 1; step < fills.length; step++) {
		expect(hues[step], `step ${step} hue`).toBeGreaterThan(hues[step - 1]!);
		expect(
			deltaE00(fills[step - 1]!, fills[step]!),
			`step ${step} separation`,
		).toBeGreaterThanOrEqual(10);
	}
}

/** sRGB channels and relative luminance of each CSS colour, as the page resolves it. */
function resolveColours(page: Page, values: readonly string[], scope?: string) {
	return page.evaluate(
		([values, scope]) => {
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
			const host = document.createElement('div');
			if (scope) host.className = scope;
			document.body.append(host);
			const colours = values.map((value) => {
				const sample = document.createElement('span');
				sample.style.color = value;
				host.append(sample);
				ctx.fillStyle = getComputedStyle(sample).color;
				ctx.fillRect(0, 0, 1, 1);
				const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
				const luminance = rgb.reduce((sum, channel, i) => {
					const s = channel / 255;
					const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
					return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
				}, 0);
				return { rgb, luminance };
			});
			host.remove();
			return colours;
		},
		[values, scope] as const,
	);
}

test('the late-share hour grid has five contrasting, ordered swatches @layout', async ({
	page,
}) => {
	await page.goto(
		'/network?provider=stm&frameMode=record&recordFrom=2026-11-20&recordTo=2026-11-22',
	);
	const grid = page.locator('#hours [data-slot="hour-grid"]');
	const measuredCell = grid.locator('tbody [data-level]').first();
	await expect(measuredCell).toBeVisible();
	await expect(measuredCell).toHaveCSS('border-top-width', '1px');
	await expect(measuredCell).toHaveCSS('border-top-style', 'solid');
	await expect(grid.locator('[data-state][data-level]')).toHaveCount(0);
	const swatches = grid.locator('ul[role="list"] [data-level]');
	await expect(swatches).toHaveCount(5);
	const { card, steps } = await swatches.evaluateAll((nodes) => {
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		function color(value: string) {
			ctx.fillStyle = value;
			ctx.fillRect(0, 0, 1, 1);
			const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
			const luminance = rgb.reduce((sum, channel, i) => {
				const s = channel / 255;
				const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
			}, 0);
			return { rgb, luminance };
		}
		const sample = document.createElement('span');
		sample.style.color = 'var(--card)';
		nodes[0].append(sample);
		const card = color(getComputedStyle(sample).color).luminance;
		sample.remove();
		const steps = nodes.map((node) => ({
			fill: color(getComputedStyle(node).backgroundColor),
			ink: color(getComputedStyle(node).color).luminance,
			edge: color(getComputedStyle(node).borderTopColor).luminance,
			border: getComputedStyle(node).borderTop,
			height: node.getBoundingClientRect().height,
		}));
		return { card, steps };
	});
	for (const { fill, ink, edge, border, height } of steps) {
		expect(height).toBeGreaterThanOrEqual(16);
		expect(border).toMatch(/^1px solid /u);
		expect(contrast(edge, card)).toBeGreaterThanOrEqual(3);
		expect(contrast(fill.luminance, ink)).toBeGreaterThanOrEqual(4.5);
	}
	expectOrderedRamp(steps.map(({ fill }) => fill.rgb));
	const gradient = page.locator('#hours .good-to-bad-ramp');
	await expect(gradient).toHaveCSS('background-image', /linear-gradient\(.*in oklab/u);
	await page.emulateMedia({ forcedColors: 'active' });
	await expect(gradient).toBeHidden();
	await expect(swatches).toHaveCount(5);
	await expect(measuredCell).toBeVisible();
});

test('map fills share the grid’s hue order and separate from the basemap @layout', async ({
	page,
}, info) => {
	await page.goto('/network?provider=stm');
	const theme = info.project.use.colorScheme === 'dark' ? 'dark' : 'light';
	const basemap = vectorStyleFromBasemap(
		{ url: 'fixture.pmtiles', attribution: '', generated_utc: '2026-11-21T00:00:00Z' },
		theme,
	);
	const grounds = basemap.layers.flatMap((layer) => {
		if (layer.type === 'fill' && (layer.id === 'earth' || layer.id === 'landuse-green'))
			return [String(layer.paint?.['fill-color'])];
		if (layer.type === 'line' && layer.id === 'water') return [String(layer.paint?.['line-color'])];
		return [];
	});
	expect(grounds).toHaveLength(3);
	const [outline, ...backgrounds] = await resolveColours(page, ['var(--foreground)', ...grounds]);
	const tokens = [0, 1, 2, 3, 4].map((level) => `var(--transit-good-to-bad-${level})`);
	const fills = await resolveColours(page, tokens);
	expect(await resolveColours(page, tokens, 'good-to-bad-grid')).toEqual(fills);
	expectOrderedRamp(fills.map(({ rgb }) => rgb));
	const sides = fills.map(({ rgb }) =>
		rgb.map((channel) => Math.round(channel * recordCorridorSideShade)),
	);
	expectOrderedRamp(sides);
	for (const ground of backgrounds) {
		// Flat corridors retain their outlines. Shaded walls need to separate on their own.
		expect(contrast(outline!.luminance, ground.luminance)).toBeGreaterThanOrEqual(3);
		for (const [step, fill] of fills.entries()) {
			expect(
				contrast(fill.luminance, ground.luminance),
				`step ${step} fill`,
			).toBeGreaterThanOrEqual(3);
			expect(
				contrast(luminance(sides[step]!), ground.luminance),
				`step ${step} shaded side`,
			).toBeGreaterThanOrEqual(3);
		}
	}
});
