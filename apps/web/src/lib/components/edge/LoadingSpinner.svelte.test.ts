import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import LoadingSpinner from './LoadingSpinner.svelte';

describe('LoadingSpinner', () => {
	it('renders a decorative spinner with the requested size', () => {
		const { container, rerender } = render(LoadingSpinner);
		const el = container.querySelector('[data-slot="loading-spinner"]');
		expect(el).not.toBeNull();
		expect(el).toHaveAttribute('aria-hidden', 'true');
		expect(el).toHaveClass('size-sm');

		rerender({ size: 'md' });
		expect(el).toHaveClass('size-md');
	});

	it('stops spinner, shimmer, and route progress animations under prefers-reduced-motion', () => {
		const spinnerCss = readFileSync(
			resolve(process.cwd(), 'src/lib/components/edge/LoadingSpinner.svelte'),
			'utf8',
		);
		const shellCss = readFileSync(
			resolve(process.cwd(), 'src/lib/components/shell/AppShell.svelte'),
			'utf8',
		);
		const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

		expect(spinnerCss).toContain('@media (prefers-reduced-motion: reduce)');
		expect(spinnerCss).toContain('animation: none;');
		expect(shellCss).toContain('@media (prefers-reduced-motion: reduce)');
		expect(shellCss).toContain('animation: none;');
		expect(appCss).toContain('@media (prefers-reduced-motion: reduce)');
		expect(appCss).toContain('animation: none;');
	});

	it('gives app.css skeleton shimmer, reduced-motion, forced-colors, and print rules higher specificity than @yesid/ui/skeleton pulse', () => {
		const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
		const kitSkeleton = readFileSync(
			resolve(process.cwd(), 'node_modules/@yesid/ui/src/primitives/skeleton/skeleton.svelte'),
			'utf8',
		);

		// @yesid/ui/skeleton emits unlayered Svelte-scoped (0,3,0) selectors:
		// .skeleton-pulse[data-skeleton-busy].svelte-* and [aria-busy='true'] .skeleton-pulse.svelte-*
		expect(kitSkeleton).toContain('.skeleton-pulse[data-skeleton-busy]');
		expect(kitSkeleton).toContain(":global([aria-busy='true']) .skeleton-pulse");

		const selectorSpecificity = (selector: string) => {
			const classesAndAttrs = selector.match(/(?:\.[a-z0-9_-]+|\[[^\]]+\]|:root\b)/gi) ?? [];
			return classesAndAttrs.length;
		};

		const selectorPair =
			":root [aria-busy='true'] [data-slot='skeleton'].skeleton-pulse,\n\t:root [data-slot='skeleton'].skeleton-pulse[data-skeleton-busy]";
		const unindentedPair = selectorPair.replace(/\n\t/g, '\n');

		// Verify every skeleton rule in app.css beats @yesid/ui/skeleton's (0,3,0) specificity.
		for (const sel of unindentedPair.split(',').map((s) => s.trim())) {
			expect(selectorSpecificity(sel)).toBeGreaterThan(3);
		}
		expect(appCss).toContain(unindentedPair);

		const noPrefBlock = appCss.match(
			/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\n\}/u,
		)?.[0];
		expect(noPrefBlock).toContain(":root [aria-busy='true'] [data-slot='skeleton'].skeleton-pulse");
		expect(noPrefBlock).toContain('animation: transit-skeleton-shimmer');

		const reducedBlock = appCss.match(
			/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/u,
		)?.[0];
		expect(reducedBlock).toContain(
			":root [aria-busy='true'] [data-slot='skeleton'].skeleton-pulse",
		);
		expect(reducedBlock).toContain('animation: none;');

		const forcedBlock = appCss.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n\}/u)?.[0];
		expect(forcedBlock).toContain(":root [aria-busy='true'] [data-slot='skeleton'].skeleton-pulse");
		expect(forcedBlock).toContain('animation: none;');

		const printBlock = appCss.slice(appCss.indexOf('@media print'));
		expect(printBlock).toContain(":root [aria-busy='true'] [data-slot='skeleton'].skeleton-pulse");
		expect(printBlock).toContain('animation: none;');
	});
});
