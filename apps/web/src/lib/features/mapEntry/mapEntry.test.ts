import { describe, expect, it } from 'vitest';
import { mapEntry, type MapEntryPage } from './mapEntry.ts';
import { WHOLE_POSTER } from './posterProjection.ts';

const source = new URL(
	'https://transit.test/?provider=fixture_city&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14&day_type=weekday&time_band=am_peak&route_type=3',
);
const picture = {
	posters: { light: '/map/light.avif', dark: '/map/dark.avif' },
	frame: WHOLE_POSTER,
};
const page = {
	locale: 'en',
	city: 'fixture_city',
	source,
	placement: 'overview',
	realTime: true,
	hasRecord: true,
	picture,
} satisfies MapEntryPage;
const network = { kind: 'network' } as const;
const address = (href: string) => new URL(href, source);

describe('the door to the whole city', () => {
	it.each([
		['en', 'record', 'Open the Record map', 'Where service ran late'],
		['en', 'live', 'Open the live map', 'Where vehicles are'],
		['fr', 'record', 'Ouvrir la carte du bilan', 'Où le service a été en retard'],
		['fr', 'live', 'Ouvrir la carte en direct', 'Où sont les véhicules'],
	] as const)('opens the page’s own view (%s, %s)', (locale, view, title, staticLine) => {
		const entry = mapEntry(network, view, { ...page, locale })!;
		expect(entry).toMatchObject({
			door: { view, title, staticLine },
			placement: 'overview',
			picture,
		});
	});

	it.each(['live', 'record'] as const)(
		'names its view and keeps the page’s dates and filters (%s)',
		(view) => {
			const { door } = mapEntry(network, view, { ...page, locale: 'fr' })!;
			const { pathname, searchParams } = address(door.href);
			expect(pathname).toBe('/fr/map');
			expect(Object.fromEntries(searchParams)).toEqual({
				provider: 'fixture_city',
				frameMode: view,
				recordFrom: '2026-11-08',
				recordTo: '2026-11-14',
				day_type: 'weekday',
				time_band: 'am_peak',
				route_type: '3',
			});
		},
	);

	it('opens the live map before the first day of record, in either view', () => {
		for (const view of ['live', 'record'] as const) {
			const { door } = mapEntry(network, view, { ...page, hasRecord: false })!;
			expect(door).toMatchObject({ view: 'live', staticLine: 'Where vehicles are' });
			expect(address(door.href).searchParams.get('frameMode')).toBe('live');
		}
	});

	it('treats omitted hasRecord as recorded and ignores it in live view', () => {
		const { hasRecord: _, ...withoutHasRecord } = page;
		expect(mapEntry(network, 'live', withoutHasRecord)?.door.view).toBe('live');
		expect(mapEntry(network, 'record', withoutHasRecord)?.door.view).toBe('record');
	});

	it('is absent when realTime is false, in either view', () => {
		for (const view of ['live', 'record'] as const) {
			expect(mapEntry(network, view, { ...page, realTime: false })).toBeNull();
			expect(mapEntry(network, view, { ...page, realTime: false, hasRecord: false })).toBeNull();
		}
	});

	it('stays without a picture, and is absent without a city', () => {
		expect(mapEntry(network, 'live', { ...page, picture: null })).toMatchObject({ picture: null });
		expect(mapEntry(network, 'live', { ...page, city: '' })).toBeNull();
	});
});
