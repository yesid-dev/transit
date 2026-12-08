import { describe, expect, it, vi } from 'vitest';
import proxyCopy from '../../../../data-proxy/src/question-catalogue.json' with { type: 'json' };
import {
	defaultCityQuestions,
	defaultPeriod,
	extendedCityQuestions,
} from '#lib/server/defaultQuestions.ts';
import {
	blocksQuestion,
	citiesQuestion,
	cityQuestion,
	fleetSupplyQuestion,
	mapRecordQuestion,
	methodQuestion,
	questionUrl,
	scheduleDiffQuestion,
} from '#lib/server/engineQuestion.ts';
import { frameClock } from '#lib/site/frameState.ts';
import { PublicProviderSchema } from '#lib/schemas/providers.ts';
import { blockIdSchema, lineIdSchema, vehicleIdSchema } from '#lib/schemas/types.ts';
import { CITY_ID, parseCityId, validCityId } from './cityId.ts';
import webCopy from './question-catalogue.json' with { type: 'json' };
import {
	DEFAULT_FLEET_SUPPLY_STEP,
	FLEET_SUPPLY_STEPS,
	QUESTIONS,
	catalogueParam,
	type CatalogueRule,
} from './questionCatalogue.ts';

vi.mock('cloudflare:workers', () => ({ env: {} }));

const anchored = (pattern: string) => new RegExp(`^(?:${pattern})$`);

/** Whether a value passes a rule, read the way the proxy reads the same catalogue. */
function passes(rule: CatalogueRule, value: string): boolean {
	switch (rule.kind) {
		case 'one_of':
			return rule.values!.includes(value);
		case 'pattern':
			return anchored(rule.pattern!).test(value);
		case 'integer':
			return (
				anchored(rule.pattern!).test(value) &&
				Number(value) >= (rule.minimum ?? -Infinity) &&
				Number(value) <= (rule.maximum ?? Infinity)
			);
		case 'schedule_id':
			return value === value.trim() && !/[^\S ]|\p{C}/u.test(value);
		case 'date':
			return /^\d{4}-\d{2}-\d{2}$/.test(value);
		case 'line_ids': {
			const ids: unknown = JSON.parse(value);
			return (
				Array.isArray(ids) &&
				ids.every((id) => typeof id === 'string') &&
				ids.length <= (rule.maximum ?? Infinity)
			);
		}
		case 'id_list':
			return value.split(',').length <= (rule.maximum ?? Infinity);
	}
}

