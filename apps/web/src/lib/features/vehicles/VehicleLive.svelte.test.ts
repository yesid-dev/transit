import { render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { healthFrom, type HealthShape } from '#lib/live/__fixtures__/feedHealth.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { vehicleIdSchema } from '#lib/schemas/types.ts';
import VehicleLive from './VehicleLive.svelte';

const { createLiveStore, getStopsIndexSlim, getRoute } = vi.hoisted(() => ({
	createLiveStore: vi.fn(),
	getStopsIndexSlim: vi.fn(),
	getRoute: vi.fn(),
}));
vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore,
}));
vi.mock('#lib/providers/repositories/static.ts', () => ({
	getStopsIndexSlim,
	getRoute,
}));

const CITY = parseCityId('demo');
const VEHICLE = vehicleIdSchema().parse('40061');
const generated = '2026-11-25T04:05:00Z';
const manifest = ManifestSchema.parse({
	provider: 'demo',
	display_name: 'Demo',
	bbox: [],
	attribution: '',
	dataset_version: 'demo',
	labels: {},
	surfaces: [],
	capabilities: { live_map: 'enabled' },
	files: { live: { generated_utc: generated, ttl_s: 30 } },
});

afterEach(() => {
	vi.restoreAllMocks();
});

it.each([
	[
		'en',
		'source-unreadable',
		'Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago. This is the last position received.',
	],
	[
		'fr',
		'source-unreadable',
		'La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées. Voici la dernière position reçue.',
	],
	[
		'en',
		'unknown',
		'Live data is late. Showing data last updated 5\u00a0minutes ago. This is the last position received.',
	],
	[
		'fr',
		'unknown',
		'Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes. Voici la dernière position reçue.',
	],
] as const)(
	'speaks the shared late notice and last-position note for a reporting vehicle (%s, %s)',
	async (locale, gap, expected) => {
		getStopsIndexSlim.mockResolvedValue({ generated_utc: generated, stops: [] });
		getRoute.mockResolvedValue(null);
		const vehicle = {
			id: '40061',
			route: null,
			trip: null,
			direction_id: null,
			lat: 45.5,
			lon: -73.6,
			bearing: null,
			speed_kmh: null,
			status: 'on_time' as const,
			delay_min: 0,
			occupancy: null,
			next_stop: null,
			updated_utc: generated,
			reported_utc: generated,
		};
		const healthShape: HealthShape = { state: 'stale', ageSeconds: 300, gap };
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			setTripScope: vi.fn(),
			familyStates: {
				vehicles: { phase: 'ready', health: healthFrom(healthShape) },
				trips: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
			},
			vehicles: { generated_utc: generated, vehicles: [vehicle] },
			trips: null,
			index: {
				byVehicleId: new Map([['40061', vehicle]]),
				byTripId: new Map(),
			},
		});
		render(VehicleLive, {
			props: {
				manifest,
				timeZone: 'America/Toronto',
				id: VEHICLE,
				locale,
				url: new URL('https://transit.test/vehicle/40061?frameMode=live'),
				city: CITY,
				operator: locale === 'fr' ? 'Société Exemple' : 'Example Transit',
				agency:
					locale === 'fr'
						? { name: 'Société Exemple', frenchOf: 'de la Société Exemple' }
						: { name: 'Example Transit' },
			},
		});
		await Promise.resolve();
		await tick();
		const note = document.querySelector('[data-slot="last-vehicle-position"]');
		expect(note).toBeVisible();
		expect(note?.textContent).toBe(expected);
	},
);

it.each([
	[
		'en',
		'source-unreadable',
		'Example Transit published a live file that could not be read. Last readable update: 5\u00a0minutes ago. No report from this vehicle yet.',
	],
	[
		'fr',
		'source-unreadable',
		'La Société Exemple a publié des données en direct illisibles. Dernière mise à jour lisible\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
	],
	[
		'en',
		'unknown',
		'Live data is late. Last update: 5\u00a0minutes ago. No report from this vehicle yet.',
	],
	[
		'fr',
		'unknown',
		'Les données en direct sont en retard. Dernière mise à jour\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
	],
] as const)(
	'speaks the hidden-data late notice when a vehicle is absent from a late capture (%s, %s)',
	async (locale, gap, expected) => {
		getStopsIndexSlim.mockResolvedValue({ generated_utc: generated, stops: [] });
		const healthShape: HealthShape = { state: 'stale', ageSeconds: 300, gap };
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			setTripScope: vi.fn(),
			familyStates: {
				vehicles: { phase: 'ready', health: healthFrom(healthShape) },
				trips: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
			},
			vehicles: { generated_utc: generated, vehicles: [] },
			trips: null,
			index: { byVehicleId: new Map(), byTripId: new Map() },
		});
		render(VehicleLive, {
			props: {
				manifest,
				timeZone: 'America/Toronto',
				id: VEHICLE,
				locale,
				url: new URL('https://transit.test/vehicle/40061?frameMode=live'),
				city: CITY,
				operator: locale === 'fr' ? 'Société Exemple' : 'Example Transit',
				agency:
					locale === 'fr'
						? { name: 'Société Exemple', frenchOf: 'de la Société Exemple' }
						: { name: 'Example Transit' },
			},
		});
		await tick();
		expect(screen.getByText(expected, { collapseWhitespace: false })).toBeVisible();
	},
);

