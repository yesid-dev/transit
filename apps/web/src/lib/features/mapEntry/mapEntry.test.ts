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
	hasRecord: true,
	picture,
} satisfies MapEntryPage;
const network = { kind: 'network' } as const;
const address = (href: string) => new URL(href, source);

describe('the doors to the whole city', () => {
	it.each([
		['en', 'record', 'Open the Record map', 'Where service ran late', 'Open the live map'],
		['en', 'live', 'Open the live map', 'Where vehicles are', 'Open the Record map'],
		[
			'fr',
			'record',
			'Ouvrir la carte du bilan',
			'Où le service a été en retard',
			'Ouvrir la carte en direct',
		],
		[
			'fr',
			'live',
			'Ouvrir la carte en direct',
			'Où sont les véhicules',
			'Ouvrir la carte du bilan',
		],
	] as const)('open the page’s own view first (%s, %s)', (locale, view, first, line, second) => {
		const entry = mapEntry(network, view, { ...page, locale })!;
		expect(entry.doors.map((door) => door?.title)).toEqual([first, second]);
		expect(entry.doors[0].staticLine).toBe(line);
		expect(entry.doors[1]?.staticLine).toBeUndefined();
		expect(entry).toMatchObject({ placement: 'overview', picture });
	});

	it.each(['live', 'record'] as const)(
		'name their view and keep the page’s dates and filters (%s)',
		(view) => {
			const { doors } = mapEntry(network, view, { ...page, locale: 'fr' })!;
			for (const door of doors) {
				const { pathname, searchParams } = address(door!.href);
				expect(pathname).toBe('/fr/map');
				expect(Object.fromEntries(searchParams)).toEqual({
					provider: 'fixture_city',
					frameMode: door!.view,
					recordFrom: '2026-11-08',
					recordTo: '2026-11-14',
					day_type: 'weekday',
					time_band: 'am_peak',
					route_type: '3',
				});
			}
		},
	);

	it('open only the live map before the first day of record, in either view', () => {
		for (const view of ['live', 'record'] as const) {
			const { doors } = mapEntry(network, view, { ...page, hasRecord: false })!;
			expect(doors).toHaveLength(1);
			expect(doors[0]).toMatchObject({ view: 'live', staticLine: 'Where vehicles are' });
			expect(address(doors[0].href).searchParams.get('frameMode')).toBe('live');
		}
	});

	it('stay without a picture, and are absent without a city', () => {
		expect(mapEntry(network, 'live', { ...page, picture: null })).toMatchObject({ picture: null });
		expect(mapEntry(network, 'live', { ...page, city: '' })).toBeNull();
	});
});
