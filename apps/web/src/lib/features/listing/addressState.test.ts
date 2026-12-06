import { describe, expect, it } from 'vitest';
import {
	clearFleetHref,
	clearLinesQueryHref,
	clearStopsHref,
	fleetPageSize,
	fleetView,
	listingHref,
	readLineQuery,
	stopListingView,
	stopPageSize,
	writeFleetUrl,
	writeLinesQueryUrl,
	writeLinesSortUrl,
	writeStopsUrl,
} from './addressState.ts';

describe('Vehicle fleet listing address state', () => {
	const recordBase = new URL(
		'https://transit.test/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07',
	);
	const liveBase = new URL('https://transit.test/fr/vehicles?provider=fixture-city&frameMode=live');

	it('reads query, line, reporting and shown with safe defaults', () => {
		expect(fleetView(new URLSearchParams())).toEqual({
			query: '',
			line: '',
			reporting: null,
			shown: fleetPageSize,
		});
		expect(
			fleetView(new URLSearchParams('q=%20%2040061%20&route=24&reporting=silent&shown=40')),
		).toEqual({
			query: '40061',
			line: '24',
			reporting: 'silent',
			shown: 40,
		});
		expect(fleetView(new URLSearchParams('reporting=invalid&shown=5'))).toEqual({
			query: '',
			line: '',
			reporting: null,
			shown: fleetPageSize,
		});
	});

	it.each([
		[
			'empty record state',
			recordBase,
			false,
			{ query: '', filter: null, shown: fleetPageSize },
			'/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07',
		],
		[
			'query alone (record)',
			recordBase,
			false,
			{ query: '  40061  ', filter: null },
			'/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&q=40061',
		],
		[
			'reporting filter alone (record)',
			recordBase,
			false,
			{ query: '', filter: 'reported' },
			'/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&reporting=reported',
		],
		[
			'shown alone (record)',
			recordBase,
			false,
			{ query: '', filter: null, shown: 40 },
			'/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&shown=40',
		],
		[
			'all filters together (record)',
			recordBase,
			false,
			{ query: '40061', filter: 'silent', shown: 60 },
			'/vehicles?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&q=40061&reporting=silent&shown=60',
		],
		[
			'route filter alone (live)',
			liveBase,
			true,
			{ query: '', filter: '24' },
			'/fr/vehicles?provider=fixture-city&frameMode=live&route=24',
		],
		[
			'all filters together (live)',
			liveBase,
			true,
			{ query: '400', filter: '24', shown: 40 },
			'/fr/vehicles?provider=fixture-city&frameMode=live&q=400&route=24&shown=40',
		],
	] as const)('produces byte-identical URL for %s', (_name, base, liveMode, state, expected) => {
		expect(listingHref(writeFleetUrl(base, state, liveMode))).toBe(expected);
	});

	it('clears all fleet listing parameters while keeping frame parameters', () => {
		const filtered = new URL(
			'https://transit.test/vehicles?provider=fixture-city&frameMode=record&q=400&route=24&reporting=silent&shown=40&route_type=3',
		);
		expect(clearFleetHref(filtered, false)).toBe(
			'/vehicles?provider=fixture-city&frameMode=record&route_type=3',
		);
		expect(clearFleetHref(filtered, true)).toBe(
			'/vehicles?provider=fixture-city&frameMode=record&route_type=3',
		);
	});
});

