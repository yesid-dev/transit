import { render, screen, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { dayOneRecordNotice } from '#lib/site/dayOneRecord.ts';
import { mapEntryCopy } from '../mapEntry/mapEntry.copy.ts';
import { overviewCopy } from './overviewRecord.copy.ts';
import OverviewLiveOnly from './OverviewLiveOnly.svelte';

const { createLiveStore } = vi.hoisted(() => ({ createLiveStore: vi.fn() }));
vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore,
}));

const generated = '2026-12-05T15:00:00Z';
const manifest = ManifestSchema.parse({
	provider: 'fixture-city',
	display_name: 'Fixture Transit',
	bbox: [],
	attribution: '',
	dataset_version: 'demo',
	labels: {},
	surfaces: [],
	capabilities: { live_map: 'enabled' },
	files: { live: { generated_utc: generated, ttl_s: 30 } },
});
// A city on its first capture day: the catalog reports no complete day yet.
const city = {
	id: 'fixture-city',
	record_through: null,
	record_from: '2026-12-05',
	inputs: { vehicle_positions: true, trip_updates: true },
} as Parameters<typeof dayOneRecordNotice>[1];
const plain = (text: string | null | undefined) => text?.replace(/[\u00a0\u202f]/gu, ' ');

function renderOverview(locale: 'en' | 'fr', mode: 'live' | 'record') {
	const family = { phase: 'ready', health: { state: 'live', retained: true } };
	createLiveStore.mockReturnValue({
		start: vi.fn(),
		stop: vi.fn(),
		familyStates: { network: family, alerts: family },
		alerts: { alerts: [{ id: 'a1' }] },
		network: {
			generated_utc: generated,
			vehicles_in_service: 5,
			non_responding: 1,
			scheduled_now: 6,
			status_dist: { early: 1, on_time: 3, late: 1, unknown: 0 },
			late_lines: [],
		},
	});
	const href = `https://transit.test/${locale === 'fr' ? 'fr' : ''}?provider=fixture-city&frameMode=${mode}`;
	const firstDay = dayOneRecordNotice(new URL(href), city, locale)!;
	const view = render(OverviewLiveOnly, {
		props: {
			locale,
			city: 'Fixtureville',
			operator: 'Fixture Transit',
			mode,
			provider: 'fixture-city',
			href,
			cities: ['Fixtureville', 'Montréal'],
			manifest,
			totals: { lines: 213, stops: 9356 },
			firstDay,
		},
	});
	return { ...view, firstDay };
}

describe.each(['en', 'fr'] as const)('the Overview of a city with no record yet (%s)', (locale) => {
	const t = overviewCopy[locale];

	it.each(['live', 'record'] as const)(
		'shows the title, the introduction, Live now and the ways to help in %s view',
		(mode) => {
			const { container } = renderOverview(locale, mode);
			expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Fixtureville');
			expect(plain(container.querySelector('.screen-subtitle')?.textContent)).toBe(
				locale === 'fr'
					? 'Fixture Transit : 213 lignes, 9 356 arrêts'
					: 'Fixture Transit: 213 lines, 9,356 stops',
			);
			expect(container.querySelector('[data-screen-intro]')).toHaveTextContent('Fixtureville');

			// Live now holds real readings and opens the live screens of this city.
			const live = screen.getByRole('article', { name: t.live });
			expect(within(live).getByText(t.reporting)).toBeVisible();

			// One door to the live map, with the late count the Live now card reads; no Record map yet.
			const maps = mapEntryCopy[locale].network;
			const door = screen.getByRole('link', { name: maps.live.title });
			expect(live).not.toContainElement(door);
			const map = door.getAttribute('href')!;
			expect(map).toContain('/map?');
			expect(map).toContain('provider=fixture-city');
			expect(map).toContain('frameMode=live');
			expect(door).toHaveAccessibleDescription(
				locale === 'fr' ? '1 véhicule en retard' : '1 vehicle late now',
			);
			expect(screen.queryByRole('link', { name: maps.record.title })).toBeNull();

			const about = screen.getByRole('article', { name: t.aboutLive });
			expect(within(about).getByRole('link', { name: t.dataHealth })).toHaveAttribute(
				'href',
				expect.stringMatching(/\/status\?.*frameMode=live/u),
			);
			const help = screen.getByRole('article', { name: t.contribute.title });
			expect(within(help).getByRole('link', { name: t.errorRow })).toHaveAttribute(
				'href',
				expect.stringMatching(/\/metrics\?provider=fixture-city.*#about-transit$/u),
			);

			// No Record card, ranking or Record figure, and no bare "Not measured" in their place.
			for (const title of [t.record, t.rankings, t.about])
				expect(screen.queryByRole('article', { name: title })).toBeNull();
			expect(container.querySelector('[data-record-state="not_measured"]')).toBeNull();
			expect(container).not.toHaveTextContent(/\b0\s?%/u);
		},
	);

	it('explains the missing record beside Live now, and only where the title does not', () => {
		const shown = renderOverview(locale, 'live');
		const card = screen.getByRole('article', { name: shown.firstDay.title });
		expect(within(card).getByText(shown.firstDay.text)).toBeVisible();
		expect(card.querySelector('a, button')).toBeNull();
		shown.unmount();

		// In Record view the screen title carries the first-day card with its Live now button.
		const record = renderOverview(locale, 'record');
		expect(screen.queryByRole('article', { name: record.firstDay.title })).toBeNull();
		expect(record.container.querySelector('[data-slot="overview-first-day"]')).toBeNull();
	});
});

it('keeps the agency name as the subtitle when the timetable is unavailable', () => {
	createLiveStore.mockReturnValue(null);
	const { container } = render(OverviewLiveOnly, {
		props: {
			locale: 'en',
			city: 'Fixtureville',
			operator: 'Fixture Transit',
			mode: 'live',
			provider: 'fixture-city',
			href: 'https://transit.test/?provider=fixture-city&frameMode=live',
			manifest: null,
			totals: null,
		},
	});
	expect(container.querySelector('.screen-subtitle')).toHaveTextContent(/^Fixture Transit$/u);
	// Without a first-day explanation Live now stands alone, full width.
	expect(container.querySelector('.overview-cards')).toBeNull();
	expect(screen.getByRole('article', { name: overviewCopy.en.live })).toBeVisible();
});

it.each(['live', 'record'] as const)(
	'omits the map entry card and stays one column when the vehicle type has no real-time data (%s)',
	(mode) => {
		createLiveStore.mockReturnValue(null);
		const { container } = render(OverviewLiveOnly, {
			props: {
				locale: 'en',
				city: 'Fixtureville',
				operator: 'Fixture Transit',
				mode,
				provider: 'fixture-city',
				href: `https://transit.test/?provider=fixture-city&frameMode=${mode}`,
				manifest,
				totals: null,
				modeNotice: { short: 'Metro: real-time not available', long: 'No real-time data.' },
			},
		});
		expect(container.querySelector('[data-slot="map-entry"]')).toBeNull();
		expect(container.querySelector('a[href*="/map"]')).toBeNull();
		expect(container.querySelector('[data-slot="screen-content"]')).not.toHaveClass('with-entry');
	},
);
