import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { bootProvider } from '#lib/live/boot.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./engineTransport.ts', () => ({ query }));

const DEMO = parseCityId('demo');
let readTimetable: typeof import('./timetable.ts').readTimetable;
let cachedCityCatalog: typeof import('./timetable.ts').cachedCityCatalog;
let cachedScheduleEdition: typeof import('./timetable.ts').cachedScheduleEdition;
const edition: ScheduleEdition = { date: '2026-11-22', routes: [], stops: [] };
const catalog = {
	default_provider: DEMO,
	cleaning_version: 6,
	answer_revision: '0123456789abcdef',
	providers: [{ id: DEMO, record_through: '2026-11-22' }],
};
const answer = <T>(value: T) => ({ kind: 'answer', answer: value });
const options = {
	url: new URL('https://transit.test/lines?provider=demo'),
	visitorIp: null,
	needsSchedule: true,
};

beforeEach(async () => {
	vi.resetModules();
	query.mockReset();
	({ readTimetable, cachedCityCatalog, cachedScheduleEdition } = await import('./timetable.ts'));
	vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it('starts the catalogue and timetable together and applies a single cold boot budget', async () => {
	const pending = new Promise(() => {});
	query.mockReturnValue(pending);
	const boot = readTimetable(options);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/demo/schedule-index',
	]);
	const firstDraw = boot
		.loadCatalog()
		.catch(() => null)
		.then(() => boot.loadEdition(DEMO));
	await vi.advanceTimersByTimeAsync(1500);
	await expect(firstDraw).resolves.toBeNull();
});

it('hands a page the timetable that lands after the boot budget, without another read', async () => {
	const schedule = Promise.withResolvers<unknown>();
	query.mockImplementation(({ path }) =>
		path === '/cities' ? Promise.resolve(answer(catalog)) : schedule.promise,
	);
	const boot = readTimetable(options);
	await boot.loadCatalog();
	const firstDraw = boot.loadEdition(DEMO);
	await vi.advanceTimersByTimeAsync(1500);
	await expect(firstDraw).resolves.toBeNull();
	const late = boot.lateEdition(DEMO);
	schedule.resolve(answer({ schedule: edition }));
	await expect(late).resolves.toBe(edition);
	expect(query.mock.calls.filter(([{ path }]) => path === '/demo/schedule-index')).toHaveLength(1);
	// The server keeps it: the next request is drawn with it at once.
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
});

it('stops waiting for a timetable read that never settles', async () => {
	query.mockImplementation(({ path }) =>
		path === '/cities' ? Promise.resolve(answer(catalog)) : new Promise(() => {}),
	);
	const boot = readTimetable(options);
	await boot.loadCatalog();
	const late = boot.lateEdition(DEMO);
	await vi.advanceTimersByTimeAsync(10_000);
	await expect(late).resolves.toBeNull();
});

it('starts its own read once an earlier request left one that never settles', async () => {
	let schedule: Promise<unknown> = new Promise(() => {});
	let cities: Promise<unknown> = new Promise(() => {});
	query.mockImplementation(({ path }) => (path === '/cities' ? cities : schedule));
	const asked = (path: string) => query.mock.calls.filter(([question]) => question.path === path);
	const waitUntil = vi.fn();
	readTimetable(options);
	// A request that arrives meanwhile shares both reads, and keeps them alive too.
	readTimetable({ ...options, waitUntil });
	expect(waitUntil).toHaveBeenCalled();
	expect(asked('/cities')).toHaveLength(1);

	await vi.advanceTimersByTimeAsync(20_000);
	cities = Promise.resolve(answer(catalog));
	schedule = Promise.resolve(answer({ schedule: edition }));
	const next = readTimetable(options);
	await expect(next.loadCatalog()).resolves.toBe(catalog);
	await expect(next.loadEdition(DEMO)).resolves.toBe(edition);
	expect(asked('/cities')).toHaveLength(2);
});

