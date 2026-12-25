const testProvider = vi.hoisted(() => ({ id: 'stm' }));
vi.mock('#lib/site/absence.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/absence.ts')>()),
	readLiveAbsenceContext: () => () => ({ providerId: testProvider.id }),
}));
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STATUS_LABELS } from '#lib/providers/enumLabels.ts';
import type { Alert } from '#lib/schemas/index.ts';
import MapHoverPeek from './MapHoverPeek.svelte';
import type { MapHoverPeek as MapHoverPeekModel } from './mapHoverPeek';

const vehicleStale: MapHoverPeekModel = {
	kind: 'vehicle',
	id: 'bus-24',
	title: 'bus-24',
	route: { id: '24', longName: 'Sherbrooke', type: 3, labelInferred: false },
	status: 'late',
	delayMin: 4,
	occupancy: 'standing',
	nextStop: { id: 'stop-2', name: 'Sherbrooke / Saint-Denis', nameAbsent: false },
	nextStopAbsence: 'not-in-schedule',
	notReportingAgeS: 180,
	tripId: 'trip-secret',
	alerts: null,
};
const vehicleFresh: MapHoverPeekModel = { ...vehicleStale, notReportingAgeS: null };
const route: MapHoverPeekModel = {
	kind: 'route',
	id: '24',
	title: '24',
	longName: 'Sherbrooke',
	type: 3,
	labelInferred: false,
	visibleVehicleCount: 2,
	directionLabel: null,
	alerts: null,
};
const stop: MapHoverPeekModel = {
	kind: 'stop',
	id: 'stop-2',
	title: 'Sherbrooke / Saint-Denis',
	nameAbsent: false,
	code: '202',
	vehicleCount: 2,
	departureCount: 3,
	alerts: null,
};
const recordPeek: MapHoverPeekModel = {
	kind: 'record',
	id: '["A","B",2,1]',
	kindLabel: 'Traffic delay',
	title: 'Mont-Royal → Laurier',
	subtitle: 'Part 1 of 2',
	lineCode: 'Line 24',
	facts: [
		{ label: 'Traffic delay', value: '+9\u00a0s', detail: '14\u00a0min total', mono: true },
		{ label: 'Observed', value: '42 observed passes' },
	],
};

const alert = {
	id: 'alert-24',
	severity: 'high',
	header_key: 'Detour on route 24',
	description_en: '<p>Route 24 is diverted.</p>',
	routes: ['24'],
	stops: [],
} as Alert;

afterEach(() => cleanup());

function expectInert(container: HTMLElement): void {
	expect(container.querySelector('[aria-live]')).toBeNull();
	expect(container.querySelector('[role="status"]')).toBeNull();
	expect(container.querySelector('[role="alert"]')).toBeNull();
	expect(
		container.querySelector(
			'a[href], button, input, select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
		),
	).toBeNull();
}

function definitionValue(container: HTMLElement, term: string): HTMLElement {
	const matchingTerm = [...container.querySelectorAll('dt')].find(
		(candidate) => candidate.textContent === term,
	);
	const value = matchingTerm?.nextElementSibling;
	if (!(value instanceof HTMLElement)) {
		throw new Error(`expected a definition value for ${term}`);
	}
	return value;
}

