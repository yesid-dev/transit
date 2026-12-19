import { expect, type Locator } from '@playwright/test';
import { deltaE00, labHue, simulateCvd, type CvdType } from './colour-distance';

export const CVD_TYPES = [
	'protanopia',
	'deuteranopia',
	'tritanopia',
] as const satisfies readonly CvdType[];

export function rgbLuminance(rgb: readonly number[]): number {
	return rgb.reduce((sum, channel, index) => {
		const value = channel / 255;
		const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
		return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
	}, 0);
}

/** Verifies every colour pair stays distinguishable under normal vision and all three dichromacies. */
export function expectCvdSeparation(
	colours: readonly (readonly number[])[],
	labels: readonly string[],
	floor = 10,
) {
	for (let first = 0; first < colours.length; first++) {
		for (let second = first + 1; second < colours.length; second++) {
			expect(
				deltaE00(colours[first]!, colours[second]!),
				`normal ${labels[first]} vs ${labels[second]} separation`,
			).toBeGreaterThanOrEqual(floor);
		}
	}
	for (const cvd of CVD_TYPES) {
		const simulated = colours.map((rgb) => simulateCvd(rgb, cvd));
		for (let first = 0; first < simulated.length; first++) {
			for (let second = first + 1; second < simulated.length; second++) {
				expect(
					deltaE00(simulated[first]!, simulated[second]!),
					`${cvd} ${labels[first]} vs ${labels[second]} separation`,
				).toBeGreaterThanOrEqual(floor);
			}
		}
	}
}

export function expectOrderedSpectrumRamp(
	fills: readonly (readonly number[])[],
	theme: 'light' | 'dark',
	shaded = false,
) {
	expect(fills).toHaveLength(5);
	const hues = fills.map((rgb) => labHue(rgb)).map((hue) => (hue < 180 ? hue + 360 : hue));
	// Steps 0 and 1 stay unmistakably blue (B > G > R) so calm/low severity never shifts purple.
	expect(fills[0]![2]).toBeGreaterThan(fills[0]![1]!);
	expect(fills[0]![1]).toBeGreaterThan(fills[0]![0]!);
	expect(fills[1]![2]).toBeGreaterThan(fills[1]![1]!);
	expect(fills[1]![1]).toBeGreaterThan(fills[1]![0]!);
	// Step 2 is the violet intermediate step.
	expect(Math.min(fills[2]![0]!, fills[2]![2]!)).toBeGreaterThan(fills[2]![1]!);
	// Step 3 is crimson-magenta (R > B > G) and never brighter than worst-tier Step 4 in dark mode.
	expect(fills[3]![0]).toBeGreaterThan(fills[3]![2]!);
	expect(fills[3]![2]).toBeGreaterThan(fills[3]![1]!);
	// Step 4 is saturated true red (never washed-out pastel coral or muddy maroon).
	expect(fills[4]![0]).toBeGreaterThanOrEqual(shaded ? 160 : 200);
	expect(Math.max(fills[4]![1]!, fills[4]![2]!)).toBeLessThanOrEqual(60);
	if (theme === 'dark') {
		expect(rgbLuminance(fills[4]!)).toBeGreaterThan(rgbLuminance(fills[3]!));
	}
	for (let step = 1; step < fills.length; step++) {
		expect(hues[step], `step ${step} hue`).toBeGreaterThan(hues[step - 1]!);
		expect(
			deltaE00(fills[step - 1]!, fills[step]!),
			`step ${step} separation`,
		).toBeGreaterThanOrEqual(10);
	}
	if (!shaded) {
		expectCvdSeparation(
			fills,
			fills.map((_, index) => `step ${index}`),
		);
	}
}

export async function expectSpectrumSwatches(swatches: Locator, theme: 'light' | 'dark') {
	await expect(swatches).toHaveCount(5);
	const { expected, steps } = await swatches.evaluateAll((nodes) => {
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		const sampleRgb = (value: string) => {
			ctx.fillStyle = value;
			ctx.fillRect(0, 0, 1, 1);
			return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
		};
		const host = nodes[0]!;
		const expected = [0, 1, 2, 3, 4].map((level) => {
			const probe = document.createElement('span');
			probe.style.backgroundColor = `var(--chart-severity-${level})`;
			host.parentElement!.append(probe);
			const rgb = sampleRgb(getComputedStyle(probe).backgroundColor);
			probe.remove();
			return rgb;
		});
		const steps = nodes.map((node) => ({
			rgb: sampleRgb(getComputedStyle(node).backgroundColor),
			height: node.getBoundingClientRect().height,
		}));
		return { expected, steps };
	});
	for (const step of steps) expect(step.height).toBeGreaterThanOrEqual(16);
	const fills = steps.map((step) => step.rgb);
	expect(fills).toEqual(expected);
	expectOrderedSpectrumRamp(fills, theme);
	return fills;
}