it('ignores an old read that settles after a newer one', async () => {
	const [oldCities, oldSchedule] = [Promise.withResolvers(), Promise.withResolvers()];
	let cities: Promise<unknown> = oldCities.promise;
	let schedule: Promise<unknown> = oldSchedule.promise;
	query.mockImplementation(({ path }) => (path === '/cities' ? cities : schedule));
	readTimetable(options);
	await vi.advanceTimersByTimeAsync(20_000);
	const newer = { ...edition, date: '2026-11-23' };
	cities = Promise.resolve(answer(catalog));
	schedule = Promise.resolve(answer({ schedule: newer }));
	const next = readTimetable(options);
	await expect(next.loadCatalog()).resolves.toBe(catalog);
	await expect(next.loadEdition(DEMO)).resolves.toBe(newer);

	// The old list would drop the city, and the old timetable is a day behind.
	oldCities.resolve(answer({ ...catalog, providers: [] }));
	oldSchedule.resolve(answer({ schedule: edition }));
	await vi.advanceTimersByTimeAsync(1);
	const later = readTimetable(options);
	await expect(later.loadCatalog()).resolves.toBe(catalog);
	await expect(later.loadEdition(DEMO)).resolves.toBe(newer);
});

it('shares a timetable read until it is older than any answer may take', async () => {
	let schedule: Promise<unknown> = new Promise(() => {});
	query.mockImplementation(({ path }) =>
		path === '/cities' ? Promise.resolve(answer(catalog)) : schedule,
	);
	const reads = () =>
		query.mock.calls.filter(([question]) => question.path === '/demo/schedule-index').length;
	const open = async () => {
		const boot = readTimetable(options);
		await boot.loadCatalog();
		const first = boot.loadEdition(DEMO);
		await vi.advanceTimersByTimeAsync(1500);
		return first;
	};
	await expect(open()).resolves.toBeNull();
	const before = reads();
	await expect(open()).resolves.toBeNull();
	expect(reads()).toBe(before);
	await vi.advanceTimersByTimeAsync(20_000);
	schedule = Promise.resolve(answer({ schedule: edition }));
	await expect(open()).resolves.toBe(edition);
	expect(reads()).toBe(before + 1);
});

it('keeps the checked timetable through ordinary requests and during a revision refresh', async () => {
	const newEdition = { ...edition, date: '2026-11-23' };
	const refresh = Promise.withResolvers<unknown>();
	let published = catalog;
	let schedule = Promise.resolve<unknown>(answer({ schedule: edition }));
	query.mockImplementation(({ path }) =>
		path === '/cities' ? Promise.resolve(answer(published)) : schedule,
	);
	const first = readTimetable(options);
	await first.loadCatalog();
	await expect(first.loadEdition(DEMO)).resolves.toBe(edition);
	// The speculative read was started before the first known revision.
	const warm = readTimetable(options);
	await warm.loadEdition(DEMO);
	await Promise.resolve();
	query.mockClear();
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(30_000);
	published = { ...catalog, answer_revision: 'fedcba9876543210' };
	schedule = refresh.promise;
	readTimetable(options);
	await Promise.resolve();
	const changed = readTimetable(options);
	await expect(changed.loadEdition(DEMO)).resolves.toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/demo/schedule-index',
	]);
	refresh.resolve({ ...answer({ schedule: edition }), cacheStale: true });
	await vi.advanceTimersByTimeAsync(0);
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);

	await vi.advanceTimersByTimeAsync(30_000);
	schedule = Promise.resolve(answer({ schedule: newEdition }));
	readTimetable(options);
	await vi.advanceTimersByTimeAsync(0);
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(newEdition);
});

it('reuses the Worker cache across cachedCityCatalog, cachedScheduleEdition and readTimetable', async () => {
	query.mockImplementation(({ path }) =>
		Promise.resolve(answer(path === '/cities' ? catalog : { schedule: edition })),
	);
	const loadedCatalog = await cachedCityCatalog(null);
	expect(loadedCatalog).toEqual(catalog);
	expect(await cachedScheduleEdition(DEMO, null)).toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/demo/schedule-index',
	]);

	query.mockClear();
	expect(await cachedCityCatalog(null)).toEqual(catalog);
	expect(await cachedScheduleEdition(DEMO, null)).toBe(edition);
	expect(await readTimetable(options).loadEdition(DEMO)).toBe(edition);
	expect(query).not.toHaveBeenCalled();
});

it('fetches fresh schedules when the catalog has no answer_revision', async () => {
	const revisionlessCatalog = {
		default_provider: DEMO,
		cleaning_version: 12,
		providers: [{ id: DEMO, record_through: '2026-11-21' }],
	};
	query.mockImplementation(({ path }) =>
		Promise.resolve(answer(path === '/cities' ? revisionlessCatalog : { schedule: edition })),
	);
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	query.mockClear();
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/demo/schedule-index']);
});

