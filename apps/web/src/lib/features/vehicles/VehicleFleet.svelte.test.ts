import { render, screen, within } from '@testing-library/svelte';
import { page } from '$app/state';
import { tick, type ComponentProps } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { observePhoneSwitch } from '#lib/features/record/__fixtures__/observePhoneSwitch.ts';
import { healthFrom, type HealthShape } from '#lib/live/__fixtures__/feedHealth.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { mapLayerFor } from '#lib/site/frameState.ts';
import VehicleFleet from './VehicleFleet.svelte';
import { fleetView, projectVehicleFleet } from './vehicleFleet.ts';

const { createLiveStore, localeState } = vi.hoisted(() => ({
	createLiveStore: vi.fn(),
	localeState: { value: 'en' as 'en' | 'fr' },
}));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => localeState.value,
}));
vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore,
}));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.test/vehicles?reporting=reported&q=40061'), data: {} },
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), replaceState: vi.fn() }));
afterEach(() => {
	localeState.value = 'en';
	vi.unstubAllGlobals();
});

type FleetData = ComponentProps<typeof VehicleFleet>['data'];

it('keeps the filtered rows when the outgoing fleet receives vehicle detail data', async () => {
	observePhoneSwitch(640);
	const date = '2026-11-08';
	const view = fleetView(new URLSearchParams('reporting=reported&q=40061'));
	const data = {
		city: 'stm',
		mode: 'record',
		period: { from: date, to: date },
		seoTitle: 'Vehicles',
		view,
		fleet: {
			kind: 'answer',
			answer: projectVehicleFleet(
				{
					form: 'series',
					evidence: {
						start_date: date,
						end_date: date,
						days_included: [date],
						days_measured: [date],
						days_not_measured: [],
						cleaning_versions: [8],
						method_version: 'test',
						query_ms: 1,
					},
					coverage_note: null,
					cells: [
						{
							key: { vehicle: '40061' },
							state: 'measured',
							state_text: { en: 'Measured', fr: 'Mesuré' },
							value: { vehicle_days_in_service: 1 },
							evidence: { days_included: [date], counts: { hours_in_service: 3, trips_run: 4 } },
						},
					],
				},
				view,
				'en',
			),
		},
	} as FleetData;
	const { rerender } = render(VehicleFleet, { data });
	await tick();
	const row = () => within(screen.getByRole('table')).getByRole('link', { name: /^40061$/ });
	const outgoingRow = row();
	const outgoingLink = outgoingRow.getAttribute('href');

	// A detail route has the common period and city but no fleet view or reading.
	Object.assign(page, { url: new URL('https://transit.test/vehicle/40061') });
	await rerender({
		data: {
			city: 'stm',
			mode: 'record',
			period: data.period,
			seoTitle: 'Vehicle 40061',
		} as FleetData,
	});

	expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Vehicles');
	expect(screen.getByRole('searchbox', { name: 'Vehicle number' })).toHaveValue('40061');
	expect(row()).toBe(outgoingRow);
	expect(row()).toHaveAttribute('href', outgoingLink);

	const updatedView = fleetView(new URLSearchParams('q=0061'));
	Object.assign(page, { url: new URL('https://transit.test/vehicles?q=0061') });
	await rerender({ data: { ...data, view: updatedView } });
	expect(screen.getByRole('searchbox', { name: 'Vehicle number' })).toHaveValue('0061');
});

const liveManifest = ManifestSchema.parse({
	provider: 'demo',
	display_name: 'Demo',
	bbox: [],
	attribution: '',
	dataset_version: 'demo',
	labels: {},
	surfaces: [],
	capabilities: { live_map: 'enabled' },
	files: { live: { generated_utc: '2026-11-25T04:05:00Z', ttl_s: 30 } },
});

