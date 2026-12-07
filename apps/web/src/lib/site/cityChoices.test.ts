import { describe, expect, it } from 'vitest';
import {
	cityCount,
	filterCityGroups,
	groupCityChoices,
	isProvince,
	regionOf,
} from './cityChoices.ts';

// Invented cities and operators; the shapes match the public catalog.
const inputs = [
	{
		id: 'a',
		city: 'Rivière-Nord',
		operator: 'Réseau Nord',
		href: '/?provider=a',
		geocode_context: 'Rivière-Nord, Québec',
	},
	{
		id: 'b',
		city: 'Lakeside',
		operator: 'Coast Transit',
		href: '/?provider=b',
		geocode_context: 'Lakeside, British Columbia',
	},
	{
		id: 'c',
		city: 'Hillview',
		operator: 'Coast Transit',
		href: '/?provider=c',
		geocode_context: 'Hillview, British Columbia',
	},
	{
		id: 'd',
		city: 'Harbourtown',
		operator: 'Harbour Lines',
		href: '/?provider=d',
		geocode_context: 'Harbourtown, Nova Scotia',
	},
	{
		id: 'e',
		city: 'Prairie',
		operator: 'Prairie Bus',
		href: '/?provider=e',
		geocode_context: 'Prairie, Alberta',
	},
	{
		id: 'f',
		city: 'Elsewhere',
		operator: 'Far Transit',
		href: '/?provider=f',
		geocode_context: null,
	},
	{
		id: 'g',
		city: 'Lakeview',
		operator: 'Lake Lines',
		href: '/?provider=g',
		geocode_context: 'Lakeview, Ontario',
	},
];

describe('city choices', () => {
	it('reads the province from the declared geocode context in either language', () => {
		expect(regionOf('Rivière-Nord, Québec')?.key).toBe('qc');
		expect(regionOf('Somewhere, Quebec')?.key).toBe('qc');
		expect(regionOf('Lakeside, Colombie-Britannique')?.key).toBe('bc');
		expect(regionOf('Lakeside')).toBeUndefined();
		expect(regionOf(null)).toBeUndefined();
	});

	it('groups cities under bilingual province names with Other last', () => {
		const en = groupCityChoices(inputs, 'en');
		expect(en.map(({ name }) => name)).toEqual([
			'Alberta',
			'British Columbia',
			'Nova Scotia',
			'Ontario',
			'Quebec',
			'Other',
		]);
		expect(en[1]?.choices.map(({ city }) => city)).toEqual(['Hillview', 'Lakeside']);
		const fr = groupCityChoices(inputs, 'fr');
		expect(fr.map(({ name }) => name)).toEqual([
			'Alberta',
			'Colombie-Britannique',
			'Nouvelle-Écosse',
			'Ontario',
			'Québec',
			'Autres',
		]);
		expect(cityCount(fr)).toBe(inputs.length);
	});

	it('groups a place that carries no link, and tells provinces from the rest', () => {
		const groups = groupCityChoices(
			[
				{ city: 'Northtown', operator: 'North Transit', geocode_context: 'Northtown, Yukon' },
				{ city: 'Prairie', operator: 'Prairie Bus', geocode_context: 'Prairie, Alberta' },
				{ city: 'Elsewhere', operator: 'Far Transit' },
			],
			'en',
		);
		expect(groups.map(({ key, choices }) => [key, choices[0]?.city])).toEqual([
			['ab', 'Prairie'],
			['yt', 'Northtown'],
			['other', 'Elsewhere'],
		]);
		expect(groups.map(({ key }) => isProvince(key))).toEqual([true, false, false]);
	});

	it('matches city, operator and province without accents or case', () => {
		const groups = groupCityChoices(inputs, 'en');
		const ids = (query: string) =>
			filterCityGroups(groups, query).flatMap(({ choices }) => choices.map(({ id }) => id));
		expect(ids('riviere')).toEqual(['a']);
		expect(ids('RESEAU')).toEqual(['a']);
		expect(ids('québec')).toEqual(['a']);
		expect(ids('quebec')).toEqual(['a']);
		expect(ids('coast')).toEqual(['c', 'b']);
		expect(ids('colombie britannique')).toEqual(['c', 'b']);
		expect(ids('nouvelle-écosse')).toEqual(['d']);
		expect(ids('lake')).toEqual(['b', 'g']);
		expect(ids('lake ontario')).toEqual(['g']);
		expect(ids('  ')).toHaveLength(inputs.length);
		expect(filterCityGroups(groups, 'zzz')).toEqual([]);
	});
});
