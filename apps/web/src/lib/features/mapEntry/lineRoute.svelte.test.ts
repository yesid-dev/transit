import { flushSync, untrack } from 'svelte';
import { expect, it, vi } from 'vitest';
import { cityIdSchema } from '#lib/schemas/types.ts';
import { lineRoute } from './lineRoute.svelte.ts';

const { getScheduleShapes } = vi.hoisted(() => ({ getScheduleShapes: vi.fn() }));
vi.mock('#lib/providers/repositories/scheduleShapes.ts', () => ({ getScheduleShapes }));

const city = cityIdSchema().parse('fixture_city');
const coordinates = [
	[1, 1],
	[2, 2],
];
const shapes = (line: string) => [
	{
		date: '2026-11-21',
		route_shapes: { [line]: [{ dir: 0, shape: { type: 'LineString', coordinates } }] },
	},
];
const projection =
	() =>
	({ lon, lat }: { lon: number; lat: number }) =>
		[lon * 100, lat * 100] as const;

it('asks once for a line, however often the page’s data changes, and never without a card', async () => {
	getScheduleShapes.mockImplementation(([line]: [string]) => Promise.resolve(shapes(line)));
	let current = $state.raw({
		city,
		line: '24',
		project: null as ReturnType<typeof projection> | null,
	});
	let route!: () => readonly string[];
	const stop = $effect.root(() => {
		route = lineRoute(() => current);
	});
	flushSync();
	expect(getScheduleShapes).not.toHaveBeenCalled();

	current = { ...untrack(() => current), project: projection() };
	flushSync();
	await vi.waitFor(() => expect(route()).toEqual(['M100.0 100.0L200.0 200.0']));
	// New page data for the same line brings a new projection: the route stays drawn, unasked.
	current = { ...untrack(() => current), project: projection() };
	flushSync();
	expect(route()).toHaveLength(1);
	expect(getScheduleShapes).toHaveBeenCalledTimes(1);

	current = { ...untrack(() => current), line: '80' };
	flushSync();
	expect(route()).toEqual([]);
	await vi.waitFor(() => expect(route()).toHaveLength(1));
	expect(getScheduleShapes).toHaveBeenCalledTimes(2);
	stop();
});
