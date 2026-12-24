import { createHash } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
	defaultCityQuestions,
	defaultPeriod,
	extendedCityQuestions,
	sharedDefaultQuestion,
	type WarmCity,
	type WarmLine,
} from '../src/lib/server/defaultQuestions.ts';
import { validCityId } from '../src/lib/engine/cityId.ts';
import { retryWindowMs } from '../src/lib/features/record/recordRetrySteps.ts';
import { frameClock, presetPeriod } from '../src/lib/site/frameState.ts';
import {
	citiesQuestion,
	QUESTION_ORIGIN,
	questionUrl,
	scheduleQuestion,
} from '../src/lib/server/engineQuestion.ts';

const REQUEST_TIMEOUT_MS = 30_000;
// Allow the proxy's 45-second Record budget and time to store and return the answer.
const RECORD_REQUEST_TIMEOUT_MS = 50_000;
const DEFAULT_MAX_BUSY_RETRIES = 6;
const DEFAULT_MAX_BATCH_BUSY_RETRIES = 6;
const MAX_RETRY_AFTER_S = 60;

export type FetchQuestion = (url: string | URL, options?: RequestInit) => Promise<Response>;

export type WarmOptions = {
	dryRun: boolean;
	verifyCache: boolean;
	extended: boolean;
	force: boolean;
	maxMinutes: number;
	pacingMs: number;
	maxLinesPerCity: number;
};

export type WarmDeps = {
	env?: Record<string, string | undefined>;
	fetcher?: FetchQuestion;
	nowDate?: () => Date;
	nowMs?: () => number;
	wait?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
};

export type WarmRunSummary = {
	ok: boolean;
	dryRun: boolean;
	urls: string[];
	missing: string[];
	/** Cities with no full recorded day yet: there is no Record view to warm. */
	awaitingFirstDay: string[];
	skippedCities: string[];
	savedCities: string[];
	/** Cities whose default views were warmed and saved this run, ahead of their later passes. */
	defaultSavedCities: string[];
	budgetReached: boolean;
	pressureYielded: boolean;
	sent: number;
	answered: number;
	busy: number;
	busyRetries: number;
	deferred: number;
	failed: number;
	coldCities: string[];
	coldUrls: string[];
	hits: number;
	responseBytes: number;
	stored: number;
	storedBytes: number;
	incompleteExtended: boolean;
	probesPassed: boolean;
	elapsedMs: number;
};

const USAGE =
	'Usage: bun warm-default-views.ts [--dry-run | --verify-cache] [--extended] [--force] ' +
	'[--max-minutes <N>] [--pacing-ms <N>] [--max-lines-per-city <N>]';

function parseNonNegativeNumber(
	raw: string,
	label: string,
	{ integer }: { integer: boolean },
): number {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error(`Invalid ${label}: value is empty`);
	const value = Number(trimmed);
	if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
		throw new Error(`Invalid ${label}: expected a non-negative ${integer ? 'integer' : 'number'}`);
	}
	return value;
}

