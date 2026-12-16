import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion } from '@yesid/motion/stores/reducedMotion';
import type { Writable } from 'svelte/store';

vi.mock('@yesid/motion/stores/reducedMotion', async () => {
	const { writable } = await import('svelte/store');
	return { prefersReducedMotion: writable(false) };
});

import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { STATUS_GLYPH, occupancyGlyph } from '#lib/components/dataviz/index.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { RouteIndexEntry, StopIndexEntry, Vehicle } from '#lib/schemas/index.ts';
import type { OccupancyCode, StatusCode } from '#lib/schemas/types.ts';
import { livePause } from '#lib/live/livePause.ts';
import { motionMode } from '#lib/stores/index.ts';
import { copy } from './map.copy';
import { createMapFilterController } from './mapFilterController.svelte';
import { createMapUrlCoordinator } from './mapUrlCoordinator';
import MapFilters from './MapFilters.svelte';

const routeFixtures: readonly RouteIndexEntry[] = [
	{ id: '161', short: '161', long: 'Van Horne', type: 3 },
	{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
	{ id: '55', short: '55', long: 'Édouard-Montpetit', type: 3 },
];

const stopFixtures: readonly StopIndexEntry[] = [
	{ id: '53355', code: '53355', name: 'Van Horne / Rockland', lat: 45.52, lon: -73.62 },
];

const statusMappings = [
	{ code: 'early', en: 'Early', fr: 'En avance' },
	{ code: 'on_time', en: 'On time', fr: 'À l’heure' },
	{ code: 'late', en: 'Late', fr: 'En retard' },
	{ code: 'unknown', en: 'Delay unknown', fr: 'Retard inconnu' },
] as const;

const occupancyMappings = [
	{ code: 'empty', en: 'Empty', fr: 'Vide' },
	{ code: 'many_seats', en: 'Many seats', fr: 'Plusieurs places' },
	{ code: 'few_seats', en: 'Few seats', fr: 'Peu de places' },
	{ code: 'standing', en: 'Standing', fr: 'Debout' },
	{ code: 'full', en: 'Full', fr: 'Plein' },
] as const;

function makeFilterHarness(
	options: {
		href?: string;
		locale?: Locale;
		alertsAvailable?: boolean;
		routes?: readonly RouteIndexEntry[];
		stops?: readonly StopIndexEntry[];
	} = {},
) {
	let href = options.href ?? 'https://transit.example/map?provider=stm';
	const locale = options.locale ?? 'en';
	const routes = options.routes ?? routeFixtures;
	const stops = options.stops ?? [];
	const navigations: string[] = [];

	const urlCoordinator = createMapUrlCoordinator(new URL(href), async (target) => {
		const next = new URL(target, 'https://transit.example');
		href = next.href;
		navigations.push(next.search.slice(1));
		controller.syncFromUrl(next, urlCoordinator.settle(next));
	});

	const controller = createMapFilterController({
		currentHref: () => href,
		urlCoordinator,
		alertsAvailable: options.alertsAvailable ?? true,
		locale,
		timeZone: 'America/Toronto',
		provider: null,
		selection: () => ({
			routesIndex: routes,
			stops,
			routeLineRoutes: [],
			selected: null,
			close: () => {},
		}),
		routeDirections: () => undefined,
		directionLabel: (dir) => `Dir ${dir}`,
	});

	return {
		controller,
		navigations,
		getHref: () => href,
	};
}

function renderFilters(
	options: {
		href?: string;
		locale?: Locale;
		open?: boolean;
		alertsAvailable?: boolean;
		occupancyAvailable?: boolean;
		routes?: readonly RouteIndexEntry[];
		stops?: readonly StopIndexEntry[];
		vehicles?: readonly Vehicle[];
		v1Provider?: PublicCity | null;
		providerName?: string;
	} = {},
) {
	const locale = options.locale ?? 'en';
	const harness = makeFilterHarness(options);
	const view = render(MapFilters, {
		props: {
			filters: harness.controller,
			open: options.open ?? true,
			locale,
			copy: copy[locale],
			occupancyAvailable: options.occupancyAvailable ?? true,
			v1Provider: options.v1Provider,
			providerName: options.providerName,
			routesIndex: options.routes ?? routeFixtures,
			stops: options.stops ?? [],
			vehicles: options.vehicles ?? [],
			onLocateMe: () => {},
			onOpenAddress: () => {},
		},
	});
	return { ...view, ...harness };
}

function expectGlyphMappings(
	container: HTMLElement,
	kind: 'status' | 'crowding',
	mappings: typeof statusMappings | typeof occupancyMappings,
	locale: Locale,
): void {
	const group = container.querySelector<HTMLElement>(`[data-filter-group="${kind}"]`)!;
	for (const mapping of mappings) {
		const label = mapping[locale];
		const expectedGlyph =
			kind === 'crowding'
				? occupancyGlyph(mapping.code as OccupancyCode)
				: STATUS_GLYPH[mapping.code as StatusCode];
		const chip = within(group).getByRole('checkbox', { name: label });
		const glyph = chip.querySelector(
			`[data-m6d-glyph-kind="${kind}"][data-m6d-glyph-code="${mapping.code}"]`,
		);
		expect(glyph).toHaveTextContent(expectedGlyph);
		expect(glyph).toHaveAttribute('aria-hidden', 'true');
		expect(chip.querySelector('.mf-chip-text')).toHaveTextContent(label);
		expect(chip).toHaveAccessibleName(label);
	}
}

afterEach(() => {
	cleanup();
	livePause.reset();
});

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	livePause.reset();
	motionMode.set('raw');
	(prefersReducedMotion as Writable<boolean>).set(false);
});

