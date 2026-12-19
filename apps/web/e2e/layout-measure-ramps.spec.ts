import { expect, type Page } from '@playwright/test';
import { vectorStyleFromBasemap } from '../src/lib/components/map/basemap';
import { isoUtc } from '../src/lib/schemas/types';
import { recordCorridorSideShade } from '../src/lib/features/map/recordMarkSizes';
import { deltaE00, labHue, simulateCvd, type CvdType } from './colour-distance';
import { test } from './layout-test';

const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function luminance(rgb: readonly number[]) {
	return rgb.reduce((sum, channel, index) => {
		const s = channel / 255;
		const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
	}, 0);
}

function expectOrderedRamp(
	fills: readonly (readonly number[])[],
	theme: 'light' | 'dark',
	shaded = false,
) {
	expect(fills).toHaveLength(5);
	const hues = fills.map((rgb) => labHue(rgb)).map((hue) => (hue < 180 ? hue + 360 : hue));
	// Steps 0 and 1 stay unmistakably blue (B > G > R) so calm/low delay never shifts purple.
	expect(fills[0]![2]).toBeGreaterThan(fills[0]![1]!);
	expect(fills[0]![1]).toBeGreaterThan(fills[0]![0]!);
	expect(fills[1]![2]).toBeGreaterThan(fills[1]![1]!);
	expect(fills[1]![1]).toBeGreaterThan(fills[1]![0]!);
	// Step 2 is the purple intermediate step.
	expect(Math.min(fills[2]![0]!, fills[2]![2]!)).toBeGreaterThan(fills[2]![1]!);
	// Step 3 is crimson-magenta (R > B > G) and never brighter than worst-tier Step 4 in dark mode.
	expect(fills[3]![0]).toBeGreaterThan(fills[3]![2]!);
	expect(fills[3]![2]).toBeGreaterThan(fills[3]![1]!);
	// Step 4 is saturated true red (never washed-out pastel coral or muddy maroon).
	expect(fills[4]![0]).toBeGreaterThanOrEqual(shaded ? 160 : 200);
	expect(Math.max(fills[4]![1]!, fills[4]![2]!)).toBeLessThanOrEqual(60);
	if (theme === 'dark') {
		expect(luminance(fills[4]!)).toBeGreaterThan(luminance(fills[3]!));
	}
	for (let step = 1; step < fills.length; step++) {
		expect(hues[step], `step ${step} hue`).toBeGreaterThan(hues[step - 1]!);
		expect(
			deltaE00(fills[step - 1]!, fills[step]!),
			`step ${step} separation`,
		).toBeGreaterThanOrEqual(10);
	}
	if (!shaded) {
		for (const cvd of [
			'protanopia',
			'deuteranopia',
			'tritanopia',
		] as const satisfies readonly CvdType[]) {
			const simulated = fills.map((rgb) => simulateCvd(rgb, cvd));
			for (let first = 0; first < simulated.length; first++) {
				for (let second = first + 1; second < simulated.length; second++) {
					expect(
						deltaE00(simulated[first]!, simulated[second]!),
						`${cvd} step ${first} vs ${second} separation`,
					).toBeGreaterThanOrEqual(10);
				}
			}
		}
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
}, info) => {
	const theme = info.project.use.colorScheme === 'dark' ? 'dark' : 'light';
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
		const host = nodes[0];
		if (!host) throw new Error('No element to sample the card colour in');
		host.append(sample);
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
	expectOrderedRamp(
		steps.map(({ fill }) => fill.rgb),
		theme,
	);
	const [early] = await resolveColours(page, ['var(--dataviz-status-early)']);
	expect(deltaE00(steps[2]!.fill.rgb, early!.rgb)).toBeGreaterThanOrEqual(12);
	await page.emulateMedia({ forcedColors: 'active' });
	await expect(swatches).toHaveCount(5);
	await expect(measuredCell).toBeVisible();
});