export function parseWarmArgs(
	args: string[],
	env: Record<string, string | undefined> = process.env,
): WarmOptions {
	let dryRun = false;
	let verifyCache = false;
	let extended = env.ENGINE_WARM_EXTENDED === '1';
	let force = env.ENGINE_WARM_FORCE === '1';
	let maxMinutes = env.ENGINE_WARM_MAX_MINUTES
		? parseNonNegativeNumber(env.ENGINE_WARM_MAX_MINUTES, 'ENGINE_WARM_MAX_MINUTES', {
				integer: false,
			})
		: 0;
	let pacingMs = env.ENGINE_WARM_PACING_MS
		? parseNonNegativeNumber(env.ENGINE_WARM_PACING_MS, 'ENGINE_WARM_PACING_MS', {
				integer: true,
			})
		: 0;
	let maxLinesPerCity = env.ENGINE_WARM_MAX_LINES_PER_CITY
		? parseNonNegativeNumber(env.ENGINE_WARM_MAX_LINES_PER_CITY, 'ENGINE_WARM_MAX_LINES_PER_CITY', {
				integer: true,
			})
		: 0;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === '--dry-run') {
			dryRun = true;
		} else if (arg === '--verify-cache') {
			verifyCache = true;
		} else if (arg === '--extended') {
			extended = true;
		} else if (arg === '--force') {
			force = true;
		} else if (arg === '--max-minutes' || arg.startsWith('--max-minutes=')) {
			const raw = arg.includes('=') ? arg.slice('--max-minutes='.length) : args[++index];
			if (raw === undefined) throw new Error(USAGE);
			maxMinutes = parseNonNegativeNumber(raw, '--max-minutes', { integer: false });
		} else if (arg === '--pacing-ms' || arg.startsWith('--pacing-ms=')) {
			const raw = arg.includes('=') ? arg.slice('--pacing-ms='.length) : args[++index];
			if (raw === undefined) throw new Error(USAGE);
			pacingMs = parseNonNegativeNumber(raw, '--pacing-ms', { integer: true });
		} else if (arg === '--max-lines-per-city' || arg.startsWith('--max-lines-per-city=')) {
			const raw = arg.includes('=') ? arg.slice('--max-lines-per-city='.length) : args[++index];
			if (raw === undefined) throw new Error(USAGE);
			maxLinesPerCity = parseNonNegativeNumber(raw, '--max-lines-per-city', { integer: true });
		} else {
			throw new Error(USAGE);
		}
	}

	if (dryRun && verifyCache) {
		throw new Error(USAGE);
	}

	return {
		dryRun,
		verifyCache,
		extended,
		force,
		maxMinutes,
		pacingMs,
		maxLinesPerCity,
	};
}

export function capRoutesForCity(routes: WarmLine[], maxLinesPerCity: number): WarmLine[] {
	const seen = new Set<string>();
	const unique: WarmLine[] = [];
	for (const route of routes) {
		if (seen.has(route.id)) continue;
		seen.add(route.id);
		unique.push(route);
		if (maxLinesPerCity > 0 && unique.length >= maxLinesPerCity) break;
	}
	return unique;
}

export function authenticatedWarmFetch(
	token: string,
	fetcher: FetchQuestion = fetch,
): FetchQuestion {
	return (address, options) => {
		const url = new URL(address);
		if (url.origin !== QUESTION_ORIGIN || !url.pathname.startsWith('/v2/')) {
			throw new Error('Warm-up only accepts Transit question URLs');
		}
		const headers = new Headers(options?.headers);
		headers.set('authorization', 'Bearer ' + token);
		url.pathname = '/v2/internal/warm/' + url.pathname.slice('/v2/'.length);
		return fetcher(url, { ...options, headers, redirect: 'error' });
	};
}

async function engineCredential(env: Record<string, string | undefined>) {
	const path = env.ENGINE_ACCESS_TOKEN_FILE;
	if (!path) throw new Error('Set ENGINE_ACCESS_TOKEN_FILE for the authenticated warmer');
	const token = (await readFile(path, 'utf8')).trim();
	if (!token || /[\r\n]/.test(token)) throw new Error('Invalid engine access token file');
	return token;
}

