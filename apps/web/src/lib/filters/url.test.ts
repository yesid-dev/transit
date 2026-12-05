import { describe, it, expect } from 'vitest';
import { FILTER_SEARCH_PARAM_KEYS, fromSearchParams, toSearchParams } from './url';
import { isEmptyFilterState } from './state';
import type { FilterState } from './state';

const sp = (q: string) => new URLSearchParams(q);
const round = (q: string) => toSearchParams(fromSearchParams(sp(q))).toString();

describe('lossless opaque ID query encoding', () => {
	it.each([
		['route', 'routes'],
		['stop', 'stops'],
		['trip', 'trips'],
		['vehicle', 'vehicles'],
	] as const)(
		'round-trips literal delimiters, percent text and whitespace in %s IDs',
		(key, field) => {
			const state = fromSearchParams(sp(''));
			const ids = ['branch,platform', 'literal%2C', 'é/中', ' edge '];
			for (const id of ids) state[field].add(id);
			const encoded = toSearchParams(state);
			expect(encoded.get('id_format')).toBe('repeat');
			expect(encoded.getAll(key)).toEqual([...ids].sort());
			expect([...fromSearchParams(new URLSearchParams(encoded.toString()))[field]].sort()).toEqual(
				[...ids].sort(),
			);
		},
	);

	it('keeps legacy comma-list links and ordinary canonical output unchanged', () => {
		const state = fromSearchParams(sp('route=55,24&status=late'));
		expect([...state.routes]).toEqual(['55', '24']);
		expect(toSearchParams(state).toString()).toBe('route=24%2C55&status=late');
		expect(toSearchParams(state).has('id_format')).toBe(false);
	});

	it('drops the encoding marker when the remaining IDs fit the legacy representation', () => {
		const state = fromSearchParams(sp('id_format=repeat&route=branch%2Cplatform&route=24'));
		state.routes.delete('branch,platform');
		expect(toSearchParams(state).toString()).toBe('route=24');
	});
});

describe('filter URL key inventory', () => {
	it('exports every canonical filter key in an immutable order', () => {
		expect(FILTER_SEARCH_PARAM_KEYS).toEqual([
			'id_format',
			'out_of_service',
			'route',
			'stop',
			'trip',
			'vehicle',
			'status',
			'occupancy',
			'entity',
			'alert',
			'grain',
			'from',
			'to',
			'date',
			'severity',
			'vehicleType',
			'mapDirection',
			'route_type',
		]);
		expect(Object.isFrozen(FILTER_SEARCH_PARAM_KEYS)).toBe(true);
	});
});

