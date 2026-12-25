import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { IdentityReading } from '#lib/server/lateIdentity.ts';
import MissingSubjectHarness from './__fixtures__/MissingSubjectHarness.svelte';

afterEach(cleanup);

/** The View controls: a rail beside the page, and the Controls button on a phone. */
const controls = () => document.querySelectorAll('.app-frame-controls-rail, .surface-rail-pill');

it.each([
	['line', '/lines/41', 'This line could not be found'],
	['stop', '/stop/41', 'This stop could not be found'],
	['departure', '/departure/41-0-0700', 'This departure could not be found'],
	['vehicle', '/vehicle/41', 'This vehicle could not be found'],
] as const)(
	'takes the view controls away with a %s that turns out not to exist',
	async (kind, path, words) => {
		const identity = Promise.withResolvers<IdentityReading>();
		const waitingFor = (id: string, answer: Promise<IdentityReading>) => ({
			path,
			subject: {
				kind,
				id,
				city: parseCityId('city-a'),
				confirming: { from: '2026-11-08', to: '2026-11-14', identity: answer },
				heading: createRawSnippet(() => ({ render: () => `<h1>${kind} ${id}</h1>` })),
				view: 'record' as const,
				waiting: { shape: 'answer' as const },
			},
		});
		const { rerender } = render(MissingSubjectHarness, waitingFor('41', identity.promise));
		expect(controls()).toHaveLength(2);

		identity.resolve({ kind: 'answer', answer: { state: 'missing' } });
		expect(await screen.findByRole('heading', { level: 1, name: words })).toBeInTheDocument();
		// In the same update: a page that is already read must not move afterwards.
		expect(controls()).toHaveLength(0);
		expect(within(screen.getByRole('main')).queryByRole('status')).toBeNull();

		await rerender(waitingFor('42', new Promise(() => {})));
		expect(controls()).toHaveLength(2);
	},
);

function waitingLine(answer: Promise<IdentityReading>, routeId = '/[[lang=locale]]/lines/[id]') {
	return {
		path: '/lines/41',
		routeId,
		subject: {
			kind: 'line' as const,
			id: '41',
			city: parseCityId('city-a'),
			confirming: { from: '2026-11-08', to: '2026-11-14', identity: answer },
			heading: createRawSnippet(() => ({
				render: () =>
					'<header data-slot="screen-title"><a href="/lines" data-slot="screen-crumb">All lines</a><h1>Line 41</h1></header>',
			})),
			view: 'record' as const,
			waiting: { shape: 'answer' as const },
		},
	};
}

it.each(['rail', 'pill', 'sheet', 'back-link'] as const)(
	'moves focus to #main when a waiting page turns out not found while focus is on %s',
	async (where) => {
		const identity = Promise.withResolvers<IdentityReading>();
		render(MissingSubjectHarness, waitingLine(identity.promise));

		if (where === 'rail') {
			const marker = document.querySelector<HTMLElement>('.app-frame-rail-breakpoint')!;
			const frame = document.querySelector<HTMLElement>('[data-slot="app-frame"]')!;
			marker.getBoundingClientRect = () => ({ width: 16 }) as DOMRect;
			frame.getBoundingClientRect = () => ({ width: 1280 }) as DOMRect;
			window.dispatchEvent(new Event('resize'));
			const railButton = await vi.waitFor(() => {
				expect(frame.dataset.railLayout).toBe('paired');
				const btn = document.querySelector<HTMLElement>(
					'.app-frame-controls-rail button, .app-frame-controls-rail a',
				);
				expect(btn).not.toBeNull();
				return btn!;
			});
			railButton.focus();
			expect(document.activeElement).toBe(railButton);
		} else if (where === 'pill') {
			const pill = document.querySelector<HTMLElement>('.surface-rail-pill')!;
			pill.focus();
			expect(document.activeElement).toBe(pill);
		} else if (where === 'sheet') {
			const pill = document.querySelector<HTMLElement>('.surface-rail-pill')!;
			await fireEvent.click(pill);
			const closeBtn = await vi.waitFor(() => {
				const btn = document.querySelector<HTMLElement>('[data-slot="surface-rail-close"]');
				expect(btn).not.toBeNull();
				return btn!;
			});
			closeBtn.focus();
			expect(document.activeElement).toBe(closeBtn);
		} else {
			const backLink = document.querySelector<HTMLElement>('[data-slot="screen-crumb"]')!;
			backLink.focus();
			expect(document.activeElement).toBe(backLink);
		}

		identity.resolve({ kind: 'answer', answer: { state: 'missing' } });
		expect(
			await screen.findByRole('heading', { level: 1, name: 'This line could not be found' }),
		).toBeInTheDocument();
		expect(document.activeElement).toBe(document.getElementById('main'));
	},
);

it.each(['header', 'footer', 'none'] as const)(
	'leaves focus untouched when a waiting page turns out not found while focus is on %s',
	async (where) => {
		const identity = Promise.withResolvers<IdentityReading>();
		render(MissingSubjectHarness, waitingLine(identity.promise));

		let expected: Element | null;
		if (where === 'header') {
			const headerControl = document.querySelector<HTMLElement>(
				'[data-slot="app-frame-header"] a, [data-slot="app-frame-header"] button',
			)!;
			headerControl.focus();
			expected = headerControl;
		} else if (where === 'footer') {
			const footerLink = document.querySelector<HTMLElement>('footer a')!;
			footerLink.focus();
			expected = footerLink;
		} else {
			(document.activeElement as HTMLElement | null)?.blur?.();
			expected = document.body;
		}
		expect(document.activeElement).toBe(expected);

		identity.resolve({ kind: 'answer', answer: { state: 'missing' } });
		expect(
			await screen.findByRole('heading', { level: 1, name: 'This line could not be found' }),
		).toBeInTheDocument();
		expect(document.activeElement).toBe(expected);
	},
);

it('scopes the lent missing-subject state to the route that registered it', async () => {
	const settledMissing: IdentityReading = { kind: 'answer', answer: { state: 'missing' } };
	const props = {
		path: '/lines/41',
		routeId: '/[[lang=locale]]/lines/[id]',
		subject: {
			kind: 'line' as const,
			id: '41',
			city: parseCityId('city-a'),
			confirming: { from: '2026-11-08', to: '2026-11-14', identity: settledMissing },
			heading: createRawSnippet(() => ({ render: () => '<h1>Line 41</h1>' })),
			view: 'record' as const,
			waiting: { shape: 'answer' as const },
		},
	};
	const { rerender } = render(MissingSubjectHarness, props);

	expect(
		await screen.findByRole('heading', { level: 1, name: 'This line could not be found' }),
	).toBeInTheDocument();
	expect(controls()).toHaveLength(0);

	// The shell sees the next routeId before the old page unmounts: the old route's missing state
	// must stop applying immediately when routeId changes.
	await rerender({
		...props,
		path: '/lines',
		routeId: '/[[lang=locale]]/lines',
	});
	expect(controls()).toHaveLength(2);
});