function requestOptions(timeoutMs = REQUEST_TIMEOUT_MS) {
	return { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' } as const;
}

function parseRetryAfterMs(header: string | null, fallbackSeconds = 5): number {
	const trimmed = header?.trim() ?? '';
	if (/^\d+$/.test(trimmed)) {
		return Math.min(MAX_RETRY_AFTER_S, Math.max(1, Number(trimmed))) * 1000;
	}
	return fallbackSeconds * 1000;
}

export async function warmQuestions(
	urls: string[],
	{
		fetcher = fetch,
		now = () => performance.now(),
		wait = delay,
		pacingMs = 0,
		deadlineMs = null,
		maxBusyRetries = DEFAULT_MAX_BUSY_RETRIES,
		maxBatchBusyRetries = DEFAULT_MAX_BATCH_BUSY_RETRIES,
	}: {
		fetcher?: FetchQuestion;
		now?: () => number;
		wait?: (ms: number) => Promise<void>;
		pacingMs?: number;
		deadlineMs?: number | null;
		maxBusyRetries?: number;
		maxBatchBusyRetries?: number;
	} = {},
) {
	const start = now();
	const requests = [];
	const coldUrls: string[] = [];
	let budgetReached = false;
	let pressureYielded = false;
	let totalBusyRetries = 0;
	let consecutiveBusyRetries = 0;
	const busyReasons: Record<string, number> = {};
	// The VM allows one request per engine lane. Keep one request in flight across all cities.
	for (let index = 0; index < urls.length; index++) {
		if (deadlineMs !== null && now() >= deadlineMs) {
			budgetReached = true;
			coldUrls.push(...urls.slice(index));
			break;
		}
		const url = urls[index]!;
		let backoffMs = 0;
		const sent = now();
		let outcome: 'answered' | 'busy' | 'deferred' | 'failed' = 'failed';
		let hit = false;
		let edge: string | null = null;
		let status: number | null = null;
		let bytes = 0;
		let stored = false;
		let urlBusyRetries = 0;
		let stoppedForBudget = false;
		let stoppedForPressure = false;
		const { searchParams } = new URL(url);
		const dated = searchParams.has('from') && searchParams.has('to');

		while (true) {
			try {
				const response = await fetcher(
					url,
					requestOptions(dated ? RECORD_REQUEST_TIMEOUT_MS : undefined),
				);
				status = response.status;
				hit =
					response.headers.get('cache-status')?.includes('Transit; hit') === true ||
					response.headers.get('x-transit-cache')?.toLowerCase() === 'hit';
				edge = response.headers.get('cf-ray')?.match(/-([A-Z]{3})$/)?.[1] ?? null;
				stored = /(?:^|, )store;desc=r2;dur=/.test(response.headers.get('server-timing') ?? '');
				if (response.status === 503 && response.headers.has('retry-after')) {
					await response.body?.cancel();
					const reason = response.headers.get('x-transit-warm-reason')?.trim() || 'busy';
					busyReasons[reason] = (busyReasons[reason] ?? 0) + 1;
					const baseWaitMs = Math.max(
						parseRetryAfterMs(response.headers.get('retry-after')),
						pacingMs,
					);
					const retryWaitMs = Math.min(MAX_RETRY_AFTER_S * 1000, baseWaitMs * 2 ** urlBusyRetries);
					if (deadlineMs !== null && now() + retryWaitMs >= deadlineMs) {
						stoppedForBudget = true;
						break;
					}
					if (maxBatchBusyRetries > 0 && consecutiveBusyRetries >= maxBatchBusyRetries) {
						stoppedForPressure = true;
						break;
					}
					if (urlBusyRetries < maxBusyRetries) {
						urlBusyRetries++;
						totalBusyRetries++;
						consecutiveBusyRetries++;
						await wait(retryWaitMs);
						if (deadlineMs !== null && now() >= deadlineMs) {
							stoppedForBudget = true;
							break;
						}
						continue;
					}
					outcome = 'busy';
					backoffMs = retryWaitMs;
					break;
				}
				consecutiveBusyRetries = 0;
				if (response.status === 409) {
					const { reason } = await response.json();
					if (
						reason === 'segment_runs_version_required' ||
						reason === 'network_corridors_unsupported' ||
						reason === 'delay_distribution_unsupported'
					) {
						outcome = 'deferred';
					}
				} else {
					bytes = (await response.arrayBuffer()).byteLength;
					if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
						if (response.headers.get('x-transit-answer') !== 'last-good') outcome = 'answered';
					}
				}
				break;
			} catch {
				// A transport failure is counted and the remaining questions still run.
				backoffMs = 15_000;
				break;
			}
		}

		if (stoppedForBudget) {
			budgetReached = true;
			coldUrls.push(...urls.slice(index));
			break;
		}
		if (stoppedForPressure) {
			pressureYielded = true;
			coldUrls.push(...urls.slice(index));
			break;
		}
		if (outcome === 'busy' || outcome === 'failed') {
			coldUrls.push(url);
		}
		requests.push({
			outcome,
			status,
			hit,
			edge,
			bytes,
			stored,
			busyRetries: urlBusyRetries,
			elapsedMs: Math.round(now() - sent),
		});
		// Carry engine backpressure across batch boundaries too, and pace only after a view the
		// Engine answered: a cache hit never reached it, so the next view can go at once.
		const nextPauseMs =
			backoffMs > 0
				? Math.max(backoffMs, pacingMs)
				: pacingMs > 0 && index + 1 < urls.length && !hit
					? pacingMs
					: 0;
		if (nextPauseMs > 0) {
			if (deadlineMs !== null && now() + nextPauseMs >= deadlineMs) {
				budgetReached = true;
				coldUrls.push(...urls.slice(index + 1));
				break;
			}
			await wait(nextPauseMs);
		}
	}
	return {
		requests,
		elapsedMs: Math.round(now() - start),
		budgetReached,
		pressureYielded,
		busyRetries: totalBusyRetries,
		busyReasons,
		coldUrls,
	};
}

