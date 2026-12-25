import { beforeEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema, stopIdSchema } from '#lib/schemas/types.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { confirmedHere, confirmInBudget, listedIdentity } from './lateIdentity.ts';

const engine = vi.hoisted(() => ({ getCachedVehicleIndex: vi.fn(), getRecordAnswer: vi.fn() }));
vi.mock('./engine.ts', () => engine);

const line = { kind: 'line', id: lineIdSchema().parse('41') } as const;
const stop = { kind: 'stop', id: stopIdSchema().parse('S1') } as const;
const clock = { today: '2026-11-27', recordThrough: '2026-11-24' };
const scope = { city: parseCityId('demo') };
const edition: ScheduleEdition = {
	date: '2026-11-27',
	routes: [{ id: '41', short: '41', long: 'Centre', type: 3 }],
	stops: [{ id: 'S1', name: 'Centre', lat: 45.5, lon: -73.6, routes: ['41'] }],
};
const other: ScheduleEdition = { date: '2026-11-27', routes: [], stops: [] };
const archive = (key: Record<string, string> | null) => ({
	kind: 'answer',
	answer: {
		form: 'series',
		cells: key ? [{ key }] : [],
		evidence: { days_included: ['2026-11-24'] },
	},
});

beforeEach(() => engine.getRecordAnswer.mockReset().mockResolvedValue(archive(null)));

it.each([line, stop])(
	'has the page loaded again when its late timetable lists the $kind',
	async (entity) => {
		await expect(
			listedIdentity(entity, clock, scope, null, Promise.resolve(edition)),
		).resolves.toEqual({ kind: 'answer', answer: { state: 'available', refresh: true } });
		// The timetable answered: the Record is not asked as well.
		expect(engine.getRecordAnswer).not.toHaveBeenCalled();
	},
);

it('says a line is missing only once a timetable has been read', async () => {
	const missing = { kind: 'answer', answer: { state: 'missing' } };
	await expect(listedIdentity(line, clock, scope, other)).resolves.toEqual(missing);
	await expect(listedIdentity(line, clock, scope, null, Promise.resolve(other))).resolves.toEqual(
		missing,
	);
	// No timetable at all: a line the Record does not hold may still be a new one.
	await expect(listedIdentity(line, clock, scope, null, Promise.resolve(null))).resolves.toEqual({
		kind: 'busy',
	});
	await expect(listedIdentity(line, clock, scope, null)).resolves.toEqual({ kind: 'busy' });
});

it('draws a line the Record holds when the timetable never comes', async () => {
	engine.getRecordAnswer.mockResolvedValue(archive({ line: '41' }));
	const reading = listedIdentity(line, clock, scope, null, Promise.resolve(null));
	await expect(reading).resolves.toEqual({ kind: 'answer', answer: { state: 'available' } });
	await expect(confirmedHere(reading)).resolves.toBe(true);
});

it('waits for an answer that is late or not an answer, and never calls it a failure', async () => {
	const now = performance.now();
	const known = Promise.resolve({ kind: 'answer', answer: { state: 'missing' } } as const);
	await expect(confirmInBudget(known, now, null, clock)).resolves.toEqual({ state: 'missing' });
	const busy = Promise.resolve({ kind: 'busy' } as const);
	await expect(confirmInBudget(busy, now, null, clock)).resolves.toEqual({
		state: 'pending',
		confirming: { from: '2026-11-27', to: '2026-11-27', identity: busy },
	});
	await expect(confirmedHere(busy)).resolves.toBe(false);
	// The layout already spent the budget: the first byte leaves without the answer.
	const period = { from: '2026-11-18', to: '2026-11-24' };
	await expect(confirmInBudget(known, now - 1500, period, clock)).resolves.toEqual({
		state: 'pending',
		confirming: { ...period, identity: known },
	});
});
