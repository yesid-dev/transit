import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf-8');
const baseCss = readFileSync(resolve(process.cwd(), 'node_modules/@yesid/ui/base.css'), 'utf-8');
const tokensCss = readFileSync(
	resolve(process.cwd(), 'node_modules/@yesid/tokens/tokens.css'),
	'utf-8',
);

const printIndex = appCss.indexOf('@media print');
const screenCss = printIndex === -1 ? appCss : appCss.slice(0, printIndex);
const printCss = printIndex === -1 ? '' : appCss.slice(printIndex);
const screenWithoutForcedColors = screenCss.replace(
	/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n\}/u,
	'',
);

function luminance(hex: string): number {
	const value = Number.parseInt(hex.slice(1), 16);
	const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
		const normalized = channel / 255;
		return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(first: string, second: string): number {
	const [hi = 0, lo = 0] = [luminance(first), luminance(second)].sort((a, b) => b - a);
	return (hi + 0.05) / (lo + 0.05);
}

function readRoutePlateHexes(block: string): { bg: string; text: string; border: string } {
	const bg = block.match(/--signage-bg:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1];
	const text = block.match(/--signage-text:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1];
	const border = block.match(/--border-strong:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1];
	if (!bg || !text || !border) {
		throw new Error('Missing route-plate hex token in CSS block');
	}
	return { bg, text, border };
}

describe('yesid.dev palette parity', () => {
	it('inherits @yesid/tokens primary and surface palettes on screen without Transit overrides', () => {
		const inheritedTokens = [
			'--primary',
			'--primary-hover',
			'--primary-foreground',
			'--primary-rgb',
			'--ring',
			'--background',
			'--card',
			'--popover',
			'--muted',
			'--skeleton',
			'--muted-foreground',
			'--secondary-foreground',
			'--border',
			'--border-subtle',
			'--terminal',
		];

		for (const token of inheritedTokens) {
			const declaration = new RegExp(`(?<![\\w-])${token}\\s*:`, 'u');
			expect(screenWithoutForcedColors, `screen CSS must not override ${token}`).not.toMatch(
				declaration,
			);
		}
		expect(screenWithoutForcedColors).not.toMatch(/\[data-slot=['"]button['"]\]\.bg-primary/u);
	});

	it('keeps data cards flat without colored hover outlines while preserving marketing card styling', () => {
		expect(screenCss).toMatch(
			/:where\(\[data-slot='card'\],\s*\[data-slot='controls-rail'\]\):not\(\[data-family='marketing'\]\s*\*\)\s*\{[^}]*--border-brand:\s*var\(--border\);[^}]*--border-brand-active:\s*var\(--border\);[^}]*--shadow-card:\s*none;/u,
		);
		expect(screenCss).toMatch(
			/\[data-slot='card'\]\.card-surface\.section-card:not\(\[data-family='marketing'\]\s*\*\):has\([^)]*\.section-header:hover[^)]*\)\s*\{[^}]*border-color:\s*var\(--border\);/u,
		);
		expect(screenCss).toMatch(
			/\[data-family='marketing'\]\s*\{[^}]*--border-brand:\s*color-mix\(in srgb,\s*var\(--primary\)\s*45%,\s*transparent\);[^}]*--shadow-card:/u,
		);
	});

	it('inherits the yellow ::selection highlight from @yesid/ui/base.css without overriding it', () => {
		expect(appCss).not.toMatch(/::selection\b/u);
		expect(appCss).not.toMatch(/--transit-selection\b/u);
		expect(baseCss).toMatch(
			/::selection\s*\{[^}]*background:\s*var\(--accent\);[^}]*color:\s*#000000;/u,
		);
	});

	it('aligns print primary tokens and light/print route plates with @yesid/tokens light palette at AA contrast', () => {
		const lightBlock = tokensCss.match(
			/\[data-theme="light"\],\s*\.theme-light\s*\{[\s\S]*?\n\}/u,
		)?.[0];
		expect(lightBlock).toBeTruthy();
		const lightPrimary = lightBlock!
			.match(/--primary:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1]
			?.toLowerCase();
		const lightPrimaryHover = lightBlock!
			.match(/--primary-hover:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1]
			?.toLowerCase();
		const lightCard = lightBlock!.match(/--card:\s*(#[0-9a-fA-F]{6})\s*;/u)?.[1]?.toLowerCase();

		expect(lightPrimary).toBe('#985000');
		expect(lightPrimaryHover).toBe('#7d4000');
		expect(lightCard).toBe('#f9fafd');

		expect(printCss.toLowerCase()).toContain(`--primary: ${lightPrimary};`);
		expect(printCss.toLowerCase()).toContain(`--primary-hover: ${lightPrimaryHover};`);

		const lightPlateBlock = screenCss.match(
			/:is\(\[data-theme='light'\],\s*\.theme-light\)\s*\[data-slot='route-plate'\]\s*\{[^}]*\}/u,
		)?.[0];
		const printPlateBlock = printCss.match(/\[data-slot=['"]route-plate['"]\]\s*\{[^}]*\}/u)?.[0];
		expect(lightPlateBlock).toBeTruthy();
		expect(printPlateBlock).toBeTruthy();

		const lightPlate = readRoutePlateHexes(lightPlateBlock!);
		const printPlate = readRoutePlateHexes(printPlateBlock!);
		expect(printPlate).toEqual(lightPlate);

		expect(contrastRatio(lightPlate.text, lightPlate.bg)).toBeGreaterThanOrEqual(4.5);
		expect(contrastRatio(lightPlate.border, lightCard!)).toBeGreaterThanOrEqual(3);
		expect(contrastRatio(printPlate.border, '#ffffff')).toBeGreaterThanOrEqual(3);
	});
});