async function publicCatalog(fetcher: FetchQuestion) {
	const response = await fetcher(questionUrl(citiesQuestion), {
		...requestOptions(),
		headers: { 'cache-control': 'no-cache' },
	});
	if (!response.ok) throw new Error(`Public city catalog returned HTTP ${response.status}`);
	const { providers, answer_revision, cleaning_version } = (await response.json()) as {
		providers?: WarmCity[];
		answer_revision?: string;
		cleaning_version?: number;
	};
	if (
		!Array.isArray(providers) ||
		providers.length === 0 ||
		providers.some(
			(city) =>
				!validCityId(city?.id) ||
				typeof city.timezone !== 'string' ||
				typeof city.inputs !== 'object' ||
				!city.inputs,
		) ||
		new Set(providers.map(({ id }) => id)).size !== providers.length
	) {
		throw new Error('Invalid public city catalog');
	}
	return { providers, answer_revision, cleaning_version };
}

async function scheduledLines(
	city: WarmCity,
	fetcher: FetchQuestion,
	wait: (ms: number) => Promise<void>,
): Promise<WarmLine[]> {
	const url = questionUrl(scheduleQuestion(city.id));
	for (let attempt = 0; attempt < 3; attempt++) {
		const response = await fetcher(url, requestOptions());
		const refreshing = response.headers.get('x-transit-cache') === 'stale';
		if (response.ok && !refreshing) {
			const { schedule } = (await response.json()) as { schedule?: { routes?: WarmLine[] } };
			if (
				Array.isArray(schedule?.routes) &&
				schedule.routes.length &&
				schedule.routes.every((route) => typeof route?.id === 'string' && route.id)
			) {
				return schedule.routes;
			}
			throw new Error(`No lines in the current schedule for ${city.id}`);
		}
		await response.body?.cancel();
		if (!refreshing && response.status !== 503) {
			throw new Error(`Current schedule for ${city.id} returned HTTP ${response.status}`);
		}
		// A stale read starts the proxy's background refresh. Give it time to publish.
		const asked = Number(response.headers.get('retry-after')) * 1000;
		await wait(Math.max(5_000, retryWindowMs(asked)));
	}
	throw new Error(`Current schedule for ${city.id} is still refreshing`);
}

async function readSavedGeneration(path: string): Promise<string | null> {
	return readFile(path, 'utf8')
		.then((text) => text.trim())
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error;
			return null;
		});
}

async function writeSavedGeneration(path: string, generation: string): Promise<void> {
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, `${generation}\n`, 'utf8');
	await rename(tmp, path);
}

function sha256Hex(value: string | Uint8Array): string {
	return createHash('sha256').update(value).digest('hex');
}

const DAY_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const VERSION_FOLDER = /^v([1-9][0-9]*)$/;
const STRETCH_MONTH_FOLDER = /^\d{4}-\d{2}/;

async function folders(path: string): Promise<string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory())
			.map(({ name }) => name)
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

/**
 * One city's own Record and stretch receipts on this host, as the Engine reads them: every
 * day manifest up to the cleaning version, and every stretch day and month manifest. A
 * change in another city leaves this digest, and so this city's warm state, as it was.
 */