describe('Stops index listing address state', () => {
	const base = new URL(
		'https://transit.test/stops?provider=fixture-city&frameMode=record&route_type=3',
	);

	it('reads query with collapsed whitespace, first route and shown', () => {
		expect(stopListingView(new URLSearchParams())).toEqual({
			query: '',
			route: null,
			shown: stopPageSize,
		});
		expect(stopListingView(new URLSearchParams('q=Laurier%09%201&route=L51,L80&shown=45'))).toEqual(
			{
				query: 'Laurier 1',
				route: 'L51',
				shown: 45,
			},
		);
		expect(stopListingView(new URLSearchParams('shown=10'))).toEqual({
			query: '',
			route: null,
			shown: stopPageSize,
		});
	});

	it.each([
		[
			'empty state',
			base,
			{ query: '', route: null, shown: stopPageSize },
			'/stops?provider=fixture-city&frameMode=record&route_type=3',
		],
		[
			'query alone',
			base,
			{ query: '  Laurier  ', route: null },
			'/stops?provider=fixture-city&frameMode=record&route_type=3&q=Laurier',
		],
		[
			'route alone',
			base,
			{ query: '', route: 'L51' },
			'/stops?provider=fixture-city&frameMode=record&route_type=3&route=L51',
		],
		[
			'shown alone',
			base,
			{ query: '', route: null, shown: 40 },
			'/stops?provider=fixture-city&frameMode=record&route_type=3&shown=40',
		],
		[
			'all filters together',
			base,
			{ query: 'Laurier', route: 'L51', shown: 40 },
			'/stops?provider=fixture-city&frameMode=record&route_type=3&q=Laurier&route=L51&shown=40',
		],
	] as const)('produces byte-identical URL for %s', (_name, url, state, expected) => {
		expect(listingHref(writeStopsUrl(url, state))).toBe(expected);
	});

	it('clears listing and legacy stop/sort parameters while keeping frame parameters', () => {
		const filtered = new URL(
			'https://transit.test/fr/stops?provider=fixture-city&q=Laurier&route=L51&shown=40&stop=S1&sort=name&route_type=3',
		);
		expect(clearStopsHref(filtered)).toBe('/fr/stops?provider=fixture-city&route_type=3');
	});
});

describe('Lines record and schedule finder address state', () => {
	const recordBase = new URL(
		'https://transit.test/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07',
	);
	const scheduleBase = new URL(
		'https://transit.test/fr/lines?provider=fixture-city&frameMode=record',
	);

	it('reads trimmed query clamped to 80 characters', () => {
		expect(readLineQuery(new URLSearchParams('q=%20%2051%20'))).toBe('51');
		expect(readLineQuery(new URLSearchParams(''))).toBe('');
		expect(readLineQuery(new URLSearchParams(`q=${'a'.repeat(100)}`))).toHaveLength(80);
	});

	it.each([
		[
			'empty record finder query',
			recordBase,
			'',
			'/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07',
		],
		[
			'record finder query alone',
			recordBase,
			'  51  ',
			'/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&q=51',
		],
		[
			'record finder query updated in place before sort',
			new URL('https://transit.test/lines?provider=fixture-city&q=51&sort=onTime&direction=asc'),
			'24',
			'/lines?provider=fixture-city&q=24&sort=onTime&direction=asc',
		],
		[
			'schedule finder query alone',
			scheduleBase,
			'queen',
			'/fr/lines?provider=fixture-city&frameMode=record&q=queen',
		],
	] as const)('produces byte-identical query URL for %s', (_name, url, query, expected) => {
		expect(listingHref(writeLinesQueryUrl(url, query))).toBe(expected);
	});

	it('writes sort and direction and clears query without dropping sort or frame parameters', () => {
		const sorted = writeLinesSortUrl(recordBase, { key: 'late', direction: 'desc' });
		expect(listingHref(sorted)).toBe(
			'/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&sort=late&direction=desc',
		);
		const both = writeLinesQueryUrl(sorted, '51');
		expect(listingHref(both)).toBe(
			'/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&sort=late&direction=desc&q=51',
		);
		expect(clearLinesQueryHref(both)).toBe(
			'/lines?provider=fixture-city&frameMode=record&recordFrom=2026-11-01&recordTo=2026-11-07&sort=late&direction=desc',
		);
		expect(
			clearLinesQueryHref(
				new URL('https://transit.test/fr/lines?provider=fixture-city&frameMode=record&q=queen'),
			),
		).toBe('/fr/lines?provider=fixture-city&frameMode=record');
	});
});