it('passes caller AbortSignal through cachedScheduleEdition without leaving a shared pending read', async () => {
	const controller = new AbortController();
	query.mockImplementationOnce((_question, _schema, _visitorIp, _record, signal) => {
		expect(signal).toBe(controller.signal);
		return Promise.resolve({ kind: 'timeout' });
	});
	query.mockResolvedValueOnce(answer({ schedule: edition }));

	await expect(cachedScheduleEdition(DEMO, null, controller.signal)).resolves.toBeNull();
	await expect(cachedScheduleEdition(DEMO, null)).resolves.toBe(edition);
	expect(query).toHaveBeenCalledTimes(2);
});

it('holds a confirmed empty timetable without asking the Engine again', async () => {
	query.mockImplementation(({ path }) =>
		Promise.resolve(answer(path === '/cities' ? catalog : { schedule: null })),
	);

	const first = readTimetable(options);
	await first.loadCatalog();
	await expect(first.loadEdition(DEMO)).resolves.toBeNull();
	// One read with the known revision records the confirmed null schedule.
	const checked = readTimetable(options);
	await expect(checked.loadEdition(DEMO)).resolves.toBeNull();

	query.mockClear();
	for (let i = 0; i < 20; i += 1) {
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBeNull();
	}
	expect(query).not.toHaveBeenCalled();
});

it('honours a busy Engine retry wait for both timetables and the catalogue', async () => {
	let schedule: unknown = { kind: 'busy', retryAfterMs: 30_000 };
	query.mockImplementation(({ path }) =>
		Promise.resolve(path === '/cities' ? answer(catalog) : schedule),
	);

	const first = readTimetable(options);
	await first.loadCatalog();
	await expect(first.loadEdition(DEMO)).resolves.toBeNull();
	const checked = readTimetable(options);
	await expect(checked.loadEdition(DEMO)).resolves.toBeNull();

	query.mockClear();
	for (let i = 0; i < 20; i += 1) {
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBeNull();
	}
	expect(query).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(10_000);
	schedule = answer({ schedule: edition });
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/demo/schedule-index',
	]);
});

it('honours a busy Engine retry wait when the catalogue itself has not loaded yet', async () => {
	query.mockResolvedValueOnce({ kind: 'busy', retryAfterMs: 30_000 });
	const first = readTimetable({ ...options, needsSchedule: false });
	await expect(first.loadCatalog()).rejects.toThrow('Provider catalog unavailable');

	query.mockClear();
	await vi.advanceTimersByTimeAsync(10_000);
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).rejects.toThrow(
		'Provider catalog unavailable',
	);
	expect(query).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(20_000);
	query.mockResolvedValueOnce(answer(catalog));
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).resolves.toBe(
		catalog,
	);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/cities']);
});

it('caps a 60 s busy wait at the 30 s refresh window for both catalogue and timetable', async () => {
	query.mockResolvedValueOnce({ kind: 'busy', retryAfterMs: 60_000 });
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).rejects.toThrow(
		'Provider catalog unavailable',
	);

	query.mockClear();
	await vi.advanceTimersByTimeAsync(29_000);
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).rejects.toThrow(
		'Provider catalog unavailable',
	);
	expect(query).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(1_000);
	query.mockResolvedValueOnce(answer(catalog));
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).resolves.toBe(
		catalog,
	);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/cities']);

	// Repeat for a busy timetable answer carrying a 60 s wait.
	let schedule: unknown = { kind: 'busy', retryAfterMs: 60_000 };
	query.mockImplementation(({ path }) =>
		Promise.resolve(path === '/cities' ? answer(catalog) : schedule),
	);
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBeNull();

	query.mockClear();
	await vi.advanceTimersByTimeAsync(29_000);
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBeNull();
	expect(query).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(1_000);
	schedule = answer({ schedule: edition });
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/demo/schedule-index',
	]);
});

it('asks for the timetable again on the next request when the last read failed and none is held', async () => {
	let schedule: unknown = { kind: 'unreachable' };
	query.mockImplementation(({ path }) =>
		Promise.resolve(path === '/cities' ? answer(catalog) : schedule),
	);

	const first = readTimetable(options);
	await first.loadCatalog();
	await expect(first.loadEdition(DEMO)).resolves.toBeNull();
	// The next speculative read sees the known revision; let it also fail once.
	const second = readTimetable(options);
	await expect(second.loadEdition(DEMO)).resolves.toBeNull();

	await vi.advanceTimersByTimeAsync(1_000);
	query.mockClear();
	schedule = answer({ schedule: edition });
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/demo/schedule-index']);

	// Once a timetable is held, the next request reuses it without asking again.
	query.mockClear();
	await expect(readTimetable(options).loadEdition(DEMO)).resolves.toBe(edition);
	expect(query).not.toHaveBeenCalled();
});