export async function cityReceiptsDigest(
	root: string,
	city: string,
	version: number,
): Promise<string> {
	const manifests: string[] = [];
	for (const day of await folders(join(root, city))) {
		if (!DAY_FOLDER.test(day)) continue;
		for (const edition of await folders(join(root, city, day))) {
			const match = VERSION_FOLDER.exec(edition);
			if (match && Number(match[1]) <= version) manifests.push(join(city, day, edition));
		}
	}
	for (const stretch of await folders(join(root, 'stretch'))) {
		if (!VERSION_FOLDER.test(stretch)) continue;
		const base = join('stretch', stretch, city);
		for (const day of await folders(join(root, base))) {
			if (DAY_FOLDER.test(day)) manifests.push(join(base, day));
		}
		for (const month of await folders(join(root, base, 'months'))) {
			if (STRETCH_MONTH_FOLDER.test(month)) manifests.push(join(base, 'months', month));
		}
	}
	const receipts = await Promise.all(
		manifests.map(async (folder) => {
			try {
				const bytes = await readFile(join(root, folder, 'manifest.json'));
				return `${folder.replaceAll('\\', '/')}:${sha256Hex(bytes)}`;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			}
		}),
	);
	return sha256Hex(receipts.filter((line) => line !== null).join('\n'));
}

type WarmBatch = {
	city: string | null;
	pass: 'default' | 'follow-up' | 'extended screens' | 'extended lines';
	urls: string[];
};

type CityTracker = {
	statePath: string | null;
	generation: string;
	defaultStatePath: string | null;
	defaultGeneration: string;
	expectedBatches: number;
	completedBatches: number;
	healthy: boolean;
};

