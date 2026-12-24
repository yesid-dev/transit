import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import providers from '../../../../e2e/providers.json';
import { defined } from '../../../tests/defined.ts';
import { cityPosters } from './cityPosters.ts';

const [ottawa, montreal] = providers.providers;

it('finds the four pictures a city’s receipt names, and each file exists', () => {
	for (const city of [defined(ottawa), defined(montreal)]) {
		const posters = cityPosters(city)!;
		for (const theme of ['light', 'dark'] as const)
			for (const size of ['mobile', 'desktop'] as const) {
				const address = posters[theme][size];
				expect(address).toContain(`-${theme}-${size}-`);
				expect(existsSync(new URL(`../../../../static${address}`, import.meta.url))).toBe(true);
			}
	}
});

it('gives nothing for a city without its own complete receipt', () => {
	expect(cityPosters(null)).toBeNull();
	expect(cityPosters({ id: 'new_city', posters_url: null })).toBeNull();
	expect(cityPosters({ id: 'new_city', posters_url: '/map/basemap-new-posters.json' })).toBeNull();
	// Another city's receipt never lends its pictures.
	expect(cityPosters({ ...defined(ottawa), posters_url: montreal?.posters_url })).toBeNull();
});