describe('fromSearchParams: parsing and self-healing', () => {
	it('round-trips the map view with multiple lines, vehicle type, and direction', () => {
		const state = fromSearchParams(sp('route=51,24&route_type=0&mapDirection=1'));
		expect(state.mapReadings).toEqual({
			vehicleType: 0,
			direction: 1,
		});
		expect(toSearchParams(state).toString()).toBe('route=24%2C51&route_type=0&mapDirection=1');
		expect(fromSearchParams(sp('vehicleType=-1&mapDirection=2')).mapReadings).toBeUndefined();
	});

	it('reads an older vehicleType link and writes the rail Mode’s route_type', () => {
		const state = fromSearchParams(sp('route=24&vehicleType=3'));
		expect(state.mapReadings).toEqual({ vehicleType: 3, direction: undefined });
		expect(toSearchParams(state).toString()).toBe('route=24&route_type=3');
		// route_type wins over a stale vehicleType.
		expect(fromSearchParams(sp('vehicleType=3&route_type=1')).mapReadings?.vehicleType).toBe(1);
	});

	it('collects comma-joined id sets, deduped', () => {
		const s = fromSearchParams(sp('route=10,80,10,165'));
		expect([...s.routes].sort()).toEqual(['10', '165', '80']);
	});

	it('collects repeated keys (route=10&route=80) the same as comma form', () => {
		const s = fromSearchParams(sp('route=10&route=80&route=10'));
		expect([...s.routes].sort()).toEqual(['10', '80']);
	});

	it('parses all four id-set families to their state fields', () => {
		const s = fromSearchParams(sp('route=10&stop=ABC&trip=T1&vehicle=40061'));
		expect([...s.routes]).toEqual(['10']);
		expect([...s.stops]).toEqual(['ABC']);
		expect([...s.trips]).toEqual(['T1']);
		expect([...s.vehicles]).toEqual(['40061']);
	});

	it('drops blank tokens (?route=  and 10,,80) instead of inserting empties', () => {
		const s = fromSearchParams(sp('route=10,,80&stop='));
		expect([...s.routes].sort()).toEqual(['10', '80']);
		expect(s.stops.size).toBe(0);
	});

	it('drops invalid status enum values, keeps the valid ones', () => {
		const s = fromSearchParams(sp('status=bogus,late'));
		expect(s.status).toEqual(['late']);
	});

	it('leaves an all-invalid enum field absent (not an empty array)', () => {
		const s = fromSearchParams(sp('status=nope,never&occupancy=overflowing'));
		expect(s.status).toBeUndefined();
		expect(s.occupancy).toBeUndefined();
	});

	it('drops occupancy junk, keeps valid bands', () => {
		const s = fromSearchParams(sp('occupancy=full,bursting,empty'));
		expect(s.occupancy).toEqual(['full', 'empty']);
	});

	it('drops entity junk, keeps valid shape/entity filters, and decodes legacy bus alias', () => {
		expect(fromSearchParams(sp('entity=vehicle,bogus,stop,vehicle')).entities).toEqual([
			'vehicle',
			'stop',
		]);
		const legacy = fromSearchParams(sp('entity=bus,bogus,stop,bus'));
		expect(legacy.entities).toEqual(['vehicle', 'stop']);
		expect(toSearchParams(legacy).toString()).toBe('entity=vehicle%2Cstop');
	});

	it('round-trips both markers hidden separately from the default', () => {
		const hidden = fromSearchParams(sp('entity=none'));
		expect(hidden.entities).toEqual([]);
		expect(isEmptyFilterState(hidden)).toBe(false);
		expect(toSearchParams(hidden).toString()).toBe('entity=none');
		expect(fromSearchParams(sp('entity=')).entities).toBeUndefined();
		expect(fromSearchParams(sp('entity=garbage')).entities).toBeUndefined();
	});

	it('drops alert junk, keeps valid alert entity filters', () => {
		const s = fromSearchParams(sp('alert=has_alert,bogus,has_alert'));
		expect(s.alerts).toEqual(['has_alert']);
	});

	it('keeps grain only when it is a valid Grain', () => {
		expect(fromSearchParams(sp('grain=week')).grain).toBe('week');
		expect(fromSearchParams(sp('grain=decade')).grain).toBeUndefined();
	});

	it('parses a complete ?from&?to pair into a {from,to} window', () => {
		expect(fromSearchParams(sp('from=2026-06-01&to=2026-06-14')).window).toEqual({
			from: '2026-06-01',
			to: '2026-06-14',
		});
	});

	it('parses a single-day pick (from==to) as a one-day window', () => {
		expect(fromSearchParams(sp('from=2026-06-14&to=2026-06-14')).window).toEqual({
			from: '2026-06-14',
			to: '2026-06-14',
		});
	});

	it('normalizes an inverted from>to pair so the stored window reads from<=to', () => {
		expect(fromSearchParams(sp('from=2026-06-14&to=2026-06-01')).window).toEqual({
			from: '2026-06-01',
			to: '2026-06-14',
		});
	});

	it('drops a half window (only ?from or only ?to)', () => {
		expect(fromSearchParams(sp('from=2026-06-01')).window).toBeUndefined();
		expect(fromSearchParams(sp('to=2026-06-14')).window).toBeUndefined();
	});

	it('drops a malformed bound (not YYYY-MM-DD)', () => {
		expect(fromSearchParams(sp('from=yesterday&to=2026-06-14')).window).toBeUndefined();
		expect(fromSearchParams(sp('from=2026-6-1&to=2026-06-14')).window).toBeUndefined();
	});

	it('parses a valid ISO ?date', () => {
		expect(fromSearchParams(sp('date=2026-06-16')).date).toBe('2026-06-16');
	});

	it('drops a malformed ?date (not YYYY-MM-DD)', () => {
		expect(fromSearchParams(sp('date=yesterday')).date).toBeUndefined();
		expect(fromSearchParams(sp('date=2026-6-1')).date).toBeUndefined();
		expect(fromSearchParams(sp('date=')).date).toBeUndefined();
	});

	it('keeps ?date orthogonal to the ?from/?to window pair', () => {
		const s = fromSearchParams(sp('date=2026-06-16&from=2026-06-01&to=2026-06-14'));
		expect(s.date).toBe('2026-06-16');
		expect(s.window).toEqual({ from: '2026-06-01', to: '2026-06-14' });
		expect(fromSearchParams(sp('date=2026-06-16')).window).toBeUndefined();
	});

	it('parses alert severity and self-heals junk', () => {
		expect(fromSearchParams(sp('severity=critical')).alertSeverity).toBe('critical');
		expect(fromSearchParams(sp('severity=watch')).alertSeverity).toBe('watch');
		expect(fromSearchParams(sp('severity=apocalyptic')).alertSeverity).toBeUndefined();
	});

	it('round-trips alert severity alongside ?route/?stop/?from/?to (fixed point)', () => {
		const q = 'route=24&stop=52458&from=2026-06-01&to=2026-06-14&severity=high';
		expect(round(q)).toBe(round(round(q)));
		const s = fromSearchParams(sp(q));
		expect([...s.routes]).toEqual(['24']);
		expect([...s.stops]).toEqual(['52458']);
		expect(s.window).toEqual({ from: '2026-06-01', to: '2026-06-14' });
		expect(s.alertSeverity).toBe('high');
	});

	it('ignores unknown query keys', () => {
		const s = fromSearchParams(sp('utm_source=newsletter&route=10'));
		expect([...s.routes]).toEqual(['10']);
	});
});

