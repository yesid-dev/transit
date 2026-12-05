import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicCity } from '#lib/schemas/providers.ts';
import DayOneShellHarness from './__fixtures__/DayOneShellHarness.svelte';
import { frameCopy } from './frameControlsState.ts';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const established = {
	id: 'city-a',
	labels: {
		en: { city: 'City A', operator: 'Agency A' },
		fr: { city: 'Ville A', operator: 'Société A' },
	},
	timezone: 'America/Toronto',
	bounds: [-74, 45, -73, 46],
	inputs: { vehicle_positions: true, trip_updates: true },
	alert_links: {},
	lines_without_live_data: [],
	record_from: '2026-10-13',
	record_through: '2026-12-04',
} as unknown as PublicCity;
const dayOne = {
	...established,
	id: 'city-b',
	record_from: '2026-12-05',
	record_through: null,
} as PublicCity;

const dayOneCard = (root: HTMLElement) => root.querySelector('[data-slot="day-one-record"]');

describe('a first-day city in Record', () => {
	it.each([
		['en', '/network?provider=city-b&frameMode=record', 'View Live now', '/network'],
		['fr', '/fr/network?provider=city-b&frameMode=record', 'Voir En direct', '/fr/network'],
	] as const)(
		'explains the empty Record in %s and links to Live now in place',
		(locale, path, label, pathname) => {
			const view = render(DayOneShellHarness, { props: { locale, path, provider: dayOne } });
			expect(view.container.querySelector('[data-slot="app-shell"]')).toHaveAttribute(
				'data-day-one-record',
				'true',
			);
			const card = dayOneCard(view.container) as HTMLElement;
			expect(card).not.toBeNull();
			// The card holds an action, so it takes the kit's interactive treatment.
			expect(card.querySelector('[data-slot="card"]')).toHaveAttribute('data-interactive');
			const link = within(card).getByRole('link', { name: label });
			expect(link).toHaveAttribute('href', `${pathname}?provider=city-b&frameMode=live`);
			expect(link.className).toContain('min-h-11');
			expect(card).toHaveTextContent(locale === 'en' ? '5 December 2026' : '5 décembre 2026');
		},
	);

	it('shows nothing extra for a city with a complete day', () => {
		const view = render(DayOneShellHarness, {
			props: { path: '/network?provider=city-a&frameMode=record', provider: established },
		});
		expect(dayOneCard(view.container)).toBeNull();
		expect(view.container.querySelector('[data-slot="app-shell"]')).not.toHaveAttribute(
			'data-day-one-record',
		);
	});

	it('shows nothing in Live now', () => {
		const view = render(DayOneShellHarness, {
			props: { path: '/network?provider=city-b&frameMode=live', provider: dayOne },
		});
		expect(dayOneCard(view.container)).toBeNull();
		expect(view.container.querySelector('[data-slot="app-shell"]')).not.toHaveAttribute(
			'data-day-one-record',
		);
	});
});

describe('the View switch on a phone', () => {
	it.each(['en', 'fr'] as const)(
		'opens the %s controls sheet with Live now while Record is empty',
		async (locale) => {
			const copy = frameCopy[locale];
			const prefix = locale === 'fr' ? '/fr' : '';
			const view = render(DayOneShellHarness, {
				props: {
					locale,
					path: `${prefix}/network?provider=city-b&frameMode=record`,
					provider: dayOne,
				},
			});
			const carrier = view.container.querySelector<HTMLElement>(
				'[data-slot="surface-rail-mobile"]',
			);
			expect(carrier).not.toBeNull();
			// The page keeps the floating Controls pill: an empty Record never hides it.
			expect(carrier).toHaveAttribute('data-pill', 'true');
			const pill = within(carrier!).getByRole('button', { name: new RegExp(copy.open) });
			await fireEvent.click(pill);
			const dialog = await waitFor(() => screen.getByRole('dialog', { name: copy.controls }));
			const views = within(dialog).getByRole('group', { name: copy.view });
			expect(within(views).getByRole('radio', { name: copy.live })).toBeEnabled();
			expect(within(views).getByRole('radio', { name: copy.record })).toBeChecked();
		},
	);
});