it.each([
	['en', 'Live reports are temporarily unavailable.'],
	['fr', 'Les signalements en direct sont temporairement indisponibles.'],
] as const)(
	'keeps a failed first load as unavailable without a late notice in %s',
	async (locale, unavailable) => {
		getStopsIndexSlim.mockResolvedValue({ generated_utc: generated, stops: [] });
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			setTripScope: vi.fn(),
			familyStates: {
				vehicles: { phase: 'failed', health: healthFrom({ state: 'failed-no-data' }) },
				trips: { phase: 'failed', health: healthFrom({ state: 'failed-no-data' }) },
			},
			vehicles: null,
			trips: null,
			index: { byVehicleId: new Map(), byTripId: new Map() },
		});
		render(VehicleLive, {
			props: {
				manifest,
				timeZone: 'America/Toronto',
				id: VEHICLE,
				locale,
				url: new URL('https://transit.test/vehicle/40061?frameMode=live'),
				city: CITY,
				operator: 'Example Transit',
			},
		});
		await tick();
		expect(screen.getByText(unavailable)).toBeVisible();
		expect(document.body.textContent).not.toMatch(/Last update:|Dernière mise à jour/);
	},
);

it.each([
	{
		locale: 'en',
		unpublished: [],
		line: 'Not in Example Transit’s feed',
		nextStop: 'No next stop in the live data',
		room: 'No room-on-board reading',
	},
	{
		locale: 'fr',
		unpublished: [],
		line: 'Absent du flux de la Société Exemple',
		nextStop: 'Aucun prochain arrêt dans les données en direct',
		room: 'Aucun relevé des places à bord',
	},
	{
		locale: 'en',
		unpublished: ['stop', 'occupancy'],
		line: 'Not in Example Transit’s feed',
		nextStop: 'Not in Example Transit’s feed',
		room: 'Not in Example Transit’s feed',
	},
	{
		locale: 'fr',
		unpublished: ['stop', 'occupancy'],
		line: 'Absent du flux de la Société Exemple',
		nextStop: 'Absent du flux de la Société Exemple',
		room: 'Absent du flux de la Société Exemple',
	},
] as const)(
	'names the agency’s feed for a missing detail only when it is absent from it or declared ($locale, $unpublished)',
	async ({ locale, unpublished, line, nextStop, room }) => {
		// The vehicle reported just now, so it is running.
		const reported = new Date().toISOString();
		getStopsIndexSlim.mockResolvedValue({ generated_utc: generated, stops: [] });
		getRoute.mockResolvedValue(null);
		const vehicle = {
			id: '40061',
			route: null,
			trip: null,
			direction_id: null,
			lat: 45.5,
			lon: -73.6,
			bearing: null,
			speed_kmh: null,
			status: 'on_time' as const,
			delay_min: 0,
			occupancy: null,
			next_stop: null,
			updated_utc: reported,
			reported_utc: reported,
		};
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			setTripScope: vi.fn(),
			familyStates: {
				vehicles: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
				trips: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
			},
			vehicles: { generated_utc: generated, vehicles: [vehicle] },
			trips: null,
			index: { byVehicleId: new Map([['40061', vehicle]]), byTripId: new Map() },
		});
		render(VehicleLive, {
			props: {
				manifest,
				timeZone: 'America/Toronto',
				id: VEHICLE,
				locale,
				url: new URL('https://transit.test/vehicle/40061?frameMode=live'),
				city: CITY,
				operator: locale === 'fr' ? 'Société Exemple' : 'Example Transit',
				agency:
					locale === 'fr'
						? { name: 'Société Exemple', frenchOf: 'de la Société Exemple' }
						: { name: 'Example Transit' },
				unpublished,
			},
		});
		await Promise.resolve();
		await tick();
		const fact = (label: string) =>
			[...document.querySelectorAll('dt')]
				.find((term) => term.textContent?.trim() === label)
				?.nextElementSibling?.textContent?.trim();
		const fr = locale === 'fr';
		expect(fact(fr ? 'Ligne' : 'Line')).toBe(line);
		expect(fact(fr ? 'Prochain arrêt' : 'Next stop')).toBe(nextStop);
		expect(fact(fr ? 'Places à bord' : 'Room on board')).toBe(room);
		expect(document.body.textContent).not.toMatch(/\b(Unknown|Inconnu)\b/u);
	},
);