it.each([
	[
		'en',
		'source-unreadable',
		'vehicle in the last report. Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago.',
	],
	[
		'fr',
		'source-unreadable',
		'véhicule dans le dernier relevé. La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées.',
	],
	[
		'en',
		'unknown',
		'vehicle in the last report. Live data is late. Showing data last updated 5\u00a0minutes ago.',
	],
	[
		'fr',
		'unknown',
		'véhicule dans le dernier relevé. Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
	],
] as const)(
	'speaks the shared late notice for the retained live fleet (%s, %s)',
	async (locale, gap, expectedSentence) => {
		observePhoneSwitch(1024);
		localeState.value = locale;
		const generated = '2026-11-25T04:05:00Z';
		const healthShape: HealthShape = { state: 'stale', ageSeconds: 300, gap };
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				vehicles: { phase: 'ready', health: healthFrom(healthShape) },
			},
			vehicles: {
				generated_utc: generated,
				vehicles: [
					{
						id: '40061',
						route: '24',
						trip: null,
						direction_id: null,
						lat: 45.5,
						lon: -73.6,
						bearing: null,
						speed_kmh: null,
						status: 'on_time',
						delay_min: 0,
						occupancy: null,
						next_stop: null,
						updated_utc: generated,
						reported_utc: generated,
					},
				],
			},
		});
		Object.assign(page, { url: new URL('https://transit.test/vehicles?frameMode=live') });
		render(VehicleFleet, {
			data: {
				city: 'demo',
				mode: 'live',
				seoTitle: 'Vehicles',
				view: fleetView(new URLSearchParams()),
				v1: { manifest: liveManifest },
				provider: {
					labels: {
						en: { city: 'Example', operator: 'Example Transit' },
						fr: { city: 'Exemple', operator: 'Société Exemple' },
					},
					download_licence:
						locale === 'fr' ? { source: { fr: 'de la Société Exemple' } } : undefined,
					inputs: { vehicle_positions: true, stable_vehicle_ids: true },
				},
			} as unknown as FleetData,
		});
		await tick();
		expect(screen.getByText(expectedSentence, { collapseWhitespace: false })).toBeVisible();
	},
);

it.each([
	['en', 'Current vehicle activity is unavailable.'],
	['fr', 'L’activité actuelle des véhicules est indisponible.'],
] as const)(
	'keeps a failed first load as unavailable without a late notice in %s',
	async (locale, unavailable) => {
		observePhoneSwitch(1024);
		localeState.value = locale;
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				vehicles: { phase: 'failed', health: healthFrom({ state: 'failed-no-data' }) },
			},
			vehicles: null,
		});
		Object.assign(page, { url: new URL('https://transit.test/vehicles?frameMode=live') });
		render(VehicleFleet, {
			data: {
				city: 'demo',
				mode: 'live',
				seoTitle: 'Vehicles',
				view: fleetView(new URLSearchParams()),
				v1: { manifest: liveManifest },
				provider: {
					labels: {
						en: { city: 'Example', operator: 'Example Transit' },
						fr: { city: 'Exemple', operator: 'Société Exemple' },
					},
					inputs: { vehicle_positions: true, stable_vehicle_ids: true },
				},
			} as unknown as FleetData,
		});
		await tick();
		expect(screen.getByText(unavailable)).toBeVisible();
		expect(document.querySelector('[data-slot="screen-answer"]')?.textContent).not.toMatch(
			/in the last report|dans le dernier relevé/,
		);
	},
);

const codes = ['5af54e49-d005-4cbf-90e4-bc42b52593ad', '0a1baa3e-411b-440e-b3a1-9dd2bab42f9c'];

it.each([
	[
		'en',
		'Vehicle ID',
		'Each code is the vehicle’s ID in Barrie Transit’s live feed.',
		'The number painted on the vehicle.',
	],
	[
		'fr',
		'Identifiant du véhicule',
		'Chaque code est l’identifiant du véhicule dans le flux en direct de Barrie Transit.',
		'Le numéro inscrit sur le véhicule.',
	],
] as const)(
	'searches by ID without blaming the agency when record rows have no labels (%s)',
	async (locale, label, note, painted) => {
		observePhoneSwitch(1024);
		localeState.value = locale;
		const date = '2026-11-08';
		const view = fleetView(new URLSearchParams());
		Object.assign(page, { url: new URL('https://transit.test/vehicles') });
		// This city declares that it publishes vehicle labels; these record rows carry none yet.
		const labels = { city: 'Barrie', operator: 'Barrie Transit' };
		render(VehicleFleet, {
			data: {
				city: 'barrie',
				mode: 'record',
				period: { from: date, to: date },
				seoTitle: 'Vehicles',
				view,
				provider: { labels: { en: labels, fr: labels }, inputs: {} },
				fleet: {
					kind: 'answer',
					answer: projectVehicleFleet(
						{
							form: 'series',
							evidence: {
								start_date: date,
								end_date: date,
								days_included: [date],
								days_measured: [date],
								days_not_measured: [],
								cleaning_versions: [12],
								method_version: 'test',
								query_ms: 1,
							},
							coverage_note: null,
							cells: codes.map((vehicle) => ({
								key: { vehicle },
								state: 'measured' as const,
								state_text: { en: 'Measured', fr: 'Mesuré' },
								value: { vehicle_days_in_service: 1 },
								evidence: { days_included: [date], counts: { hours_in_service: 3, trips_run: 4 } },
							})),
						},
						view,
						locale,
					),
				},
			} as unknown as FleetData,
		});
		await tick();
		expect(screen.getByRole('searchbox', { name: label })).toBeInTheDocument();
		expect(document.body).toHaveTextContent(note);
		expect(document.body).not.toHaveTextContent(painted);
		expect(document.body).not.toHaveTextContent(/does not publish|ne publie/iu);
	},
);