describe('MapFilters', () => {
	it('exposes marker and status settings as checked rows and clears them', async () => {
		const view = renderFilters();
		const vehicle = view.getByRole('checkbox', { name: /^Vehicle$/ });
		const stop = view.getByRole('checkbox', { name: 'Stop' });
		expect(vehicle).toBeChecked();
		expect(stop).toBeChecked();
		await fireEvent.click(stop);
		expect(stop).not.toBeChecked();
		expect(vehicle).toBeChecked();
		await fireEvent.click(vehicle);
		expect(vehicle).not.toBeChecked();
		expect(stop).not.toBeChecked();
		await fireEvent.click(view.getByRole('button', { name: 'Clear' }));
		expect(vehicle).toBeChecked();
		expect(stop).toBeChecked();
		const late = view.getByRole('checkbox', { name: 'Late' });
		await fireEvent.click(late);
		expect(late).toHaveAttribute('aria-checked', 'true');
		expect(view.controller.store.status).toContain('late');
	});

	it('opens the in-flow line picker on direct input tap/click without portaling to document.body', async () => {
		const view = renderFilters();
		const pickerWrap = view.container.querySelector<HTMLElement>('[data-map-reading-line-picker]')!;
		const input = within(pickerWrap).getByRole('combobox', { name: 'Add a line filter' });

		expect(within(pickerWrap).queryByRole('listbox')).not.toBeInTheDocument();

		await fireEvent.click(input);
		const listbox = within(pickerWrap).getByRole('listbox', { name: 'Add a line filter' });
		expect(pickerWrap.contains(listbox)).toBe(true);
		expect(within(listbox).getAllByRole('option')).toHaveLength(3);

		// Diacritics-insensitive search matches Édouard-Montpetit from "edouard".
		await fireEvent.input(input, { target: { value: 'edouard' } });
		const matches = within(listbox).getAllByRole('option');
		expect(matches).toHaveLength(1);
		expect(matches[0]).toHaveTextContent('55');

		await fireEvent.click(matches[0]!);
		expect(new URL(view.getHref()).searchParams.get('line')).toBe('55');
		expect(within(pickerWrap).queryByRole('listbox')).not.toBeInTheDocument();
		expect(input).toHaveValue('');
	});

	it('supports keyboard navigation and chevron toggle on the line picker', async () => {
		const view = renderFilters();
		const trigger = view.getByRole('button', { name: 'Add a line filter' });
		await fireEvent.click(trigger);
		expect(view.getByRole('listbox', { name: 'Add a line filter' })).toBeVisible();

		const input = view.getByRole('combobox', { name: 'Add a line filter' });
		await fireEvent.keyDown(input, { key: 'Escape' });
		expect(view.queryByRole('listbox', { name: 'Add a line filter' })).not.toBeInTheDocument();

		await fireEvent.keyDown(input, { key: 'ArrowDown' });
		expect(view.getByRole('listbox', { name: 'Add a line filter' })).toBeVisible();
		await fireEvent.keyDown(input, { key: 'Enter' });
		// Ascending numeric order places line 24 first.
		expect(new URL(view.getHref()).searchParams.get('line')).toBe('24');
	});

	it.each(['en', 'fr'] as const)('hides unavailable alert filtering (%s)', (locale) => {
		const officialAlertsUrl = 'https://transport.example/notices';
		const view = renderFilters({
			locale,
			alertsAvailable: false,
			v1Provider: {
				alert_links: { en: officialAlertsUrl, fr: officialAlertsUrl },
				labels: {
					en: { city: 'Test', operator: 'Agency' },
					fr: { city: 'Test', operator: 'Agence' },
				},
			} as unknown as PublicCity,
			providerName: 'Agency',
		});
		expect(view.container.querySelector('[data-filter-group="alerts"]')).toBeNull();
		expect(
			view.getByRole('link', {
				name: locale === 'fr' ? 'Consulter les avis officiels' : 'Check the official notices',
			}),
		).toHaveAttribute('href', officialAlertsUrl);
		expect(view.controller.store.alerts).toEqual([]);
	});

	it('renders ordered disclosures and surfaces single-source active count on the trigger', async () => {
		const view = renderFilters();
		expect(
			Array.from(view.container.querySelectorAll('[data-filter-group]'), (group) =>
				group.getAttribute('data-filter-group'),
			),
		).toEqual(['markers', 'alerts', 'status', 'crowding']);
		expect(view.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
		expect(view.container.querySelector('[data-slot="map-filter-active-count"]')).toBeNull();

		await fireEvent.click(view.getByRole('checkbox', { name: /^Vehicle$/ }));
		expect(view.controller.store.entities).toEqual(['stop']);
		expect(view.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
		const activeBadge = view.container.querySelector('[data-slot="map-filter-active-count"]');
		expect(activeBadge).toHaveTextContent('1');
		expect(activeBadge).toHaveAttribute('aria-hidden', 'true');
		expect(view.getByRole('button', { name: 'Map filters' })).toHaveAccessibleName('Map filters');
		const groupBadge = view.container.querySelector('[data-slot="map-filter-count"]');
		expect(groupBadge).toHaveTextContent('1');
		expect(groupBadge).toHaveAttribute('aria-hidden', 'true');
		expect(view.getByRole('button', { name: copy.en.legendTitle })).toHaveAccessibleName(
			copy.en.legendTitle,
		);
	});

	it.each(['en', 'fr'] as const)(
		'renders canonical glyphs without changing %s chip names',
		(locale) => {
			const { container } = renderFilters({ locale });
			expectGlyphMappings(container, 'status', statusMappings, locale);
			expectGlyphMappings(container, 'crowding', occupancyMappings, locale);
		},
	);

	it('renders removable line, stop, vehicle display label, and trip chips', async () => {
		const view = renderFilters({
			href: 'https://transit.example/map?provider=stm&route=161&stop=53355&vehicle=veh-uuid-1&trip=296851600',
			stops: stopFixtures,
			vehicles: [
				{
					id: 'veh-uuid-1',
					label: '2204',
					lat: 45.5,
					lon: -73.6,
					status: 'on_time',
					updated_utc: '2026-11-25T00:00:00Z' as never,
				},
			],
		});

		const lineChip = view.getByRole('button', { name: 'Remove line 161, Van Horne' });
		expect(lineChip).toBeVisible();
		expect(
			view.getByRole('button', { name: 'Remove filter: Van Horne / Rockland · 53355' }),
		).toBeVisible();
		expect(view.getByRole('button', { name: 'Remove filter: Vehicle 2204' })).toBeVisible();
		expect(view.getByRole('button', { name: 'Remove filter: Trip 296851600' })).toBeVisible();

		await fireEvent.click(lineChip);
		expect([...view.controller.store.routes]).toEqual([]);
		await waitFor(() =>
			expect(view.getByRole('combobox', { name: 'Add a line filter' })).toHaveFocus(),
		);

		await fireEvent.click(view.getByRole('button', { name: 'Remove filter: Vehicle 2204' }));
		expect([...view.controller.store.vehicles]).toEqual([]);
	});

	it.each(['en', 'fr'] as const)(
		'toggles Estimated positions and respects reduced motion in %s',
		async (locale) => {
			motionMode.set('smooth');
			(prefersReducedMotion as Writable<boolean>).set(true);
			const view = renderFilters({ locale });
			const sw = view.getByTestId('map-motion-switch');
			expect(sw).toHaveAttribute('role', 'switch');
			expect(sw).toBeDisabled();
			expect(sw).toHaveAttribute('aria-checked', 'false');
			expect(view.getByText(copy[locale].motion.unavailable)).toBeVisible();
			expect(motionMode.current).toBe('smooth');
			expect(view.getByRole('link', { name: copy[locale].motion.explain })).toHaveAttribute(
				'href',
				locale === 'fr' ? '/fr/metrics#live-positions' : '/metrics#live-positions',
			);

			(prefersReducedMotion as Writable<boolean>).set(false);
			await waitFor(() => expect(sw).toBeEnabled());
			expect(sw).toHaveAttribute('aria-checked', 'true');
			expect(view.getByText(copy[locale].motion.hintSmooth)).toBeInTheDocument();
			await fireEvent.click(sw);
			expect(motionMode.current).toBe('raw');
		},
	);

	it.each(['en', 'fr'] as const)(
		'pauses Estimated positions while Pause live updates is on and restores saved choice in %s',
		async (locale) => {
			motionMode.set('smooth');
			const view = renderFilters({ locale });
			const sw = view.getByTestId('map-motion-switch');
			expect(sw).toBeEnabled();
			expect(sw).toHaveAttribute('aria-checked', 'true');

			livePause.set(true);
			await waitFor(() => expect(sw).toBeDisabled());
			expect(sw).toHaveAttribute('aria-checked', 'false');
			expect(view.getByText(copy[locale].motion.paused)).toBeVisible();
			expect(motionMode.current).toBe('smooth');

			// Reduced motion takes precedence when both are active.
			(prefersReducedMotion as Writable<boolean>).set(true);
			await waitFor(() => expect(view.getByText(copy[locale].motion.unavailable)).toBeVisible());
			(prefersReducedMotion as Writable<boolean>).set(false);
			await waitFor(() => expect(view.getByText(copy[locale].motion.paused)).toBeVisible());

			livePause.set(false);
			await waitFor(() => expect(sw).toBeEnabled());
			expect(sw).toHaveAttribute('aria-checked', 'true');
			expect(view.getByText(copy[locale].motion.hintSmooth)).toBeVisible();
		},
	);

	it.each(['en', 'fr'] as const)('toggles out-of-service filter (%s)', async (locale) => {
		const view = renderFilters({ locale });
		const name = locale === 'en' ? 'Out-of-service vehicles' : 'Véhicules hors service';
		const checkbox = view.getByRole('checkbox', { name });
		expect(checkbox).toHaveAttribute('aria-checked', 'false');
		await fireEvent.click(checkbox);
		expect(checkbox).toHaveAttribute('aria-checked', 'true');
		expect(view.navigations.at(-1)).toContain('out_of_service=1');
	});
});