it('asks for the catalogue again on the next request when the last read brought none', async () => {
	query.mockResolvedValueOnce({ kind: 'unreachable' });
	const first = readTimetable({ ...options, needsSchedule: false });
	await expect(first.loadCatalog()).rejects.toThrow('Provider catalog unavailable');

	await vi.advanceTimersByTimeAsync(1_000);
	query.mockResolvedValueOnce(answer(catalog));
	const next = readTimetable({ ...options, needsSchedule: false });
	await expect(next.loadCatalog()).resolves.toBe(catalog);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/cities', '/cities']);

	// Once a catalogue is held, the next request inside the 30 s window reuses it.
	query.mockClear();
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).resolves.toBe(
		catalog,
	);
	expect(query).not.toHaveBeenCalled();
});

const ADDED = parseCityId('added');
const catalogWithAdded = {
	...catalog,
	providers: [...catalog.providers, { id: ADDED, record_through: '2026-11-22' }],
};

it('waits within the boot budget for a stale catalog refresh when the asked city is not known yet', async () => {
	const refresh = Promise.withResolvers<unknown>();
	const addedEdition: ScheduleEdition = { date: '2026-11-23', routes: [], stops: [] };
	let citiesCalls = 0;
	query.mockImplementation(({ path }) => {
		if (path === '/cities') {
			citiesCalls += 1;
			return citiesCalls === 1 ? Promise.resolve(answer(catalog)) : refresh.promise;
		}
		if (path === '/added/schedule-index')
			return Promise.resolve(answer({ schedule: addedEdition }));
		return Promise.resolve(answer({ schedule: edition }));
	});

	// Warm the instance with the old list that only knows demo.
	const warm = readTimetable({ ...options, needsSchedule: false });
	await expect(warm.loadCatalog()).resolves.toBe(catalog);

	// After 30 s, a release adds `added` and a visitor asks for it.
	await vi.advanceTimersByTimeAsync(30_000);
	query.mockClear();
	const addedUrl = new URL('https://transit.test/lines?provider=added');
	const boot = readTimetable({ url: addedUrl, visitorIp: null, needsSchedule: true });
	const pending = bootProvider(addedUrl, boot.loadCatalog, null, boot.lastCatalog);

	let settled = false;
	void pending.then(() => {
		settled = true;
	});
	await vi.advanceTimersByTimeAsync(200);
	expect(settled).toBe(false);
	// No wasted speculative timetable fetch for the default city while confirming the new city.
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/cities']);

	refresh.resolve(answer(catalogWithAdded));
	await expect(pending).resolves.toMatchObject({
		providerId: ADDED,
		redirectHref: null,
		discoveryError: false,
	});
	await expect(boot.loadEdition(ADDED)).resolves.toBe(addedEdition);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual([
		'/cities',
		'/added/schedule-index',
	]);
});

it('reuses an in-flight stale refresh for an unknown city while known cities still answer at once', async () => {
	const refresh = Promise.withResolvers<unknown>();
	let citiesCalls = 0;
	query.mockImplementation(({ path }) => {
		if (path === '/cities') {
			citiesCalls += 1;
			return citiesCalls === 1 ? Promise.resolve(answer(catalog)) : refresh.promise;
		}
		return Promise.resolve(answer({ schedule: edition }));
	});

	await readTimetable({ ...options, needsSchedule: false }).loadCatalog();
	await vi.advanceTimersByTimeAsync(30_000);
	query.mockClear();

	// Known city triggers the background refresh and answers immediately from the old list.
	const known = readTimetable({ ...options, needsSchedule: false });
	await expect(known.loadCatalog()).resolves.toBe(catalog);
	expect(query.mock.calls.map(([question]) => question.path)).toEqual(['/cities']);

	// A concurrent request for the newly added city joins that same shared read and waits for it.
	const addedBoot = readTimetable({
		url: new URL('https://transit.test/lines?provider=added'),
		visitorIp: null,
		needsSchedule: false,
	});
	const pending = addedBoot.loadCatalog();
	let settled = false;
	void pending.then(() => {
		settled = true;
	});
	await vi.advanceTimersByTimeAsync(100);
	expect(settled).toBe(false);
	expect(query).toHaveBeenCalledTimes(1);

	refresh.resolve(answer(catalogWithAdded));
	await expect(pending).resolves.toBe(catalogWithAdded);
	expect(query).toHaveBeenCalledTimes(1);
});