describe('MapHoverPeek', () => {
	it.each([
		['vehicle-stale', vehicleStale],
		['vehicle-fresh', vehicleFresh],
		['vehicle-delay-unknown', { ...vehicleFresh, delayMin: null }],
		['route-populated', route],
		['stop-populated', stop],
		['record-populated', recordPeek],
	])('keeps the %s branch inert and non-live', (_name, peek) => {
		const { container } = render(MapHoverPeek, { props: { peek, locale: 'en' } });
		expectInert(container);
	});

	it('renders a Record map hover peek with the shared header, lede, facts and inertness', () => {
		const { container } = render(MapHoverPeek, { props: { peek: recordPeek, locale: 'en' } });

		expect(container.querySelector('[data-slot="map-hover-category"]')).toHaveTextContent(
			'Traffic delay',
		);
		expect(container.querySelector('h2')).toHaveTextContent('Mont-Royal → Laurier');
		const lede = container.querySelector('[data-slot="map-hover-lede"]')!;
		expect(lede).toHaveTextContent('Line 24');
		expect(lede).toHaveTextContent('Part 1 of 2');
		expect(definitionValue(container, 'Traffic delay')).toHaveTextContent('+9 s');
		expect(definitionValue(container, 'Traffic delay')).toHaveTextContent('14 min total');
		expect(definitionValue(container, 'Observed')).toHaveTextContent('42 observed passes');
		expectInert(container);
	});

	it('renders close and record navigation controls when pinned for touch tap', () => {
		const ondismiss = vi.fn();
		const { container, getByRole } = render(MapHoverPeek, {
			props: {
				peek: {
					...recordPeek,
					action: { href: '/lines/24', label: 'Line Record' },
				},
				locale: 'en',
				pinned: true,
				ondismiss,
			},
		});

		const close = getByRole('button', { name: 'Close' });
		const link = getByRole('link', { name: 'Line Record' });
		expect(link).toHaveAttribute('href', '/lines/24');
		expect(container.querySelector('[data-pinned="true"]')).not.toBeNull();
		close.click();
		expect(ondismiss).toHaveBeenCalledOnce();
	});

	it('sums a vehicle up as the panel header, route tag, status, next stop and one alert line', () => {
		const { container } = render(MapHoverPeek, {
			props: { peek: { ...vehicleStale, alerts: [alert] }, locale: 'en' },
		});

		expect(container.querySelector('[data-slot="map-hover-category"]')).toHaveTextContent(
			'Vehicle',
		);
		expect(container.querySelector('h2')).toHaveTextContent('bus-24');
		const lede = container.querySelector('[data-slot="map-hover-lede"]')!;
		expect(lede).toHaveTextContent('Line 24');
		expect(lede).toHaveTextContent('Sherbrooke');
		expect(container).toHaveTextContent('No recent position');
		expect(container).toHaveTextContent('3 min');
		expect(definitionValue(container, 'Status')).toHaveTextContent('4 min late');
		expect(definitionValue(container, 'Next stop')).toHaveTextContent('Sherbrooke / Saint-Denis');
		expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual([
			'Status',
			'Next stop',
		]);
		// Trip and crowding stay in the panel; the glance does not repeat them.
		expect(container).not.toHaveTextContent('trip-secret');
		expect(container).not.toHaveTextContent('Standing');
		expect(container.querySelector('section[aria-label="Notices"]')).toHaveTextContent(
			'Route 24 is diverted.',
		);
		expectInert(container);
	});

	it('shows at most one alert line and counts the rest', () => {
		const second = { ...alert, id: 'alert-24-b', severity: 'critical' } as Alert;
		const third = { ...alert, id: 'alert-24-c' } as Alert;
		const { container } = render(MapHoverPeek, {
			props: { peek: { ...vehicleFresh, alerts: [second, alert, third] }, locale: 'fr' },
		});

		const lines = container.querySelectorAll('.map-peek-alert');
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveAttribute('data-severity', 'critical');
		expect(lines[0]?.querySelector('.map-peek-alerts-more')).toHaveTextContent('+2 de plus');
		expect(container.querySelector('.map-alerts h3')).toBeNull();
		expectInert(container);
	});

	it.each([
		{ delayMin: 0, status: 'on_time', want: 'On time', absence: false },
		{ delayMin: 4, status: 'late', want: '▲ 4 min late', absence: false },
		{
			delayMin: null,
			status: 'unknown',
			want: 'this detail is missing from the live data transitstats.ca has',
			absence: true,
		},
	] as const)(
		'merges vehicle delay $delayMin into the passive status fact',
		({ delayMin, status, want, absence }) => {
			const { container } = render(MapHoverPeek, {
				props: { peek: { ...vehicleFresh, delayMin, status }, locale: 'en' },
			});
			const statusValue = definitionValue(container, 'Status');

			expect(statusValue).toHaveTextContent(want);
			expect(statusValue.querySelector('[data-slot="absent-value"]') != null).toBe(absence);
			if (delayMin == null) expect(statusValue.textContent?.match(/Unknown/g)).toHaveLength(1);
			expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).not.toContain(
				'Delay',
			);
			expectInert(container);
		},
	);

	it('keeps unavailable and empty alert rails out of the transient peek', () => {
		for (const alerts of [null, []] as const) {
			const { container, unmount } = render(MapHoverPeek, {
				props: { peek: { ...vehicleFresh, alerts }, locale: 'en' },
			});
			expect(container).not.toHaveTextContent('Notices');
			expect(container).not.toHaveTextContent('Notices unavailable');
			expect(container).not.toHaveTextContent('No notices attached');
			expect(container.querySelector('.map-alerts')).toBeNull();
			unmount();
		}
	});

	it.each([
		['stm', 1, 'en'],
		['stm', 1, 'fr'],
		['octranspo', 0, 'en'],
		['octranspo', 0, 'fr'],
	] as const)('explains unpublished live data for %s in %s / %s', (provider, type, locale) => {
		testProvider.id = provider;
		const why = locale === 'en' ? 'No live data' : 'Aucune donnée en direct';
		const freshMetro: MapHoverPeekModel = {
			...vehicleFresh,
			route: { ...vehicleFresh.route!, type },
			delayMin: null,
			occupancy: null,
		};
		const { container } = render(MapHoverPeek, {
			props: { peek: freshMetro, locale },
		});

		expect(definitionValue(container, locale === 'en' ? 'Status' : 'État')).toHaveTextContent(why);
		expect(container).not.toHaveTextContent('Not reported');
	});

	it('renders stale null fields as not reporting', () => {
		const staleNulls: MapHoverPeekModel = {
			...vehicleStale,
			delayMin: null,
			occupancy: null,
		};
		const { container } = render(MapHoverPeek, {
			props: { peek: staleNulls, locale: 'en' },
		});

		expect(definitionValue(container, 'Status')).toHaveTextContent(/not reporting/i);
	});

	it('renders fresh non-metro null fields as not reported', () => {
		const freshBusNulls: MapHoverPeekModel = {
			...vehicleFresh,
			delayMin: null,
			occupancy: null,
		};
		const { container } = render(MapHoverPeek, {
			props: { peek: freshBusNulls, locale: 'en' },
		});

		expect(definitionValue(container, 'Status')).toHaveTextContent(
			'this detail is missing from the live data transitstats.ca has',
		);
	});

	it('renders route long name, direction, and visible-vehicle count', () => {
		const { container } = render(MapHoverPeek, {
			props: { peek: { ...route, directionLabel: 'East · toward Frontenac' }, locale: 'en' },
		});

		expect(container.querySelector('[data-slot="map-hover-category"]')).toHaveTextContent('Line');
		expect(container.querySelector('h2')).toHaveTextContent('24');
		expect(container.querySelector('[data-slot="map-hover-lede"]')).toHaveTextContent('Sherbrooke');
		expect(definitionValue(container, 'Live vehicles')).toHaveTextContent('2 vehicles visible');
		expect(definitionValue(container, 'Direction')).toHaveTextContent('East · toward Frontenac');
		expectInert(container);
	});

	it('marks inferred vehicle route copy and labels an unnamed stop honestly', () => {
		const inferredVehicle: MapHoverPeekModel = {
			...vehicleFresh,
			route: { id: '1', longName: null, type: 1, labelInferred: true },
		};
		const unnamedStop: MapHoverPeekModel = {
			kind: 'stop',
			id: 'stop-missing',
			title: 'Stop stop-missing',
			nameAbsent: true,
			code: null,
			vehicleCount: 0,
			departureCount: null,
			alerts: null,
		};

		const vehicleRender = render(MapHoverPeek, {
			props: { peek: inferredVehicle, locale: 'en' },
		});
		expect(vehicleRender.container).toHaveTextContent('Estimated');
		vehicleRender.unmount();

		const stopRender = render(MapHoverPeek, { props: { peek: unnamedStop, locale: 'en' } });
		expect(stopRender.container).toHaveTextContent('Stop stop-missing (name unavailable)');
	});

	it('labels an in-schedule next stop with an unnamed catalogue entry honestly', () => {
		const unnamedNextStop: MapHoverPeekModel = {
			...vehicleFresh,
			nextStop: { id: 'stop-unnamed', name: 'stop-unnamed', nameAbsent: true },
			nextStopAbsence: 'not-in-schedule' as const,
		};

		const { container } = render(MapHoverPeek, {
			props: { peek: unnamedNextStop, locale: 'en' },
		});

		expect(container).toHaveTextContent('Stop stop-unnamed (name unavailable)');
		expect(container).not.toHaveTextContent('Next stop unknown');
	});

	it.each([
		['en', 'Stop code', 'Approaching', '2 vehicles', 'Departures', '3 departures'],
		['fr', 'Code d’arrêt', 'En approche', '2 véhicules', 'Départs', '3 départs'],
	] as const)(
		'gives a stop its code, approaching vehicles and departures as separate rows in %s',
		(locale, codeTerm, approachingTerm, vehicles, departuresTerm, departures) => {
			const { container } = render(MapHoverPeek, { props: { peek: stop, locale } });

			expect(container.querySelector('h2')).toHaveTextContent('Sherbrooke / Saint-Denis');
			expect(definitionValue(container, codeTerm)).toHaveTextContent('202');
			expect(definitionValue(container, approachingTerm)).toHaveTextContent(vehicles);
			expect(definitionValue(container, departuresTerm)).toHaveTextContent(departures);
			expectInert(container);
		},
	);

	it('renders unavailable departures honestly instead of fabricating zero', () => {
		const { container } = render(MapHoverPeek, {
			props: { peek: { ...stop, departureCount: null }, locale: 'en' },
		});

		expect(container).toHaveTextContent('Live departures unavailable');
		expect(container).not.toHaveTextContent('0 departures');
		expectInert(container);
	});
});

