import { expect, it } from 'vitest';
import { createLineDirectory } from './lineDirectory';
import { networkOperatorNames } from './providerDisplay';

it('labels a line by its number, then its name', () => {
	const routes = [
		{ id: '49', short: '49', long: 'Maurice-Duplessis', type: 3 },
		{ id: '1-373', short: '1', long: 'Confederation', type: 1 },
		{ id: 'opaque', short: '7', type: 3 },
	];
	for (const word of ['Line', 'Ligne']) {
		const copy = { line: (id: string) => `${word} ${id}` };
		const directory = createLineDirectory(routes, copy);
		expect(directory.name('49')).toEqual({
			number: '49',
			name: 'Maurice-Duplessis',
			label: '49 · Maurice-Duplessis',
			spoken: `${word} 49 · Maurice-Duplessis`,
		});
		expect(directory.name('1-373').number).toBe('1');
		expect(directory.number('1-373')).toBe('1');
		expect(directory.name('opaque').label).toBe('7');
		expect(directory.name('opaque', '7').label).toBe('7');
		expect(directory.name('49', 'Published').label).toBe('49 · Published');
		expect(directory.name('104E', 'Lansdowne')).toEqual({
			number: null,
			name: 'Lansdowne',
			label: 'Lansdowne',
			spoken: `${word} Lansdowne`,
		});
		expect(directory.name('104E').label).toBe(`${word} 104E`);
		expect(directory.name('104E').spoken).toBe(`${word} 104E`);
		expect(directory.number('104E')).toBe('104E');
		expect(directory.type('1-373')).toBe(1);
		expect(directory.type('104E')).toBeNull();
		expect(directory.spoken('Confederation')).toBe(`${word} Confederation`);
		expect(createLineDirectory(null, copy).name('49').number).toBeNull();
		expect(createLineDirectory(null, copy).name('49', 'Published').label).toBe('Published');
		expect(
			createLineDirectory([{ id: '8A', short: '8A', long: 'RVH/YONGE', type: 3 }], copy).name('8A'),
		).toEqual({
			number: '8A',
			name: 'RVH/Yonge',
			label: '8A · RVH/Yonge',
			spoken: `${word} 8A · RVH/Yonge`,
		});
	}
});

it('names a line’s own company only when it differs from the network operator', () => {
	const edmontonOperators = networkOperatorNames({
		id: 'edmonton',
		labels: {
			en: { operator: 'ETS' },
			fr: { operator: 'ETS' },
		},
	});
	expect(edmontonOperators).toContain('ETS');
	expect(edmontonOperators).toContain('Edmonton Transit Service');

	const routes = [
		{
			id: '610',
			short: '610',
			long: 'O’Leary - Lago Lindo',
			type: 3,
			agency: 'Edmonton Transit Service',
		},
		{ id: 'F610', short: '610', long: 'Westpark', type: 3, agency: 'Fort Saskatchewan Transit' },
		{
			id: '201',
			short: '201',
			long: 'Downtown Edmonton Loop',
			type: 3,
			agency: 'St. Albert Transit',
		},
		{ id: '7', short: '7', long: 'Plain', type: 3 },
	];
	const patterns = {
		'610': { ends: ['Angrignon', 'Honoré-Beaugrand'] as [string, string], termini: {} },
		'201': { ends: ['Angrignon', 'Honoré-Beaugrand'] as [string, string], termini: {} },
	};

	const en = createLineDirectory(routes, {
		line: (id) => `Line ${id}`,
		locale: 'en',
		patterns,
		networkOperators: edmontonOperators,
	});
	expect(en.operator('610')).toBeNull();
	expect(en.operator('F610')).toBe('Fort Saskatchewan Transit');
	expect(en.operator('201')).toBe('St. Albert Transit');
	expect(en.operator('7')).toBeNull();
	expect(en.detail('610')).toBe('Angrignon to Honoré-Beaugrand');
	expect(en.detail('201')).toBe('St. Albert Transit · Angrignon to Honoré-Beaugrand');
	expect(en.detail('F610')).toBe('Fort Saskatchewan Transit');
	expect(en.subtitle('201')).toBe('Angrignon to Honoré-Beaugrand');

	const fr = createLineDirectory(routes, {
		line: (id) => `Ligne ${id}`,
		locale: 'fr',
		patterns,
		networkOperators: edmontonOperators,
	});
	expect(fr.detail('610')).toBe('D’Angrignon à Honoré-Beaugrand');
	expect(fr.detail('201')).toBe('St. Albert Transit · d’Angrignon à Honoré-Beaugrand');
	expect(fr.detail('F610')).toBe('Fort Saskatchewan Transit');
});