it('skips re-asking inside the unknown-city cooldown and falls back when a refresh fails or takes too long', async () => {
	query.mockResolvedValueOnce(answer(catalog));
	await readTimetable({
		url: new URL('https://transit.test/lines?provider=missing'),
		visitorIp: null,
		needsSchedule: false,
	}).loadCatalog();

	// Inside the 30 s unknown-city cooldown: another unknown city decides immediately with zero catalog queries.
	query.mockClear();
	await vi.advanceTimersByTimeAsync(10_000);
	const freshBoot = readTimetable({
		url: new URL('https://transit.test/lines?provider=added'),
		visitorIp: null,
		needsSchedule: false,
	});
	await expect(freshBoot.loadCatalog()).resolves.toBe(catalog);
	expect(query).not.toHaveBeenCalled();

	// Stale refresh takes longer than BOOT_BUDGET_MS: falls back to the old list after 1500 ms.
	await vi.advanceTimersByTimeAsync(20_000);
	const slow = Promise.withResolvers<unknown>();
	query.mockReturnValueOnce(slow.promise);
	const slowBoot = readTimetable({
		url: new URL('https://transit.test/lines?provider=added'),
		visitorIp: null,
		needsSchedule: false,
	});
	const slowCatalog = slowBoot.loadCatalog();
	await vi.advanceTimersByTimeAsync(1500);
	await expect(slowCatalog).resolves.toBe(catalog);
	// Let the slow read settle with the old list so the next window starts cleanly.
	slow.resolve(answer(catalog));
	await vi.advanceTimersByTimeAsync(0);

	// Stale refresh fails within BOOT_BUDGET_MS: surfaces discovery failure and preserves lastCatalog.
	await vi.advanceTimersByTimeAsync(30_000);
	query.mockResolvedValueOnce({ kind: 'unreachable' });
	const failedUrl = new URL('https://transit.test/lines?provider=added');
	const failedBoot = readTimetable({ url: failedUrl, visitorIp: null, needsSchedule: false });
	await expect(
		bootProvider(failedUrl, failedBoot.loadCatalog, null, failedBoot.lastCatalog),
	).resolves.toMatchObject({
		providerId: DEMO,
		discoveryError: true,
		redirectHref: null,
	});
});

it('asks for the catalog at most once per 30 s window when given made-up city names', async () => {
	query.mockResolvedValue(answer(catalog));
	await readTimetable({ ...options, needsSchedule: false }).loadCatalog();
	await vi.advanceTimersByTimeAsync(30_000);
	query.mockClear();

	const refresh = Promise.withResolvers<unknown>();
	query.mockReturnValueOnce(refresh.promise);
	const first = readTimetable({
		url: new URL('https://transit.test/?provider=madeup_one'),
		visitorIp: null,
		needsSchedule: false,
	}).loadCatalog();
	const second = readTimetable({
		url: new URL('https://transit.test/?provider=madeup_two'),
		visitorIp: null,
		needsSchedule: false,
	}).loadCatalog();
	refresh.resolve(answer(catalog));
	await expect(Promise.all([first, second])).resolves.toEqual([catalog, catalog]);
	expect(query).toHaveBeenCalledTimes(1);

	// Further made-up city requests inside the 30 s window trigger no additional catalog questions.
	for (const name of ['madeup_one', 'madeup_three', 'madeup_four']) {
		await vi.advanceTimersByTimeAsync(9_000);
		await expect(
			readTimetable({
				url: new URL(`https://transit.test/?provider=${name}`),
				visitorIp: null,
				needsSchedule: false,
			}).loadCatalog(),
		).resolves.toBe(catalog);
	}
	expect(query).toHaveBeenCalledTimes(1);
});

