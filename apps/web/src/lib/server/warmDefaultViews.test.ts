import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lineIdSchema } from '#lib/schemas/types.ts';
import { sharedDefaultQuestion } from './defaultQuestions.ts';
import {
	capRoutesForCity,
	cityReceiptsDigest,
	parseWarmArgs,
	runWarm,
	warmQuestions,
	type FetchQuestion,
} from '../../../scripts/warm-default-views.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

async function writeCityManifest(
	cleanRoot: string,
	cityId: string,
	day: string,
	version: string,
	body = '{"ok":true}\n',
) {
	const dir = join(cleanRoot, cityId, day, `v${version}`);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'manifest.json'), body, 'utf8');
}

function makeFakeFetcher(
	providers: Array<{
		id: string;
		timezone: string;
		record_through: string | null;
		inputs: Record<string, boolean>;
	}>,
	{
		routesByCity = {},
		onRequest,
		stored = true,
		hit = false,
		receiptsRevision = 'rcpt-1',
	}: {
		routesByCity?: Record<string, Array<{ id: string }>>;
		onRequest?: (url: string) => void;
		stored?: boolean;
		hit?: boolean;
		receiptsRevision?: string;
	} = {},
): FetchQuestion {
	return async (address) => {
		const url = new URL(address);
		onRequest?.(url.href);
		if (url.pathname === '/v2/cities') {
			return Response.json(
				{
					cleaning_version: 13,
					answer_revision: 'rev-1',
					providers,
				},
				{ headers: { 'x-transit-record-receipts': receiptsRevision } },
			);
		}
		const scheduleMatch = url.pathname.match(/^\/v2\/([^/]+)\/schedule(?:-index)?$/);
		if (scheduleMatch) {
			const cityId = scheduleMatch[1]!;
			return Response.json({
				schedule: { routes: routesByCity[cityId] ?? [{ id: '1' }, { id: '2' }] },
			});
		}
		const headers: Record<string, string> = {};
		if (stored) headers['server-timing'] = 'store;desc=r2;dur=5';
		if (hit) headers['x-transit-cache'] = 'hit';
		return Response.json({ ok: true }, { headers });
	};
}

describe('parseWarmArgs', () => {
	it('reads env defaults and lets CLI flags override them', () => {
		const fromEnv = parseWarmArgs([], {
			ENGINE_WARM_MAX_MINUTES: '25',
			ENGINE_WARM_PACING_MS: '150',
			ENGINE_WARM_MAX_LINES_PER_CITY: '25',
			ENGINE_WARM_EXTENDED: '1',
			ENGINE_WARM_FORCE: '1',
		});
		expect(fromEnv).toEqual({
			dryRun: false,
			verifyCache: false,
			extended: true,
			force: true,
			maxMinutes: 25,
			pacingMs: 150,
			maxLinesPerCity: 25,
		});

		const overridden = parseWarmArgs(
			['--max-minutes', '10', '--pacing-ms=50', '--max-lines-per-city', '5', '--force'],
			{ ENGINE_WARM_MAX_MINUTES: '25', ENGINE_WARM_PACING_MS: '150' },
		);
		expect(overridden).toMatchObject({
			force: true,
			maxMinutes: 10,
			pacingMs: 50,
			maxLinesPerCity: 5,
		});
	});

	it('rejects invalid numeric flags and incompatible combinations', () => {
		expect(() => parseWarmArgs(['--dry-run', '--verify-cache'], {})).toThrow();
		expect(() => parseWarmArgs(['--max-minutes', '-1'], {})).toThrow();
		expect(() => parseWarmArgs(['--pacing-ms', '1.5'], {})).toThrow();
		expect(() => parseWarmArgs(['--max-lines-per-city', 'abc'], {})).toThrow();
		expect(() => parseWarmArgs(['--unknown'], {})).toThrow();
	});
});

