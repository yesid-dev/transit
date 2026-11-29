import { createHash } from 'node:crypto';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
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

type FetchQuestion = (url: string | URL, options?: RequestInit) => Promise<Response>;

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

async function engineCredential() {
	const path = process.env.ENGINE_ACCESS_TOKEN_FILE;
	if (!path) throw new Error('Set ENGINE_ACCESS_TOKEN_FILE for the authenticated warmer');
	const token = (await readFile(path, 'utf8')).trim();
	if (!token || /[\r\n]/.test(token)) throw new Error('Invalid engine access token file');
	return token;
}

function requestOptions(timeoutMs = REQUEST_TIMEOUT_MS) {
	return { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' } as const;
}

export async function warmQuestions(
	urls: string[],
	{
		fetcher = fetch,
		now = () => performance.now(),
		wait = delay,
	}: {
		fetcher?: FetchQuestion;
		now?: () => number;
		wait?: (ms: number) => Promise<void>;
	} = {},
) {
	const start = now();
	const requests = [];
	// The VM allows one request per engine lane. Keep one request in flight across both cities.
	for (const url of urls) {
		let backoffMs = 0;
		const sent = now();
		let outcome: 'answered' | 'busy' | 'deferred' | 'failed' = 'failed';
		let hit = false;
		let edge: string | null = null;
		let status: number | null = null;
		let bytes = 0;
		let stored = false;
		try {
			const { searchParams } = new URL(url);
			const dated = searchParams.has('from') && searchParams.has('to');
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
			if (response.status === 409) {
				const { reason } = await response.json();
				if (
					reason === 'segment_runs_version_required' ||
					reason === 'network_corridors_unsupported' ||
					reason === 'delay_distribution_unsupported'
				)
					outcome = 'deferred';
			} else {
				bytes = (await response.arrayBuffer()).byteLength;
				if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
					if (response.headers.get('x-transit-answer') !== 'last-good') outcome = 'answered';
				} else if (response.status === 503 && response.headers.has('retry-after')) {
					outcome = 'busy';
					backoffMs = Math.max(1, Number(response.headers.get('retry-after')) || 5) * 1000;
				}
			}
		} catch {
			// A transport failure is counted and the remaining questions still run.
			backoffMs = 15_000;
		}
		requests.push({
			outcome,
			status,
			hit,
			edge,
			bytes,
			stored,
			elapsedMs: Math.round(now() - sent),
		});
		// Carry engine backpressure across batch boundaries too.
		if (backoffMs) await wait(backoffMs);
	}
	return { requests, elapsedMs: Math.round(now() - start) };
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
				!/^[a-z0-9][a-z0-9_-]*$/.test(city?.id) ||
				typeof city.timezone !== 'string' ||
				typeof city.inputs !== 'object' ||
				!city.inputs,
		) ||
		new Set(providers.map(({ id }) => id)).size !== providers.length
	) {
		throw new Error('Invalid public city catalog');
	}
	return {
		providers,
		answer_revision,
		cleaning_version,
		receiptsRevision: response.headers.get('x-transit-record-receipts'),
	};
}

async function scheduledLines(city: WarmCity, fetcher: FetchQuestion): Promise<WarmLine[]> {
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
		await delay(Math.max(5, Number(response.headers.get('retry-after')) || 0) * 1000);
	}
	throw new Error(`Current schedule for ${city.id} is still refreshing`);
}