it('rechecks the catalog once for a newly opened network even inside the 30 s window, without redirecting', async () => {
	let currentCatalog = catalog;
	query.mockImplementation(({ path }) =>
		Promise.resolve(path === '/cities' ? answer(currentCatalog) : answer({ schedule: edition })),
	);

	// A normal visit warms this isolate 10 s before the proxy exposes the newly opened networks.
	await expect(readTimetable({ ...options, needsSchedule: false }).loadCatalog()).resolves.toBe(
		catalog,
	);
	await vi.advanceTimersByTimeAsync(10_000);
	query.mockClear();

	// The proxy now lists the newly opened city; /, /?frameMode=live and /map must not 307 to demo.
	currentCatalog = catalogWithAdded;
	for (const path of [
		'https://transit.test/?provider=added',
		'https://transit.test/?frameMode=live&provider=added',
		'https://transit.test/map?provider=added',
	]) {
		const url = new URL(path);
		const boot = readTimetable({ url, visitorIp: null, needsSchedule: false });
		await expect(
			bootProvider(url, boot.loadCatalog, null, boot.lastCatalog),
		).resolves.toMatchObject({
			providerId: ADDED,
			redirectHref: null,
			discoveryError: false,
		});
	}
	expect(query).toHaveBeenCalledTimes(1);
});

it('caps made-up network names to one catalog question per 30 s even right after a normal request or cold boot', async () => {
	query.mockResolvedValue(answer(catalog));

	// Cold boot with a made-up name: one query, then zero queries for other made-up names for 30 s.
	await expect(
		readTimetable({
			url: new URL('https://transit.test/?provider=madeup_cold'),
			visitorIp: null,
			needsSchedule: false,
		}).loadCatalog(),
	).resolves.toBe(catalog);
	expect(query).toHaveBeenCalledTimes(1);

	await vi.advanceTimersByTimeAsync(5_000);
	await expect(
		readTimetable({
			url: new URL('https://transit.test/?provider=madeup_cold_two'),
			visitorIp: null,
			needsSchedule: false,
		}).loadCatalog(),
	).resolves.toBe(catalog);
	expect(query).toHaveBeenCalledTimes(1);

	// After 30 s, a normal visit refreshes the list; a made-up name checks at most once in 30 s.
	await vi.advanceTimersByTimeAsync(25_000);
	await readTimetable({ ...options, needsSchedule: false }).loadCatalog();
	query.mockClear();

	await vi.advanceTimersByTimeAsync(10_000);
	for (const name of ['madeup_a', 'madeup_b', 'madeup_c']) {
		await expect(
			readTimetable({
				url: new URL(`https://transit.test/?provider=${name}`),
				visitorIp: null,
				needsSchedule: false,
			}).loadCatalog(),
		).resolves.toBe(catalog);
		await vi.advanceTimersByTimeAsync(5_000);
	}
	expect(query).toHaveBeenCalledTimes(1);
});

