import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import { isoUtc } from '#lib/schemas/types.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import MapDetailOverlay from './MapDetailOverlay.svelte';
import MapLinePicker from './MapLinePicker.svelte';
import type { MapSelectionDetail } from './mapSelectionSession.svelte';

const utc = (value: string) => isoUtc().parse(value);

const cornwallRoutes: RouteIndexEntry[] = [
	{ id: 'PITT', short: '1', long: '1-PITT', type: 3 },
	{ id: 'CS-EAST', short: '61', long: 'COMMUNITY SERVICE EAST', type: 3 },
	{ id: 'CS-WEST', short: '61', long: 'COMMUNITY SERVICE WEST', type: 3 },
];

const edmontonRoutes: RouteIndexEntry[] = [
	{ id: '4', short: '4', long: 'Capilano - Lewis Farms', type: 3 },
	{ id: '610', short: '610', long: "O'Leary - Lago Lindo", type: 3 },
	{ id: 'F610', short: '610', long: 'Westpark', type: 3 },
	{ id: '611', short: '611', long: 'Cardinal Leger - Lago Lindo', type: 3 },
	{ id: 'F611', short: '611', long: 'Downtown', type: 3 },
];

const lavalRoutes: RouteIndexEntry[] = [
	{ id: '31N', short: '31', long: 'Auteuil', type: 3 },
	{ id: '31S', short: '31', long: 'Métro Cartier', type: 3 },
	{ id: '713N', short: '713', long: 'Station Sainte-Dorothée', type: 3 },
	{ id: '713S', short: '713', long: 'Métro Côte-Vertu', type: 3 },
	{ id: '331S', short: '331', long: 'Métro Henri-Bourassa', type: 3 },
];

function directoryContext(routes: readonly RouteIndexEntry[], locale: 'en' | 'fr') {
	const directory = createLineDirectory(routes, {
		line: (id) => routeNameFallback(id, locale),
		locale,
	});
	return {
		directory,
		context: new Map<symbol, unknown>([[Symbol.for('transit.line-directory'), () => directory]]),
	};
}

function renderRouteOverlay(
	city: string,
	locale: 'en' | 'fr',
	routes: readonly RouteIndexEntry[],
	entry: RouteIndexEntry,
	withContext = true,
) {
	const detail: MapSelectionDetail = {
		kind: 'route',
		id: entry.id,
		title: entry.short,
		route: {
			id: entry.id,
			long: entry.long ?? null,
			type: entry.type ?? 3,
			generated_utc: utc('2027-01-09T13:00:00Z'),
		},
		direction: null,
		directions: [],
		vehicles: [],
		alerts: null,
	};
	const { directory, context } = directoryContext(routes, locale);
	const view = render(MapDetailOverlay, {
		props: {
			detail,
			selectionKind: 'route',
			routesIndex: routes,
			nextStopFeedGap: null,
			locale,
			timeZone: 'America/Toronto',
			url: new URL(`https://transitstats.ca/${locale === 'fr' ? 'fr/' : ''}map?provider=${city}`),
			city,
			provider: null,
			vehiclesInView: 1,
			notReporting: false,
			detailLineId: entry.id,
			chosenTrip: undefined,
			tripOptions: [],
			onclose: vi.fn(),
			onchoose: vi.fn(),
		},
		...(withContext ? { context } : {}),
	});
	return { ...view, directory };
}

function renderPicker(
	locale: 'en' | 'fr',
	routes: readonly RouteIndexEntry[],
	value: string,
	withContext = true,
) {
	const { context } = directoryContext(routes, locale);
	const view = render(MapLinePicker, {
		props: {
			routes,
			locale,
			label: 'Line',
			placeholder: 'Choose a line',
			value,
			onchange: vi.fn(),
		},
		...(withContext ? { context } : {}),
	});
	return view.container.querySelector('input') as HTMLInputElement;
}

afterEach(() => cleanup());

describe('map line titles and picker labels for shared short codes', () => {
	it('formats Cornwall shared route names in readable title case matching lineName', () => {
		const east = renderRouteOverlay('cornwall', 'en', cornwallRoutes, cornwallRoutes[1]!);
		expect(east.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'61 · Community Service East',
		);
		expect(east.container.querySelector('.detail-identity-title')).toHaveTextContent(
			east.directory.name('CS-EAST').label,
		);
		expect(east.container.textContent).not.toContain('COMMUNITY SERVICE EAST');
		expect(renderPicker('en', cornwallRoutes, 'CS-EAST').value).toBe('61 · Community Service East');
		cleanup();

		const west = renderRouteOverlay('cornwall', 'en', cornwallRoutes, cornwallRoutes[2]!);
		expect(west.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'61 · Community Service West',
		);
		cleanup();

		const standalone = renderRouteOverlay(
			'cornwall',
			'en',
			cornwallRoutes,
			cornwallRoutes[1]!,
			false,
		);
		expect(standalone.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'61 · Community Service East',
		);
		cleanup();

		const single = renderRouteOverlay('cornwall', 'en', cornwallRoutes, cornwallRoutes[0]!);
		expect(single.container.querySelector('.detail-identity-title')).toHaveTextContent('1');
		expect(renderPicker('en', cornwallRoutes, 'PITT').value).toBe('1');
	});

	it('formats Edmonton shared route names with typographic punctuation matching lineName', () => {
		const main610 = renderRouteOverlay('edmonton', 'en', edmontonRoutes, edmontonRoutes[1]!);
		expect(main610.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'610 · O’Leary - Lago Lindo',
		);
		expect(main610.container.querySelector('.detail-identity-title')).toHaveTextContent(
			main610.directory.name('610').label,
		);
		expect(renderPicker('en', edmontonRoutes, '610').value).toBe('610 · O’Leary - Lago Lindo');
		cleanup();

		const westpark = renderRouteOverlay('edmonton', 'en', edmontonRoutes, edmontonRoutes[2]!);
		expect(westpark.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'610 · Westpark',
		);
		expect(renderPicker('en', edmontonRoutes, 'F610').value).toBe('610 · Westpark');
		cleanup();

		const downtown = renderRouteOverlay('edmonton', 'en', edmontonRoutes, edmontonRoutes[4]!);
		expect(downtown.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'611 · Downtown',
		);
		cleanup();

		const single = renderRouteOverlay('edmonton', 'en', edmontonRoutes, edmontonRoutes[0]!);
		expect(single.container.querySelector('.detail-identity-title')).toHaveTextContent('4');
	});

	it('keeps Laval directional route names clear and leaves single-id routes short', () => {
		const north31 = renderRouteOverlay('stl', 'fr', lavalRoutes, lavalRoutes[0]!);
		expect(north31.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'31 · Auteuil',
		);
		expect(north31.container.querySelector('.detail-identity-title')).toHaveTextContent(
			north31.directory.name('31N').label,
		);
		expect(renderPicker('fr', lavalRoutes, '31S').value).toBe('31 · Métro Cartier');
		cleanup();

		const north713 = renderRouteOverlay('stl', 'fr', lavalRoutes, lavalRoutes[2]!);
		expect(north713.container.querySelector('.detail-identity-title')).toHaveTextContent(
			'713 · Station Sainte-Dorothée',
		);
		cleanup();

		const single = renderRouteOverlay('stl', 'fr', lavalRoutes, lavalRoutes[4]!);
		expect(single.container.querySelector('.detail-identity-title')).toHaveTextContent('331');
		expect(renderPicker('fr', lavalRoutes, '331S').value).toBe('331');
	});
});
