import { expect, it } from 'vitest';
import providers from '../../../e2e/providers.json';
import { WHOLE_POSTER } from '#lib/features/mapEntry/posterProjection.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { defined } from '../../tests/defined.ts';
import { cityPicture } from './cityPicture.ts';

const provider = defined(providers.providers[0]);
const city = {
	...provider,
	fit_bounds: provider.fit_bounds as [number, number, number, number],
	bounds: provider.max_bounds as [number, number, number, number],
} as unknown as NonNullable<Parameters<typeof cityPicture>[0]>;
const edition = (count: number) =>
	({
		date: '2026-11-14',
		routes: [],
		stops: Array.from({ length: count }, (_, index) => ({
			id: `S${index}`,
			name: `Stop ${index}`,
			lon: -75.7 + index / 1000,
			lat: 45.4 + index / 2000,
		})),
	}) as unknown as ScheduleEdition;

it('sends the phone pictures and frames them on the city’s stops, once per timetable', () => {
	const timetable = edition(60);
	const picture = cityPicture(city, timetable)!;
	expect(picture.posters.light).toMatch(/-light-mobile-/u);
	expect(picture.posters.dark).toMatch(/-dark-mobile-/u);
	expect(picture.frame).not.toEqual(WHOLE_POSTER);
	expect(cityPicture(city, timetable)?.frame).toBe(picture.frame);
});

it('shows the whole picture while the stops or the bounds are missing', () => {
	expect(cityPicture(city, null)?.frame).toEqual(WHOLE_POSTER);
	expect(cityPicture(city, edition(5))?.frame).toEqual(WHOLE_POSTER);
	const unbounded = { ...city, fit_bounds: null, bounds: null };
	expect(cityPicture(unbounded, edition(60))?.frame).toEqual(WHOLE_POSTER);
});

it('is absent for a city without pictures', () => {
	expect(cityPicture(null, edition(60))).toBeNull();
	expect(cityPicture({ ...city, posters_url: null }, edition(60))).toBeNull();
});
