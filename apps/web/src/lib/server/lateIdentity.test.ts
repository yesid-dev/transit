import { beforeEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema, stopIdSchema } from '#lib/schemas/types.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { confirmedHere, confirmInBudget, listedIdentity, logPending } from './lateIdentity.ts';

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
			listedIdentity(entity, clock, scope, { current: null, late: Promise.resolve(edition) }),
		).resolves.toEqual({ kind: 'answer', answer: { state: 'available', refresh: true } });
		// The timetable answered: the Record is not asked as well.
		expect(engine.getRecordAnswer).not.toHaveBeenCalled();
	},
);

it('says a line is missing only once a timetable has been read', async () => {
	const missing = { kind: 'answer', answer: { state: 'missing' } };
	await expect(listedIdentity(line, clock, scope, { current: other })).resolves.toEqual(missing);
	await expect(
		listedIdentity(line, clock, scope, { current: null, late: Promise.resolve(other) }),
	).resolves.toEqual(missing);
	// No timetable at all: a line the Record does not hold may still be a new one.
	await expect(
		listedIdentity(line, clock, scope, { current: null, late: Promise.resolve(null) }),
	).resolves.toEqual({
		kind: 'busy',
	});
	await expect(listedIdentity(line, clock, scope, { current: null })).resolves.toEqual({
		kind: 'busy',
	});
});

it('draws a line the Record holds when the timetable never comes', async () => {
	engine.getRecordAnswer.mockResolvedValue(archive({ line: '41' }));
	const reading = listedIdentity(line, clock, scope, {
		current: null,
		late: Promise.resolve(null),
	});
	await expect(reading).resolves.toEqual({ kind: 'answer', answer: { state: 'available' } });
	await expect(confirmedHere(reading)).resolves.toBe(true);
});

it('waits for the city list before anything else the Record could say', async () => {
	engine.getRecordAnswer.mockResolvedValue(archive({ line: '41' }));
	const city = { current: null, cityKnown: false };
	await expect(listedIdentity(line, clock, scope, city)).resolves.toEqual({ kind: 'busy' });
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
	// The list arrived with the timetable: the page loaded again has both.
	await expect(
		listedIdentity(line, clock, scope, { ...city, late: Promise.resolve(other) }),
	).resolves.toEqual({ kind: 'answer', answer: { state: 'available', refresh: true } });
});

it('stops the whole confirmation 20 s after the request started', async () => {
	vi.useFakeTimers();
	try {
		const started = performance.now();
		const stuck = confirmInBudget(new Promise(() => {}), started, null, clock);
		await vi.advanceTimersByTimeAsync(1500);
		const subject = await stuck;
		if (subject.state !== 'pending') throw new Error('expected a pending subject');
		const settled = vi.fn();
		void subject.confirming.identity.then(settled);
		const mayAsk = confirmedHere(subject.confirming.identity);
		await vi.advanceTimersByTimeAsync(18_499);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: 'busy' });
		// No reading of the page starts after that.
		await expect(mayAsk).resolves.toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

it.each(['41 or 1=1', 'a@b.ca', '<b>41</b>', '4'.repeat(33)])(
	'keeps an ID that is not short and plain out of the log: %j',
	(id) => {
		const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
		logPending({ kind: 'line', id: lineIdSchema().parse(id) }, scope.city, 'record');
		expect(log).toHaveBeenCalledExactlyOnceWith({
			event: 'detail_page_pending',
			city: 'demo',
			kind: 'line',
			reason: 'record',
		});
		log.mockRestore();
	},
);

it('logs what a waiting page waits for, and names only lines and stops', () => {
	const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
	logPending(line, scope.city, 'timetable');
	logPending({ kind: 'vehicle' }, scope.city, 'record');
	expect(log.mock.calls).toEqual([
		[{ event: 'detail_page_pending', city: 'demo', kind: 'line', id: '41', reason: 'timetable' }],
		[{ event: 'detail_page_pending', city: 'demo', kind: 'vehicle', reason: 'record' }],
	]);
	log.mockRestore();
});

it('treats a check that throws as one more late answer', async () => {
	const broken = Promise.reject(new Error('down'));
	const subject = await confirmInBudget(broken, performance.now(), null, clock);
	if (subject.state !== 'pending') throw new Error('expected a pending subject');
	await expect(subject.confirming.identity).resolves.toEqual({ kind: 'busy' });
	await expect(confirmedHere(Promise.reject(new Error('down')))).resolves.toBe(false);
});

it('waits for an answer that is late or not an answer, and never calls it a failure', async () => {
	const now = performance.now();
	const known = Promise.resolve({ kind: 'answer', answer: { state: 'missing' } } as const);
	await expect(confirmInBudget(known, now, null, clock)).resolves.toEqual({ state: 'missing' });
	const busy = Promise.resolve({ kind: 'busy' } as const);
	await expect(confirmInBudget(busy, now, null, clock)).resolves.toEqual({
		state: 'pending',
		confirming: { from: '2026-11-27', to: '2026-11-27', identity: expect.any(Promise) },
	});
	await expect(confirmedHere(busy)).resolves.toBe(false);
	// The layout already spent the budget: the first byte leaves without the answer.
	const period = { from: '2026-11-18', to: '2026-11-24' };
	await expect(confirmInBudget(known, now - 1500, period, clock)).resolves.toEqual({
		state: 'pending',
		confirming: { ...period, identity: expect.any(Promise) },
	});
});