export async function runWarm(args: string[], deps: WarmDeps = {}): Promise<WarmRunSummary> {
	const env = deps.env ?? process.env;
	const nowDate = deps.nowDate ?? (() => new Date());
	const nowMs = deps.nowMs ?? (() => performance.now());
	const wait = deps.wait ?? delay;
	const log = deps.log ?? ((line: string) => console.log(line));

	const options = parseWarmArgs(args, env);
	const started = nowMs();
	const now = nowDate();
	const fetcher =
		deps.fetcher ?? (options.dryRun ? fetch : authenticatedWarmFetch(await engineCredential(env)));
	const catalog = await publicCatalog(fetcher);
	const cities = catalog.providers;
	const root = env.ENGINE_CLEAN_ROOT;
	const version = env.ENGINE_CLEANING_VERSION;
	if (!options.dryRun && (!root || !version || !/^[1-9][0-9]*$/.test(version))) {
		throw new Error('Set ENGINE_CLEAN_ROOT and ENGINE_CLEANING_VERSION for the local clean mirror');
	}
	const stateDir = env.STATE_DIRECTORY?.trim() || null;

	const missing: string[] = [];
	const awaitingFirstDay: string[] = [];
	const skippedCities: string[] = [];
	const savedCities: string[] = [];
	const defaultSavedCities: string[] = [];
	const defaults: WarmBatch[] = [];
	const followUps: WarmBatch[] = [];
	const extraScreens: WarmBatch[] = [];
	const extraLines: WarmBatch[] = [];
	const allReadyDefaults: WarmBatch[] = [];
	const trackers = new Map<string, CityTracker>();

	for (const city of cities) {
		const clock = frameClock(city, now);
		const period = defaultPeriod(clock);
		// No recorded day yet means nothing to warm, which is not a failure. A city that
		// has one and still has no period, or no day file on this host, is one.
		const unready = city.record_through ? missing : awaitingFirstDay;
		if (!period) {
			unready.push(city.id);
			continue;
		}
		let manifestSha: string | null = null;
		let receipts: string | null = null;
		if (root && version && !options.dryRun) {
			try {
				const manifestBytes = await readFile(
					join(root, city.id, period.to, `v${version}`, 'manifest.json'),
				);
				manifestSha = sha256Hex(manifestBytes);
			} catch {
				unready.push(city.id);
				continue;
			}
			receipts = await cityReceiptsDigest(root, city.id, Number(version));
		}

		const defaultUrls = defaultCityQuestions(city, period);
		const citySeen = new Set(defaultUrls);
		for (const preset of ['28-days', 'this-month'] as const) {
			const extraPeriod = presetPeriod(preset, clock);
			if (extraPeriod?.to === period.to) {
				for (const url of defaultCityQuestions(city, extraPeriod, extraPeriod)) citySeen.add(url);
			}
		}
		const followUpUrls = [...citySeen].slice(defaultUrls.length);

		let screenUrls: string[] = [];
		let lineUrls: string[] = [];
		if (options.extended) {
			const routes = capRoutesForCity(
				await scheduledLines(city, fetcher, wait),
				options.maxLinesPerCity,
			);
			const { screens, lines } = extendedCityQuestions(city, clock, routes);
			screenUrls = screens.filter((url) => {
				if (citySeen.has(url)) return false;
				citySeen.add(url);
				return true;
			});
			lineUrls = lines.filter((url) => {
				if (citySeen.has(url)) return false;
				citySeen.add(url);
				return true;
			});
		}

		allReadyDefaults.push({ city: city.id, pass: 'default', urls: defaultUrls });

		const statePath = stateDir ? join(stateDir, `city-${city.id}.generation`) : null;
		const defaultStatePath = stateDir ? join(stateDir, `city-${city.id}.default.generation`) : null;
		// Keyed on this city's own receipts, never on a revision that any city's new day changes.
		const cityInputs = [
			catalog.cleaning_version ?? null,
			catalog.answer_revision ?? null,
			receipts,
			city.id,
			city.record_through ?? null,
			manifestSha,
			period.from,
			period.to,
		];
		const defaultGeneration = sha256Hex(JSON.stringify([...cityInputs, defaultUrls]));
		const generation = sha256Hex(
			JSON.stringify([
				...cityInputs,
				options.extended,
				options.maxLinesPerCity,
				defaultUrls,
				followUpUrls,
				screenUrls,
				lineUrls,
			]),
		);

		const useSavedState = !options.dryRun && !options.force && !options.verifyCache;
		if (useSavedState && statePath) {
			const saved = await readSavedGeneration(statePath);
			if (saved === generation) {
				skippedCities.push(city.id);
				continue;
			}
		}
		// A run that stopped after this city's default views resumes with its later passes.
		const defaultsWarm =
			useSavedState &&
			defaultStatePath !== null &&
			(await readSavedGeneration(defaultStatePath)) === defaultGeneration;

		let expectedBatches = 0;
		if (defaultUrls.length && !defaultsWarm) {
			defaults.push({ city: city.id, pass: 'default', urls: defaultUrls });
			expectedBatches++;
		}
		if (followUpUrls.length) {
			followUps.push({ city: city.id, pass: 'follow-up', urls: followUpUrls });
			expectedBatches++;
		}
		if (screenUrls.length) {
			extraScreens.push({ city: city.id, pass: 'extended screens', urls: screenUrls });
			expectedBatches++;
		}
		if (lineUrls.length) {
			extraLines.push({ city: city.id, pass: 'extended lines', urls: lineUrls });
			expectedBatches++;
		}

		if (expectedBatches === 0 && statePath) {
			// Only the default views were left to warm, and they already are.
			await writeSavedGeneration(statePath, generation);
			skippedCities.push(city.id);
			continue;
		}

		trackers.set(city.id, {
			statePath,
			generation,
			defaultStatePath,
			defaultGeneration,
			expectedBatches,
			completedBatches: 0,
			healthy: true,
		});
	}

	const sharedStatePath = stateDir ? join(stateDir, 'shared.generation') : null;
	const sharedGeneration = sha256Hex(
		JSON.stringify([
			catalog.cleaning_version ?? null,
			catalog.answer_revision ?? null,
			sharedDefaultQuestion,
		]),
	);
	let includeShared = options.dryRun || options.force || options.verifyCache || defaults.length > 0;
	if (!includeShared && sharedStatePath) {
		includeShared = (await readSavedGeneration(sharedStatePath)) !== sharedGeneration;
	}

	// Tier 1: defaults across all cities (+ shared method view), Tier 2: follow-ups, Tier 3: extended.
	const orderedBatches: WarmBatch[] = [
		...defaults,
		...(includeShared
			? [{ city: null, pass: 'default' as const, urls: [sharedDefaultQuestion] }]
			: []),
		...followUps,
		...extraScreens,
		...extraLines,
	];

	const plannedUrls = orderedBatches.flatMap(({ urls }) => urls);
	if (options.dryRun) {
		if (plannedUrls.length) log(plannedUrls.join('\n'));
		return {
			ok: true,
			dryRun: true,
			urls: plannedUrls,
			missing,
			awaitingFirstDay,
			skippedCities,
			savedCities,
			defaultSavedCities,
			budgetReached: false,
			pressureYielded: false,
			sent: 0,
			answered: 0,
			busy: 0,
			busyRetries: 0,
			deferred: 0,
			failed: 0,
			coldCities: [],
			coldUrls: [],
			hits: 0,
			responseBytes: 0,
			stored: 0,
			storedBytes: 0,
			incompleteExtended: false,
			probesPassed: true,
			elapsedMs: Math.round(nowMs() - started),
		};
	}

	const deadlineMs = options.maxMinutes > 0 ? started + options.maxMinutes * 60_000 : null;
	let budgetReached = false;
	let pressureYielded = false;
	let sent = 0;
	let answered = 0;
	let busy = 0;
	let busyRetries = 0;
	let deferred = 0;
	let failed = 0;
	const coldCities: string[] = [];
	const coldCitySet = new Set<string>();
	const noteColdCity = (city: string | null) => {
		if (city !== null && !coldCitySet.has(city)) {
			coldCitySet.add(city);
			coldCities.push(city);
		}
	};
	const coldUrls: string[] = [];
	const busyReasons: Record<string, number> = {};
	let hits = 0;
	let responseBytes = 0;
	let stored = 0;
	let storedBytes = 0;
	let incompleteExtended = false;
	// Whether the last view sent was a cache hit: then the next batch needs no pacing pause.
	let lastWasHit = false;

	for (let batchIndex = 0; batchIndex < orderedBatches.length; batchIndex++) {
		const { city, pass, urls } = orderedBatches[batchIndex]!;
		if (!urls.length) continue;
		if (deadlineMs !== null && nowMs() >= deadlineMs) {
			budgetReached = true;
			for (const remaining of orderedBatches.slice(batchIndex)) {
				noteColdCity(remaining.city);
				coldUrls.push(...remaining.urls);
			}
			break;
		}
		if (options.pacingMs > 0 && sent > 0 && !lastWasHit) {
			if (deadlineMs !== null && nowMs() + options.pacingMs >= deadlineMs) {
				budgetReached = true;
				for (const remaining of orderedBatches.slice(batchIndex)) {
					noteColdCity(remaining.city);
					coldUrls.push(...remaining.urls);
				}
				break;
			}
			await wait(options.pacingMs);
			if (deadlineMs !== null && nowMs() >= deadlineMs) {
				budgetReached = true;
				for (const remaining of orderedBatches.slice(batchIndex)) {
					noteColdCity(remaining.city);
					coldUrls.push(...remaining.urls);
				}
				break;
			}
		}

		const extendedBatch = pass.startsWith('extended ');
		const {
			requests,
			elapsedMs,
			budgetReached: batchBudgetReached,
			pressureYielded: batchPressureYielded,
			busyRetries: batchBusyRetries,
			busyReasons: batchBusyReasons,
			coldUrls: batchColdUrls,
		} = await warmQuestions(urls, {
			fetcher,
			now: nowMs,
			wait,
			pacingMs: options.pacingMs,
			deadlineMs,
		});
		for (const [reason, count] of Object.entries(batchBusyReasons)) {
			busyReasons[reason] = (busyReasons[reason] ?? 0) + count;
		}
		const outcomes = { answered: 0, busy: 0, deferred: 0, failed: 0 };
		const tracker = city !== null ? trackers.get(city) : undefined;
		let sharedOk = true;
		if (batchPressureYielded) {
			pressureYielded = true;
			if (tracker) tracker.healthy = false;
			sharedOk = false;
		}
		for (const [index, request] of requests.entries()) {
			outcomes[request.outcome]++;
			responseBytes += request.bytes;
			if (request.hit) hits++;
			if (request.stored) {
				stored++;
				storedBytes += request.bytes;
			}
			if (request.outcome === 'busy' || request.outcome === 'failed') {
				if (tracker) tracker.healthy = false;
				sharedOk = false;
			}
			if (extendedBatch && (request.outcome !== 'answered' || !(request.hit || request.stored))) {
				incompleteExtended = true;
				if (tracker) tracker.healthy = false;
			}
			if (request.outcome !== 'answered') {
				log(JSON.stringify({ city, pass, url: urls[index], ...request }));
			}
		}
		log(
			JSON.stringify({
				city,
				pass,
				sent: requests.length,
				...outcomes,
				busyRetries: batchBusyRetries,
				pressureYielded: batchPressureYielded,
				cold: batchColdUrls.length,
				elapsedMs,
			}),
		);
		sent += requests.length;
		if (requests.length) lastWasHit = requests.at(-1)!.hit;
		answered += outcomes.answered;
		busy += outcomes.busy;
		busyRetries += batchBusyRetries;
		deferred += outcomes.deferred;
		failed += outcomes.failed;
		if (batchColdUrls.length > 0 || batchPressureYielded) {
			noteColdCity(city);
		}
		coldUrls.push(...batchColdUrls);

		if (batchBudgetReached) {
			budgetReached = true;
			for (const remaining of orderedBatches.slice(batchIndex + 1)) {
				noteColdCity(remaining.city);
				coldUrls.push(...remaining.urls);
			}
			break;
		}

		if (city !== null && tracker) {
			tracker.completedBatches++;
			if (pass === 'default' && tracker.healthy && tracker.defaultStatePath) {
				// Saved now, so a run that runs out of time keeps this city's default views.
				await writeSavedGeneration(tracker.defaultStatePath, tracker.defaultGeneration);
				defaultSavedCities.push(city);
			}
			if (
				tracker.completedBatches === tracker.expectedBatches &&
				tracker.healthy &&
				tracker.statePath
			) {
				await writeSavedGeneration(tracker.statePath, tracker.generation);
				savedCities.push(city);
			}
		} else if (city === null && sharedOk && sharedStatePath) {
			await writeSavedGeneration(sharedStatePath, sharedGeneration);
		}
	}

	let probesPassed = true;
	if (options.verifyCache) {
		const probeUrls = [
			...allReadyDefaults.flatMap(({ urls }) => urls.slice(0, 1)),
			...allReadyDefaults.flatMap(({ urls }) => urls.slice(1, 3)),
		].slice(0, 3);
		const { requests } = await warmQuestions(probeUrls, {
			fetcher,
			now: nowMs,
			wait,
			pacingMs: options.pacingMs,
		});
		const probes = requests.map((request, index) => ({ url: probeUrls[index], ...request }));
		log(JSON.stringify({ probes }));
		probesPassed =
			probes.length === 3 && probes.every(({ outcome, hit }) => outcome === 'answered' && hit);
	}

	const elapsedMs = Math.round(nowMs() - started);
	for (const [reason, count] of Object.entries(busyReasons).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		log(JSON.stringify({ warmRefusalReason: reason, count }));
	}
	log(
		JSON.stringify({
			missing,
			awaitingFirstDay,
			skippedCities,
			savedCities,
			defaultSavedCities,
			budgetReached,
			pressureYielded,
			sent,
			answered,
			busy,
			busyRetries,
			deferred,
			failed,
			coldCities,
			coldCount: coldUrls.length,
			coldUrls,
			hits,
			responseBytes,
			stored,
			storedBytes,
			incompleteExtended,
			elapsedMs,
		}),
	);

	const ok = !(missing.length || busy || failed || incompleteExtended || !probesPassed);
	return {
		ok,
		dryRun: false,
		urls: plannedUrls,
		missing,
		awaitingFirstDay,
		skippedCities,
		savedCities,
		defaultSavedCities,
		budgetReached,
		pressureYielded,
		sent,
		answered,
		busy,
		busyRetries,
		deferred,
		failed,
		coldCities,
		coldUrls,
		hits,
		responseBytes,
		stored,
		storedBytes,
		incompleteExtended,
		probesPassed,
		elapsedMs,
	};
}

async function main(args: string[]) {
	const result = await runWarm(args);
	if (!result.ok) {
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	await main(process.argv.slice(2)).catch((error: Error) => {
		console.error(`Transit warm-up: ${error.message}`);
		process.exitCode = 1;
	});
}