async function main(args: string[]) {
	const dryRun = args.includes('--dry-run');
	const verifyCache = args.includes('--verify-cache');
	const extended = args.includes('--extended') || process.env.ENGINE_WARM_EXTENDED === '1';
	if (
		args.some((arg) => !['--dry-run', '--verify-cache', '--extended'].includes(arg)) ||
		(dryRun && verifyCache)
	) {
		throw new Error('Usage: bun warm-default-views.ts [--dry-run | --verify-cache] [--extended]');
	}
	const started = performance.now();
	const now = new Date();
	const fetcher = dryRun ? fetch : authenticatedWarmFetch(await engineCredential());
	const catalog = await publicCatalog(fetcher);
	const cities = catalog.providers;
	const root = process.env.ENGINE_CLEAN_ROOT;
	const version = process.env.ENGINE_CLEANING_VERSION;
	if (!dryRun && (!root || !version || !/^[1-9][0-9]*$/.test(version))) {
		throw new Error('Set ENGINE_CLEAN_ROOT and ENGINE_CLEANING_VERSION for the local clean mirror');
	}
	const missing: string[] = [];
	const defaults = [];
	const followUps = [];
	const extraScreens: { city: string; pass: string; urls: string[] }[] = [];
	const extraLines: typeof extraScreens = [];
	for (const city of cities) {
		const clock = frameClock(city, now);
		const period = defaultPeriod(clock);
		if (!period) {
			missing.push(city.id);
			continue;
		}
		if (root && version && !dryRun) {
			try {
				await access(join(root, city.id, period.to, `v${version}`, 'manifest.json'));
			} catch {
				missing.push(city.id);
				continue;
			}
		}
		const defaultUrls = defaultCityQuestions(city, period);
		defaults.push({ city: city.id, pass: 'default', urls: defaultUrls });
		const uniqueUrls = new Set(defaultUrls);
		for (const preset of ['28-days', 'this-month'] as const) {
			const extraPeriod = presetPeriod(preset, clock);
			if (extraPeriod?.to === period.to) {
				for (const url of defaultCityQuestions(city, extraPeriod, extraPeriod)) uniqueUrls.add(url);
			}
		}
		const extraUrls = [...uniqueUrls].slice(defaultUrls.length);
		if (extraUrls.length) followUps.push({ city: city.id, pass: 'follow-up', urls: extraUrls });
		if (extended) {
			const { screens, lines } = extendedCityQuestions(
				city,
				clock,
				await scheduledLines(city, fetcher),
			);
			extraScreens.push({ city: city.id, pass: 'extended screens', urls: screens });
			extraLines.push({ city: city.id, pass: 'extended lines', urls: lines });
		}
	}
	const batches = [
		...defaults,
		{ city: null, pass: 'default', urls: [sharedDefaultQuestion] },
		...followUps,
	];
	const seen = new Set(batches.flatMap(({ urls }) => urls));
	const extra = [...extraScreens, ...extraLines].map((batch) => ({
		...batch,
		urls: batch.urls.filter((url) => {
			if (seen.has(url)) return false;
			seen.add(url);
			return true;
		}),
	}));
	if (dryRun) {
		console.log([...batches, ...extra].flatMap(({ urls }) => urls).join('\n'));
		return;
	}
	const state =
		extended && process.env.STATE_DIRECTORY
			? join(process.env.STATE_DIRECTORY, 'extended-generation')
			: null;
	const generation = createHash('sha256')
		.update(
			JSON.stringify([
				catalog.cleaning_version,
				catalog.answer_revision,
				catalog.receiptsRevision,
				batches,
				extra,
			]),
		)
		.digest('hex');
	const alreadyWarmed =
		state &&
		(await readFile(state, 'utf8').catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error;
			return null;
		})) === generation;

	let sent = 0;
	let answered = 0;
	let busy = 0;
	let deferred = 0;
	let failed = 0;
	let hits = 0;
	let responseBytes = 0;
	let stored = 0;
	let storedBytes = 0;
	let incompleteExtended = false;
	for (const { city, pass, urls } of alreadyWarmed ? batches : [...batches, ...extra]) {
		if (!urls.length) continue;
		const extendedBatch = pass.startsWith('extended ');
		const { requests, elapsedMs } = await warmQuestions(urls, { fetcher });
		const outcomes = { answered: 0, busy: 0, deferred: 0, failed: 0 };
		for (const [index, request] of requests.entries()) {
			outcomes[request.outcome]++;
			responseBytes += request.bytes;
			if (request.hit) hits++;
			if (request.stored) {
				stored++;
				storedBytes += request.bytes;
			}
			if (extendedBatch && (request.outcome !== 'answered' || !(request.hit || request.stored)))
				incompleteExtended = true;
			if (request.outcome !== 'answered') {
				console.log(JSON.stringify({ city, pass, url: urls[index], ...request }));
			}
		}
		console.log(JSON.stringify({ city, pass, sent: requests.length, ...outcomes, elapsedMs }));
		sent += requests.length;
		answered += outcomes.answered;
		busy += outcomes.busy;
		deferred += outcomes.deferred;
		failed += outcomes.failed;
	}
	if (
		state &&
		!alreadyWarmed &&
		sent &&
		!missing.length &&
		!busy &&
		!failed &&
		!incompleteExtended
	) {
		await writeFile(`${state}.tmp`, generation);
		await rename(`${state}.tmp`, state);
	}
	let probesPassed = true;
	if (verifyCache) {
		const probeUrls = [
			...defaults.flatMap(({ urls }) => urls.slice(0, 1)),
			...defaults.flatMap(({ urls }) => urls.slice(1, 3)),
		].slice(0, 3);
		const { requests } = await warmQuestions(probeUrls, { fetcher });
		const probes = requests.map((request, index) => ({ url: probeUrls[index], ...request }));
		console.log(JSON.stringify({ probes }));
		probesPassed =
			probes.length === 3 && probes.every(({ outcome, hit }) => outcome === 'answered' && hit);
	}
	console.log(
		JSON.stringify({
			missing,
			sent,
			answered,
			busy,
			deferred,
			failed,
			hits,
			responseBytes,
			stored,
			storedBytes,
			incompleteExtended,
			elapsedMs: Math.round(performance.now() - started),
		}),
	);
	if (missing.length || busy || failed || incompleteExtended || !probesPassed) {
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	await main(process.argv.slice(2)).catch((error: Error) => {
		console.error(`Transit warm-up: ${error.message}`);
		process.exitCode = 1;
	});
}