it.each([
	['2 s slow Engine', 2_000],
	['8 s slow Engine', 8_000],
	['dead Engine', 'dead'],
] as const)(
	'with a 31 s stale proxy list and %s: known city opens immediately and new city opens once the server answers',
	async (_label, serverMode) => {
		let serverAnswered = false;
		let engineRefreshTimer: ReturnType<typeof setTimeout> | null = null;
		let proxyCalls = 0;
		const revalidatedCalls: boolean[] = [];

		// Simulate the proxy holding a 31 s old list [demo]: normal reads return it at once and
		// finish refreshing via waitUntil; max-stale=0 waits at most 700 ms before returning it.
		query.mockImplementation(async (question) => {
			if (question.path !== '/cities') return answer({ schedule: edition });
			proxyCalls += 1;
			const revalidate = Boolean((question as { revalidate?: boolean }).revalidate);
			revalidatedCalls.push(revalidate);
			if (serverAnswered) return answer(catalogWithAdded);
			if (serverMode === 'dead') {
				return { kind: 'answer', answer: catalog, cacheStale: true, lastGood: true };
			}
			if (!engineRefreshTimer) {
				engineRefreshTimer = setTimeout(() => {
					serverAnswered = true;
				}, serverMode);
			}
			if (revalidate) {
				await new Promise((resolve) => setTimeout(resolve, 700));
			}
			return serverAnswered
				? answer(catalogWithAdded)
				: { kind: 'answer', answer: catalog, cacheStale: true };
		});

		// Cold isolate requesting known city `demo`: must NOT send max-stale=0 and opens at once.
		const knownUrl = new URL('https://transit.test/?provider=demo');
		const knownBoot = readTimetable({ url: knownUrl, visitorIp: null, needsSchedule: false });
		await expect(
			bootProvider(knownUrl, knownBoot.loadCatalog, null, knownBoot.lastCatalog),
		).resolves.toMatchObject({ providerId: DEMO, redirectHref: null, discoveryError: false });
		expect(revalidatedCalls).toEqual([false]);

		// Visitor asks for new city `added` while the server has not answered yet: sends max-stale=0 once.
		const addedUrl = new URL('https://transit.test/?provider=added');
		const earlyBoot = readTimetable({ url: addedUrl, visitorIp: null, needsSchedule: false });
		const earlyPromise = bootProvider(addedUrl, earlyBoot.loadCatalog, null, earlyBoot.lastCatalog);
		await vi.advanceTimersByTimeAsync(700);
		await expect(earlyPromise).resolves.toMatchObject({ discoveryError: false });
		expect(revalidatedCalls).toEqual([false, true]);

		if (serverMode === 'dead') {
			// Dead server returned lastGood: unknown-city cooldown holds for 30 s.
			const callsBefore = proxyCalls;
			await vi.advanceTimersByTimeAsync(5_000);
			await readTimetable({ url: addedUrl, visitorIp: null, needsSchedule: false }).loadCatalog();
			expect(proxyCalls).toBe(callsBefore);
			return;
		}

		// As soon as the slow server answers (at 2 s or 8 s), `added` opens immediately without waiting 30 s.
		await vi.advanceTimersByTimeAsync(serverMode - 700);
		expect(serverAnswered).toBe(true);
		const openedBoot = readTimetable({ url: addedUrl, visitorIp: null, needsSchedule: false });
		await expect(
			bootProvider(addedUrl, openedBoot.loadCatalog, null, openedBoot.lastCatalog),
		).resolves.toMatchObject({ providerId: ADDED, redirectHref: null, discoveryError: false });
		// Picking up the completed proxy background refresh does not need another max-stale=0.
		expect(revalidatedCalls.at(-1)).toBe(false);
	},
);

it('caps list questions to at most once a second while a slow server refreshes, and opens a new network right after', async () => {
	let serverAnswered = false;
	let engineRefreshTimer: ReturnType<typeof setTimeout> | null = null;
	let proxyCalls = 0;

	// Warm the isolate with the old list that only knows demo.
	query.mockResolvedValueOnce(answer(catalog));
	await readTimetable({ ...options, needsSchedule: false }).loadCatalog();
	query.mockClear();

	// Proxy holds a stale list while the Engine needs 8 s to answer with `added`.
	query.mockImplementation(async (question) => {
		if (question.path !== '/cities') return answer({ schedule: edition });
		proxyCalls += 1;
		if (serverAnswered) return answer(catalogWithAdded);
		if (!engineRefreshTimer) {
			engineRefreshTimer = setTimeout(() => {
				serverAnswered = true;
			}, 8_000);
		}
		if ((question as { revalidate?: boolean }).revalidate) {
			await new Promise((resolve) => setTimeout(resolve, 700));
		}
		return serverAnswered
			? answer(catalogWithAdded)
			: { kind: 'answer', answer: catalog, cacheStale: true };
	});

	// Send 215 distinct unknown network names over ~14 s (one every 65 ms).
	const pending: Array<Promise<unknown>> = [];
	for (let i = 0; i < 215; i += 1) {
		const url = new URL(`https://transit.test/?provider=madeup_${i}`);
		const boot = readTimetable({ url, visitorIp: null, needsSchedule: false });
		pending.push(boot.loadCatalog());
		if (i === 138) {
			// Advance from 8_970 ms to 9_000 ms (within 1 s of the 8 s Engine answer) and open `added`.
			await vi.advanceTimersByTimeAsync(30);
			const addedUrl = new URL('https://transit.test/?provider=added');
			const addedBoot = readTimetable({ url: addedUrl, visitorIp: null, needsSchedule: false });
			await expect(
				bootProvider(addedUrl, addedBoot.loadCatalog, null, addedBoot.lastCatalog),
			).resolves.toMatchObject({
				providerId: ADDED,
				redirectHref: null,
				discoveryError: false,
			});
			await vi.advanceTimersByTimeAsync(35);
			continue;
		}
		await vi.advanceTimersByTimeAsync(65);
	}
	await Promise.all(pending);

	// 1 initial revalidate + at most 1 edge poll per second until the 8 s answer lands, then 0.
	expect(proxyCalls).toBeGreaterThanOrEqual(8);
	expect(proxyCalls).toBeLessThanOrEqual(10);
});
