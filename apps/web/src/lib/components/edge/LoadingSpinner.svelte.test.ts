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
});