describe('toSearchParams: canonical wire format', () => {
	it('sorts and comma-joins sets and omits empty fields', () => {
		const s: FilterState = {
			routes: new Set(['80', '10', '165']),
			stops: new Set(),
			trips: new Set(),
			vehicles: new Set(),
			status: ['late', 'unknown'],
		};
		expect(toSearchParams(s).toString()).toBe('route=10%2C165%2C80&status=late%2Cunknown');
	});

	it('emits keys in the stable contract order', () => {
		const s: FilterState = {
			routes: new Set(['10']),
			stops: new Set(['S']),
			trips: new Set(['T']),
			vehicles: new Set(['40061']),
			status: ['on_time'],
			occupancy: ['full'],
			entities: ['stop'],
			alerts: ['has_alert'],
			grain: 'day',
			window: { from: '2026-06-01', to: '2026-06-14' },
			date: '2026-06-16',
			alertSeverity: 'high',
		};
		const keys = [...toSearchParams(s).keys()];
		expect(keys).toEqual([
			'route',
			'stop',
			'trip',
			'vehicle',
			'status',
			'occupancy',
			'entity',
			'alert',
			'grain',
			'from',
			'to',
			'date',
			'severity',
		]);
	});

	it('serializes the single-day ?date (omitted entirely when absent)', () => {
		const withDate: FilterState = {
			routes: new Set(),
			stops: new Set(),
			trips: new Set(),
			vehicles: new Set(),
			date: '2026-06-16',
		};
		expect(toSearchParams(withDate).toString()).toBe('date=2026-06-16');
	});

	it('serializes a window as the ?from&?to pair (omitted entirely when absent)', () => {
		const withWindow: FilterState = {
			routes: new Set(),
			stops: new Set(),
			trips: new Set(),
			vehicles: new Set(),
			window: { from: '2026-06-01', to: '2026-06-14' },
		};
		expect(toSearchParams(withWindow).toString()).toBe('from=2026-06-01&to=2026-06-14');

		const noWindow: FilterState = {
			routes: new Set(),
			stops: new Set(),
			trips: new Set(),
			vehicles: new Set(),
		};
		expect(toSearchParams(noWindow).toString()).toBe('');
	});

	it('omits an empty enum array entirely', () => {
		const s: FilterState = {
			routes: new Set(),
			stops: new Set(),
			trips: new Set(),
			vehicles: new Set(),
			status: [],
		};
		expect(toSearchParams(s).toString()).toBe('');
	});
});

