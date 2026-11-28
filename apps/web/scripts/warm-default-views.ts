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
import { frameClock, presetPeriod, type FrameClock } from '../src/lib/site/frameState.ts';
import {
	citiesQuestion,
	periodQuestion,
	questionUrl,
	scheduleQuestion,
} from '../src/lib/server/engineQuestion.ts';

// Leave the engine slot available for rider traffic between background requests,
// including after slow responses. The public limit is 30 misses per minute.
const REQUEST_GAP_MS = 2_200;
const REQUEST_TIMEOUT_MS = 30_000;

// Whole-network stretch timing over long periods can take minutes. The engine says
// busy and keeps going; the warm-up waits as asked and tries again until it answers.
const STRETCH_PRESETS = ['7-days', '28-days', 'last-month', '12-months'] as const;
const STRETCH_WAIT_LIMIT_MS = 20 * 60_000;

export function stretchQuestions(city: WarmCity, clock: FrameClock): string[] {
	const urls = new Set<string>();
	for (const preset of STRETCH_PRESETS) {
		const period = presetPeriod(preset, clock);
		if (!period) continue;
		const question = periodQuestion(
			{ city: city.id, from: period.from, to: period.to },
			'/measure',
			{
				measure: 'stretch_timing',
				group: 'stretch',
				view: 'map',
			},
		);
		urls.add(questionUrl(question).toString());
	}
	return [...urls];
}

export async function warmUntilAnswered(
	urls: string[],
	{
		fetcher = fetch,
		now = () => performance.now(),
		wait = delay,
		limitMs = STRETCH_WAIT_LIMIT_MS,
	}: {
		fetcher?: typeof fetch;
		now?: () => number;
		wait?: (ms: number) => Promise<void>;
		limitMs?: number;
	} = {},
) {
	const requests = [];
	for (const url of urls) {
		if (requests.length) await wait(REQUEST_GAP_MS);
		const sent = now();
		let attempts = 0;
		let outcome: 'answered' | 'busy' | 'failed' = 'failed';
		while (now() - sent < limitMs) {
			attempts++;
			let retryMs: number | null = null;
			try {
				const response = await fetcher(url, requestOptions());
				await response.arrayBuffer();
				if (response.ok && response.headers.get('x-transit-answer') !== 'last-good') {
					outcome = 'answered';
				} else if (response.status === 503 && response.headers.has('retry-after')) {
					outcome = 'busy';
					retryMs = Math.max(5, Number(response.headers.get('retry-after')) || 5) * 1000;
				}
			} catch {
				// A timed-out request is retried like a busy answer: the engine keeps going.
				outcome = 'busy';
				retryMs = 15_000;
			}
			if (outcome === 'answered' || retryMs === null) break;
			await wait(retryMs);
		}
		requests.push({ url, outcome, attempts, elapsedMs: Math.round(now() - sent) });
	}
	return requests;
}

function requestOptions() {
	return { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error' } as const;
}

export async function warmQuestions(
	urls: string[],
	{
		fetcher = fetch,
		now = () => performance.now(),
		wait = delay,
		paceHits = true,
	}: {
		fetcher?: typeof fetch;
		now?: () => number;
		wait?: (ms: number) => Promise<void>;
		paceHits?: boolean;
	} = {},
) {
	const start = now();
	const requests = [];
	let backoffMs = 0;
	let previousHit = false;
	for (const url of urls) {
		if (requests.length) {
			await wait(Math.max(backoffMs, paceHits || !previousHit ? REQUEST_GAP_MS : 0));
		}
		backoffMs = 0;
		const sent = now();
		let outcome: 'answered' | 'busy' | 'deferred' | 'failed' = 'failed';
		let hit = false;
		let edge: string | null = null;
		let status: number | null = null;
		let bytes = 0;
		let stored = false;
		try {
			const response = await fetcher(url, requestOptions());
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
					if (!paceHits)
						backoffMs = Math.max(5, Number(response.headers.get('retry-after')) || 5) * 1000;
				}
			}
		} catch {
			// A transport failure is counted and the remaining questions still run.
			if (!paceHits) backoffMs = 15_000;
		}
		previousHit = hit;
		requests.push({
			outcome,
			status,
			hit,
			edge,
			bytes,
			stored,
			elapsedMs: Math.round(now() - sent),
		});
	}
	return { requests, elapsedMs: Math.round(now() - start) };
}

async function publicCatalog() {
	const response = await fetch(questionUrl(citiesQuestion), {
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

async function scheduledLines(city: WarmCity): Promise<WarmLine[]> {
	const url = questionUrl(scheduleQuestion(city.id));
	for (let attempt = 0; attempt < 3; attempt++) {
		const response = await fetch(url, requestOptions());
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
	const catalog = await publicCatalog();
	const cities = catalog.providers;
	const root = process.env.ENGINE_CLEAN_ROOT;
	const version = process.env.ENGINE_CLEANING_VERSION;
	if (!dryRun && (!root || !version || !/^[1-9][0-9]*$/.test(version))) {
		throw new Error('Set ENGINE_CLEAN_ROOT and ENGINE_CLEANING_VERSION for the local clean mirror');
	}
	const missing: string[] = [];
	const defaults = [];
	const followUps = [];
	const stretches: { city: string; urls: string[] }[] = [];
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
		stretches.push({ city: city.id, urls: stretchQuestions(city, clock) });
		if (extended) {
			const { screens, lines } = extendedCityQuestions(city, clock, await scheduledLines(city));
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
		console.log([...batches, ...extra, ...stretches].flatMap(({ urls }) => urls).join('\n'));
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
		if (sent) await delay(REQUEST_GAP_MS);
		const extendedBatch = pass.startsWith('extended ');
		const { requests, elapsedMs } = await warmQuestions(urls, { paceHits: !extendedBatch });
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
	// Long stretch questions come last, so rider-facing views are warm first.
	for (const { city, urls } of stretches) {
		await delay(REQUEST_GAP_MS);
		for (const request of await warmUntilAnswered(urls)) {
			console.log(JSON.stringify({ city, pass: 'stretch', ...request }));
			sent++;
			if (request.outcome === 'answered') answered++;
			else if (request.outcome === 'busy') busy++;
			else failed++;
		}
	}
	let probesPassed = true;
	if (verifyCache) {
		const probeUrls = [
			...defaults.flatMap(({ urls }) => urls.slice(0, 1)),
			...defaults.flatMap(({ urls }) => urls.slice(1, 3)),
		].slice(0, 3);
		await delay(REQUEST_GAP_MS);
		const { requests } = await warmQuestions(probeUrls);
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