describe('warm-default-views 12-city scalability', () => {
	const fixedNow = () => new Date('2026-11-22T12:00:00Z');
	const providers = [
		{
			id: 'alpha',
			timezone: 'America/Toronto',
			record_through: '2026-11-20',
			inputs: { i3_alerts: false, service_alerts: false },
		},
		{
			id: 'beta',
			timezone: 'America/Toronto',
			record_through: '2026-11-20',
			inputs: { i3_alerts: false, service_alerts: false },
		},
	];

	it('refuses a city catalogue whose id is missing or not in the catalogue form', async () => {
		const stateDir = await makeTempDir('warm-state-');
		for (const id of ['a'.repeat(65), '-alpha', 'Alpha', undefined]) {
			const listed = [{ ...providers[0]!, id: id as string }];
			await expect(
				runWarm([], {
					env: { STATE_DIRECTORY: stateDir },
					nowDate: fixedNow,
					wait: async () => {},
					log: () => {},
					fetcher: makeFakeFetcher(listed),
				}),
				String(id),
			).rejects.toThrow('Invalid public city catalog');
		}
	});

	it('saves per-city generation state, skips unchanged cities, and re-warms on change or --force', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13', '{"v":1}\n');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13', '{"v":1}\n');

		const requested: string[] = [];
		const env = {
			ENGINE_CLEAN_ROOT: cleanRoot,
			ENGINE_CLEANING_VERSION: '13',
			STATE_DIRECTORY: stateDir,
		};

		// First run warms both cities and saves per-city state files.
		const first = await runWarm([], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers, { onRequest: (u) => requested.push(u) }),
		});
		expect(first.ok).toBe(true);
		expect(first.skippedCities).toEqual([]);
		expect(first.savedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(await readFile(join(stateDir, 'city-alpha.generation'), 'utf8')).toMatch(
			/^[0-9a-f]{64}\n$/,
		);
		expect(await readFile(join(stateDir, 'city-beta.generation'), 'utf8')).toMatch(
			/^[0-9a-f]{64}\n$/,
		);

		// Second run with unchanged state skips both cities and sends zero warm requests.
		requested.length = 0;
		const second = await runWarm([], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers, { onRequest: (u) => requested.push(u) }),
		});
		expect(second.ok).toBe(true);
		expect(second.skippedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(second.sent).toBe(0);
		expect(requested).toEqual(['https://data.yesid.dev/v2/cities']);

		// Updating only beta's manifest re-warms beta while still skipping alpha.
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13', '{"v":2}\n');
		requested.length = 0;
		const third = await runWarm([], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers, { onRequest: (u) => requested.push(u) }),
		});
		expect(third.ok).toBe(true);
		expect(third.skippedCities).toEqual(['alpha']);
		expect(third.savedCities).toEqual(['beta']);
		expect(requested.some((u) => u.includes('/v2/alpha/'))).toBe(false);
		expect(requested.some((u) => u.includes('/v2/beta/'))).toBe(true);

		// --force ignores saved generation and re-warms both cities.
		requested.length = 0;
		const forced = await runWarm(['--force'], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers, { onRequest: (u) => requested.push(u) }),
		});
		expect(forced.ok).toBe(true);
		expect(forced.skippedCities).toEqual([]);
		expect(forced.savedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(requested.some((u) => u.includes('/v2/alpha/'))).toBe(true);
		expect(requested.some((u) => u.includes('/v2/beta/'))).toBe(true);
	});

	it('isolates per-city state saving when a brand-new unmeasured city is present', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');

		const withUnmeasured = [
			providers[0]!,
			{
				id: 'newcity',
				timezone: 'America/Toronto',
				record_through: null,
				inputs: { i3_alerts: false, service_alerts: false },
			},
		];
		const result = await runWarm([], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(withUnmeasured),
		});
		// A city with no recorded day has nothing to warm: it is named, and the run still succeeds.
		expect(result.awaitingFirstDay).toEqual(['newcity']);
		expect(result.missing).toEqual([]);
		expect(result.ok).toBe(true);
		// Healthy alpha still persisted its generation file despite newcity being unmeasured.
		expect(result.savedCities).toEqual(['alpha']);
		expect(await readFile(join(stateDir, 'city-alpha.generation'), 'utf8')).toMatch(
			/^[0-9a-f]{64}\n$/,
		);
	});

	it('still fails when a city with a recorded day has no day file on this host', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');

		const result = await runWarm([], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers),
		});
		expect(result.missing).toEqual(['beta']);
		expect(result.awaitingFirstDay).toEqual([]);
		expect(result.ok).toBe(false);
	});

	it('stops cleanly at a batch boundary when --max-minutes budget is reached without failing', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');

		let clockMs = 0;
		const batchesLogged: Array<{ city: string | null; pass: string }> = [];
		const result = await runWarm(['--max-minutes', '1'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			nowMs: () => clockMs,
			wait: async (ms) => {
				clockMs += ms;
			},
			log: (line) => {
				const parsed = JSON.parse(line);
				if ('pass' in parsed) batchesLogged.push({ city: parsed.city, pass: parsed.pass });
			},
			fetcher: makeFakeFetcher(providers, {
				onRequest: (url) => {
					if (!url.endsWith('/v2/cities')) clockMs += 5_000;
				},
			}),
		});

		// Tier 1 alpha default runs first and pushes clock past the 60s budget before remaining batches.
		expect(result.budgetReached).toBe(true);
		expect(result.ok).toBe(true);
		expect(batchesLogged[0]).toEqual({ city: 'alpha', pass: 'default' });
		// Incomplete cities must not be persisted as warmed, and cold views/cities are listed truthfully.
		expect(result.savedCities).toEqual([]);
		expect(result.coldCities).toEqual(['alpha', 'beta']);
		expect(result.coldUrls.length).toBeGreaterThan(0);
		expect(result.coldUrls.some((url) => url.includes('/v2/beta/'))).toBe(true);
	});

	it('applies --pacing-ms between requests and between batches', async () => {
		let clock = 0;
		const waits: number[] = [];
		const urls = [
			'https://example.test/v2/demo/a',
			'https://example.test/v2/demo/b',
			'https://example.test/v2/demo/c',
		];
		await warmQuestions(urls, {
			now: () => clock,
			pacingMs: 150,
			wait: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			fetcher: async () => Response.json({}),
		});
		expect(waits).toEqual([150, 150]);
	});

	it('prioritizes Tier 1 defaults before Tier 2 follow-ups before Tier 3 extended and caps --max-lines-per-city', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');

		const batchOrder: Array<string> = [];
		const seenLineIds = new Set<string>();

		const line = (id: string) => ({ id: lineIdSchema().parse(id) });
		expect(capRoutesForCity([line('1'), line('2'), line('1'), line('3')], 2)).toEqual([
			line('1'),
			line('2'),
		]);

		const result = await runWarm(['--extended', '--max-lines-per-city', '2'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: (line) => {
				const parsed = JSON.parse(line);
				if ('pass' in parsed) batchOrder.push(`${parsed.city ?? 'shared'}:${parsed.pass}`);
			},
			fetcher: makeFakeFetcher(providers, {
				routesByCity: {
					alpha: [{ id: '10' }, { id: '20' }, { id: '30' }, { id: '40' }],
					beta: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
				},
				onRequest: (href) => {
					const line = new URL(href).searchParams.get('line');
					if (line) seenLineIds.add(line);
				},
			}),
		});

		expect(result.ok).toBe(true);
		expect(batchOrder).toEqual([
			'alpha:default',
			'beta:default',
			'shared:default',
			'alpha:follow-up',
			'beta:follow-up',
			'alpha:extended screens',
			'beta:extended screens',
			'alpha:extended lines',
			'beta:extended lines',
		]);
		// Only the first 2 lines per city were warmed (30, 40, and C were excluded).
		expect(seenLineIds).toEqual(new Set(['10', '20', 'A', 'B']));
	});

	it('waits at most a minute for a refreshing schedule, whatever Retry-After asks', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');
		const waits: number[] = [];
		const answer = makeFakeFetcher(providers);
		let refused = false;

		const result = await runWarm(['--extended'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async (ms) => {
				waits.push(ms);
			},
			log: () => {},
			fetcher: async (address, options) => {
				if (!refused && new URL(address).pathname.includes('/schedule')) {
					refused = true;
					return new Response(null, { status: 503, headers: { 'retry-after': '600' } });
				}
				return answer(address, options);
			},
		});

		expect(result.ok).toBe(true);
		expect(waits.filter((ms) => ms > 0)).toEqual([60_000]);
	});

	it('keys each city on its own receipts, not on a revision any city changes', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');
		const requested: string[] = [];
		const baseOpts = {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
		};
		const fetcher = (receiptsRevision: string) =>
			makeFakeFetcher(providers, { receiptsRevision, onRequest: (u) => requested.push(u) });

		const first = await runWarm([], { ...baseOpts, fetcher: fetcher('rcpt-1') });
		expect(first.savedCities.toSorted()).toEqual(['alpha', 'beta']);

		// The global receipts revision moves whenever any city gains a day: nothing re-warms.
		requested.length = 0;
		const unrelated = await runWarm([], { ...baseOpts, fetcher: fetcher('rcpt-2') });
		expect(unrelated.skippedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(unrelated.sent).toBe(0);

		// A rebuilt earlier day of beta, outside the newest day, re-warms beta only.
		await writeCityManifest(cleanRoot, 'beta', '2026-11-12', '13', '{"rebuilt":true}\n');
		requested.length = 0;
		const betaDay = await runWarm([], { ...baseOpts, fetcher: fetcher('rcpt-3') });
		expect(betaDay.skippedCities).toEqual(['alpha']);
		expect(betaDay.savedCities).toEqual(['beta']);
		expect(requested.some((u) => u.includes('/v2/alpha/'))).toBe(false);

		// A new stretch receipt of alpha re-warms alpha only.
		const stretch = join(cleanRoot, 'stretch', 'v13', 'alpha', '2026-11-20');
		await mkdir(stretch, { recursive: true });
		await writeFile(join(stretch, 'manifest.json'), '{"stretch":1}\n', 'utf8');
		const alphaStretch = await runWarm([], { ...baseOpts, fetcher: fetcher('rcpt-3') });
		expect(alphaStretch.skippedCities).toEqual(['beta']);
		expect(alphaStretch.savedCities).toEqual(['alpha']);
	});

	it('digests only the city own day and stretch manifests up to the cleaning version', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		const before = await cityReceiptsDigest(cleanRoot, 'alpha', 13);
		expect(before).toMatch(/^[0-9a-f]{64}$/);
		// Another city, a newer cleaning version and stray folders leave it unchanged.
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13', '{"other":true}\n');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '14', '{"next":true}\n');
		await mkdir(join(cleanRoot, 'alpha', 'not-a-day', 'v13'), { recursive: true });
		expect(await cityReceiptsDigest(cleanRoot, 'alpha', 13)).toBe(before);
		// A changed manifest of the city itself changes it.
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13', '{"changed":true}\n');
		expect(await cityReceiptsDigest(cleanRoot, 'alpha', 13)).not.toBe(before);
		expect(await cityReceiptsDigest(cleanRoot, 'missing', 13)).toMatch(/^[0-9a-f]{64}$/);
	});

	it('saves each city default views as soon as they are warm and resumes with later passes', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');
		const env = {
			ENGINE_CLEAN_ROOT: cleanRoot,
			ENGINE_CLEANING_VERSION: '13',
			STATE_DIRECTORY: stateDir,
		};

		// The time budget runs out once Tier 1 is done, before any follow-up is sent.
		let clockMs = 0;
		const passes: string[] = [];
		const defaultViews: string[] = [];
		let tierOneDone = false;
		const logPasses = (line: string) => {
			const parsed = JSON.parse(line);
			if ('pass' in parsed) passes.push(`${parsed.city ?? 'shared'}:${parsed.pass}`);
		};
		const interrupted = await runWarm(['--max-minutes', '10'], {
			env,
			nowDate: fixedNow,
			nowMs: () => clockMs,
			wait: async (ms) => {
				clockMs += ms;
			},
			log: logPasses,
			fetcher: makeFakeFetcher(providers, {
				onRequest: (url) => {
					if (url.endsWith('/v2/cities')) return;
					if (url === sharedDefaultQuestion) {
						tierOneDone = true;
						clockMs += 11 * 60_000;
					} else if (!tierOneDone) {
						defaultViews.push(url);
					}
				},
			}),
		});
		expect(interrupted.budgetReached).toBe(true);
		expect(interrupted.savedCities).toEqual([]);
		expect(interrupted.defaultSavedCities).toEqual(['alpha', 'beta']);
		expect(interrupted.coldCities).toEqual(['alpha', 'beta']);
		expect(passes).toEqual(['alpha:default', 'beta:default', 'shared:default']);
		expect(defaultViews.length).toBeGreaterThan(0);
		expect(await readFile(join(stateDir, 'city-alpha.default.generation'), 'utf8')).toMatch(
			/^[0-9a-f]{64}\n$/,
		);

		// The next run sends no default view again and finishes the follow-ups.
		passes.length = 0;
		const requested: string[] = [];
		const resumed = await runWarm([], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: logPasses,
			fetcher: makeFakeFetcher(providers, { onRequest: (u) => requested.push(u) }),
		});
		expect(resumed.ok).toBe(true);
		expect(passes).toEqual(['alpha:follow-up', 'beta:follow-up']);
		expect(resumed.savedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(resumed.defaultSavedCities).toEqual([]);
		expect(requested.filter((u) => defaultViews.includes(u))).toEqual([]);

		// With every pass warm, a third run skips both cities outright.
		const settled = await runWarm([], {
			env,
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: makeFakeFetcher(providers),
		});
		expect(settled.skippedCities.toSorted()).toEqual(['alpha', 'beta']);
		expect(settled.sent).toBe(0);
	});

	it('paces only after views the Engine answered, never after cache hits', async () => {
		let clock = 0;
		const waits: number[] = [];
		const urls = [
			'https://example.test/v2/demo/a',
			'https://example.test/v2/demo/b',
			'https://example.test/v2/demo/c',
			'https://example.test/v2/demo/d',
		];
		const cold = new Set([urls[1]]);
		await warmQuestions(urls, {
			now: () => clock,
			pacingMs: 150,
			wait: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			fetcher: async (address) =>
				Response.json(
					{},
					cold.has(String(address))
						? { headers: { 'server-timing': 'store;desc=r2;dur=5' } }
						: { headers: { 'cache-status': 'Transit; hit' } },
				),
		});
		// Only the cold view b is followed by a pause.
		expect(waits).toEqual([150]);
	});

	it('skips the pause between batches when the last view was a cache hit', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		await writeCityManifest(cleanRoot, 'beta', '2026-11-20', '13');
		const waits: number[] = [];
		const answer = makeFakeFetcher(providers, { stored: false });
		const result = await runWarm(['--pacing-ms', '150'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async (ms) => {
				waits.push(ms);
			},
			log: () => {},
			// Every view, the schedule ones included, comes from the cache.
			fetcher: async (address, options) => {
				const response = await answer(address, options);
				const headers = new Headers(response.headers);
				headers.set('x-transit-cache', 'hit');
				return new Response(response.body, { status: response.status, headers });
			},
		});
		expect(result.ok).toBe(true);
		expect(result.sent).toBeGreaterThan(0);
		expect(result.hits).toBe(result.sent);
		expect(waits).toEqual([]);
	});

	it('stops mid-batch inside warmQuestions when deadlineMs is reached', async () => {
		let clock = 0;
		const seen: string[] = [];
		const urls = [
			'https://example.test/v2/demo/1',
			'https://example.test/v2/demo/2',
			'https://example.test/v2/demo/3',
		];
		const result = await warmQuestions(urls, {
			now: () => clock,
			deadlineMs: 100,
			wait: async () => {},
			fetcher: async (address) => {
				seen.push(String(address));
				clock += 60;
				return Response.json({});
			},
		});
		expect(result.budgetReached).toBe(true);
		expect(seen).toEqual([urls[0], urls[1]]);
		expect(result.requests).toHaveLength(2);
		expect(result.coldUrls).toEqual([urls[2]]);
	});

	it('waits out 503 Retry-After responses inside warmQuestions and finishes cleanly', async () => {
		let clock = 0;
		const waits: number[] = [];
		const attempts = new Map<string, number>();
		const urls = [
			'https://example.test/v2/demo/measure?from=2026-11-20&to=2026-11-20&measure=punctuality',
			'https://example.test/v2/demo/data-health?from=2026-11-20&to=2026-11-20',
		];
		const result = await warmQuestions(urls, {
			now: () => clock,
			pacingMs: 150,
			deadlineMs: 60_000,
			wait: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			fetcher: async (address) => {
				const key = String(address);
				const count = (attempts.get(key) ?? 0) + 1;
				attempts.set(key, count);
				if (key === urls[0] && count <= 2) {
					return Response.json(
						{ message: 'busy, try again' },
						{ status: 503, headers: { 'retry-after': count === 1 ? '2' : '3' } },
					);
				}
				return Response.json({ ok: true });
			},
		});

		expect(result.budgetReached).toBe(false);
		expect(result.pressureYielded).toBe(false);
		expect(result.busyRetries).toBe(2);
		expect(result.coldUrls).toEqual([]);
		expect(result.requests.map((r) => r.outcome)).toEqual(['answered', 'answered']);
		expect(result.requests[0]?.busyRetries).toBe(2);
		// Retry-After backs off exponentially on repeated busy refusals for the same view.
		expect(waits).toEqual([2_000, 6_000, 150]);
	});

	it('stops a batch early under sustained visitor pressure and leaves the remaining views cold', async () => {
		let clock = 0;
		const waits: number[] = [];
		const seen: string[] = [];
		const urls = [
			'https://example.test/v2/demo/1',
			'https://example.test/v2/demo/2',
			'https://example.test/v2/demo/3',
		];
		const result = await warmQuestions(urls, {
			now: () => clock,
			pacingMs: 150,
			maxBusyRetries: 5,
			maxBatchBusyRetries: 3,
			wait: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			fetcher: async (address) => {
				seen.push(String(address));
				if (String(address) === urls[0]) {
					return Response.json({ ok: true });
				}
				return Response.json(
					{ message: 'busy, try again' },
					{ status: 503, headers: { 'retry-after': '2' } },
				);
			},
		});

		expect(result.budgetReached).toBe(false);
		expect(result.pressureYielded).toBe(true);
		expect(result.busyRetries).toBe(3);
		expect(result.busyReasons).toEqual({ busy: 4 });
		expect(result.requests.map((r) => r.outcome)).toEqual(['answered']);
		expect(result.coldUrls).toEqual([urls[1], urls[2]]);
		expect(waits).toEqual([150, 2_000, 4_000, 8_000]);
		expect(seen).toEqual([urls[0], urls[1], urls[1], urls[1], urls[1]]);
	});

	it('logs coldCities and per-reason warm refusal counts when a city yields under pressure in runWarm', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		const oneProvider = [providers[0]!];
		const lines: Record<string, unknown>[] = [];
		const baseFetcher = makeFakeFetcher(oneProvider);
		const result = await runWarm(['--max-minutes', '10'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: (line) => {
				lines.push(JSON.parse(line) as Record<string, unknown>);
			},
			fetcher: async (address, options) => {
				const url = new URL(address);
				if (url.pathname !== '/v2/cities') {
					return Response.json(
						{ message: 'busy, try again' },
						{
							status: 503,
							headers: {
								'retry-after': '2',
								'x-transit-warm-reason': 'visitor_active',
							},
						},
					);
				}
				return baseFetcher(address, options);
			},
		});

		expect(result.ok).toBe(true);
		expect(result.pressureYielded).toBe(true);
		expect(result.savedCities).toEqual([]);
		expect(result.coldCities).toEqual(['alpha']);
		expect(lines.some((entry) => entry.warmRefusalReason === 'visitor_active')).toBe(true);
		const summary = lines.at(-1);
		expect(summary?.coldCities).toEqual(['alpha']);
	});

	it('keeps warming a city when views succeed after occasional busy retries', async () => {
		let clock = 0;
		const attempts = new Map<string, number>();
		const urls = Array.from({ length: 12 }, (_, idx) => `https://example.test/v2/demo/${idx + 1}`);
		const result = await warmQuestions(urls, {
			now: () => clock,
			pacingMs: 0,
			maxBusyRetries: 4,
			maxBatchBusyRetries: 3,
			wait: async (ms) => {
				clock += ms;
			},
			fetcher: async (address) => {
				const key = String(address);
				const count = (attempts.get(key) ?? 0) + 1;
				attempts.set(key, count);
				if (count === 1) {
					return Response.json(
						{ message: 'busy, try again' },
						{
							status: 503,
							headers: {
								'retry-after': '2',
								'x-transit-warm-reason': 'visitor_active',
							},
						},
					);
				}
				return Response.json({ ok: true });
			},
		});

		expect(result.pressureYielded).toBe(false);
		expect(result.coldUrls).toEqual([]);
		expect(result.busyRetries).toBe(12);
		expect(result.busyReasons).toEqual({ visitor_active: 12 });
		expect(result.requests.every((r) => r.outcome === 'answered')).toBe(true);
	});

	it('stops cleanly and lists cold views when Retry-After would exceed the time budget', async () => {
		let clock = 0;
		const waits: number[] = [];
		const urls = [
			'https://example.test/v2/demo/1',
			'https://example.test/v2/demo/2',
			'https://example.test/v2/demo/3',
		];
		const result = await warmQuestions(urls, {
			now: () => clock,
			deadlineMs: 7_000,
			wait: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			fetcher: async (address) => {
				if (String(address) === urls[0]) {
					clock += 1_000;
					return Response.json({ ok: true });
				}
				return Response.json(
					{ message: 'busy, try again' },
					{ status: 503, headers: { 'retry-after': '4' } },
				);
			},
		});

		// First busy waits 4s (t=5s); second busy needs 8s (4s * 2, 5+8 >= 7s budget) so it stops without sleeping.
		expect(result.budgetReached).toBe(true);
		expect(result.busyRetries).toBe(1);
		expect(waits).toEqual([4_000]);
		expect(result.requests.map((r) => r.outcome)).toEqual(['answered']);
		expect(result.coldUrls).toEqual([urls[1], urls[2]]);
	});

	it('succeeds in runWarm when transient busy answers recover, and reports unresolved cold views truthfully', async () => {
		const cleanRoot = await makeTempDir('warm-clean-');
		const stateDir = await makeTempDir('warm-state-');
		await writeCityManifest(cleanRoot, 'alpha', '2026-11-20', '13');
		const oneProvider = [providers[0]!];

		let busyLeft = 2;
		const baseFetcher = makeFakeFetcher(oneProvider);
		const recovered = await runWarm(['--max-minutes', '5'], {
			env: {
				ENGINE_CLEAN_ROOT: cleanRoot,
				ENGINE_CLEANING_VERSION: '13',
				STATE_DIRECTORY: stateDir,
			},
			nowDate: fixedNow,
			wait: async () => {},
			log: () => {},
			fetcher: async (address, options) => {
				const url = new URL(address);
				if (url.pathname !== '/v2/cities' && busyLeft > 0) {
					busyLeft--;
					return Response.json(
						{ message: 'busy, try again' },
						{ status: 503, headers: { 'retry-after': '2' } },
					);
				}
				return baseFetcher(address, options);
			},
		});

		expect(recovered.ok).toBe(true);
		expect(recovered.busy).toBe(0);
		expect(recovered.busyRetries).toBe(2);
		expect(recovered.coldUrls).toEqual([]);
		expect(recovered.savedCities).toEqual(['alpha']);

		// When a single view stays busy past maxBusyRetries without a deadline, runWarm reports it truthfully.
		const stuckUrls = ['https://example.test/v2/alpha/stuck', 'https://example.test/v2/alpha/ok'];
		const exhausted = await warmQuestions(stuckUrls, {
			maxBusyRetries: 2,
			wait: async () => {},
			fetcher: async (address) =>
				String(address) === stuckUrls[0]
					? Response.json({ message: 'busy' }, { status: 503, headers: { 'retry-after': '1' } })
					: Response.json({ ok: true }),
		});
		expect(exhausted.budgetReached).toBe(false);
		expect(exhausted.busyRetries).toBe(2);
		expect(exhausted.requests.map((r) => r.outcome)).toEqual(['busy', 'answered']);
		expect(exhausted.coldUrls).toEqual([stuckUrls[0]]);
	});
});