/** What the proxy would refuse in a question the web asks, by the catalogue's rules. */
function refusals(href: string): string[] {
	const url = new URL(href);
	const [first, second, ...rest] = url.pathname.replace(/^\/v2\//, '').split('/');
	if (rest.length) return [`${url.pathname}: too deep`];
	const [city, name] = second === undefined ? [null, first!] : [first!, second];
	const question = QUESTIONS.get(name);
	if (!question) return [`${name}: not a catalogue question`];
	const found: string[] = [];
	if ((question.city === 'path') !== (city !== null)) found.push(`${name}: city placement`);
	if (city !== null && !CITY_ID.test(decodeURIComponent(city))) found.push(`${name}: city id`);
	const params = new Map(question.params.map((param) => [param.name, param]));
	for (const [key, value] of url.searchParams) {
		const param = params.get(key);
		if (!param) found.push(`${name}: ${key} is not a parameter`);
		else if (param.rule && !passes(param.rule, value)) found.push(`${name}: ${key}=${value}`);
	}
	for (const param of question.params) {
		if (param.required && !url.searchParams.has(param.name)) {
			found.push(`${name}: ${param.name} is required`);
		}
	}
	return found;
}

const LINE_10 = lineIdSchema().parse('10');
const LINE_11 = lineIdSchema().parse('11');
const city = {
	id: parseCityId('fixture-north'),
	timezone: 'America/Toronto',
	record_through: '2026-11-20',
	inputs: { i3_alerts: true, service_alerts: false, vehicle_positions: true },
};
const clock = frameClock(city, new Date('2026-11-22T06:30:00Z'));
const period = { ...defaultPeriod(clock)!, city: city.id };

describe('the web copy of the Question catalogue', () => {
	it('is the same generated text the proxy reads', () => {
		expect(webCopy).toEqual(proxyCopy);
	});

	it('names what the proxy would refuse', () => {
		const origin = 'https://data.yesid.dev/v2';
		expect(refusals(`${origin}/x/fleet-supply?date=2026-11-20&step=30`)).toEqual([
			'fleet-supply: step=30',
		]);
		expect(refusals(`${origin}/X/blocks?zzz=1`)).toEqual([
			'blocks: city id',
			'blocks: zzz is not a parameter',
			'blocks: date is required',
		]);
		expect(refusals(`${origin}/x/nowhere`)).toEqual(['nowhere: not a catalogue question']);
	});

	it('gives every question the web warms a form the proxy accepts', () => {
		const extended = extendedCityQuestions(city, clock, [{ id: LINE_10, type: 3 }]);
		const hrefs = [
			...defaultCityQuestions(city, defaultPeriod(clock)!),
			...extended.screens,
			...extended.lines,
		];
		expect(hrefs.length).toBeGreaterThan(50);
		expect(hrefs.flatMap(refusals)).toEqual([]);
	});

	it('gives the day tools, maps and catalogue questions a form the proxy accepts', () => {
		const questions = [
			citiesQuestion,
			methodQuestion,
			cityQuestion(city.id, '/search-index'),
			cityQuestion(city.id, '/feed-validation'),
			...FLEET_SUPPLY_STEPS.map((step) => fleetSupplyQuestion(city.id, '2026-11-20', step)),
			blocksQuestion(city.id, '2026-11-20', { block: blockIdSchema().parse('B 1') }),
			blocksQuestion(city.id, '2026-11-20', { vehicle: vehicleIdSchema().parse('V1') }),
			blocksQuestion(city.id, '2026-11-20', { line: LINE_10 }),
			scheduleDiffQuestion(city.id, '2026-11-13', '2026-11-20', {
				line: LINE_10,
				direction: '1',
			}),
			scheduleDiffQuestion(city.id, '2026-11-13', '2026-11-20', { format: 'csv', lang: 'fr' }),
			...(['corridors', 'clear-run', 'speed', 'waits'] as const).map((layer) =>
				mapRecordQuestion(period, undefined, undefined, layer, {
					lines: [LINE_10, LINE_11],
					vehicleType: 3,
					hours: [6, 9],
					dayType: 'weekday',
				}),
			),
			mapRecordQuestion(period, LINE_10, '0'),
		];
		expect(questions.map((question) => questionUrl(question).href).flatMap(refusals)).toEqual([]);
	});
});

describe('the Fleet supply step', () => {
	it('is the catalogue step, and its default is left out of the question', () => {
		const x = parseCityId('x');
		const { rule, default: fallback } = catalogueParam('fleet-supply', 'step');
		expect(rule?.values).toEqual(FLEET_SUPPLY_STEPS.map(String));
		expect(String(DEFAULT_FLEET_SUPPLY_STEP)).toBe(fallback);
		expect(fleetSupplyQuestion(x, '2026-11-20').parameters).toEqual({ date: '2026-11-20' });
		expect(fleetSupplyQuestion(x, '2026-11-20', 60).parameters).toEqual({ date: '2026-11-20' });
		expect(fleetSupplyQuestion(x, '2026-11-20', 15).parameters).toEqual({
			date: '2026-11-20',
			step: '15',
		});
	});
});

describe('the city id', () => {
	it('is the catalogue form', () => {
		expect(CITY_ID.source).toBe(`^(?:${webCopy.city_id})$`);
		expect(validCityId('fixture-north')).toBe(true);
		expect(validCityId('a'.repeat(64))).toBe(true);
		for (const id of ['', 'Fixture', '-north', 'a'.repeat(65), 'north city', null, undefined]) {
			expect(validCityId(id)).toBe(false);
		}
	});

	it('is the same form in the city catalogue', () => {
		const listed = (id: string) => PublicProviderSchema.shape.id.safeParse(id).success;
		for (const id of ['x', 'fixture_north-2', 'a'.repeat(64)]) expect(listed(id)).toBe(true);
		for (const id of ['', 'Fixture', '-north', 'a'.repeat(65), 'north city']) {
			expect(listed(id)).toBe(false);
		}
	});
});