it.each([
	['on_time', 1, 'On time (1 min behind)', 'À l’heure (1 min après l’horaire)'],
	['late', 4, '4 min late', '4 min de retard'],
	['early', -2, '2 min early', '2 min d’avance'],
	['unknown', 0, 'Delay unknown 0 min', 'Retard inconnu 0 min'],
] as const)('uses the live panel’s words for %s with delay %s', (status, delayMin, en, fr) => {
	for (const locale of ['en', 'fr'] as const) {
		const { container, unmount } = render(MapHoverPeek, {
			props: { peek: { ...vehicleFresh, status, delayMin }, locale },
		});
		const fact = definitionValue(container, locale === 'fr' ? 'État' : 'Status');
		expect(fact).toHaveTextContent(locale === 'fr' ? fr : en);
		expect(fact.querySelector('.peek-status')).toHaveAttribute('data-status', status);
		expectInert(container);
		unmount();
	}
});

it.each([
	['stm', 1, 'en'],
	['stm', 1, 'fr'],
	['octranspo', 0, 'en'],
	['octranspo', 0, 'fr'],
] as const)('explains an empty declared line for %s type %s in %s', (provider, type, locale) => {
	testProvider.id = provider;
	const peek: MapHoverPeekModel = { ...route, type, visibleVehicleCount: 0 };
	const { container } = render(MapHoverPeek, { props: { peek, locale } });
	expect(container).toHaveTextContent(locale === 'en' ? 'No live data' : 'Aucune donnée en direct');
});

it.each(['en', 'fr'] as const)(
	'labels an untripped vehicle without punctuality in %s',
	(locale) => {
		const view = render(MapHoverPeek, { peek: { ...vehicleFresh, tripId: null }, locale });
		const status = definitionValue(view.container, locale === 'en' ? 'Status' : 'État');
		expect(status).toHaveTextContent(locale === 'en' ? 'Out of service' : 'Hors service');
		expect(status).not.toHaveTextContent(STATUS_LABELS[locale].late);
		expect(status.querySelector('.map-peek-delay')).toBeNull();
	},
);