describe('round-trip: toSearchParams(fromSearchParams(u)) is an idempotent fixed point', () => {
	const INPUTS = [
		'',
		'route=10',
		'route=80,10,165',
		'route=10&route=80',
		'route=10,,80&stop=',
		'status=bogus,late',
		'entity=bus,stop,bogus',
		'entity=vehicle,stop,bogus',
		'alert=has_alert,bogus',
		'route=165&stop=ABC&trip=T1&vehicle=40061&status=on_time,late&occupancy=full&entity=stop&alert=has_alert&grain=week&from=2026-06-01&to=2026-06-14',
		'from=2026-06-01&to=2026-06-14',
		'from=2026-06-14&to=2026-06-01',
		'from=2026-06-01',
		'utm_source=x&route=10',
		'grain=decade',
		'grain=range&from=2026-06-01&to=2026-06-14',
		'window=30',
		'date=2026-06-16',
		'date=2026-06-16&from=2026-06-01&to=2026-06-14',
		'date=yesterday',
	];

	for (const input of INPUTS) {
		it(`?${input || '<empty>'} reaches a fixed point in one pass`, () => {
			const once = round(input);
			const twice = round(once);
			expect(twice).toBe(once);
		});

		it(`?${input || '<empty>'} re-parses value-equal (state is a fixed point)`, () => {
			const first = fromSearchParams(sp(input));
			const second = fromSearchParams(toSearchParams(first));
			expect([...second.routes].sort()).toEqual([...first.routes].sort());
			expect([...second.stops].sort()).toEqual([...first.stops].sort());
			expect([...second.trips].sort()).toEqual([...first.trips].sort());
			expect([...second.vehicles].sort()).toEqual([...first.vehicles].sort());
			expect(second.status).toEqual(first.status);
			expect(second.occupancy).toEqual(first.occupancy);
			expect(second.entities).toEqual(first.entities);
			expect(second.alerts).toEqual(first.alerts);
			expect(second.grain).toEqual(first.grain);
			expect(second.window).toEqual(first.window);
			expect(second.date).toEqual(first.date);
		});
	}

	it('canonicalizes ?grain=range&from&to to the from/to pair (grain dropped)', () => {
		expect(round('grain=range&from=2026-06-01&to=2026-06-14')).toBe(
			'from=2026-06-01&to=2026-06-14',
		);
	});

	it('canonicalizes the repeated-key and unsorted form to the comma and sorted form', () => {
		expect(round('route=80&route=10&route=165')).toBe('route=10%2C165%2C80');
	});
});

describe('back-compat: published dialects keep decoding', () => {
	it('/map?status=late leaves grain/window absent', () => {
		const s = fromSearchParams(sp('status=late'));
		expect(s.status).toEqual(['late']);
		expect(s.grain).toBeUndefined();
		expect(s.window).toBeUndefined();
	});

	it('/lines/24?grain=week keeps grain with no window', () => {
		const s = fromSearchParams(sp('grain=week'));
		expect(s.grain).toBe('week');
		expect(s.window).toBeUndefined();
	});

	it('/lines/24?grain=range&from&to drops grain=range while keeping window', () => {
		const s = fromSearchParams(sp('grain=range&from=2026-06-01&to=2026-06-14'));
		expect(s.grain).toBeUndefined();
		expect(s.window).toEqual({ from: '2026-06-01', to: '2026-06-14' });
	});

	it('bare ?grain=range drops grain with no fabricated window', () => {
		const s = fromSearchParams(sp('grain=range'));
		expect(s.grain).toBeUndefined();
		expect(s.window).toBeUndefined();
	});

	it('/lines/24?from&to (no grain) keeps window with grain absent', () => {
		const s = fromSearchParams(sp('from=2026-06-01&to=2026-06-14'));
		expect(s.grain).toBeUndefined();
		expect(s.window).toEqual({ from: '2026-06-01', to: '2026-06-14' });
	});

	it('inverted ?from>to normalizes to from<=to', () => {
		expect(fromSearchParams(sp('from=2026-06-14&to=2026-06-01')).window).toEqual({
			from: '2026-06-01',
			to: '2026-06-14',
		});
	});

	it('half window (?from only) produces undefined window', () => {
		expect(fromSearchParams(sp('from=2026-06-01')).window).toBeUndefined();
	});

	it('legacy ?window=30 / ?window=7 scalar is ignored as unknown key', () => {
		expect(fromSearchParams(sp('window=30')).window).toBeUndefined();
		expect(fromSearchParams(sp('window=7')).window).toBeUndefined();
		expect(isEmptyFilterState(fromSearchParams(sp('window=30')))).toBe(true);
	});

	it('/lines/24?grain=day keeps grain unchanged', () => {
		expect(fromSearchParams(sp('grain=day')).grain).toBe('day');
	});

	it('/lines/24?tab=receipt ignores ?tab outside the codec', () => {
		const s = fromSearchParams(sp('tab=receipt&route=24'));
		expect([...s.routes]).toEqual(['24']);
		expect(toSearchParams(s).has('tab')).toBe(false);
	});
});