it('falls back to the vehicle id in live lists when a vehicle carries a whitespace-only label', async () => {
	observePhoneSwitch(1024);
	const generated = new Date().toISOString();
	createLiveStore.mockReturnValue({
		start: vi.fn(),
		stop: vi.fn(),
		familyStates: {
			vehicles: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
		},
		vehicles: {
			generated_utc: generated,
			vehicles: [
				{
					id: '40061',
					label: '   ',
					route: '24',
					trip: null,
					direction_id: null,
					lat: 45.5,
					lon: -73.6,
					bearing: null,
					speed_kmh: null,
					status: 'on_time',
					delay_min: 0,
					occupancy: null,
					next_stop: null,
					updated_utc: generated,
					reported_utc: generated,
				},
			],
		},
	});
	Object.assign(page, { url: new URL('https://transit.test/vehicles?frameMode=live&q=40061') });
	render(VehicleFleet, {
		data: {
			city: 'demo',
			mode: 'live',
			seoTitle: 'Vehicles',
			view: fleetView(new URLSearchParams('q=40061')),
			v1: { manifest: liveManifest },
			provider: {
				labels: {
					en: { city: 'Example', operator: 'Example Transit' },
					fr: { city: 'Exemple', operator: 'Société Exemple' },
				},
				inputs: { vehicle_positions: true, stable_vehicle_ids: true },
			},
		} as unknown as FleetData,
	});
	await tick();
	const link = within(screen.getByRole('table')).getByRole('link', { name: '40061' });
	expect(link).toBeVisible();
	expect(link).toHaveAttribute('href', expect.stringContaining('/vehicle/40061'));
});

it.each([
	['the Live list', 'live', { vehicle_positions: true, stable_vehicle_ids: true }],
	['a type without live data', 'live', { vehicle_positions: false, stable_vehicle_ids: true }],
	['an untracked Record list', 'record', { vehicle_positions: false, stable_vehicle_ids: false }],
] as const)('opens the Live map with the vehicle type from %s', async (_, mode, inputs) => {
	observePhoneSwitch(1024);
	createLiveStore.mockReturnValue({
		start: vi.fn(),
		stop: vi.fn(),
		familyStates: {
			vehicles: { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
		},
		vehicles: { generated_utc: new Date().toISOString(), vehicles: [] },
	});
	Object.assign(page, {
		url: new URL(`https://transit.test/vehicles?frameMode=${mode}&route_type=3&mapLayer=stops`),
	});
	render(VehicleFleet, {
		data: {
			city: 'demo',
			mode,
			period: mode === 'record' ? { from: '2026-11-08', to: '2026-11-08' } : null,
			seoTitle: 'Vehicles',
			view: fleetView(new URLSearchParams()),
			routeTypes: [1, 3],
			v1: { manifest: liveManifest },
			provider: {
				labels: {
					en: { city: 'Example', operator: 'Example Transit' },
					fr: { city: 'Exemple', operator: 'Société Exemple' },
				},
				inputs,
				lines_without_live_data: [],
			},
		} as unknown as FleetData,
	});
	await tick();
	const href = screen.getByRole('link', { name: 'Open the live map' }).getAttribute('href')!;
	const target = new URL(href, 'https://transit.test');
	expect(target.pathname).toBe('/map');
	expect(target.searchParams.get('provider')).toBe('demo');
	expect(target.searchParams.get('route_type')).toBe('3');
	expect(mapLayerFor(target.searchParams)).toBe('live');
});
