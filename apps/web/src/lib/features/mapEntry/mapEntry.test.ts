import { describe, expect, it } from 'vitest';
import { mapEntry, type MapEntryPage, type MapEntrySubject } from './mapEntry.ts';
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

	it('stays without a picture, and is absent without a city', () => {
		expect(mapEntry(network, 'live', { ...page, picture: null })).toMatchObject({ picture: null });
		expect(mapEntry(network, 'live', { ...page, city: '' })).toBeNull();
	});
});

describe('the door to one stop', () => {
	const stop = { kind: 'stop', id: 'S/1', code: '55289', types: [3], live: true } as const;
	const onStop = { ...page, placement: 'stop' } as const;

	it.each([
		['en', 'record', 'Stop 55289 on the Record map', 'This stop on the Record map'],
		['en', 'live', 'Stop 55289 on the live map', 'This stop on the live map'],
		['fr', 'record', 'Arrêt 55289 sur la carte du bilan', 'Cet arrêt sur la carte du bilan'],
		['fr', 'live', 'Arrêt 55289 sur la carte en direct', 'Cet arrêt sur la carte en direct'],
	] as const)('names it by the code on its sign (%s, %s)', (locale, view, title, unnamed) => {
		const opened = (code: string | null) =>
			mapEntry({ ...stop, code }, view, { ...onStop, locale })!;
		expect(opened('55289').door).toMatchObject({ title, view });
		expect(opened(null).door.title).toBe(unnamed);
		const { pathname, searchParams } = address(opened('55289').door.href);
		expect(pathname).toBe(locale === 'fr' ? '/fr/map' : '/map');
		expect(Object.fromEntries(searchParams)).toEqual({
			provider: 'fixture_city',
			frameMode: view,
			recordFrom: '2026-11-08',
			recordTo: '2026-11-14',
			day_type: 'weekday',
			time_band: 'am_peak',
			route_type: '3',
			...(view === 'record' ? { mapLayer: 'stops' } : {}),
			focus: 'stop:S/1',
		});
	});

	it('drops a vehicle type that would hide some of the stop’s lines', () => {
		for (const types of [[1], [3, 1], [3, null], []]) {
			const { door } = mapEntry({ ...stop, types }, 'record', onStop)!;
			expect(address(door.href).searchParams.has('route_type')).toBe(false);
		}
	});

	it('is ringed at the centre of its picture', () => {
		const framed = { ...picture, frame: { fx: 0.5, fy: 0.25, a: 281, b: 281 } };
		expect(mapEntry(stop, 'record', { ...onStop, picture: framed })?.picture).toEqual({
			...framed,
			drawing: { ring: [195, 211] },
		});
		expect(mapEntry(stop, 'record', { ...onStop, picture: null })?.picture).toBeNull();
	});

	it('is closed on the live map when the agency publishes nothing live for the stop', () => {
		expect(mapEntry({ ...stop, live: false }, 'live', onStop)).toBeNull();
		expect(mapEntry({ ...stop, live: false }, 'record', onStop)).not.toBeNull();
	});
});

describe('the door to one line', () => {
	const line = {
		kind: 'line',
		id: 'route-51',
		name: { number: '51', label: '51 · Main' },
		types: [3],
		live: true,
	} as const;
	const onLine = { ...page, placement: 'line' } as const;
	const opened = (href: string) => Object.fromEntries(address(href).searchParams);
	const kept = {
		provider: 'fixture_city',
		recordFrom: '2026-11-08',
		recordTo: '2026-11-14',
		day_type: 'weekday',
		time_band: 'am_peak',
	};

	it.each([
		['en', 'record', 'Line 51 on the Record map', 'Harbour on the Record map'],
		['en', 'live', 'Line 51 on the live map', 'Harbour on the live map'],
		['fr', 'record', 'Ligne 51 sur la carte du bilan', 'Harbour sur la carte du bilan'],
		['fr', 'live', 'Ligne 51 sur la carte en direct', 'Harbour sur la carte en direct'],
	] as const)('names it by its number, or by its name (%s, %s)', (locale, view, title, named) => {
		const door = (subject: MapEntrySubject) => mapEntry(subject, view, { ...onLine, locale })!.door;
		expect(door(line).title).toBe(title);
		expect(door({ ...line, name: { number: null, label: 'Harbour' } }).title).toBe(named);
	});

	it('opens the line’s vehicles, or the late stops of the way the page reads', () => {
		expect(opened(mapEntry(line, 'live', onLine)!.door.href)).toEqual({
			...kept,
			frameMode: 'live',
			route_type: '3',
			line: 'route-51',
		});
		const record = { ...kept, frameMode: 'record', mapLayer: 'stops', recordLine: 'route-51' };
		expect(opened(mapEntry({ ...line, types: [1] }, 'record', onLine)!.door.href)).toEqual(record);
		const oneWay = { ...line, types: [1], direction: '0' };
		expect(opened(mapEntry(oneWay, 'record', onLine)!.door.href)).toEqual({
			...record,
			recordDirection: '0',
		});
	});
});