test('map fills share the grid’s hue order, stay distinct from early, and separate from basemaps @layout', async ({
	page,
}, info) => {
	await page.goto('/network?provider=stm');
	const theme = info.project.use.colorScheme === 'dark' ? 'dark' : 'light';
	const basemap = vectorStyleFromBasemap(
		{
			url: 'fixture.pmtiles',
			attribution: '',
			generated_utc: isoUtc().parse('2026-11-21T00:00:00Z'),
		},
		theme,
	);
	const grounds = [
		'var(--card)',
		...basemap.layers.flatMap((layer) => {
			if (layer.id === 'earth' || layer.id === 'landuse-green') {
				return layer.type === 'fill' ? [String(layer.paint?.['fill-color'])] : [];
			}
			if (layer.id === 'water' && layer.type === 'line')
				return [String(layer.paint?.['line-color'])];
			return [];
		}),
	];
	expect(grounds).toHaveLength(4);
	const [outline, early, ...backgrounds] = await resolveColours(page, [
		'var(--foreground)',
		'var(--dataviz-status-early)',
		...grounds,
	]);
	const tokens = [0, 1, 2, 3, 4].map((level) => `var(--chart-severity-${level})`);
	const fills = await resolveColours(page, tokens);
	expect(await resolveColours(page, tokens, 'severity-hour-grid')).toEqual(fills);
	// Record map routes dynamically import @yesid/ui/chart/severity-scale.css; verify our ramp still wins.
	await page.goto('/map?provider=stm&mapLayer=corridors');
	await expect(page.locator('[data-map-runtime]')).toBeAttached();
	expect(await resolveColours(page, tokens)).toEqual(fills);
	expectOrderedRamp(
		fills.map(({ rgb }) => rgb),
		theme,
	);
	expect(deltaE00(fills[2]!.rgb, early!.rgb)).toBeGreaterThanOrEqual(12);
	const sides = fills.map(({ rgb }) =>
		rgb.map((channel) => Math.round(channel * recordCorridorSideShade)),
	);
	expectOrderedRamp(sides, theme, true);
	const earth = backgrounds[1]!;
	for (const ground of backgrounds) {
		expect(contrast(outline!.luminance, ground.luminance)).toBeGreaterThanOrEqual(3);
		for (const [step, fill] of fills.entries()) {
			expect(
				contrast(fill.luminance, ground.luminance),
				`step ${step} fill`,
			).toBeGreaterThanOrEqual(3);
		}
	}
	for (const [step, side] of sides.entries()) {
		expect(
			contrast(luminance(side), earth.luminance),
			`step ${step} shaded side on earth`,
		).toBeGreaterThanOrEqual(3);
	}
});

test('Data health cells keep >= 4.5:1 ink contrast on present, incomplete, and missing steps @layout', async ({
	page,
}) => {
	await page.goto(
		'/status?provider=stm&frameMode=record&recordFrom=2026-11-11&recordTo=2026-11-14',
	);
	await expect(page.locator('#days-in-record .phone-switch[data-layout="both"]')).toHaveCount(0);
	const grid = page.locator('#days-in-record [data-slot="hour-grid"]:visible');
	await expect(grid).toHaveCount(1);
	const cells = grid.locator('tbody [data-level]');
	await expect(cells.first()).toBeVisible();
	const pairs = await cells.evaluateAll((nodes) => {
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		function lum(value: string) {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = value;
			ctx.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
			if (a! < 255) throw new Error(`Transparent colour: ${value}`);
			return [r!, g!, b!].reduce((sum, channel, i) => {
				const s = channel / 255;
				const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
			}, 0);
		}
		return nodes.map((node) => ({
			level: node.getAttribute('data-level'),
			fill: lum(getComputedStyle(node).backgroundColor),
			ink: lum(getComputedStyle(node).color),
		}));
	});
	expect(pairs.length).toBeGreaterThan(0);
	for (const { level, fill, ink } of pairs) {
		expect(contrast(fill, ink), `Data health level ${level}`).toBeGreaterThanOrEqual(4.5);
	}
});
